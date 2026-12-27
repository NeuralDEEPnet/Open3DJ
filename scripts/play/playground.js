// The browser playground. It loads before the viewer and stands in for the `open3dj view`
// server: the viewer's api/ requests are answered by the engine in a web worker, so the
// viewer runs unchanged. Nothing leaves this computer until the visitor prompts Claude with
// their own key; then the request, the script and the conversation go to api.anthropic.com.
// The viewer's module starts as soon as this one first waits, so the stand-ins for its server
// go in before that, and they hold api/ requests until the examples list is here.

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
// ---- prompting with the visitor's own key -----------------------------------------------

const ask_ = el("textarea", { id: "play-ask", ariaLabel: "Describe what to build", placeholder: "A wall hook for a 30 mm rail, two M4 screw holes..." });
const key = el("input", { type: "password", id: "play-key", autocomplete: "off", placeholder: "sk-ant-..." });
const models = el("select", { id: "play-model", disabled: true });
const send = el("button", { type: "button", textContent: "Build it" });
const stop = el("button", { type: "button", textContent: "Stop", disabled: true });
const fresh = el("button", { type: "button", textContent: "New conversation" });
const copy = el("button", { type: "button", textContent: "Copy for another AI" });
const reply = el("p", { id: "play-reply", role: "log" });
const prompting = el(
  "div",
  { id: "play-prompt" },
  el("label", {}, "Describe what to build", ask_),
  // The key and the model come before Build it, in the order a visitor fills them in.
  el("label", {}, "Your Claude API key", key),
  el("label", {}, "Model", models),
  el("div", { className: "row" }, send, stop, fresh, copy),
  // 6 is MAX_ROUNDS in llm.js (scripts/play.test.ts checks that they match).
  el("p", { className: "muted", textContent: "Your request, the script and the conversation go from this tab to api.anthropic.com, billed to your key: one click can make up to 6 requests. The key is not saved and never reaches our servers." }),
  reply,
);

let keys; // llm.js keyField: only the key now in the field is ever used
let checked = ""; // the key the last check was for, or null once it was dropped
let checking = Promise.resolve(); // the last check; it never rejects
let keyFailed = false; // the last check ended with an error, so Build it checks again
let abort;
let running = false; // a prompt is running
const history_ = [];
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

/** The field no longer holds the checked key: stop a prompt that runs on it, forget its models. */
function forgetKey() {
  checked = null;
  keyFailed = false;
  keys?.cancel();
  models.replaceChildren();
  models.disabled = true;
  if (!running) {
    reply.textContent = "";
    stop.disabled = true;
  }
}

function checkKey() {
  forgetKey();
  const value = key.value.trim();
  if (!value) return void (checking = Promise.resolve());
  checked = value;
  // Stop cancels a check that hangs.
  if (!running) {
    reply.textContent = "Checking the key...";
    stop.disabled = false;
  }
  checking = (async () => {
    let m;
    try {
      m = await loadLlm();
      if (checked !== value) return; // the field moved on while prompting loaded
      keys ??= m.keyField();
      if (!(await keys.check(value))) return;
      models.replaceChildren(...keys.list.map((x) => el("option", { value: x.id, textContent: x.display_name })));
      models.value = m.pickModel(keys.list)?.id ?? "";
      models.disabled = false;
      if (!running) reply.textContent = "Key accepted. Pick a model and describe your part.";
    } catch (e) {
      if (checked !== value) return;
      keyFailed = true;
      if (!running) reply.textContent = m ? m.explain(e) : `Prompting did not load: ${e.message}`;
    } finally {
      if (checked === value && !running) stop.disabled = true;
    }
  })();
}
// Editing the key stops a prompt on the old one at once, before the field loses focus.
key.addEventListener("input", () => {
  if (key.value.trim() !== checked) forgetKey();
});
key.addEventListener("change", checkKey);

send.addEventListener("click", async () => {
  if (!ask_.value.trim()) return void (reply.textContent = "Describe the part first.");
  send.disabled = true;
  // A key pasted just now may still be being checked: this click waits for it. A key whose
  // check failed is checked again, and the check says why when it fails once more.
  if (key.value.trim() !== checked || keyFailed) checkKey();
  await checking;
  const api = keys?.api;
  const keySignal = keys?.signal; // aborts when the field stops holding this key
  const model = keys?.list.find((m) => m.id === models.value);
  if (!api || !model) {
    send.disabled = false;
    moveFocus(send, send);
    if (!key.value.trim()) reply.textContent = "Add your Claude API key above, or use Copy for another AI.";
    else if (api) reply.textContent = "Pick a model first.";
    else if (!reply.textContent) reply.textContent = "The key changed while it was checked. Press Build it again.";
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
    const end = await m.designTurn({
      client: api.client,
      model,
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
    reply.textContent = !signal.aborted ? m.explain(e, api.client) : keySignal.aborted ? "Stopped: the key in the field changed." : "Stopped.";
  } finally {
    running = false;
    send.disabled = fresh.disabled = false;
    stop.disabled = true;
    moveFocus(stop, send);
  }
});
stop.addEventListener("click", () => {
  if (running) return void abort.abort();
  // No prompt runs, so Stop cancels the key check that is still waiting for the model list.
  forgetKey();
  reply.textContent = "Key check stopped. Press Build it to check the key again.";
});
fresh.addEventListener("click", () => {
  history_.length = 0;
  reply.textContent = "New conversation: Claude no longer sees the earlier prompts. The script in the editor stays.";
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
document.getElementById("status-link").title = "The CAD engine runs in this tab. Prompts you send with your key go to api.anthropic.com.";
document.getElementById("project-name").textContent = "playground";
open(name);
