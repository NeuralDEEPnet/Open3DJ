// The browser playground. It loads before the viewer and stands in for the `open3dj view`
// server: the viewer's api/ requests are answered by the engine in a web worker, so the
// viewer runs unchanged. Nothing leaves this computer until the visitor prompts a model they
// connect; then the request, the script and the conversation go to that model's address.
// The viewer's module starts as soon as this one first waits, so the stand-ins for its server
// go in before that, and they hold api/ requests until the examples list is here.
import { command, linked } from "./cli.js";

const realFetch = window.fetch.bind(window);
let name = "enclosure";
let examplesLoaded;
const loading = new Promise((resolve) => (examplesLoaded = resolve));
// Prompting is loaded on first use, so a failure there cannot stop the viewer.
let llm;
const loadLlm = () => (llm ??= import("./m/scripts/play/llm.js").catch((e) => ((llm = undefined), Promise.reject(e))));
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
  await loading;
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

let examples;
try {
  examples = await (await realFetch("examples.json")).json();
  const wanted = new URLSearchParams(location.search).get("example");
  if (examples.includes(wanted)) name = wanted;
} finally {
  examplesLoaded();
}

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
const models = el("input", { type: "text", id: "play-model", placeholder: "Model (connect first)", spellcheck: false, autocomplete: "off" });
models.setAttribute("list", "play-models");
const modelList = el("datalist", { id: "play-models" });
const note = el("p", { className: "muted" });
const send = el("button", { type: "button", textContent: "Build it" });
const stop = el("button", { type: "button", textContent: "Stop", disabled: true });
const fresh = el("button", { type: "button", textContent: "New conversation" });
const copy = el("button", { type: "button", textContent: "Copy for another AI" });
const reply = el("p", { id: "play-reply", role: "log" });
const prompting = el(
  "div",
  { id: "play-prompt" },
  el("label", {}, "Describe what to build", ask_),
  // The model choice comes before Build it, in the order a visitor fills it in.
  el("label", {}, "AI model", provider),
  addressRow,
  el("label", {}, "API key", key),
  el("div", { className: "row" }, connectButton, localButton),
  el("label", {}, "Model", models),
  modelList,
  el("div", { className: "row" }, send, stop, fresh, copy),
  note,
  reply,
);

let keys; // llm.js keyField: only the model choice now in the form is ever used
let checked = ""; // the choice the last check was for, or null once it was dropped
let checking = Promise.resolve(); // the last check; it never rejects
let keyFailed = false; // the last check ended with an error, so Build it checks again
let checks = 0; // counts checks and forgets: a check whose number is no longer the latest is stale
let abort;
let running = false; // a prompt is running
// Replaced, never emptied in place: a prompt stopped by a new choice keeps writing to its own copy.
let history_ = [];
// The DSL reference, loaded ahead: Copy for another AI can then write the clipboard within
// the click itself, as some browsers require, and every prompt reuses it.
let dslText;
let dslError;
const dsl = realFetch("dsl.md").then((r) => (r.ok ? r.text() : Promise.reject(new Error(`dsl.md answered HTTP ${r.status}`))));
dsl.then(
  (t) => (dslText = t),
  (e) => (dslError = e),
);
/** Move focus to `to` when it sits on `from`, a button about to be disabled, or was lost with it. */
const moveFocus = (from, to) => {
  if (document.activeElement === from || document.activeElement === document.body) to.focus();
};

/** The model choice in the form, as one value: a check is for exactly this. */
const choiceNow = () => JSON.stringify([provider.value, address.value.trim(), key.value.trim()]);
const isClaude = () => provider.value === "0";
/** A check of the choice now in the form is still waiting for its model list. */
const checkPending = () => checked === choiceNow() && !keyFailed && !keys?.api;

/** What keyField opens for a choice: a client and its model list, one shape for both kinds. */
const opener = (m) => (value) => {
  const [index, url, secret] = JSON.parse(value);
  if (secret) m.checkKey(secret);
  if (index === "0") {
    const { client, models: list } = m.connect(secret);
    return { claude: true, client, redact: (text) => client.redact(text), models: list };
  }
  const api = m.connectOpenAI(url, secret);
  // Some servers have no model list: the name can still be typed.
  const list = (o) => api.models(o).then((ids) => m.chatModels(ids).map((id) => ({ id })), (e) => (e.status === 404 ? [] : Promise.reject(e)));
  return { ...api, claude: false, models: list };
};

