// Copies the engine's ES module graph into a static folder that a browser can load. No
// bundler: Node strips the types, and import specifiers are rewritten to relative URLs.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative, resolve } from "node:path";

const shim = (name) => `scripts/play/shims/${name}.js`;

/** Bare specifiers the engine uses, and the file (from the repository root) each one means. */
const BARE = {
  "node:crypto": shim("crypto"),
  "node:v8": shim("node"),
  "node:fs": shim("node"),
  "node:fs/promises": shim("node"),
  "node:url": shim("node"),
  "node:path": shim("node"),
  "node:perf_hooks": shim("node"),
  brepjs: "node_modules/brepjs/dist/brepjs.js",
  "opentype.js": "node_modules/opentype.js/dist/opentype.module.js",
  "occt-wasm": "node_modules/occt-wasm/dist/index.js",
  "occt-wasm/dist/occt-wasm.js": "node_modules/occt-wasm/dist/occt-wasm.js",
  "occt-wasm/dist/occt-wasm.wasm": "node_modules/occt-wasm/dist/occt-wasm.wasm",
  "quickjs-emscripten-core": "node_modules/quickjs-emscripten-core/dist/index.mjs",
  "@jitl/quickjs-ffi-types": "node_modules/@jitl/quickjs-ffi-types/dist/index.mjs",
  "@jitl/quickjs-wasmfile-release-sync": "node_modules/@jitl/quickjs-wasmfile-release-sync/dist/index.mjs",
  "@jitl/quickjs-wasmfile-release-sync/wasm": "node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm",
  "@jitl/quickjs-wasmfile-release-sync/ffi": "node_modules/@jitl/quickjs-wasmfile-release-sync/dist/ffi.mjs",
  "@jitl/quickjs-wasmfile-release-sync/emscripten-module": "node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.browser.mjs",
  fflate: "node_modules/fflate/esm/browser.js",
};

/** Modules that need a server machine; the browser gets a small stand-in. */
const REPLACED = {
  "packages/compute/src/inventory.ts": shim("inventory"),
  "packages/compute/src/place.ts": shim("place"),
};

/** Where a repository file is published, relative to the module folder. */
export function published(file) {
  return file.replace(/^node_modules\//, "nm/").replace(/\.(ts|mjs)$/, ".js");
}

function target(root, from, spec) {
  let file = BARE[spec];
  const workspace = /^@open3dj\/([a-z0-9]+)(?:\/([a-z0-9-]+))?$/.exec(spec);
  if (!file && workspace) file = `packages/${workspace[1]}/src/${workspace[2] ?? "index"}.ts`;
  if (!file && spec.startsWith(".")) file = relative(root, resolve(root, dirname(from), spec)).replaceAll("\\", "/");
  if (!file) return undefined;
  file = REPLACED[file] ?? file;
  return existsSync(join(root, file)) ? file : undefined;
}

/** Write every module reachable from entry under out. Returns the repository files used. */
export function copyModules(root, entry, out) {
  const seen = new Set([entry]);
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop();
    const to = join(out, published(file));
    mkdirSync(dirname(to), { recursive: true });
    if (file.endsWith(".wasm")) {
      copyFileSync(join(root, file), to);
      continue;
    }
    let code = readFileSync(join(root, file), "utf8");
    if (file.endsWith(".ts")) code = stripTypeScriptTypes(code, { mode: "strip" });
    const url = (spec) => {
      const next = target(root, file, spec);
      if (!next) return undefined;
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
      const rel = relative(dirname(published(file)), published(next)).replaceAll("\\", "/");
      return rel.startsWith(".") ? rel : `./${rel}`;
    };
    // Node resolves these at run time; a browser worker has no import map, so fix them here.
    code = code.replace(/import\.meta\.resolve\(\s*(["'])([^"'\n]+)\1\s*\)/g, (all, q, spec) => {
      const found = url(spec);
      return found ? `new URL("${found}", import.meta.url).href` : all;
    });
    code = code.replace(/(\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+|const gluePath = )(["'])([^"'\n]+)\2/gm, (all, lead, q, spec) => {
      const found = url(spec);
      return found ? `${lead}${q}${found}${q}` : all;
    });
    writeFileSync(to, code);
  }
  return [...seen];
}
