// Prompting in the browser playground, with the visitor's own model: a Claude API key, a key
// for any OpenAI-compatible service, or a model on their own computer. Requests go from their
// tab straight to that address. For Claude, the client, stream parser and model list are the
// ones in packages/agent (RFC 0001). There is one tool: build the script and read the report.
import { createApiClient } from "../../packages/agent/src/client.ts";
import { listModels } from "../../packages/agent/src/models.ts";
import { readSse } from "../../packages/agent/src/sse.ts";
import { MessageAccumulator } from "../../packages/agent/src/stream.ts";

// The SSE parser measures event sizes with Buffer, which browsers do not have.
globalThis.Buffer ??= { byteLength: (text) => new TextEncoder().encode(text).length };

export const MAX_ROUNDS = 6;
const MAX_TOKENS = 16_000;
const MAX_REPORT_CHARS = 8_000;

const PREAMBLE = [
  "You design 3D parts in the Open3DJ browser playground. Units are mm and Z is up.",
  "The person describes what they want. Write a complete Open3DJ script and send it with the build tool; the 3D view shows it.",
  "Read the report: fix errors and clashes, then build again. Stop when the design builds cleanly.",
  "Return one shape, or [{ name, shape }] for several parts. Use Param.number with min and max for sizes a person may change: they become sliders.",
  "Finish round edges and chamfers where the part calls for them. Reply in a few short sentences. The DSL reference follows.",
].join(" ");

const TOOL = {
  name: "build",
  description: "Build an Open3DJ script in the person's browser. Returns the geometry report, or the error with a hint.",
  input_schema: { type: "object", properties: { script: { type: "string", description: "The complete script" } }, required: ["script"] },
};

export function connect(apiKey, fetchImpl = (...a) => fetch(...a)) {
  // The API answers a browser only when this header says the page knows it holds a key.
  const client = createApiClient({
    apiKey,
    fetch: (url, init) => fetchImpl(url, { ...init, headers: { ...init.headers, "anthropic-dangerous-direct-browser-access": "true" } }),
  });
  return { client, models: () => listModels(client) };
}

/** One prompt. history grows only when the turn ends well, so a failed turn can be retried. */
export async function designTurn({ client, model, docs, history, request, script, build, say, signal }) {
  const messages = [...history, { role: "user", content: `${request}\n\nThe script in the editor now:\n${script}` }];
  const system = [{ type: "text", text: `${PREAMBLE}\n\n${docs}`, cache_control: { type: "ephemeral" } }];
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const body = JSON.stringify({ model: model.id, max_tokens: Math.min(model.max_tokens ?? MAX_TOKENS, MAX_TOKENS), system, tools: [TOOL], messages, stream: true });
    const reply = await client.stream("/v1/messages", body, { signal });
    const acc = new MessageAccumulator();
    for await (const event of readSse(reply.body)) {
      for (const u of acc.apply(JSON.parse(event.data))) if (u.type === "text") say(u.delta);
    }
    const final = acc.finish();
    messages.push(final.message);
    const uses = final.message.content.filter((b) => b.type === "tool_use");
    if (final.stop_reason !== "tool_use" || uses.length === 0) {
      history.splice(0, history.length, ...messages);
      return final.stop_reason === "end_turn" ? "done" : (final.stop_reason ?? "stopped");
    }
    const results = [];
    for (const use of uses) {
      const input = final.inputs.get(use.id);
      const source = input?.ok === false ? undefined : use.input?.script;
      let result = { ok: false, error: { code: "BAD_INPUT", message: "build needs a complete script" } };
      if (typeof source === "string" && !signal?.aborted) result = await build(source);
      const text = JSON.stringify(result.ok ? result.model.report : result.error).slice(0, MAX_REPORT_CHARS);
      results.push({ type: "tool_result", tool_use_id: use.id, content: text, is_error: !result.ok });
    }
    messages.push({ role: "user", content: results });
  }
  history.splice(0, history.length, ...messages);
  return "max_rounds";
}

// ---- any OpenAI-compatible server: hosted services, Ollama, LM Studio --------------------

