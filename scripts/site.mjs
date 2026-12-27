// Builds the static site into dist/ (or the folder given as the first argument): the project
// page, and play/, where the viewer and the engine run in the visitor's browser. Needs
// Node 24 and `npm ci`; no bundler and no new dependencies.
// The gallery comes from examples/README.md, so the page cannot drift from the examples.
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { viewerAssets, viewerPage } from "../packages/viewer/src/index.ts";
import { copyModules, published } from "./play-modules.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(process.argv[2] ?? join(root, "dist"));
const repo = "https://github.com/NeuralDEEPnet/Open3DJ";

const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const inline = (s) => escape(s).replace(/`([^`]+)`/g, "<code>$1</code>");

const gallery = readFileSync(join(root, "examples", "README.md"), "utf8").split(/\r?\n## Gallery\r?\n/)[1] ?? "";
const examples = gallery
  .split(/\r?\n### /)
  .slice(1)
  .map((block) => {
    const [name = "", , text = ""] = block.split(/\r?\n/);
    // A heading may carry a note after the folder name, for example "(negative test)".
    return { name: name.split(" ")[0] ?? "", text };
  });
if (examples.length === 0) throw new Error("no examples found under ## Gallery in examples/README.md");

rmSync(join(out, "img"), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
mkdirSync(join(out, "img"), { recursive: true });
copyFileSync(join(root, "docs", "images", "viewer-enclosure.png"), join(out, "img", "viewer.png"));
copyFileSync(join(root, "packages", "viewer", "web", "icon.svg"), join(out, "icon.svg"));
for (const { name } of examples) copyFileSync(join(root, "examples", name, "drawing.png"), join(out, "img", `${name}.png`));

// ---- the playground: play/ --------------------------------------------------------------

const play = join(out, "play");
rmSync(play, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
const put = (from, to) => {
  mkdirSync(dirname(join(play, to)), { recursive: true });
  copyFileSync(from, join(play, to));
};
for (const [to, { file }] of viewerAssets()) put(file, to);
put(join(root, "scripts", "play", "playground.js"), "playground.js");
put(join(root, "scripts", "play", "play.css"), "play.css");
put(join(root, "scripts", "play", "cli.js"), "cli.js");
put(join(root, "docs", "DSL.md"), "dsl.md");
for (const { name } of examples) put(join(root, "examples", name, `${name}.o3j.js`), `examples/${name}.o3j.js`);
writeFileSync(join(play, "examples.json"), JSON.stringify(examples.map((e) => e.name)));

const used = [...copyModules(root, "scripts/play/engine.js", join(play, "m")), ...copyModules(root, "scripts/play/llm.js", join(play, "m"))];
if (published("scripts/play/engine.js") !== "scripts/play/engine.js") throw new Error("the worker path moved");

// The playground hands visitors third-party code, so their licence texts go with it.
const packages = [...new Set(used.map((f) => /^node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(f)?.[1]).filter(Boolean)), "three"];
const licences = packages.map((name) => {
  const dir = join(root, "node_modules", name);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)/i.test(f));
  return `${name} ${pkg.version} (${pkg.license})\n\n${file ? readFileSync(join(dir, file), "utf8") : `Source and licence: https://www.npmjs.com/package/${name}`}`;
});
licences.push("Open CASCADE Technology (LGPL-2.1 with the Open CASCADE exception) is inside occt-wasm.wasm, a separate file that the page loads.\nSource and licence: https://dev.opencascade.org and https://www.npmjs.com/package/occt-wasm");
licences.unshift(readFileSync(join(root, "LICENSE"), "utf8"));
writeFileSync(join(play, "LICENSES.txt"), licences.join(`\n\n${"-".repeat(72)}\n\n`));

// The viewer's own page, with the playground loaded in front of the viewer.
const mainTag = '<script type="module" src="app/main.js"></script>';
const page = viewerPage("playground");
if (!page.html.includes(mainTag)) throw new Error("the viewer page changed: app/main.js tag not found");
// The policy open3dj view sends, for a meta tag: plus the engine's worker and the model servers a
// visitor can pick (any https address, or a model server on their own computer). The page
// compiles no WebAssembly; the engine does, in its worker, which this policy does not govern.
// frame-ancestors only works as a response header, so the host must send it.
const policy = page.csp
  .split("; ")
  .filter((d) => !d.startsWith("frame-ancestors"))
  .map((d) => (d.startsWith("connect-src") ? `${d} blob: data: https: http://localhost:* http://127.0.0.1:*` : d))
  .concat("worker-src 'self'", "object-src 'none'")
  .join("; ");
const head = `<head>\n<meta http-equiv="Content-Security-Policy" content="${policy}">`;
writeFileSync(join(play, "index.html"), page.html.replace("<head>", () => head).replace(mainTag, `<link rel="stylesheet" href="play.css">\n<script type="module" src="playground.js"></script>\n${mainTag}`));

