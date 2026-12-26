// Prompting in the browser playground: the visitor's own Claude API key, sent from their tab
// straight to api.anthropic.com. The client, stream parser and model list are the ones in
// packages/agent (RFC 0001). There is one tool: build the script and read the report.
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
