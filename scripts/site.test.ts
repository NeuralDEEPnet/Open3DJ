import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "./lib.ts";

test("the site build writes one page with every example drawing and no broken local links", () => {
  const out = mkdtempSync(join(tmpdir(), "o3j-site-"));
  try {
    const run = spawnSync(process.execPath, [join(ROOT, "scripts", "site.mjs"), out], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const html = readFileSync(join(out, "index.html"), "utf8");
    const examples = readdirSync(join(ROOT, "examples"), { withFileTypes: true }).filter((e) => e.isDirectory());
    for (const e of examples) assert.ok(html.includes(`img/${e.name}.png`), `missing ${e.name}`);
    for (const [, src] of html.matchAll(/(?:src|href)="(?!https:|#)([^"]+)"/g)) {
      assert.ok(existsSync(join(out, src ?? "")), `broken link ${src}`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
