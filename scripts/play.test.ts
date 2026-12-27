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
  assert.doesNotMatch(source, /^import\b/m, "llm.js is loaded on first use, so a failure there cannot stop the viewer");
});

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