export function connectOpenAI(baseUrl, apiKey = "", fetchImpl = (...a) => fetch(...a)) {
  const base = baseUrl.trim().replace(/\/+$/, "");
  const { protocol, hostname } = new URL(base);
  // A key never travels unencrypted, except to the visitor's own computer.
  if (protocol !== "https:" && !(protocol === "http:" && ["localhost", "127.0.0.1"].includes(hostname))) {
    throw new Error("The address must start with https://, or be http://localhost on your own computer.");
  }
  const redact = (text) => (apiKey ? String(text).replaceAll(apiKey, "[key]") : String(text));
  const call = async (path, body, signal) => {
    const headers = { "content-type": "application/json", ...(apiKey && { authorization: `Bearer ${apiKey}` }) };
    const res = await fetchImpl(base + path, { method: body ? "POST" : "GET", headers, body, signal, redirect: "error" });
    if (!res.ok) throw Object.assign(new Error(redact(`${res.status}: ${(await res.text()).slice(0, 300)}`)), { status: res.status });
    return res.json();
  };
  return {
    redact,
    models: async () => ((await call("/models")).data ?? []).map((m) => m.id),
    chat: (body, signal) => call("/chat/completions", JSON.stringify(body), signal),
  };
}

/** Like designTurn, in the OpenAI message format. A model without tools may answer with a code block. */
export async function openaiTurn({ client, model, docs, history, request, script, build, say, signal }) {
  const messages = [...history, { role: "user", content: `${request}\n\nThe script in the editor now:\n${script}` }];
  const system = { role: "system", content: `${PREAMBLE} Without a build tool, reply with the script in one js code block.\n\n${docs}` };
  let tools = [{ type: "function", function: { name: TOOL.name, description: TOOL.description, parameters: TOOL.input_schema } }];
  const keep = (end) => (history.splice(0, history.length, ...messages), end);
  const tell = (r) => JSON.stringify(r.ok ? r.model.report : r.error).slice(0, MAX_REPORT_CHARS);
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    let res;
    try {
      res = await client.chat({ model, messages: [system, ...messages], ...(tools && { tools }), stream: false }, signal);
    } catch (e) {
      if (!tools || e.status !== 400 || !/tool/i.test(e.message)) throw e;
      tools = undefined;
      continue;
    }
    const choice = res.choices?.[0];
    if (!choice?.message) throw new Error("The server sent no reply. Check the address and the model name.");
    messages.push(choice.message);
    if (choice.message.content) say(choice.message.content);
    const calls = choice.message.tool_calls ?? [];
    for (const c of calls) {
      let source;
      try {
        source = JSON.parse(c.function.arguments).script;
      } catch {}
      let result = { ok: false, error: { code: "BAD_INPUT", message: "build needs a complete script" } };
      if (typeof source === "string" && !signal?.aborted) result = await build(source);
      messages.push({ role: "tool", tool_call_id: c.id, content: tell(result) });
    }
    if (calls.length) continue;
    const block = /```(?:js|javascript)?\s*\n([\s\S]*?\breturn\b[\s\S]*?)```/.exec(choice.message.content ?? "")?.[1];
    if (!block || signal?.aborted) return keep(choice.finish_reason === "length" ? "length" : "done");
    const result = await build(block);
    if (result.ok) return keep("done");
    messages.push({ role: "user", content: `The build failed. Send a corrected script. ${tell(result)}` });
  }
  return keep("max_rounds");
}

// ---- connecting without reading a manual -------------------------------------------------

/** The provider a key's prefix names, or "" when it could belong to several. */
export function providerFor(key) {
  if (key.startsWith("sk-ant-")) return "Claude";
  if (key.startsWith("sk-or-")) return "OpenRouter";
  if (key.startsWith("AIza")) return "Google Gemini";
  return "";
}

/** Drop the models in a server's list that cannot write a script. */
export const chatModels = (ids) => ids.filter((id) => !/embed|whisper|tts|transcri|dall-e|moderation|image|audio|realtime/i.test(id));

/** The first address that lists a chat model. */
export async function findLocal(addresses, fetchImpl) {
  for (const address of addresses) {
    try {
      if (chatModels(await connectOpenAI(address, "", fetchImpl).models()).length) return address;
    } catch {
      // nothing is listening there, or it does not allow this page
    }
  }
  return "";
}
