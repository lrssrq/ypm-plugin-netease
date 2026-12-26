// Shared Node VM harness for plugin integration tests. Not matched by test/*.test.mjs.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

export const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
export const T0 = 1_800_000_000_000; // 2027-01-15T08:00:00Z (UTC+8 date is 2027-01-15)
export const json = (value) => JSON.parse(JSON.stringify(value));
export const response = (body, status = 200, setCookies = []) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { getSetCookie: () => setCookies },
  json: async () => body,
});
export const timeoutError = () => Object.assign(new Error("simulated timeout"), { name: "TimeoutError" });

// Exact port of YPM 3.2.0 mygo/internal/plugin/cachepaths.go validCachePath.
export function cachePathError(p) {
  if (typeof p !== "string" || p === "" || p.length > 512 || p.startsWith("/") || p.endsWith("/") ||
    p.includes("//") || p.includes("\\") || p.split("/").some((seg) => seg === "." || seg === "..")) {
    return `invalid cache path ${JSON.stringify(p)}`;
  }
  const [root, ...rest] = p.split("/");
  const tail = rest.join("/");
  const roots = ["home", "browse", "profile", "hotSearches", "library", "album", "artist", "playlist", "lyrics", "similar", "stream"];
  if (!roots.includes(root)) return `unsupported cache root "${root}"`;
  if (["home", "profile", "hotSearches"].includes(root) && tail !== "") return `"${root}" does not have subpaths`;
  if (root === "library" && tail !== "" && !["tracks", "albums", "artists", "playlists"].includes(tail)) return `unsupported library cache path "${p}"`;
  return null;
}
export function validateCachePathsPayload(paths) {
  const errors = [];
  if (paths === undefined || paths === null) return errors;
  const list = Array.isArray(paths) ? paths : [paths];
  if (list.length > 32) errors.push("more than 32 paths");
  for (const p of list) { const err = cachePathError(p); if (err) errors.push(err); }
  return errors;
}

export async function createRuntime({ store = new Map(), now = T0, language = "zh-CN" } = {}) {
  const dict = JSON.parse(readFileSync(path.join(repoRoot, "locales", `${language}.json`), "utf8"));
  const env = {
    now, status: 200, settings: {}, requests: [], invalidated: [], invalidPaths: [],
    toasts: [], openedURLs: [], prompts: [], reply: null, fetchImpl: null, logs: [],
  };
  let payload = null;
  const context = vm.createContext({
    URL, URLSearchParams, AbortController, AbortSignal, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer,
    console: {
      log: (...a) => env.logs.push(a.map(String).join(" ")),
      info: (...a) => env.logs.push(a.map(String).join(" ")),
      warn: (...a) => env.logs.push(a.map(String).join(" ")),
      error: (...a) => env.logs.push(a.map(String).join(" ")),
      debug: (...a) => env.logs.push(a.map(String).join(" ")),
    },
    Date: class extends Date { static now() { return env.now; } },
    setTimeout, clearTimeout, setInterval, clearInterval,
    atob, btoa,
    host: {
      platform: "windows", arch: "amd64", dataDir: "C:/fixture-data", dir: "C:/fixture-plugin", pid: 1234,
      setting: (key) => env.settings[key] ?? "",
      t: (message, values = {}) => Object.entries(values).reduce((s, [k, v]) => s.split(`{${k}}`).join(String(v)), dict[message] ?? message),
      storage: {
        get: (key) => store.get(key),
        set: (key, value) => store.set(key, value),
        remove: (key) => store.delete(key),
      },
      crypto: {
        md5: (text) => crypto.createHash("md5").update(text).digest("hex"),
        aesEcbEncrypt: (_, text) => { payload = JSON.parse(text.split("-36cd479b6b5-")[1]); return "fixture-encrypted"; },
      },
      cache: {
        invalidate: (paths) => {
          env.invalidated.push(paths);
          for (const err of validateCachePathsPayload(paths)) env.invalidPaths.push(err);
        },
      },
      ui: { toast: (text) => env.toasts.push(text), dialog: async () => false },
      signInPrompt: (value) => env.prompts.push(value),
      openURL: (url) => env.openedURLs.push(url),
    },
    fetch: async (url, options = {}) => {
      // Snapshot synchronously: concurrent requests must not overwrite captured payloads.
      const requestPayload = payload ? JSON.parse(JSON.stringify(payload)) : null;
      const request = { url, payload: requestPayload, method: options.method, headers: options.headers, signal: options.signal };
      env.requests.push(request);
      if (env.fetchImpl) {
        const out = await env.fetchImpl(request);
        if (out && typeof out.json === "function") return out;
        if (out && out.__http) {
          const meta = typeof out.__http === "object" ? out.__http : out;
          return response(meta.body ?? (typeof out.__http === "object" ? out.body : undefined), meta.status ?? out.status ?? 200, meta.setCookies || out.setCookies || []);
        }
        return response(out ?? { code: 200 });
      }
      const body = env.reply ? env.reply(requestPayload, url) : { code: 200 };
      if (body && typeof body.then === "function") return (await body);
      if (body?.__throw) throw body.__throw;
      if (body?.__http) {
        const meta = typeof body.__http === "object" ? body.__http : body;
        return response(meta.body !== undefined ? meta.body : body.body, meta.status ?? body.status ?? 200, meta.setCookies || body.setCookies || []);
      }
      return response(body ?? { code: 200 }, env.status);
    },
  });
  const modules = new Map();
  function load(file) {
    if (modules.has(file)) return modules.get(file);
    assert.ok(!path.relative(repoRoot, file).startsWith(".."));
    const mod = new vm.SourceTextModule(readFileSync(file, "utf8"), { context, identifier: file });
    modules.set(file, mod);
    return mod;
  }
  const main = load(path.join(repoRoot, "index.js"));
  await main.link((specifier, ref) => load(path.resolve(path.dirname(ref.identifier), specifier)));
  await main.evaluate();
  const modNs = (rel) => modules.get(path.join(repoRoot, rel))?.namespace;
  return { env, store, plugin: main.namespace, context, modNs };
}

export function login(store, accountId = "42", name = "测试用户", epoch = 0) {
  store.set("cookies", { MUSIC_U: `fixture-token-${accountId}` });
  store.set("account", { id: String(accountId), name });
  if (epoch) store.set("sessionEpoch", epoch);
}

// Count dispatched write endpoints; all plugin HTTP uses POST, so classify by path.
export function writeRequests(requests, writePaths) {
  return requests.filter((r) => writePaths.some((p) => r.url.endsWith(p)));
}
