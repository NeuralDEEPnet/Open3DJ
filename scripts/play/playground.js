// The browser playground. It loads before the viewer and stands in for the `open3dj view`
// server: the viewer's api/ requests are answered by the engine in a web worker, so the
// viewer runs unchanged and nothing leaves this computer.
import { command, linked } from "./cli.js";
import { chatModels, connect, connectOpenAI, designTurn, findLocal, openaiTurn, providerFor } from "./m/scripts/play/llm.js";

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
  name = "shape"; // downloads are not named after the example that was open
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

// ---- prompting with the visitor's own model ----------------------------------------------

const ask_ = el("textarea", { id: "play-ask", ariaLabel: "Describe what to build", placeholder: "A wall hook for a 30 mm rail, two M4 screw holes..." });
// [name, address, key placeholder]. Claude has its own API; the others speak OpenAI's.
const PROVIDERS = [
  ["Claude", "", "sk-ant-..."],
  ["OpenAI", "https://api.openai.com/v1", "sk-..."],
  ["OpenRouter", "https://openrouter.ai/api/v1", "sk-or-..."],
  ["Google Gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "API key"],
  ["Ollama on this computer", "http://localhost:11434/v1", "not needed"],
  ["LM Studio on this computer", "http://localhost:1234/v1", "not needed"],
  ["Other OpenAI-compatible", "https://", "API key, if it needs one"],
];
const provider = el("select", { id: "play-provider" }, ...PROVIDERS.map(([label], i) => el("option", { value: i, textContent: label })));
const address = el("input", { type: "text", id: "play-url", spellcheck: false, autocomplete: "off" });
const addressRow = el("label", { hidden: true }, "Server address", address);
const key = el("input", { type: "password", id: "play-key", autocomplete: "off", placeholder: PROVIDERS[0][2] });
const connectButton = el("button", { type: "button", id: "play-connect", textContent: "Connect" });
const localButton = el("button", { type: "button", id: "play-local", textContent: "Find a local model" });
const models = el("input", { type: "text", id: "play-model", ariaLabel: "Model", placeholder: "Model (connect first)", spellcheck: false, autocomplete: "off" });
models.setAttribute("list", "play-models");
const modelList = el("datalist", { id: "play-models" });
const note = el("p", { className: "muted" });
const send = el("button", { type: "button", textContent: "Build it" });
const stop = el("button", { type: "button", textContent: "Stop", disabled: true });
const copy = el("button", { type: "button", textContent: "Copy for another AI" });
const reply = el("p", { id: "play-reply", role: "log" });
const prompting = el(
  "div",
  { id: "play-prompt" },
  el("label", {}, "Describe what to build", ask_),
  el("div", { className: "row" }, send, stop, copy),
  el("label", {}, "AI model", provider),
  addressRow,
  el("label", {}, "API key", key),
  el("div", { className: "row" }, connectButton, localButton),
  models,
  modelList,
  note,
  reply,
);

let api;
let listed = [];
let abort;
const history_ = [];
const docs = async () => (await realFetch("dsl.md")).text();

function explain() {
  const local = address.value.startsWith("http://");
  const where = provider.value === "0" ? "api.anthropic.com" : address.value;
  note.textContent = `Your request and the script go from this tab to ${where}. A key is not saved and never reaches our servers.`;
  if (local) note.textContent += ` Allow this page on the model server (Ollama: set OLLAMA_ORIGINS=${location.origin}. LM Studio: turn on CORS), allow the browser's local network prompt, and give the model a context of at least 32k.`;
}

// A key belongs to one address: changing either forgets the key, the models and the chat.
function reset() {
  api = undefined;
  key.value = "";
  models.value = "";
  modelList.replaceChildren();
  history_.length = 0;
  reply.textContent = "";
  explain();
}
function choose(index, url = PROVIDERS[index][1]) {
  provider.value = index;
  address.value = url;
  addressRow.hidden = !url;
  key.placeholder = PROVIDERS[index][2];
}
provider.addEventListener("change", () => {
  choose(provider.value);
  reset();
});
address.addEventListener("change", reset);

// The provider and address are remembered in this browser; a key never is.
try {
  const [index, url] = JSON.parse(localStorage.getItem("open3dj-model")) ?? [];
  if (PROVIDERS[index]) choose(index, url);
} catch {}
explain();

localButton.addEventListener("click", async () => {
  reply.textContent = "Looking for Ollama and LM Studio on this computer...";
  const local = PROVIDERS.map((p, i) => [i, p[1]]).filter(([, url]) => url.startsWith("http://"));
  const found = await findLocal(local.map(([, url]) => url));
  const hit = local.find(([, url]) => url === found);
  if (!hit) return void (reply.textContent = `None answered. Start one, and allow this page: set OLLAMA_ORIGINS=${location.origin} for Ollama, or turn on CORS in LM Studio.`);
  choose(hit[0]);
  reset();
  await join();
});

async function join() {
  api = undefined;
  const secret = key.value.trim();
  // A key that names its provider goes only there, whatever the list shows.
  const named = PROVIDERS.findIndex(([label]) => label === providerFor(secret));
  if (named >= 0 && named !== Number(provider.value)) {
    choose(named);
    reset();
    key.value = secret;
  }
  try {
    let next;
    if (provider.value === "0") {
      if (!secret) return void (reply.textContent = "Add your Claude API key.");
      next = connect(secret);
      listed = await next.models();
    } else {
      next = connectOpenAI(address.value, secret);
      // Some servers have no model list: the name can still be typed.
      listed = await next.models().then((ids) => chatModels(ids).map((id) => ({ id })), (e) => {
        if (e.status === 404) return [];
        throw e;
      });
    }
    modelList.replaceChildren(...listed.map((m) => el("option", { value: m.id, label: m.display_name ?? m.id })));
    models.value = listed[0]?.id ?? "";
    api = next;
    try {
      localStorage.setItem("open3dj-model", JSON.stringify([Number(provider.value), address.value]));
    } catch {}
    reply.textContent = listed.length ? "Connected. Pick a model and describe your part." : "Connected. Type the model name.";
  } catch (e) {
    const blocked = e instanceof TypeError ? " The browser could not reach it. Check the address, and that the server allows this page." : "";
    reply.textContent = `${e.message}${blocked}`;
  }
}
key.addEventListener("change", join);
connectButton.addEventListener("click", join);

send.addEventListener("click", async () => {
  if (!ask_.value.trim()) return void (reply.textContent = "Describe the part first.");
  if (!api) return void (reply.textContent = "Connect a model below, or use Copy for another AI.");
  const model = models.value.trim();
  if (!model) return void (reply.textContent = "Type or pick a model name.");
  abort = new AbortController();
  send.disabled = true;
  stop.disabled = false;
  reply.textContent = "";
  try {
    const claude = "client" in api;
    const end = await (claude ? designTurn : openaiTurn)({
      client: claude ? api.client : api,
      model: claude ? (listed.find((m) => m.id === model) ?? { id: model }) : model,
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
    reply.textContent = abort.signal.aborted ? "Stopped." : (api.client ?? api).redact(e.message);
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

// The front page's command box opens the playground with ?cmd=.
const asked = new URLSearchParams(location.search).get("cmd");
const first = linked(asked);
if (asked && !first) answer.textContent = `"${asked.slice(0, 80)}" is not a shape command. Type help, then Enter.`;
if (first) {
  cli.value = first;
  enter();
} else open(name);
