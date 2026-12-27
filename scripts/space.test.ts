// The shared MCP server (scripts/space/server.ts): one private workspace per address, export
// downloads, and the limits that protect a public server.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createPool, deviceInventory } from "@open3dj/compute";
import { createSpace } from "./space/server.ts";

const base = mkdtempSync(join(tmpdir(), "o3j-space-test-"));
const poolOptions = { size: 1, log: () => {} };
const pool = createPool(poolOptions);
const inventory = deviceInventory({ pool: poolOptions });
let now = 0;
const space = createSpace({ base, pool, inventory, version: "0.0.0", origin: "https://space.test", maxWorkspaces: 2, idleMs: 1000, maxBodyBytes: 4000, now: () => now });
after(async () => {
  space.close();
  await pool.close();
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const A = "a".repeat(32);
const B = "b".repeat(32);
const get = (path: string) => space.fetch(new Request(`https://space.test${path}`));

/** One tools/call on a workspace; returns the JSON-RPC result. */
async function call(key: string, name: string, args: unknown): Promise<any> {
  const res = await space.fetch(new Request(`https://space.test/w/${key}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }));
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const data = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
  return JSON.parse(data).result;
}

test("the front page explains how to connect, and /mcp needs a workspace key", async () => {
  const page = await get("/");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /claude mcp add/);
  assert.equal((await get("/health")).status, 200);
  assert.equal((await get("/mcp")).status, 404);
  assert.equal((await get("/w/short/mcp")).status, 404);
});

test("a workspace is private, and its exports can be downloaded", async () => {
  const run = await call(A, "run", { project: "box.o3j", script: "return box(20, 10, 5);" });
  assert.equal(run.structuredContent.status, "ok", JSON.stringify(run.structuredContent));
  const other = await call(B, "inspect", { project: "box.o3j", fields: ["tree"] });
  assert.equal(other.structuredContent.error.code, "PROJECT_NOT_FOUND");

  const exported = await call(A, "export", { project: "box.o3j", format: "step" });
  const url: string = exported.structuredContent.warnings.map((w: string) => /https:\S+\.step/.exec(w)?.[0]).find(Boolean);
  assert.match(url, new RegExp(`^https://space\\.test/w/${A}/files/box\\.o3j/out/`));
  const path = new URL(url).pathname;
  const file = await get(path);
  assert.equal(file.status, 200);
  assert.match(await file.text(), /^ISO-10303-21/);
  assert.equal((await get(path.replace(A, B))).status, 404);
  assert.equal((await get(`/w/${A}/files/box.o3j/script.o3j.js`)).status, 404);
  assert.equal((await get(`/w/${A}/files/box.o3j/out/%2e%2e/script.o3j.js`)).status, 404);
});

test("large requests are refused, the workspace count is capped and idle ones are deleted", async () => {
  const big = await space.fetch(new Request(`https://space.test/w/${A}/mcp`, { method: "POST", body: "x".repeat(5000) }));
  assert.equal(big.status, 413);
  const full = await space.fetch(new Request(`https://space.test/w/${"c".repeat(32)}/mcp`, { method: "POST", body: "{}" }));
  assert.equal(full.status, 503);
  now = 5000;
  await call("c".repeat(32), "docs", { query: "box" });
  assert.equal(readdirSync(base).length, 1);
  assert.ok(existsSync(base));
});
