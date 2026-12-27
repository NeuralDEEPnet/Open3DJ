// The browser playground. It loads before the viewer and stands in for the `open3dj view`
// server: the viewer's api/ requests are answered by the engine in a web worker, so the
// viewer runs unchanged and nothing leaves this computer.
import { command } from "./cli.js";
import { connect, designTurn } from "./m/scripts/play/llm.js";

const realFetch = window.fetch.bind(window);
const examples = await (await realFetch("examples.json")).json();
const wanted = new URLSearchParams(location.search).get("example");
let name = examples.includes(wanted) ? wanted : "enclosure";
let script = "";
let params = {};
let model = null; // the last good run: {model, bytes}
let count = 0;
let run = { state: "running" };
let refit = true;

// ---- engine ------------------------------------------------------------------------------

let worker;
let nextId = 0;
const waiting = new Map();

function startWorker() {
  worker = new Worker("m/scripts/play/engine.js", { type: "module" });
  worker.onmessage = ({ data }) => waiting.get(data.id)?.(data);
  worker.onerror = (e) => fail(`The CAD engine did not start: ${e.message ?? "unknown error"}`);
}

function fail(message) {
  for (const done of waiting.values()) done({ ok: false, error: { code: "ENGINE_STOPPED", message } });
  worker.terminate();
  worker = undefined;
}

function ask(message) {
  if (!worker) startWorker();
  return new Promise((resolve) => {
    const id = ++nextId;
    // A boolean that never returns would hang the tab's worker: replace it after two minutes.
    const timer = setTimeout(() => fail("The model took more than two minutes to build."), 120_000);
    waiting.set(id, (data) => {
      clearTimeout(timer);
      waiting.delete(id);
      resolve(data);
    });
    worker.postMessage({ ...message, id });
  });
}

// ---- the viewer's server, in the page ----------------------------------------------------

const events = new EventTarget();
const emit = (type, data) => events.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));

window.EventSource = class {
  addEventListener(type, listener) {
    events.addEventListener(type, listener);
    if (type === "open") setTimeout(() => emit("open", {}));
    // The first build may have finished before the viewer connected.
    if (type === "revision") setTimeout(() => model && emit("revision", { rev: model.model.rev }));
  }
};

const json = (value) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });

window.fetch = async (input, init) => {
  const url = String(input);
  if (!url.startsWith("api/")) return realFetch(input, init);
  if (url === "api/model") {
    if (!model) return json({ project: name, rev: null, head: null, run });
    return json({ ...model.model, run, glb: `api/rev/${model.model.rev}/model.glb`, drawing: "" });
  }
  if (url.endsWith("/model.glb")) {
    if (refit) setTimeout(() => document.querySelector('[data-action="fit"]').click(), 200);
    refit = false;
    return new Response(model.bytes.slice(), { headers: { "Content-Type": "model/gltf-binary" } });
  }
  if (url === "api/selection") return json({ items: [] });
  return new Response("not available in the browser playground", { status: 404 });
};

// ---- panel -------------------------------------------------------------------------------

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

const picker = el("select", { id: "play-example", ariaLabel: "Example" }, ...examples.map((e) => el("option", { value: e, textContent: e, selected: e === name })));
const sliders = el("div", { id: "play-params" });
const code = el("textarea", { id: "play-code", spellcheck: false, ariaLabel: "Open3DJ script" });
const runButton = el("button", { type: "button", id: "play-run", textContent: "Run script (Ctrl+Enter)" });
const status = el("p", { id: "play-status", role: "status" });
const downloads = el("div", { className: "row" });
// ---- the command line: new shapes without an AI -----------------------------------------

const cli = el("input", { type: "text", id: "play-cli", spellcheck: false, autocomplete: "off", placeholder: "box 40 20 5", ariaLabel: "Command line" });
const answer = el("pre", { id: "play-cli-out", role: "status" });
const typed = [];
let at = 0;

async function enter() {
  const line = cli.value.trim();
  if (!line) return;
  typed.push(line);
  at = typed.length;
  const before = code.value;
  const next = command(line, before);
  if (!next.script) return void (answer.textContent = next.message);
  cli.value = "";
  answer.textContent = `> ${line}`;
  code.value = next.script;
  const result = await runEdited();
  // A change the kernel refuses (a fillet too big, say) is taken back, so the next one works.
  if (!result.ok && code.value === next.script) {
    answer.textContent = `> ${line}\n${result.error.message}`;
    cli.value = line;
    code.value = before;
    await runEdited();
  }
}