function explain() {
  const local = address.value.startsWith("http://");
  const where = isClaude() ? "api.anthropic.com" : address.value;
  // 6 is MAX_ROUNDS in llm.js (scripts/play.test.ts checks that they match).
  note.textContent = `Your request, the script and the conversation go from this tab to ${where}${local ? "" : ", billed to your key"}: one click can make up to 6 requests. A key is not saved and never reaches our servers.`;
  if (local) note.textContent += ` Allow this page on the model server (Ollama: set OLLAMA_ORIGINS=${location.origin}. LM Studio: turn on CORS), allow the browser's local network prompt, and give the model a context of at least 32k.`;
}

/** The form no longer holds the checked choice: stop a prompt that runs on it, forget its models. */
function forgetKey() {
  checks++;
  checked = null;
  keyFailed = false;
  keys?.cancel();
  modelList.replaceChildren();
  if (!running) {
    reply.textContent = "";
    stop.disabled = true;
  }
}

// A key belongs to one address: changing either forgets the key, the models and the chat.
function reset() {
  key.value = "";
  models.value = "";
  history_ = [];
  forgetKey();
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

function checkKey() {
  forgetKey();
  const secret = key.value.trim();
  // Claude needs a key; a model on this computer, or some other servers, need none.
  if (isClaude() && !secret) {
    if (!running) reply.textContent = "Add your Claude API key.";
    return void (checking = Promise.resolve());
  }
  const mine = checks;
  let value = choiceNow();
  checked = value;
  // Stop cancels a check that hangs.
  if (!running) {
    reply.textContent = "Connecting...";
    stop.disabled = false;
  }
  checking = (async () => {
    let m;
    try {
      m = await loadLlm();
      if (mine !== checks) return; // the form moved on while prompting loaded
      // A key that names its provider goes only there, whatever the list shows: the old
      // address's models and chat go, as when the visitor picks it.
      const named = PROVIDERS.findIndex(([label]) => label === m.providerFor(secret));
      if (named >= 0 && named !== Number(provider.value)) {
        choose(named);
        models.value = "";
        history_ = [];
        explain();
        value = checked = choiceNow();
      }
      keys ??= m.keyField(opener(m));
      if (!(await keys.check(value))) return;
      modelList.replaceChildren(...keys.list.map((x) => el("option", { value: x.id, label: x.display_name ?? x.id })));
      // A mid-priced Claude model first, else the first listed; a listed name already there stays.
      const first = keys.api.claude ? m.pickModel(keys.list) : keys.list[0];
      if (first && !keys.list.some((x) => x.id === models.value.trim())) models.value = first.id;
      try {
        localStorage.setItem("open3dj-model", JSON.stringify([Number(provider.value), address.value]));
      } catch {}
      if (!running) reply.textContent = keys.list.length ? "Connected. Pick a model and describe your part." : "Connected. Type the model name.";
    } catch (e) {
      if (mine !== checks) return;
      keyFailed = true;
      if (!running) reply.textContent = m ? m.explain(e, undefined, { keyless: !secret }) : `Prompting did not load: ${e.message}`;
    } finally {
      // Only the latest check settles Stop: an older one for the same choice must not.
      if (mine === checks && !running) stop.disabled = true;
    }
  })();
}
// Editing the key or the address stops a prompt on the old choice at once, before the field
// loses focus.
for (const field of [key, address]) {
  field.addEventListener("input", () => {
    if (choiceNow() !== checked) forgetKey();
  });
}
key.addEventListener("change", checkKey);
// Connect checks again only for a new choice, or after a failed check, as Build it does: a second
// check of the same choice would restart the first, and cancel a prompt that runs on it.
connectButton.addEventListener("click", () => {
  if (choiceNow() !== checked || keyFailed) checkKey();
});

localButton.addEventListener("click", async () => {
  const before = choiceNow();
  reply.textContent = "Looking for Ollama and LM Studio on this computer...";
  const local = PROVIDERS.map((p, i) => [i, p[1]]).filter(([, url]) => url.startsWith("http://"));
  let found;
  try {
    found = await (await loadLlm()).findLocal(local.map(([, url]) => url));
  } catch (e) {
    return void (reply.textContent = `Prompting did not load: ${e.message}`);
  }
  if (choiceNow() !== before) return; // the visitor chose something else meanwhile
  const hit = local.find(([, url]) => url === found);
  if (!hit) return void (reply.textContent = `None answered. Start one, and allow this page: set OLLAMA_ORIGINS=${location.origin} for Ollama, or turn on CORS in LM Studio.`);
  choose(hit[0]);
  reset();
  checkKey();
});

send.addEventListener("click", async () => {
  if (!ask_.value.trim()) return void (reply.textContent = "Describe the part first.");
  send.disabled = true;
  // A choice made just now may still be being checked: this click waits for it. A choice whose
  // check failed is checked again, and the check says why when it fails once more.
  if (choiceNow() !== checked || keyFailed) checkKey();
  // A check that began while the last prompt ran may still be waiting: say so, as a new one does
  // (once: the reply is a log region, so the same words again may be read out again).
  else if (checkPending() && reply.textContent !== "Connecting...") reply.textContent = "Connecting...";
  // While this click waits for a check, Stop cancels it. A check that began during a prompt
  // leaves Stop off once that prompt ends, so without this a hung model list locked both buttons.
  const waits = checkPending();
  if (waits) {
    stop.disabled = false;
    moveFocus(send, stop);
  }
  await checking;
  const api = keys?.api;
  const list = keys?.list ?? [];
  const keySignal = keys?.signal; // aborts when the form stops holding this choice
  const modelName = models.value.trim();
  if (!api || !modelName) {
    send.disabled = false;
    // A newer check, started while this click waited, keeps Stop for itself.
    if (!checkPending()) {
      stop.disabled = true;
      moveFocus(waits ? stop : send, send);
    }
    if (isClaude() && !key.value.trim()) reply.textContent = "Add your Claude API key above, or use Copy for another AI.";
    else if (api) reply.textContent = "Type or pick a model name.";
    else if (!reply.textContent) reply.textContent = "The model choice changed while it was checked. Press Build it again.";
    return;
  }
  const m = await loadLlm();
  running = true;
  abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, keySignal]);
  fresh.disabled = true;
  stop.disabled = false;
  moveFocus(send, stop);
  reply.textContent = "";
  try {
    const end = await (api.claude ? m.designTurn : m.openaiTurn)({
      client: api.claude ? api.client : api,
      model: api.claude ? (list.find((x) => x.id === modelName) ?? { id: modelName }) : modelName,
      docs: await dsl,
      history: history_,
      request: ask_.value.trim(),
      script: code.value,
      signal,
      // Appended, so the log region announces only the new words, not the whole reply again.
      say: (text) => reply.append(text),
      build: (source) => {
        code.value = source;
        return runEdited();
      },
    });
    // A declined reply is dropped, as it is from the conversation.
    if (end.reason === "refusal") reply.textContent = end.message;
    else if (end.message) reply.append(reply.textContent ? ` ${end.message}` : end.message);
  } catch (e) {
    reply.textContent = !signal.aborted ? m.explain(e, api, { keyless: !key.value.trim() }) : keySignal.aborted ? "Stopped: the model choice changed." : "Stopped.";
  } finally {
    running = false;
    send.disabled = fresh.disabled = false;
    stop.disabled = true;
    moveFocus(stop, send);
  }
});
stop.addEventListener("click", () => {
  if (running) return void abort.abort();
  // No prompt runs, so Stop cancels the check that is still waiting for the model list.
  forgetKey();
  reply.textContent = "Connecting stopped. Press Connect or Build it to try again.";
});
fresh.addEventListener("click", () => {
  history_ = [];
  reply.textContent = "New conversation: the model no longer sees the earlier prompts. The script in the editor stays.";
});
copy.addEventListener("click", () => {
  if (dslError) return void (reply.textContent = `The DSL reference did not load (${dslError.message}). Reload the page to try again.`);
  if (dslText === undefined) return void (reply.textContent = "The DSL reference has not loaded yet. Try again in a moment.");
  const want = ask_.value.trim() || "(describe your part here)";
  const text = `Write one Open3DJ script for this request: ${want}\nReturn only the script. Units are mm, Z is up.\n\n${dslText}`;
  const written = navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject(new Error("this page has no clipboard access"));
  written.then(
    () => (reply.textContent = "Copied. Paste it into any AI chat, then paste the script it returns into Edit the script."),
    (e) => (reply.textContent = `Copying failed (${String(e?.message || "the browser refused").replace(/\.$/, "")}). Allow clipboard access for this page, then try again.`),
  );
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
    input.addEventListener("change", () => settle({ [label]: Number(input.value) }));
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

// A slider rebuilds once its value settles, so a run of arrow-key presses is one build.
let settling;
function settle(change) {
  Object.assign(params, change);
  clearTimeout(settling);
  settling = setTimeout(() => build(), 300);
}

let building = Promise.resolve();
function build(change = {}) {
  clearTimeout(settling);
  settling = undefined;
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
  // A slider change that is still settling builds first, so the file and its revision match.
  if (settling !== undefined) build();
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
document.getElementById("status-link").title = "The CAD engine runs in this tab. Prompts go only to the model you connect.";
document.getElementById("project-name").textContent = "playground";
// The front page's command box opens the playground with ?cmd=.
const asked = new URLSearchParams(location.search).get("cmd");
const first = linked(asked);
if (asked && !first) answer.textContent = `"${asked.slice(0, 80)}" is not a shape command. Type help, then Enter.`;
if (first) {
  cli.value = first;
  enter();
} else open(name);