// ---- the project page -------------------------------------------------------------------

const cards = examples
  .map(
    ({ name, text }) => `<figure><a href="play/?example=${name}"><img src="img/${name}.png" alt="Four-view drawing of the ${name} example. Open it in the playground." loading="lazy"></a>
<figcaption><h3><a href="play/?example=${name}">${escape(name)}</a></h3><p>${inline(text)}</p></figcaption></figure>`,
  )
  .join("\n");

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Open3DJ: open-source, agent-first CAD</title>
<meta name="description" content="Precise parametric CAD that AI agents and people use together, on your own computer. By neuralDEEP.net.">
<link rel="icon" href="icon.svg">
<style>
:root{--bg:#0b0f14;--panel:#121922;--line:#223044;--text:#e6edf5;--dim:#93a4b8;--accent:#4fd1ff}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg) linear-gradient(var(--line) 1px,transparent 1px) 0 0/100% 48px;color:var(--text);font:17px/1.6 system-ui,sans-serif}
main,header,footer{max-width:1080px;margin:0 auto;padding:32px 24px}
a{color:var(--accent)}
code,pre{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.9em}
h1{font-size:clamp(2.6rem,8vw,4.8rem);line-height:1;letter-spacing:-.03em;margin:48px 0 16px}
h2{margin:56px 0 16px;border-top:1px solid var(--line);padding-top:24px}
.lead{font-size:1.3rem;max-width:36ch;color:var(--dim)}
.button{display:inline-block;margin:24px 0 32px;padding:12px 22px;background:var(--accent);color:#04121a;border-radius:6px;font-weight:600;text-decoration:none}
.button.second{margin-left:8px;background:none;color:var(--accent);border:1px solid var(--line)}
.cmd{display:flex;flex-wrap:wrap;gap:8px;margin:28px 0 20px}.cmd label{flex:1 0 100%}.cmd input{flex:1;max-width:28rem;padding:12px;font:1rem ui-monospace,Consolas,monospace;color:var(--text);background:var(--panel);border:1px solid var(--accent);border-radius:6px}.cmd .button{margin:0;border:0;font:600 1rem system-ui,sans-serif;cursor:pointer}
.hint{color:var(--dim);font-size:.95rem;max-width:62ch;margin:-12px 0 28px}
img{display:block;width:100%;height:auto}
.shot{border:1px solid var(--line);border-radius:10px}
pre{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:18px;overflow-x:auto}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:20px}
figure{background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden}
figure img{background:#fff}
figcaption{padding:16px;font-size:.92rem;color:var(--dim)}
h3{color:var(--text);font-size:1.05rem;margin-bottom:6px}
footer{color:var(--dim);border-top:1px solid var(--line);margin-top:56px}
</style>
</head>
<body>
<header>
<h1>Open3DJ</h1>
<p class="lead">Open-source CAD that AI agents and people use to design precise, checked parts and assemblies, on your own computer.</p>
<form class="cmd" action="play/" method="get">
<label for="cmd">Make a shape: type a command and press Enter</label>
<input id="cmd" name="cmd" placeholder="box 40 20 5" autocomplete="off" spellcheck="false" required>
<button class="button" type="submit">Build</button>
</form>
<p class="hint">Also: cylinder 20 30, cone 20 10 15, sphere 12, torus 40 6, tube 20 14 30. Sizes are in mm.</p>
<a class="button" href="play/">Try it in your browser</a>
<a class="button second" href="${repo}">Get it on GitHub</a>
<p class="hint">No install and no account. Change a dimension, watch the model rebuild, download STEP, STL or 3MF. The CAD kernel runs on your computer, and your scripts stay there unless you send a prompt to an online model with your own key. The first visit loads about 22 MB.</p>
<a href="play/"><img class="shot" src="img/viewer.png" alt="The Open3DJ viewer showing the enclosure example. Open the playground."></a>
</header>
<main>
<h2>Run it on your computer</h2>
<p>The installed version adds the command line, project revisions, live reload and the MCP server that AI agents use. You need Node.js 24 and git. Open3DJ is an early version and runs from a clone.</p>
<pre>git clone ${repo}.git
cd Open3DJ
npm ci
npx open3dj view examples/enclosure/enclosure.o3j.js</pre>
<h2>Examples</h2>
<p class="hint" style="margin:0 0 20px">Each one opens in the playground.</p>
<div class="grid">
${cards}
</div>
</main>
<footer>Designed by <a href="https://www.neuraldeep.net">neuralDEEP.net</a>. Neural Deep Network LTD and the Open3DJ contributors. MIT license.</footer>
</body>
</html>
`;
writeFileSync(join(out, "index.html"), html);
process.stdout.write(`site: ${examples.length} examples written to ${out}\n`);