cli.addEventListener("keydown", (e) => {
  if (e.key === "Enter") return void enter();
  if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
  e.preventDefault();
  at = Math.max(0, Math.min(typed.length, at + (e.key === "ArrowUp" ? -1 : 1)));
  cli.value = typed[at] ?? "";
});

// ---- prompting with the visitor's own key -----------------------------------------------

const ask_ = el("textarea", { id: "play-ask", ariaLabel: "Describe what to build", placeholder: "A wall hook for a 30 mm rail, two M4 screw holes..." });
const key = el("input", { type: "password", id: "play-key", autocomplete: "off", placeholder: "sk-ant-..." });
const models = el("select", { id: "play-model", ariaLabel: "Model", disabled: true });
const send = el("button", { type: "button", textContent: "Build it" });
const stop = el("button", { type: "button", textContent: "Stop", disabled: true });
const copy = el("button", { type: "button", textContent: "Copy for another AI" });
const reply = el("p", { id: "play-reply", role: "log" });
const prompting = el(
  "div",
  { id: "play-prompt" },
  el("label", {}, "Describe what to build", ask_),
  el("div", { className: "row" }, send, stop, copy),
  el("label", {}, "Your Claude API key", key),
  models,
  el("p", { className: "muted", textContent: "Your request and the script go from this tab to api.anthropic.com, billed to your key. The key is not saved and never reaches our servers." }),
  reply,
);

let api;
let listed = [];
let abort;
const history_ = [];
const docs = async () => (await realFetch("dsl.md")).text();

key.addEventListener("change", async () => {
  api = undefined;
  models.disabled = true;
  if (!key.value.trim()) return;
  try {
    const next = connect(key.value.trim());
    listed = await next.models();
    models.replaceChildren(...listed.map((m) => el("option", { value: m.id, textContent: m.display_name })));
    models.disabled = false;
    api = next;
    reply.textContent = "Key accepted. Pick a model and describe your part.";
  } catch (e) {
    reply.textContent = e.message;
  }
});

send.addEventListener("click", async () => {
  if (!ask_.value.trim()) return void (reply.textContent = "Describe the part first.");
  if (!api) return void (reply.textContent = "Add your Claude API key below, or use Copy for another AI.");
  abort = new AbortController();
  send.disabled = true;
  stop.disabled = false;
  reply.textContent = "";
  try {
    const end = await designTurn({
      client: api.client,
      model: listed.find((m) => m.id === models.value),
      docs: await docs(),
      history: history_,
      request: ask_.value.trim(),
      script: code.value,
      signal: abort.signal,
      say: (text) => (reply.textContent += text),
      build: (source) => {
        code.value = source;
        return runEdited();
      },
    });
    if (end !== "done") reply.textContent += ` (stopped: ${end})`;
  } catch (e) {
    reply.textContent = abort.signal.aborted ? "Stopped." : api.client.redact(e.message);
  } finally {
    send.disabled = false;
    stop.disabled = true;
  }
});
stop.addEventListener("click", () => abort?.abort());
copy.addEventListener("click", async () => {
  const want = ask_.value.trim() || "(describe your part here)";
  await navigator.clipboard.writeText(`Write one Open3DJ script for this request: ${want}\nReturn only the script. Units are mm, Z is up.\n\n${await docs()}`);
  reply.textContent = "Copied. Paste it into any AI chat, then paste the script it returns into Edit the script.";
});

const panel = el(
  "details",
  { id: "play", open: true },
  el("summary", { textContent: "Playground" }),
  el("label", {}, "Command line (type help, then Enter)", cli),
  answer,
  prompting,
  el("label", {}, "Example", picker),
  sliders,
  el("details", { id: "play-editor" }, el("summary", { textContent: "Edit the script" }), code, runButton),
  status,
  el("span", { className: "muted", textContent: "Download" }),
  downloads,
  el("p", { className: "muted" }, "The real kernel, running in your browser. ", el("a", { href: "../", textContent: "Install it" }), " to drive it with AI agents over MCP. ", el("a", { href: "LICENSES.txt", textContent: "Licenses" })),
);

