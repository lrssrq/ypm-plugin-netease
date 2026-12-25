// Synthetic playlist-load benchmark. Run one size per process for cleaner heap:
//   node --expose-gc scripts/benchmark-playlists.mjs 10001
// It measures the VM-side plugin build with artificial per-request latency and
// is not a substitute for measuring the QuickJS host on the target machine.
import crypto from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { performance } from "node:perf_hooks";

const root = fileURLToPath(new URL("../", import.meta.url));
const total = Number(process.argv[2] || 10000);
const latencyMs = Number(process.argv[3] || 80);
if (!Number.isInteger(total) || total < 1) throw new Error("total must be a positive integer");
const dictionaries = Object.fromEntries(readdirSync(path.join(root, "locales")).map((name) => [
  name.slice(0, -5), JSON.parse(readFileSync(path.join(root, "locales", name))),
]));
const store = new Map([["cookies", { MUSIC_U: "fixture-benchmark" }], ["account", { id: "42" }]]);
const env = { inFlight: 0, maxInFlight: 0, batches: 0, requests: 0, requestsWithLatency: 0 };
let payload;
const context = vm.createContext({
  URL, URLSearchParams, AbortSignal, console,
  Date, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout,
  host: {
    platform: "windows", arch: "amd64", dataDir: "C:/benchmark-fixture", dir: "C:/benchmark-fixture",
    setting: () => "", t: (message) => dictionaries["zh-CN"]?.[message] ?? message,
    storage: { get: (key) => store.get(key), set: (key, value) => store.set(key, value), remove: (key) => store.delete(key) },
    crypto: {
      md5: (text) => crypto.createHash("md5").update(text).digest("hex"),
      aesEcbEncrypt: (_, text) => { payload = JSON.parse(text.split("-36cd479b6b5-")[1]); return "fixture"; },
    },
    ui: { toast() {} }, signInPrompt() {}, openURL() {},
  },
  fetch: async (url) => {
    const requestPayload = payload;
    env.requests++;
    if (url.endsWith("/eapi/v6/playlist/detail")) {
      return { ok: true, status: 200, headers: { getSetCookie: () => [] }, json: async () => ({ code: 200, playlist: {
        id: total, name: `Benchmark ${total}`, trackCount: total, creator: { userId: 1 },
        trackIds: Array.from({ length: total }, (_, i) => ({ id: 1_000_000 + i, at: 1730000000000 + i })), tracks: [],
      } }) };
    }
    if (url.endsWith("/eapi/v3/song/detail")) {
      env.inFlight++;
      env.maxInFlight = Math.max(env.maxInFlight, env.inFlight);
      env.batches++;
      env.requestsWithLatency++;
      await new Promise((resolve) => setTimeout(resolve, latencyMs));
      const ids = JSON.parse(requestPayload.c).map((x) => Number(x.id));
      env.inFlight--;
      return { ok: true, status: 200, headers: { getSetCookie: () => [] }, json: async () => ({
        code: 200,
        songs: ids.map((id) => ({ id, name: `Song ${id}`, dt: 180000, ar: [{ id: 1, name: "Fixture Artist" }], al: { id: 2, name: "Fixture Album" } })),
        privileges: ids.map((id) => ({ id, st: 0 })),
      }) };
    }
    throw new Error(`unexpected url ${url}`);
  },
});
const modules = new Map();
function load(file) {
  if (modules.has(file)) return modules.get(file);
  const mod = new vm.SourceTextModule(readFileSync(file, "utf8"), { context, identifier: file });
  modules.set(file, mod);
  return mod;
}
const main = load(path.join(root, "index.js"));
await main.link((specifier, ref) => load(path.resolve(path.dirname(ref.identifier), specifier)));
await main.evaluate();
if (global.gc) { global.gc(); global.gc(); }
const baseline = process.memoryUsage().heapUsed;
let peak = baseline;
const sample = () => { peak = Math.max(peak, process.memoryUsage().heapUsed); };
const sampler = setInterval(sample, 2);
const started = performance.now();
let result;
let mode;
if (total > 12000) {
  // Benchmark the raw detail engine for the hypothetical full load; production
  // intentionally returns read-only volumes at this size.
  mode = "raw-details-only (production splits into volumes)";
  const ids = Array.from({ length: total }, (_, i) => String(1_000_000 + i));
  result = await modules.get(path.join(root, "core/details.js")).namespace.details(ids);
} else {
  mode = "plugin.playlist full load";
  result = await main.namespace.playlist({ id: String(total) });
}
const elapsedMs = performance.now() - started;
clearInterval(sampler);
sample();
const held = process.memoryUsage().heapUsed;
console.log(JSON.stringify({ total, mode, latencyMs, elapsedMs: Math.round(elapsedMs), batches: env.batches, maxInFlight: env.maxInFlight, trackCount: result.tracks ? result.tracks.length : result.length, retainedHeapDeltaMiB: Number(((held - baseline) / 1048576).toFixed(2)), peakHeapDeltaMiB: Number(((peak - baseline) / 1048576).toFixed(2)), hostLimitSeconds: 30, hostMemoryMiB: 128 }));
