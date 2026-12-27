// The playground's command line (scripts/play/cli.js). Every script it writes is run on the
// real kernel, so a command cannot drift from the DSL.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { createPool, deviceInventory } from "@open3dj/compute";
import { createHandlers } from "@open3dj/mcp";
import { ROOT } from "./lib.ts";

const { command, linked } = (await import(pathToFileURL(join(ROOT, "scripts", "play", "cli.js")).href)) as any;

const root = mkdtempSync(join(tmpdir(), "o3j-cli-test-"));
const poolOptions = { size: 1, log: () => {} };
const pool = createPool(poolOptions);
const handlers = createHandlers({ pool, inventory: deviceInventory({ pool: poolOptions }), root, version: "0.0.0", interactiveMs: 120_000 });
after(async () => {
  handlers.shutdown();
  await pool.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

let n = 0;
/** Type the lines one after another, then build what is left and return its size. */
async function build(...lines: string[]): Promise<number[]> {
  let script = "";
  for (const line of lines) {
    const r = command(line, script);
    assert.ok(r.script, `${line}: ${r.message}`);
    script = r.script;
  }
  const out = await handlers.run({ project: `p${++n}.o3j`, script });
  assert.equal(out.status === "error", false, `${lines.join(" / ")}: ${JSON.stringify(out.error)}`);
  const { min, max } = out.report!.parts[0]!.bbox;
  return max.map((v, i) => Math.round((v - min[i]!) * 10) / 10);
}

test("each shape command builds a shape of the asked size", async () => {
  assert.deepEqual(await build("box 40 20 5"), [40, 20, 5]);
  assert.deepEqual(await build("box 40x20x5"), [40, 20, 5]);
  assert.deepEqual(await build("cylinder 20 30"), [20, 20, 30]);
  assert.deepEqual(await build("cone 20 10 15"), [20, 20, 15]);
  assert.deepEqual(await build("sphere 12"), [12, 12, 12]);
  assert.deepEqual(await build("torus 40 6"), [46, 46, 6]);
  assert.deepEqual(await build("tube 20 14 30"), [20, 20, 30]);
  assert.deepEqual(await build("ngon(6, 10).extrude(5)").then((s) => s[2]), 5);
});

test("later commands change the shape, and undo takes the last one back", async () => {
  assert.deepEqual(await build("box 40 20 5", "hole 6", "fillet 1"), [40, 20, 5]);
  assert.deepEqual(await build("box 40 20 5", "add cylinder 10 12 at 0 0 5"), [40, 20, 17]);
  assert.deepEqual(await build("box 40 20 8", "cut box 10 10 20 at 15 0 0", "chamfer 0.5"), [40, 20, 8]);
  assert.deepEqual(await build("box 30 30 20", "shell 2"), [30, 30, 20]);
  assert.deepEqual(await build("box 40 20 5", "add box 5 5 50", "undo"), [40, 20, 5]);
});

test("a line the command line cannot use says what to type", () => {
  assert.match(command("help", "").message, /box W D H/);
  assert.match(command("hole 6", "").message, /Start with a shape/);
  assert.match(command("hole 6", "return box(1, 1, 1);").message, /Start with a shape/);
  assert.match(command("box 40", "").message, /box W D H/);
  assert.match(command("box 40 -2 5", "").message, /box W D H/);
  assert.match(command("make me a car", "").message, /help/);
  assert.match(command("undo", command("box 1 1 1", "").script).message, /Nothing to undo/);
});

test("a link runs a shape command and nothing else", () => {
  assert.equal(linked(" box 40 20 5 "), "box 40 20 5");
  assert.equal(linked("cylinder 20 30"), "cylinder 20 30");
  for (const bad of [null, "", "hole 6", "box", "ngon(6, 10)", "box 1 1 1\nwhile (true) {}", "box 1 1 1; x"]) assert.equal(linked(bad), "");
});