// Param.number("Width", 100, { min: 60, max: 180 }) and Param.choice("Screw", "M4", [...]).
function controls(source) {
  const out = [];
  for (const [, label, value, options] of source.matchAll(/Param\.number\(\s*"([^"]+)",\s*(-?[\d.]+)\s*(?:,\s*\{([^}]*)\})?/g)) {
    const at = (key) => Number(new RegExp(`\\b${key}\\s*:\\s*(-?[\\d.]+)`).exec(options ?? "")?.[1] ?? NaN);
    const min = at("min");
    const max = at("max");
    if (Number.isNaN(min) || Number.isNaN(max)) continue;
    const input = el("input", { type: "range", min, max, step: at("step") || (Number.isInteger(Number(value)) && max - min > 10 ? 1 : 0.1) });
    input.value = params[label] ?? value;
    const shown = el("output", { textContent: input.value });
    input.addEventListener("input", () => (shown.textContent = input.value));
    input.addEventListener("change", () => build({ [label]: Number(input.value) }));
    out.push(el("label", {}, el("span", {}, label, shown), input));
  }
  for (const [, label, value, list] of source.matchAll(/Param\.choice\(\s*"([^"]+)",\s*"([^"]*)",\s*\[([^\]]*)\]/g)) {
    const select = el("select", {}, ...[...list.matchAll(/"([^"]*)"/g)].map(([, o]) => el("option", { value: o, textContent: o })));
    select.value = params[label] ?? value;
    select.addEventListener("change", () => build({ [label]: select.value }));
    out.push(el("label", {}, label, select));
  }
  return out;
}

let building = Promise.resolve();
function build(change = {}) {
  Object.assign(params, change);
  refit = true; // a new size may not fit the old view
  building = building.then(async () => {
    run = { state: "running" };
    emit("run", run);
    status.textContent = count ? "Building..." : "Loading the CAD engine (about 22 MB, first time only) and building...";
    status.className = "";
    const started = performance.now();
    const rev = `r_${String(count + 1).padStart(4, "0")}`;
    const result = await ask({ kind: "run", script, params, rev, name });
    if (result.ok) {
      count++;
      model = result;
      run = { state: "done", rev, at: new Date().toISOString() };
      status.textContent = `Built in ${((performance.now() - started) / 1000).toFixed(1)} s on your machine.`;
      emit("revision", { rev });
    } else {
      const e = result.error;
      run = { state: "error", error: e, at: new Date().toISOString() };
      status.textContent = `${e.code}: ${e.message}${e.hint ? ` ${e.hint}` : ""}`;
      status.className = "bad";
    }
    emit("run", run);
    return result;
  });
  return building;
}

async function download(format) {
  await building;
  if (!model) return;
  status.textContent = `Making the ${format.toUpperCase()} file...`;
  const rev = model.model.rev;
  const result = await ask({ kind: format === "png" ? "render" : "export", format, script, params, rev, name });
  if (!result.ok) return void (status.textContent = `${result.error.code}: ${result.error.message}`);
  const url = URL.createObjectURL(new Blob([result.bytes]));
  el("a", { href: url, download: result.file ?? `${name}-drawing.png` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  status.textContent = "Downloaded.";
}

for (const [format, label] of [["step", "STEP"], ["stl", "STL"], ["3mf", "3MF"], ["gltf", "GLB"], ["png", "Drawing"]]) {
  const button = el("button", { type: "button", textContent: label });
  button.addEventListener("click", () => download(format));
  downloads.append(button);
}

async function open(example) {
  name = example;
  script = await (await realFetch(`examples/${name}.o3j.js`)).text();
  code.value = script;
  params = {};
  refit = true;
  sliders.replaceChildren(...controls(script));
  history.replaceState(null, "", `?example=${name}`);
  build();
}

function runEdited() {
  script = code.value;
  sliders.replaceChildren(...controls(script));
  // Values for parameters the edited script no longer has would only raise warnings.
  params = Object.fromEntries(Object.entries(params).filter(([k]) => script.includes(`"${k}"`)));
  return build();
}

picker.addEventListener("change", () => open(picker.value));
runButton.addEventListener("click", runEdited);
code.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) runEdited();
});
// Keys typed in the panel are not viewer shortcuts.
panel.addEventListener("keydown", (e) => e.stopPropagation());

document.getElementById("tree-panel").prepend(panel);
document.getElementById("status-link").title = "Everything runs in this tab";
document.getElementById("project-name").textContent = "playground";
open(name);
