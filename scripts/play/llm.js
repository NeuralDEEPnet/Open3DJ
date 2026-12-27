// Prompting in the browser playground: the visitor's own Claude API key, sent from their tab
// straight to api.anthropic.com. The client, stream parser and model list are the ones in
// packages/agent (RFC 0001). There is one tool: build the script and read the report.
import { KEY_PATTERN, createApiClient } from "../../packages/agent/src/client.ts";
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
  return { client, models: (options) => listModels(client, options) };
}

/**
 * The key field. check(value) lists the models of a key and cancel() drops the key. An answer
 * for a key the field has moved past is dropped (false), and signal aborts as soon as the key
 * it belongs to is replaced, cleared or cancelled, so a prompt that runs on that key stops:
 * only the key now in the field is ever used.
 */
export function keyField(open = connect) {
  let latest = 0;
  let current = new AbortController();
  const field = { api: undefined, list: [], signal: current.signal };
  const drop = () => {
    current.abort(new Error("the key in the field changed"));
    current = new AbortController();
    Object.assign(field, { api: undefined, list: [], signal: current.signal });
    return ++latest;
  };
  field.cancel = () => void drop();
  field.check = async (value) => {
    const mine = drop();
    if (!value) return false;
    try {
      if (/[\s\0]/.test(value) || value.length > 512) throw new Error("That does not look like a Claude API key. Paste the key alone, without spaces.");
      const api = open(value);
      // cancel() or the next check aborts this request too.
      const list = await api.models({ signal: field.signal });
      if (mine !== latest) return false;
      Object.assign(field, { api, list });
      return true;
    } catch (e) {
      if (mine !== latest) return false;
      throw e;
    }
  };
  return field;
}

/** The model picked first: a mid-priced Sonnet when the key lists one, else the newest listed. */
export const pickModel = (list) => list.find((m) => /sonnet/i.test(m.id)) ?? list[0];

/** What the visitor reads for an error: a refused key gets the playground's words, not the CLI's. */
export function explain(error, client) {
  if (error?.status === 401) return "That key was refused (HTTP 401). Check that you pasted the whole key and that it is still active.";
  const text = String(error?.message ?? error);
  return client ? client.redact(text) : text.replace(KEY_PATTERN, "[redacted key]");
}

/**
 * One prompt; returns {reason, message?}. The rules are Engine A's (packages/agent/src/api-engine.ts):
 * every tool_use gets a tool_result, also when it does not run, so the next request is always
 * valid; a refused prompt leaves the history as it was; a prompt that got no reply is left out,
 * and once a round has a reply the model's work stays. The last round's builds still run, so
 * the page shows the model's latest script.
 */
export async function designTurn({ client, model, docs, history, request, script, build, say, signal }) {
  const messages = [...history, { role: "user", content: `${request}\n\nThe script in the editor now:\n${script}` }];
  const system = [{ type: "text", text: `${PREAMBLE}\n\n${docs}`, cache_control: { type: "ephemeral" } }];
  const keep = (end) => (history.splice(0, history.length, ...messages), end);
  const close = (uses, text) => {
    if (uses.length > 0) messages.push({ role: "user", content: uses.map((u) => ({ type: "tool_result", tool_use_id: u.id, content: text, is_error: true })) });
  };
  let askedShorter = false;
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    let final;
    try {
      // The top-level cache_control is Engine A's automatic breakpoint for the growing conversation.
      const body = JSON.stringify({ model: model.id, max_tokens: Math.min(model.max_tokens ?? MAX_TOKENS, MAX_TOKENS), system, tools: [TOOL], messages, cache_control: { type: "ephemeral" }, stream: true });
      const reply = await client.stream("/v1/messages", body, { signal });
      const acc = new MessageAccumulator();
      for await (const event of readSse(reply.body)) {
        for (const u of acc.apply(JSON.parse(event.data))) if (u.type === "text") say(u.delta);
      }
      final = acc.finish();
    } catch (e) {
      if (round > 1) keep();
      throw e;
    }
    if (final.stop_reason === "refusal") return { reason: "refusal", message: "Claude declined this request. It was left out of the conversation: rephrase it to go on." };
    // An empty assistant message would make the next request invalid; it adds nothing.
    if (final.message.content.length > 0) messages.push(final.message);
    const uses = final.message.content.filter((b) => b.type === "tool_use");
    switch (final.stop_reason) {
      case "tool_use":
        if (uses.length === 0) return keep({ reason: "done" });
        messages.push({ role: "user", content: await runBuilds(uses, final.inputs, build, signal) });
        continue;
      case "max_tokens":
        close(uses, "not run: the reply reached its output token limit while writing this call, so its input may be cut off. Make the call again with a shorter script.");
        if (uses.length > 0 && !askedShorter && round < MAX_ROUNDS) {
          askedShorter = true;
          continue;
        }
        return keep({ reason: "max_tokens", message: "The reply reached its output token limit." });
      case "model_context_window_exceeded":
        close(uses, "not run: the conversation reached the model's context window while this call was written.");
        return keep({ reason: "context_window", message: "The conversation is full. Press New conversation to go on." });
      case "pause_turn":
        continue;
      case "end_turn":
      case "stop_sequence":
        close(uses, "not run: the reply ended without waiting for tool results.");
        // Without this the visitor would see nothing at all for a reply that was only a build.
        return keep(uses.length > 0 ? { reason: "done", message: "The reply ended before its build could run. Send another prompt to go on." } : { reason: "done" });
      default:
        close(uses, "not run: the reply ended in a way the playground does not know.");
        return keep({ reason: "error", message: "The reply ended in a way the playground does not know." });
    }
  }
  return keep({ reason: "max_rounds", message: `This prompt used its ${MAX_ROUNDS} rounds. Send another prompt to go on.` });
}

/** The builds one reply asked for, one after the other: one tool_result per call, in order. */
async function runBuilds(uses, inputs, build, signal) {
  const results = [];
  for (const use of uses) {
    let content;
    let ok = false;
    if (signal?.aborted) content = "not run: stopped by the person.";
    else if (inputs.get(use.id)?.error || typeof use.input?.script !== "string") content = "not run: build needs one JSON object with the complete script.";
    else {
      const result = await build(use.input.script);
      ok = result.ok === true;
      content = JSON.stringify(ok ? result.model.report : result.error).slice(0, MAX_REPORT_CHARS);
    }
    results.push({ type: "tool_result", tool_use_id: use.id, content, is_error: !ok });
  }
  return results;
}
