// Builds the static project page into dist/ (or the folder given as the first argument).
// Plain JavaScript with no dependencies, so it runs on whatever Node the host provides.
// The gallery comes from examples/README.md, so the page cannot drift from the examples.
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

const cards = examples
  .map(
    ({ name, text }) => `<figure><img src="img/${name}.png" alt="Four-view drawing of the ${name} example" loading="lazy">
<figcaption><h3>${escape(name)}</h3><p>${inline(text)}</p></figcaption></figure>`,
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
<a class="button" href="${repo}">Get it on GitHub</a>
<img class="shot" src="img/viewer.png" alt="The Open3DJ viewer showing the enclosure example">
</header>
<main>
<h2>Try it</h2>
<p>You need Node.js 24 and git. Open3DJ is an early version and runs from a clone.</p>
<pre>git clone ${repo}.git
cd Open3DJ
npm ci
npx open3dj view examples/enclosure/enclosure.o3j.js</pre>
<h2>Examples</h2>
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
