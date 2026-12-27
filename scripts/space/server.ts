// A shared Open3DJ MCP server over HTTP, for a container that holds nothing else (a Hugging
// Face Space). The five tools are the ones `open3dj mcp` serves. Each caller works at
// /w/<key>/mcp: the key names a private, temporary folder, and whoever has the key has the
// folder. Folders are deleted when idle and on every restart.
//
// Trust boundary: scripts run in the QuickJS sandbox inside pool workers, but there is no OS
// sandbox here (docs/ARCHITECTURE.md asks for one before a remote mode). The boundary is the
// container: no secrets, no mounted data, nothing worth keeping. Do not run this on a machine
// that has any of those.
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Readable } from "node:stream";
import { createPool, deviceInventory } from "@open3dj/compute";
import type { DeviceInventory, Pool } from "@open3dj/compute";
import { createHandlers, createServer, guardStdout, safeSegments } from "@open3dj/mcp";
import type { ToolHandlers } from "@open3dj/mcp";
import { createMcpHandler } from "@modelcontextprotocol/server";

export interface SpaceOptions {
  /** Folder that holds the workspaces. */
  base: string;
  pool: Pool;
  inventory: DeviceInventory;
  version: string;
  /** Public origin, used in download links. */
  origin: string;
  maxWorkspaces?: number;
  idleMs?: number;
  maxBodyBytes?: number;
  maxWorkspaceBytes?: number;
  /** Tool requests served at once, and jobs waiting in the pool, before callers get 503. */
  maxActive?: number;
  now?: () => number;
}

interface Workspace {
  dir: string;
  handlers: ToolHandlers;
  mcp: ReturnType<typeof createMcpHandler>;
  used: number;
  active: number;
}

const ROUTE = /^\/w\/([A-Za-z0-9_-]{22,64})\/(mcp|files\/(.+))$/;
const TYPES: Record<string, string> = { step: "model/step", stl: "model/stl", glb: "model/gltf-binary", "3mf": "model/3mf", png: "image/png", svg: "image/svg+xml", json: "application/json" };

const text = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", ...headers } });

export function createSpace(options: SpaceOptions): { fetch(request: Request): Promise<Response>; close(): void } {
  const { base, pool, origin, now = Date.now, maxWorkspaces = 100, idleMs = 30 * 60_000, maxBodyBytes = 256 * 1024, maxWorkspaceBytes = 25 * 1024 * 1024, maxActive = 8 } = options;
  const workspaces = new Map<string, Workspace>();
  let active = 0;

  const drop = (key: string, w: Workspace) => {
    workspaces.delete(key);
    w.handlers.shutdown();
    void w.mcp.close().catch(() => {});
    rmSync(w.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  const sweep = () => {
    for (const [key, w] of workspaces) if (w.active === 0 && now() - w.used > idleMs) drop(key, w);
  };
  const timer = setInterval(sweep, 60_000);
  timer.unref();

  function open(key: string): Workspace | undefined {
    sweep();
    const found = workspaces.get(key);
    if (found) return found;
    if (workspaces.size >= maxWorkspaces) return undefined;
    const dir = mkdtempSync(join(base, "w-"));
    const handlers = createHandlers({ pool, inventory: options.inventory, root: dir, version: options.version });
    const linked = withDownloads(handlers, `${origin}/w/${key}/files`);
    const mcp = createMcpHandler(() => createServer(linked, { version: options.version }), { legacy: "stateless" });
    const w = { dir, handlers: linked, mcp, used: now(), active: 0 };
    workspaces.set(key, w);
    return w;
  }

  /** Only files under <project>.o3j/out/ are served. */
  function download(w: Workspace, rest: string): Response {
    try {
      const segs = safeSegments(rest.split("/").map(decodeURIComponent).join("/"));
      if (!segs[0]!.endsWith(".o3j") || segs[1] !== "out") return text(404, "not found");
      const file = realpathSync(join(w.dir, ...segs));
      if (!file.startsWith(join(realpathSync(w.dir), segs[0]!, "out") + sep)) return text(404, "not found");
      const name = segs.at(-1)!;
      return new Response(readFileSync(file), {
        headers: {
          "content-type": TYPES[name.slice(name.lastIndexOf(".") + 1)] ?? "application/octet-stream",
          "content-disposition": `attachment; filename="${name}"`,
          "x-content-type-options": "nosniff",
        },
      });
    } catch {
      return text(404, "not found");
    }
  }

  return {
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method === "GET" && pathname === "/") return new Response(page(origin), { headers: { "content-type": "text/html; charset=utf-8" } });
      if (request.method === "GET" && pathname === "/health") return text(200, "ok");
      const route = ROUTE.exec(pathname);
      if (!route) return text(404, `not found. Open ${origin}/ for how to connect.`);
      const [, key, target, rest] = route;
      if (target !== "mcp") {
        const w = workspaces.get(key!);
        if (!w || request.method !== "GET") return text(404, "not found");
        w.used = now();
        return download(w, rest!);
      }
      const body = await readBody(request, maxBodyBytes);
      if (body === undefined) return text(413, "request too large");
      const queued = pool.stats().queued;
      if (active >= maxActive || queued.interactive + queued.batch >= maxActive) return text(503, "busy, try again shortly", { "retry-after": "10" });
      const w = open(key!);
      if (!w) return text(503, "all workspaces are in use, try again later", { "retry-after": "60" });
      if (size(w.dir) > maxWorkspaceBytes) return text(507, "this workspace is full; use a new key");
      w.used = now();
      w.active++;
      active++;
      try {
        const init: RequestInit = { method: request.method, headers: request.headers, signal: request.signal };
        if (body.byteLength > 0) init.body = body;
        return await w.mcp.fetch(new Request(request.url, init));
      } finally {
        w.active--;
        active--;
        w.used = now();
      }
    },
    close() {
      clearInterval(timer);
      for (const [key, w] of workspaces) drop(key, w);
    },
  };
}

