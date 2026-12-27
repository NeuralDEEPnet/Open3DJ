import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "./lib.ts";

const llm = (await import(pathToFileURL(join(ROOT, "scripts", "play", "llm.js")).href)) as any;

// A property of the module's text: the viewer's module starts as soon as playground.js first
// waits, so its stand-ins must be in place before any await (the headless check is by hand).
test("the playground answers the viewer before it waits for anything", () => {
  const source = readFileSync(join(ROOT, "scripts", "play", "playground.js"), "utf8");
  const firstAwait = source.search(/\bawait\b/);
  for (const standIn of ["window.EventSource =", "window.fetch ="]) assert.ok(source.indexOf(standIn) >= 0 && source.indexOf(standIn) < firstAwait, `${standIn} comes after the first await`);
  assert.doesNotMatch(source, /^import\b.*llm\.js/m, "llm.js is loaded on first use, so a failure there cannot stop the viewer");
});

const sse = (events: unknown[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
type Block = [block: unknown, delta: unknown];
const call = (id: string, json: string): Block => [{ type: "tool_use", id, name: "build", input: {} }, { type: "input_json_delta", partial_json: json }];
const text = (t: string): Block => [{ type: "text", text: "" }, { type: "text_delta", text: t }];
/** One streamed reply with these blocks and stop reason. */
const reply = (blocks: Block[], stop_reason: string) =>
  sse([
    { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
    ...blocks.flatMap(([content_block, delta], index) => [
      { type: "content_block_start", index, content_block },
      { type: "content_block_delta", index, delta },
      { type: "content_block_stop", index },
    ]),
    { type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]);
const ok = async () => ({ ok: true, model: { report: { status: "ok" } } });

/** One prompt against scripted replies: how it ended ({error} when it threw) and every request body. */
async function turn(answers: Response[], history: any[] = [], build: (s: string) => Promise<unknown> = ok, signal?: AbortSignal) {
  const sent: any[] = [];
  const { client } = llm.connect("test-key-not-real", async (_url: URL, init: any) => {
    if (init.signal?.aborted) throw init.signal.reason; // as fetch does: nothing is sent
    sent.push(JSON.parse(init.body));
    return answers.shift()!;
  });
  const end = await llm.designTurn({ client, model: { id: "m" }, docs: "", history, request: "a part", script: "", build, say: () => {}, signal }).catch((error: unknown) => ({ error }));
  return { end, sent };
}

/** The API's rule: every tool_use is answered by a tool_result in the next message. */
const unanswered = (messages: any[]) =>
  messages.flatMap((m, i) => (m.role === "assistant" ? m.content.filter((b: any) => b.type === "tool_use" && !messages[i + 1]?.content?.some?.((r: any) => r.tool_use_id === b.id)) : []));

test("a prompt builds the model's script and returns the report to the API", async () => {
  const sent: any[] = [];
  const answers = [reply([call("toolu_1", '{"script":"return box(1,1,1);"}')], "tool_use"), reply([text("Built a cube.")], "end_turn")];
  const { client } = llm.connect("test-key-not-real", async (url: URL, init: any) => {
    sent.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return answers.shift()!;
  });
  const built: string[] = [];
  let said = "";
  const history: unknown[] = [];
  const end = await llm.designTurn({
    client, model: { id: "m" }, docs: "DOCS", history, request: "a cube", script: "",
    build: async (s: string) => (built.push(s), { ok: true, model: { report: { status: "ok" } } }),
    say: (t: string) => (said += t),
  });
  assert.equal(end.reason, "done");
  assert.deepEqual(built, ["return box(1,1,1);"]);
  assert.equal(said, "Built a cube.");
  assert.equal(sent[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(sent[0].headers["anthropic-dangerous-direct-browser-access"], "true");
  assert.match(sent[1].body.messages.at(-1).content[0].content, /"status":"ok"/);
  assert.equal(history.length, 4);
  // Engine A's automatic breakpoint: the growing conversation is cached, not sent cold each round.
  assert.deepEqual(sent[1].body.cache_control, { type: "ephemeral" });
});

test("the first model picked is a mid-priced one, and the page says what one click can cost", () => {
  const list = [{ id: "claude-opus-x" }, { id: "claude-sonnet-x" }, { id: "claude-haiku-x" }];
  assert.equal(llm.pickModel(list).id, "claude-sonnet-x");
  assert.equal(llm.pickModel([{ id: "only-one" }]).id, "only-one");
  assert.equal(llm.pickModel([]), undefined);
  const page = readFileSync(join(ROOT, "scripts", "play", "playground.js"), "utf8");
  assert.ok(page.includes(`up to ${llm.MAX_ROUNDS} requests`), "the notice names MAX_ROUNDS");
});

test("a failed request leaves the conversation as it was", async () => {
  const { client } = llm.connect("test-key-not-real", async () => new Response('{"error":{"type":"authentication_error","message":"bad key"}}', { status: 401 }));
  const history: unknown[] = [];
  await assert.rejects(llm.designTurn({ client, model: { id: "m" }, docs: "", history, request: "x", script: "", build: async () => ({}), say: () => {} }));
  assert.equal(history.length, 0);
});

test("each call gets its own result, and a failed build goes back as an error", async () => {
  const history: any[] = [];
  const build = async (s: string) => (s === "good" ? ok() : { ok: false, error: { code: "SCRIPT_ERROR", message: "boom" } });
  const { end, sent } = await turn([reply([call("toolu_a", '{"script":"good"}'), call("toolu_b", '{"script":"bad"}')], "tool_use"), reply([text("Fixed.")], "end_turn")], history, build);
  assert.equal(end.reason, "done");
  const results = sent[1].messages.at(-1).content;
  assert.deepEqual(results.map((r: any) => [r.tool_use_id, r.is_error]), [["toolu_a", false], ["toolu_b", true]]);
  assert.match(results[1].content, /SCRIPT_ERROR/);
  assert.deepEqual(unanswered(history), []);
});

test("a reply cut off inside a call is answered as not run, and a shorter call is asked for once", async () => {
  const history: any[] = [];
  const built: string[] = [];
  const cut = (id: string) => reply([text("Here it is."), call(id, '{"script":"return box(')], "max_tokens");
  const { end, sent } = await turn([cut("toolu_cut1"), cut("toolu_cut2")], history, async (s) => (built.push(s), ok()));
  assert.equal(end.reason, "max_tokens");
  assert.equal(sent.length, 2);
  assert.deepEqual(built, []);
  const closed = sent[1].messages.at(-1).content[0];
  assert.deepEqual([closed.tool_use_id, closed.is_error], ["toolu_cut1", true]);
  assert.match(closed.content, /^not run/);
  assert.deepEqual(unanswered(history), [], "the next prompt would get HTTP 400");
});

test("a request that fails after a round keeps that round's work, and the history stays valid", async () => {
  const history: any[] = [];
  const refused = new Response('{"error":{"type":"invalid_request_error","message":"no"}}', { status: 400 });
  const { end, sent } = await turn([reply([call("toolu_r1", '{"script":"one"}')], "tool_use"), refused], history);
  assert.match(String(end.error?.message), /HTTP 400/);
  assert.equal(sent.length, 2);
  assert.deepEqual(history.map((m) => m.role), ["user", "assistant", "user"], "the prompt, the call and its result");
  assert.deepEqual(unanswered(history), []);
});

test("Stop during a build: the calls after it are not run and nothing more is sent", async () => {
  const history: any[] = [];
  const stopping = new AbortController();
  const build = async () => (stopping.abort(new Error("stopped by the person")), ok());
  const answers = [reply([call("toolu_s1", '{"script":"one"}'), call("toolu_s2", '{"script":"two"}')], "tool_use"), reply([text("never")], "end_turn")];
  const { end, sent } = await turn(answers, history, build, stopping.signal);
  assert.match(String(end.error?.message), /stopped by the person/);
  assert.equal(sent.length, 1, "no request after Stop");
  const results = history.at(-1).content;
  assert.deepEqual(results.map((r: any) => [r.tool_use_id, r.is_error]), [["toolu_s1", false], ["toolu_s2", true]]);
  assert.match(results[1].content, /^not run: stopped/);
  assert.deepEqual(unanswered(history), []);
});

test("a prompt that keeps building ends after MAX_ROUNDS, with every build run and answered", async () => {
  const history: any[] = [];
  const built: string[] = [];
  const answers = Array.from({ length: llm.MAX_ROUNDS + 1 }, (_, i) => reply([call(`toolu_m${i}`, `{"script":"s${i}"}`)], "tool_use"));
  const { end, sent } = await turn(answers, history, async (s) => (built.push(s), ok()));
  assert.equal(end.reason, "max_rounds");
  assert.match(end.message, new RegExp(`${llm.MAX_ROUNDS} rounds`));
  assert.equal(sent.length, llm.MAX_ROUNDS);
  assert.equal(built.length, llm.MAX_ROUNDS, "the last round's build runs too");
  assert.deepEqual(unanswered(history), []);
});

test("a key check that the field has moved past is dropped", async () => {
  const answer = new Map<string, (list: unknown[]) => void>();
  const field = llm.keyField((value: string) => ({ client: value, models: () => new Promise((resolve) => answer.set(value, resolve)) }));
  const first = field.check("key-one");
  const second = field.check("key-two");
  answer.get("key-two")!([{ id: "m2" }]);
  answer.get("key-one")!([{ id: "m1" }]);
  assert.deepEqual([await first, await second, field.api.client], [false, true, "key-two"]);
  const late = field.check("key-three");
  assert.equal(await field.check(""), false);
  answer.get("key-three")!([{ id: "m3" }]);
  assert.equal(await late, false);
  assert.equal(field.api, undefined, "a cleared field leaves no key in use");
});

test("a prompt on a key stops once the field holds another key, or none", async () => {
  const field = llm.keyField((value: string) => ({ client: value, models: async () => [{ id: "m" }] }));
  assert.equal(await field.check("key-one"), true);
  const one = field.signal;
  assert.equal(await field.check("key-two"), true);
  assert.ok(one.aborted, "a new key stops a prompt on the old one");
  const two = field.signal;
  field.cancel();
  assert.ok(two.aborted, "a dropped key stops its prompt");
  assert.equal(field.api, undefined);
});

test("a key check that waits for the model list can be cancelled", { timeout: 2000 }, async () => {
  let request: AbortSignal | undefined;
  const hangs = (o?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => ((request = o?.signal), request?.addEventListener("abort", () => reject(request!.reason))));
  const field = llm.keyField((value: string) => ({ client: value, models: hangs }));
  const pending = field.check("key-one");
  field.cancel();
  assert.equal(await pending, false);
  assert.ok(request?.aborted, "the model list request is aborted, not left to hang");
  assert.equal(field.api, undefined);
});

test("a refused key gets the playground's words, not the command line's", async () => {
  const { models } = llm.connect("test-key-not-real", async () => new Response('{"error":{"type":"authentication_error","message":"invalid x-api-key"}}', { status: 401 }));
  const refused = await models().catch((e: unknown) => e);
  assert.match(llm.explain(refused), /^That key was refused/);
  assert.doesNotMatch(llm.explain(refused), /ANTHROPIC_API_KEY|open3dj view/);
});

// A property of the module's text, like the first test: a check that began during a prompt
// leaves Stop off when the prompt ends, so Build it must turn Stop on before it waits.
test("Build it keeps Stop usable while it waits for a model check", () => {
  const page = readFileSync(join(ROOT, "scripts", "play", "playground.js"), "utf8");
  const handler = page.slice(page.indexOf('send.addEventListener("click"'));
  const wait = handler.indexOf("await checking;");
  assert.ok(wait > 0, "Build it waits for the check");
  assert.ok(handler.lastIndexOf("stop.disabled = false;", wait) >= 0, "Stop is turned on before Build it waits for a check");
  assert.match(handler.slice(0, wait), /const waits = checkPending\(\);\s*if \(waits\) \{\s*stop\.disabled = false;/, "Stop is turned on exactly when a check is still waiting");
  const gaveUp = handler.slice(wait, handler.indexOf("return;", wait));
  assert.match(gaveUp, /if \(!checkPending\(\)\) \{\s*stop\.disabled = true;/, "Stop is turned off when Build it does not go ahead, unless a newer check waits");
  assert.doesNotMatch(gaveUp.replace(/if \(!checkPending\(\)\) \{\s*stop\.disabled = true;/, ""), /stop\.disabled = true;/, "nothing else turns Stop off there");
});

test("a key refused while none was entered asks for one, on both the check and the prompt", () => {
  const refused = Object.assign(new Error("401: no key"), { status: 401 });
  assert.match(llm.explain(refused, undefined, { keyless: true }), /^This server asks for an API key/);
  assert.match(llm.explain(refused), /^That key was refused/);
  const page = readFileSync(join(ROOT, "scripts", "play", "playground.js"), "utf8");
  assert.equal((page.match(/explain\(e, [^)]*\{ keyless: /g) ?? []).length, 2, "the check and the prompt both say when no key was entered");
});

test("a reply that ends with only a build says so, and the call is answered", async () => {
  const history: any[] = [];
  const { end } = await turn([reply([call("toolu_e1", '{"script":"one"}')], "end_turn")], history);
  assert.equal(end.reason, "done");
  assert.match(end.message, /before its build could run/);
  assert.deepEqual(unanswered(history), []);
});

test("a refused prompt leaves the conversation as it was", async () => {
  const before = [{ role: "user", content: "a box" }, { role: "assistant", content: [{ type: "text", text: "Done." }] }];
  const history = structuredClone(before);
  const { end } = await turn([reply([text("I can't help with")], "refusal")], history);
  assert.equal(end.reason, "refusal");
  assert.deepEqual(history, before);
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const oaTurn = (client: unknown, extra: object) => llm.openaiTurn({ client, model: "m", docs: "DOCS", history: [], request: "a cube", script: "", say: () => {}, ...extra });

test("an OpenAI-compatible model builds through the tool, with the key sent only as a header", async () => {
  const sent: any[] = [];
  const answers = [
    json({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "build", arguments: '{"script":"return box(1,1,1);"}' } }] } }] }),
    json({ choices: [{ message: { role: "assistant", content: "Done." } }] }),
  ];
  const client = llm.connectOpenAI("https://example.test/v1/", "test-key-not-real", async (url: string, init: any) => (sent.push({ url, init }), answers.shift()!));
  const built: string[] = [];
  assert.equal((await oaTurn(client, { build: async (s: string) => (built.push(s), { ok: true, model: { report: {} } }) })).reason, "done");
  assert.deepEqual(built, ["return box(1,1,1);"]);
  assert.equal(sent[0].url, "https://example.test/v1/chat/completions");
  assert.equal(sent[0].init.headers.authorization, "Bearer test-key-not-real");
  assert.equal(sent[0].init.redirect, "error");
  assert.doesNotMatch(sent[0].init.body, /test-key/);
});

test("a local model without tools needs no key and may answer with a code block", async () => {
  const sent: any[] = [];
  const answers = [json({ error: "model does not support tools" }, 400), json({ choices: [{ message: { role: "assistant", content: "```js\nreturn box(2,2,2);\n```" } }] })];
  const client = llm.connectOpenAI("http://localhost:11434/v1", "", async (_: string, init: any) => (sent.push(init), answers.shift()!));
  const built: string[] = [];
  assert.equal((await oaTurn(client, { build: async (s: string) => (built.push(s), { ok: true, model: { report: {} } }) })).reason, "done");
  assert.deepEqual(built, ["return box(2,2,2);\n"]);
  assert.equal(sent[1].headers.authorization, undefined);
  assert.ok(!("tools" in JSON.parse(sent[1].body)));
});

test("a key is never sent over plain http to another computer, or shown in an error", async () => {
  assert.throws(() => llm.connectOpenAI("http://192.168.1.5:11434/v1", "k"), /https/);
  const client = llm.connectOpenAI("https://example.test/v1", "test-key-not-real", async () => new Response("bad key test-key-not-real", { status: 401 }));
  await assert.rejects(client.models(), (e: Error) => !e.message.includes("test-key-not-real") && /401/.test(e.message));
});

test("a key names its provider only when the prefix is unmistakable, and a local server is found", async () => {
  assert.equal(llm.providerFor("sk-ant-x"), "Claude");
  assert.equal(llm.providerFor("sk-or-x"), "OpenRouter");
  assert.equal(llm.providerFor("AIzax"), "Google Gemini");
  assert.equal(llm.providerFor("sk-x"), "");
  assert.deepEqual(llm.chatModels(["llama3", "nomic-embed-text", "whisper-1"]), ["llama3"]);
  const only1234 = async (url: string) => {
    if (!url.startsWith("http://localhost:1234/")) throw new TypeError("refused");
    return json({ data: [{ id: "qwen" }] });
  };
  assert.equal(await llm.findLocal(["http://localhost:11434/v1", "http://localhost:1234/v1"], only1234), "http://localhost:1234/v1");
});

test("a newer model choice wins over a slower earlier one, whichever provider each names", async () => {
  const answer = new Map<string, (list: unknown[]) => void>();
  // The page's choice: [provider, address, key]. Claude is listed first, OpenRouter third.
  const claude = JSON.stringify(["0", "", "sk-ant-test-not-real"]);
  const router = JSON.stringify(["2", "https://openrouter.ai/api/v1", "sk-or-test-not-real"]);
  const field = llm.keyField((value: string) => ({ at: JSON.parse(value)[0], models: () => new Promise((resolve) => answer.set(value, resolve)) }));
  const first = field.check(claude);
  const firstSignal = field.signal;
  const second = field.check(router);
  assert.ok(firstSignal.aborted, "a prompt on the earlier choice stops at once");
  answer.get(router)!([{ id: "m2" }]);
  answer.get(claude)!([{ id: "m1" }]);
  assert.deepEqual([await first, await second, field.api.at, field.list], [false, true, "2", [{ id: "m2" }]]);
});

test("an OpenAI-compatible model list can be cancelled, and its turn ends the way Claude's does", { timeout: 2000 }, async () => {
  let seen: AbortSignal | undefined;
  const client = llm.connectOpenAI("https://example.test/v1", "test-key-not-real", async (_: string, init: any) => {
    seen = init.signal;
    return new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal.reason)));
  });
  const stopping = new AbortController();
  const listing = client.models({ signal: stopping.signal });
  stopping.abort(new Error("the model choice changed"));
  await assert.rejects(listing, /the model choice changed/);
  assert.ok(seen?.aborted);
  const rounds = Array.from({ length: llm.MAX_ROUNDS }, (_, i) => json({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: `c${i}`, type: "function", function: { name: "build", arguments: '{"script":"return box(1,1,1);"}' } }] } }] }));
  const busy = llm.connectOpenAI("https://example.test/v1", "", async () => rounds.shift()!);
  const end = await oaTurn(busy, { build: async () => ({ ok: true, model: { report: {} } }) });
  assert.equal(end.reason, "max_rounds");
  assert.match(end.message, new RegExp(`${llm.MAX_ROUNDS} rounds`));
});
