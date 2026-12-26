// The few Node functions the engine calls, for a browser worker.
export const performance = globalThis.performance;
export const getHeapStatistics = () => ({ total_heap_size: performance.memory?.usedJSHeapSize ?? 0 });
export const fileURLToPath = (url) => String(url);
export const readFile = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`could not load ${url}: ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
};
export const readFileSync = (url) => {
  // Only the kernel's package.json, for its version string.
  if (String(url).endsWith("package.json")) return '{"version":"5.8.1"}';
  throw new Error("files are not available in the browser");
};
const unavailable = () => {
  throw new Error("files are not available in the browser");
};
export const lstat = unavailable;
export const mkdir = unavailable;
export const open = unavailable;
export const realpath = unavailable;
export const readdirSync = unavailable;
export const constants = {};
export const sep = "/";
export const isAbsolute = (p) => p.startsWith("/");
export const join = (...p) => p.join("/");
export const resolve = join;
export const relative = unavailable;
export const dirname = (p) => p.slice(0, p.lastIndexOf("/"));
