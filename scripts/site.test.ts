import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "./lib.ts";

test("the site build writes the page and a playground that loads only files it holds", () => {
  const out = mkdtempSync(join(tmpdir(), "o3j-site-"));
  try {
    const run = spawnSync(process.execPath, [join(ROOT, "scripts", "site.mjs"), out], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const html = readFileSync(join(out, "index.html"), "utf8");
    const examples = readdirSync(join(ROOT, "examples"), { withFileTypes: true }).filter((e) => e.isDirectory());
    for (const e of examples) assert.ok(html.includes(`img/${e.name}.png`), `missing ${e.name}`);
    for (const [, src] of html.matchAll(/(?:src|href)="(?!https:|#)([^"]+)"/g)) {
      assert.ok(existsSync(join(out, (src ?? "").split("?")[0] ?? "")), `broken link ${src}`);
    }

    // The playground: the viewer page, every example script, and an engine whose imports all
    // resolve inside the folder (a browser worker has no import map).
    const play = join(out, "play");
    for (const e of examples) assert.ok(existsSync(join(play, "examples", `${e.name}.o3j.js`)), `missing ${e.name}`);
    // m/scripts/play/llm.js is the path playground.js imports on first use.
    for (const file of ["index.html", "playground.js", "play.css", "cli.js", "m/scripts/play/llm.js", "app/main.js", "vendor/three.module.js", "LICENSES.txt"]) assert.ok(existsSync(join(play, file)), file);
    const modules = readdirSync(join(play, "m"), { recursive: true, encoding: "utf8" });
    assert.ok(modules.some((f) => f.endsWith("occt-wasm.wasm")) && modules.some((f) => f.endsWith("emscripten-module.wasm")));
    // Vendor code is skipped: minified files hold import-like text inside strings.
    for (const file of modules.filter((f) => f.endsWith(".js") && !f.startsWith("nm"))) {
      const code = readFileSync(join(play, "m", file), "utf8");
      for (const [, spec = ""] of code.matchAll(/^(?:import|export)\b[^"'\n]*?from\s*["']([^"']+)["']/gm)) {
        assert.ok(spec.startsWith("."), `${file} imports ${spec}`);
        assert.ok(existsSync(join(play, "m", dirname(file), spec)), `${file}: ${spec} is missing`);
      }
    }

    // The page holds the visitor's key, so it gets the viewer's policy, in front of every script.
    const index = readFileSync(join(play, "index.html"), "utf8");
    const policy = (/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(index)?.[1] ?? "").split("; ");
    const map = /<script type="importmap">([^<]*)<\/script>/.exec(index)?.[1] ?? "";
    const hash = createHash("sha256").update(map).digest("base64");
    for (const d of ["default-src 'none'", `script-src 'self' 'sha256-${hash}'`, "worker-src 'self'", "connect-src 'self' blob: data: https: http://localhost:* http://127.0.0.1:*", "base-uri 'none'", "form-action 'none'", "object-src 'none'"]) {
      assert.ok(policy.includes(d), `the playground's policy lacks ${d}`);
    }
    assert.ok(!policy.some((d) => d.startsWith("frame-ancestors")), "a meta tag cannot carry frame-ancestors");
    assert.ok(index.indexOf("Content-Security-Policy") < index.indexOf("<script"), "the policy comes before the first script");
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("the browser's SHA-256 gives the same digests as Node", async () => {
  const shim = pathToFileURL(join(ROOT, "scripts", "play", "shims", "crypto.js")).href;
  const browser = (await import(shim)) as { createHash: typeof createHash };
  for (const length of [0, 1, 55, 56, 64, 1000]) {
    const text = "open3dj ".repeat(125).slice(0, length);
    assert.equal(browser.createHash("sha256").update(text).digest("hex"), createHash("sha256").update(text).digest("hex"), `length ${length}`);
  }
});