/** A remote caller cannot read the server's disk, so export results also carry links. */
function withDownloads(handlers: ToolHandlers, files: string): ToolHandlers {
  return {
    ...handlers,
    async export(input) {
      const out = await handlers.export(input);
      const project = input?.project?.split(/[\\/]/).filter(Boolean).join("/");
      const links = (out.files ?? [])
        .filter((f) => f.path.startsWith("out/"))
        .map((f) => `download ${files}/${`${project}/${f.path}`.split("/").map(encodeURIComponent).join("/")}`);
      if (links.length) out.warnings = [...(out.warnings ?? []), ...links];
      return out;
    },
  };
}

async function readBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of request.body ?? []) {
    length += chunk.byteLength;
    if (length > limit) return undefined;
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function size(dir: string): number {
  let total = 0;
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    try {
      total += statSync(join(e.parentPath, e.name)).size;
    } catch {
      // renamed or removed while counting
    }
  }
  return total;
}

function page(origin: string): string {
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Open3DJ MCP server</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:44rem;margin:2rem auto;padding:0 1rem}pre{background:#f2f2f2;padding:.8rem;overflow-x:auto;color:#111}button{font:inherit;padding:.4rem .8rem}</style>
<h1>Open3DJ MCP server</h1>
<p>Parametric CAD for AI agents: write a design script, check it, render it, export STEP, STL, glTF or 3MF.</p>
<p>Your address is private. Anyone who has it can see your designs. Designs are deleted after 30 minutes of no use, and whenever the server restarts. Do not put anything confidential here.</p>
<p><button id="new">Make another address</button></p>
<p>Claude Code:</p><pre id="cli">claude mcp add --transport http open3dj ${origin}/w/YOUR-KEY/mcp</pre>
<p>Other clients (streamable HTTP):</p><pre id="url">${origin}/w/YOUR-KEY/mcp</pre>
<p>YOUR-KEY is any random text of 22 to 64 letters, digits, - or _. This page fills one in.</p>
<p><a href="https://github.com/NeuralDEEPnet/Open3DJ">Source and local install</a> (MIT)</p>
<script>
function fill(){const k=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,"0")).join("");
const url=location.origin+"/w/"+k+"/mcp";document.getElementById("url").textContent=url;
document.getElementById("cli").textContent="claude mcp add --transport http open3dj "+url;}
document.getElementById("new").onclick=fill;fill();
</script>
</html>`;
}

if (import.meta.main) {
  guardStdout();
  const port = Number(process.env.PORT ?? 7860);
  const host = process.env.SPACE_HOST;
  const origin = host ? `https://${host}` : `http://localhost:${port}`;
  const poolOptions = { size: 2, warm: true, jobTimeoutMs: 60_000, log: (line: string) => void process.stderr.write(`${line}\n`) };
  const pool = createPool(poolOptions);
  const space = createSpace({ base: mkdtempSync(join(tmpdir(), "open3dj-space-")), pool, inventory: deviceInventory({ pool: poolOptions }), version: "0.0.0", origin });
  const http = createHttpServer(async (req, res) => {
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    try {
      const init: RequestInit & { duplex?: "half" } = { method: req.method!, headers: req.headers as Record<string, string>, signal: abort.signal };
      if (req.method !== "GET" && req.method !== "HEAD") {
        init.body = Readable.toWeb(req) as unknown as ReadableStream;
        init.duplex = "half";
      }
      const out = await space.fetch(new Request(new URL(req.url ?? "/", origin), init));
      res.writeHead(out.status, Object.fromEntries(out.headers));
      if (out.body) Readable.fromWeb(out.body as never).pipe(res);
      else res.end();
    } catch (e) {
      // Never log the path: it holds the caller's workspace key.
      process.stderr.write(`request failed: ${(e as Error).name}\n`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  http.requestTimeout = 120_000;
  http.listen(port, "0.0.0.0", () => process.stderr.write(`open3dj space on ${origin}\n`));
}
