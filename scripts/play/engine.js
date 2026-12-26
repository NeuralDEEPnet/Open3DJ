// The Open3DJ engine in a web worker: the same job runner the CLI and the MCP server use,
// on the same kernel and script sandbox. Messages: {id, kind, script, params, format}.
import { createJobRunner } from "@open3dj/compute/job";
import { initKernel } from "@open3dj/kernel";
import { tree } from "@open3dj/mcp/tree";

let runner;
let jobs = 0;

async function handle({ kind, script, params, format, rev, name }) {
  runner ??= createJobRunner(await initKernel({ sink: () => {} }));
  const job = { script, params, rev, detail: "detailed", kind: kind === "render" ? "render" : "export" };
  if (kind === "render") job.render = { view: "multiview", format: "png" };
  else job.export = { formats: [kind === "run" ? "gltf" : format], baseName: name, project: name };
  const { result, recycle } = await runner.run(job, { workerId: 0, jobs: ++jobs });
  if (recycle) runner = undefined;
  if (!result.ok) return { ok: false, error: result.error };
  if (kind === "render") return { ok: true, bytes: result.images.find((i) => i.format === "png").bytes };
  const artifact = result.artifacts.find((a) => a.format === (kind === "run" ? "gltf" : format));
  if (kind !== "run") return { ok: true, bytes: artifact.bytes, file: artifact.name };
  const definitions = {};
  for (const [id, d] of Object.entries(result.assembly.definitions)) definitions[id] = { kind: d.kind, name: d.name, color: d.color };
  const model = { project: name, rev, head: rev, tree: tree(result.assembly), definitions, report: result.report, parts: result.report.parts, fits: result.report.fits };
  return { ok: true, bytes: artifact.bytes, model };
}

// One job at a time: the DSL holds per-run state.
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    try {
      self.postMessage({ id: data.id, ...(await handle(data)) });
    } catch (e) {
      runner = undefined;
      self.postMessage({ id: data.id, ok: false, error: { code: "INTERNAL_ERROR", message: String(e?.message ?? e) } });
    }
  });
};
