import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "./lib.ts";

const llm = (await import(pathToFileURL(join(ROOT, "scripts", "play", "llm.js")).href)) as any;

const sse = (events: unknown[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const reply = (block: any, delta: unknown, stop_reason: string) =>
  sse([
    { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]);

test("a prompt builds the model's script and returns the report to the API", async () => {
  const sent: any[] = [];
  const answers = [
    reply({ type: "tool_use", id: "toolu_1", name: "build", input: {} }, { type: "input_json_delta", partial_json: '{"script":"return box(1,1,1);"}' }, "tool_use"),
    reply({ type: "text", text: "" }, { type: "text_delta", text: "Built a cube." }, "end_turn"),
  ];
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
  assert.equal(end, "done");
  assert.deepEqual(built, ["return box(1,1,1);"]);
  assert.equal(said, "Built a cube.");
  assert.equal(sent[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(sent[0].headers["anthropic-dangerous-direct-browser-access"], "true");
  assert.match(sent[1].body.messages.at(-1).content[0].content, /"status":"ok"/);
  assert.equal(history.length, 4);
});

test("a failed request leaves the conversation as it was", async () => {
  const { client } = llm.connect("test-key-not-real", async () => new Response('{"error":{"type":"authentication_error","message":"bad key"}}', { status: 401 }));
  const history: unknown[] = [];
  await assert.rejects(llm.designTurn({ client, model: { id: "m" }, docs: "", history, request: "x", script: "", build: async () => ({}), say: () => {} }));
  assert.equal(history.length, 0);
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const turn = (client: unknown, extra: object) => llm.openaiTurn({ client, model: "m", docs: "DOCS", history: [], request: "a cube", script: "", say: () => {}, ...extra });

test("an OpenAI-compatible model builds through the tool, with the key sent only as a header", async () => {
  const sent: any[] = [];
  const answers = [
    json({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "build", arguments: '{"script":"return box(1,1,1);"}' } }] } }] }),
    json({ choices: [{ message: { role: "assistant", content: "Done." } }] }),
  ];
  const client = llm.connectOpenAI("https://example.test/v1/", "test-key-not-real", async (url: string, init: any) => (sent.push({ url, init }), answers.shift()!));
  const built: string[] = [];
  assert.equal(await turn(client, { build: async (s: string) => (built.push(s), { ok: true, model: { report: {} } }) }), "done");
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
  assert.equal(await turn(client, { build: async (s: string) => (built.push(s), { ok: true, model: { report: {} } }) }), "done");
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
