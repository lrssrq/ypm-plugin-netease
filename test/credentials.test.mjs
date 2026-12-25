// Plain local session regression tests. No OS credential store, helper process,
// real account or network is used. Legacy encrypted keys are fixture strings.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";
const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(root, "plugin.json"), "utf8"));
const dictionaries = Object.fromEntries(readdirSync(path.join(root, "locales")).map((name) => [name.slice(0, -5), JSON.parse(readFileSync(path.join(root, "locales", name)))]));
const SECRET = "fixture-MUSIC_U-local-session-secret";
const T0 = 1_800_000_000_000;
function response(body, setCookies = []) { return { ok: true, status: 200, headers: { getSetCookie: () => setCookies }, json: async () => body }; }
function profileReply(_payload, url) {
  if (url.endsWith("/eapi/w/nuser/account/get")) return { code: 200, profile: { userId: 42, nickname: "Fixture", avatarUrl: "" } };
  return { code: 200 };
}
async function runtime({ store = new Map(), env: initial = {} } = {}) {
  const env = { now: T0, requests: [], toasts: [], spawnCalls: 0, reply: profileReply, fetchImpl: null, settings: {}, ...initial };
  let payload;
  const context = vm.createContext({
    URL, URLSearchParams, AbortSignal, console,
    Date: class extends Date { static now() { return env.now; } }, setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 1)),
    host: {
      platform: "windows", arch: "amd64", dataDir: "C:/plain-session-fixture", dir: "C:/plain-session-fixture",
      setting: (key) => env.settings[key] ?? "", t: (message) => dictionaries["zh-CN"]?.[message] ?? message,
      storage: { get: (key) => store.get(key), set: (key, value) => store.set(key, value), remove: (key) => store.delete(key) },
      crypto: { md5: (text) => crypto.createHash("md5").update(text).digest("hex"), aesEcbEncrypt: (_, text) => { payload = JSON.parse(text.split("-36cd479b6b5-")[1]); return "fixture"; } },
      spawn() { env.spawnCalls++; throw new Error("helper process must not be launched in 1.4.9"); },
      ui: { toast: (text) => env.toasts.push(text) }, signInPrompt() {}, openURL() {},
    },
    fetch: async (url, options) => {
      const request = { url, payload, cookie: options?.headers?.Cookie || "" }; env.requests.push(request);
      if (env.fetchImpl) { const custom = await env.fetchImpl(request, options); if (custom) return custom; }
      return response(env.reply(payload, url, request));
    },
  });
  const modules = new Map();
  const load = (file) => { if (!modules.has(file)) modules.set(file, new vm.SourceTextModule(readFileSync(file, "utf8"), { context, identifier: file })); return modules.get(file); };
  const main = load(path.join(root, "index.js"));
  await main.link((specifier, ref) => load(path.resolve(path.dirname(ref.identifier), specifier)));
  await main.evaluate();
  return { env, store, plugin: main.namespace, modules };
}
function signed(account = "42", token = SECRET) { const store = new Map(); store.set("cookies", { MUSIC_U: token, __csrf: "fixture-csrf" }); store.set("account", { id: account, name: `Fixture ${account}` }); return store; }
test("manifest keeps lightweight permissions; helper source/binaries are absent", () => {
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.permissions.process, undefined);
  assert.deepEqual(Array.from(manifest.permissions.network), ["clientlog.music.163.com", "interfacepc.music.163.com", "music.163.com"]);
  assert.equal(manifest.settings.some((item) => item.key === "encryptCredentials"), false);
  for (const removed of ["bin", "helper", "scripts/build-helpers.mjs", "docs/VERIFICATION.md", "docs/INSTALL-ROLLBACK.md"]) {
    assert.equal(existsSync(path.join(root, removed)), false, `${removed} must not remain in the lightweight tree`);
  }
  assert.equal(readFileSync(path.join(root, "index.js"), "utf8").includes("postComment"), false);
  assert.equal(readFileSync(path.join(root, "index.js"), "utf8").includes("likeComment"), false);
  assert.equal(readFileSync(path.join(root, "core/credentials.js"), "utf8").includes("host.spawn"), false);
});

test("普通 Cookie 登录：读取现有明文会话与账号校验，不启动助手、不生成加密封装；退出清 Cookie 并递增 epoch", async () => {
  const store = signed(); const r = await runtime({ store });
  assert.deepEqual({ ...(await r.plugin.account()) }, { id: "42", name: "Fixture", imageUrl: "" });
  assert.equal(store.get("cookies").MUSIC_U, SECRET);
  assert.equal(store.has("credentials.v1"), false);
  assert.equal(store.has("credentialState.v1"), false);
  assert.equal(r.env.spawnCalls, 0);
  // Even if an old host setting says encrypt=true, 1.4.9 ignores it.
  const ignored = await runtime({ store, env: { settings: { encryptCredentials: "true" } } });
  await ignored.plugin.search({ query: "plain", kind: "tracks" });
  assert.equal(ignored.env.spawnCalls, 0);
  assert.equal(store.get("cookies").MUSIC_U, SECRET);
  // Logout is local only and makes old requests stale by epoch.
  r.plugin.signOut();
  assert.equal(store.has("cookies"), false);
  assert.equal(store.get("sessionEpoch"), 1);
  assert.equal(store.has("account"), false);
});

test("并发 Set-Cookie 保护：两个在途响应各改不同字段，最终都保留；只在实际变化时写", async () => {
  const store = signed("42", "base"); const r = await runtime({ store });
  r.env.fetchImpl = async (request) => response({ code: 200, result: { songs: [], songCount: 0 } }, request.payload.s === "one" ? ["A=one; Path=/"] : request.payload.s === "two" ? ["B=two; Path=/"] : []);
  await Promise.all([r.plugin.search({ query: "one", kind: "tracks" }), r.plugin.search({ query: "two", kind: "tracks" })]);
  assert.equal(store.get("cookies").MUSIC_U, "base");
  assert.equal(store.get("cookies").A, "one");
  assert.equal(store.get("cookies").B, "two");
  assert.equal(r.env.spawnCalls, 0);
  // A response with no Set-Cookie leaves the same stored jar untouched.
  const before = store.get("cookies");
  await r.plugin.search({ query: "three", kind: "tracks" });
  assert.equal(store.get("cookies"), before);
});

test("退出后的旧响应不能把 Cookie 写回；宿主直接切号时旧响应也不能覆盖新账号 Cookie", async () => {
  const store = signed("42", "old-account-token"); const r = await runtime({ store });
  let release; let reached; const gate = new Promise((resolve) => { reached = resolve; });
  r.env.fetchImpl = () => new Promise((resolve) => { release = () => resolve(response({ code: 200, result: { songs: [], songCount: 0 } }, ["MUSIC_U=resurrected; Path=/"])); reached(); });
  const pending = r.plugin.search({ query: "late", kind: "tracks" });
  await gate;
  r.plugin.signOut();
  assert.equal(store.has("cookies"), false);
  release();
  await pending;
  assert.equal(store.has("cookies"), false, "old epoch Set-Cookie must not restore logged-out session");
  assert.equal(store.get("sessionEpoch"), 1);

  const switched = signed("42", "token-A"); const other = await runtime({ store: switched });
  let releaseB; let reachedB; const gateB = new Promise((resolve) => { reachedB = resolve; });
  other.env.fetchImpl = () => new Promise((resolve) => { releaseB = () => resolve(response({ code: 200, result: { songs: [], songCount: 0 } }, ["MUSIC_U=token-A-revived; Path=/", "X=old; Path=/"])); reachedB(); });
  const oldPending = other.plugin.search({ query: "host-switch", kind: "tracks" });
  await gateB;
  switched.set("cookies", { MUSIC_U: "token-B", __csrf: "csrf-B" });
  switched.set("account", { id: "43", name: "Other" });
  releaseB();
  await oldPending;
  assert.equal(switched.get("cookies").MUSIC_U, "token-B");
  assert.equal(switched.get("cookies").X, undefined);
});

test("账号校验切号：新 epoch 写入并回读新账号 Cookie 后才完成提交，旧请求不能写回", async () => {
  const store = signed("42", "token-42"); store.set("sessionEpoch", 4);
  const r = await runtime({ store });
  r.env.fetchImpl = async (_request) => response({ code: 200, profile: { userId: 43, nickname: "Other", avatarUrl: "" } }, ["MUSIC_U=token-43; Path=/", "__csrf=csrf-43; Path=/"]);
  const account = await r.plugin.account();
  assert.equal(account.id, "43");
  assert.equal(store.get("sessionEpoch"), 5);
  assert.equal(store.get("cookies").MUSIC_U, "token-43");
  assert.equal(store.get("cookies").__csrf, "csrf-43");
  assert.equal(store.get("account").id, "43");
  assert.equal(r.env.spawnCalls, 0);
  // A request issued before the switch cannot persist into the new epoch.
  let release; let started;
  const gate = new Promise((resolve) => { started = resolve; });
  r.env.fetchImpl = () => new Promise((resolve) => { release = () => resolve(response({ code: 200, result: { songs: [], songCount: 0 } }, ["MUSIC_U=stale-43; Path=/"])); started(); });
  const pending = r.plugin.search({ query: "old-epoch", kind: "tracks" });
  await gate;
  r.plugin.signOut();
  release(); await pending;
  assert.equal(store.has("cookies"), false);
  assert.equal(store.get("sessionEpoch"), 6);
});

test("旧版加密凭据不静默删除、不当作已登录；提示一次且不启动已移除的助手", async () => {
  const envelope = { v: 1, alg: "AES-256-GCM", kid: "0123456789abcdef", nonce: "fixture", ciphertext: "fixture-ciphertext" };
  const store = new Map([["credentials.v1", envelope], ["credentialState.v1", { version: 1, mode: "encrypted", fallback: false }]]);
  const r = await runtime({ store });
  assert.equal(await r.plugin.account(), null);
  assert.equal(await r.plugin.account(), null);
  assert.deepEqual(store.get("credentials.v1"), envelope, "unreadable old ciphertext remains byte-for-byte for rollback/recovery");
  assert.equal(store.has("cookies"), false, "must not invent or write plaintext from old ciphertext");
  assert.equal(store.has("credentialState.v1"), true);
  assert.equal(r.env.spawnCalls, 0);
  assert.equal(r.env.toasts.length, 1);
  assert.match(r.env.toasts[0], /旧版加密登录凭据.*1\.4\.3.*重新扫码/);
  // A plaintext login supplied by an older install or host is accepted as-is.
  store.set("cookies", { MUSIC_U: "plain-after-legacy" }); store.set("account", { id: "42", name: "Fixture" });
  assert.equal((await r.plugin.account()).id, "42");
  assert.equal(store.get("cookies").MUSIC_U, "plain-after-legacy");
});

test("评论/点赞写入口已移除；只读评论和歌手读取/关注仍可导出使用", async () => {
  const r = await runtime({ store: signed() });
  assert.equal(r.plugin.postComment, undefined);
  assert.equal(r.plugin.likeComment, undefined);
  assert.equal(typeof r.plugin.comments, "function");
  assert.equal(typeof r.plugin.followedArtists, "function");
  assert.equal(typeof r.plugin.followArtist, "function");
  const src = readFileSync(path.join(root, "services/comments.js"), "utf8");
  assert.equal(/postComment|likeComment|commentWrite|comments\/add|comments\/reply|comment\/.*unlike/.test(src), false);
  assert.equal(/commentWrite/.test(readFileSync(path.join(root, "core/http.js"), "utf8")), false);
});

test("凭据值不进入日志或错误消息：成功、失败与旧密文提醒均只输出通用文本", async () => {
  const store = signed(); const r = await runtime({ store });
  const lines = []; const original = console.log; console.log = (...args) => lines.push(args.join(" "));
  try {
    r.env.fetchImpl = async () => response({ code: -462, message: `server said ${SECRET}` });
    await assert.rejects(r.plugin.search({ query: "x", kind: "tracks" }), (error) => !String(error.message).includes(SECRET));
    assert.equal(r.env.requests.length, 1);
  } finally { console.log = original; }
  assert.equal(lines.join("\n").includes(SECRET), false);
  const errors = await runtime({ store }); errors.env.fetchImpl = async () => { throw new Error(`network ${SECRET}`); };
  await assert.rejects(errors.plugin.search({ query: "x", kind: "tracks" }), (error) => !String(error.message).includes(SECRET));
});

test("旧密文保留：匿名搜索的访客 Cookie 写入不是登录成功，不得清理或伪造已登录", async () => {
  const envelope = { v: 1, alg: "AES-256-GCM", kid: "0123456789abcdef", nonce: "fixture", ciphertext: "fixture-ciphertext" };
  const store = new Map([["credentials.v1", envelope], ["account", { id: "42" }]]);
  const r = await runtime({ store });
  r.env.fetchImpl = async () => response({ code: 200, result: { songs: [], songCount: 0 } }, ["NMTID=guest-only; Path=/"]);
  await r.plugin.search({ query: "guest", kind: "tracks" });
  assert.deepEqual(store.get("credentials.v1"), envelope);
  assert.equal(store.get("cookies").NMTID, "guest-only");
  assert.equal(store.get("cookies").MUSIC_U, undefined);
  assert.equal(await r.plugin.account(), null, "guest cookies are not an authenticated session");
  assert.deepEqual(store.get("credentials.v1"), envelope);
});

test("扫码切号：先写入并回读新明文，验证账号后才清理旧密文；同账号重登也不误报取消", async () => {
  for (const id of [42, 43]) {
    const store = new Map([["credentials.v1", { v: 1, ciphertext: "fixture-old" }], ["account", { id: "42" }]]);
    const r = await runtime({ store });
    r.env.fetchImpl = ({ url }) => {
      if (url.endsWith("/unikey")) return response({ code: 200, unikey: "fixture" });
      if (url.endsWith("/client/login")) return response({ code: 803 }, [`MUSIC_U=token-${id}; Path=/`]);
      if (url.endsWith("/account/get")) return response({ code: 200, profile: { userId: id, nickname: `User ${id}` } });
      throw new Error(`unexpected fixture route ${url}`);
    };
    const result = await r.plugin.signIn();
    assert.equal(result.id, String(id));
    assert.equal(store.get("account").id, String(id));
    assert.equal(store.get("cookies").MUSIC_U, `token-${id}`);
    assert.equal(store.has("credentials.v1"), false);
    assert.equal(store.has("credentialState.v1"), false);
  }
});

test("扫码切号写盘失败：保留旧密文与旧明文会话，不提交新账号", async () => {
  {
    const store = new Map([["credentials.v1", { v: 1, ciphertext: "fixture-old" }], ["account", { id: "42" }]]);
    const r = await runtime({ store });
    r.env.fetchImpl = ({ url }) => {
      if (url.endsWith("/unikey")) return response({ code: 200, unikey: "fixture" });
      if (url.endsWith("/client/login")) return response({ code: 803 }, ["MUSIC_U=token-43; Path=/"]);
      if (url.endsWith("/account/get")) return response({ code: 200, profile: { userId: 43, nickname: "Other" } });
      throw new Error(`unexpected fixture route ${url}`);
    };
    store.set = function set(key, value) { if (key === "cookies") throw new Error("fixture write failure"); return Map.prototype.set.call(this, key, value); };
    await assert.rejects(r.plugin.signIn(), (error) => error.code === "failed");
    assert.equal(store.has("credentials.v1"), true);
    assert.equal(store.has("cookies"), false);
    assert.equal(store.get("account").id, "42");
  }
  {
    const store = signed("42", "old-plain-token");
    const r = await runtime({ store });
    r.env.fetchImpl = ({ url }) => {
      if (url.endsWith("/unikey")) return response({ code: 200, unikey: "fixture" });
      if (url.endsWith("/client/login")) return response({ code: 803 }, ["MUSIC_U=new-43-token; Path=/"]);
      if (url.endsWith("/account/get")) return response({ code: 200, profile: { userId: 43, nickname: "Other" } });
      throw new Error(`unexpected fixture route ${url}`);
    };
    store.set = function set(key, value) { if (key === "cookies") throw new Error("fixture write failure"); return Map.prototype.set.call(this, key, value); };
    await assert.rejects(r.plugin.signIn(), (error) => error.code === "failed");
    assert.equal(store.get("cookies").MUSIC_U, "old-plain-token");
    assert.equal(store.get("account").id, "42");
  }
});

test("普通服务端错误脱敏：原始/URL 编码凭据、其他 Cookie、Authorization 均不回显", async () => {
  const secret = "fixture-cookie-value-987654321";
  const csrf = "fixture-csrf-value-123456";
  const store = new Map([["cookies", { MUSIC_U: secret, __csrf: csrf }], ["account", { id: "42" }]]);
  const r = await runtime({ store });
  const echoed = `bad request MUSIC_U=${secret}&raw=${secret}&enc=${encodeURIComponent(secret)}&csrf=${csrf} Authorization: Bearer bearer-value-abcdef Cookie: MUSIC_U=${secret}; __csrf=${csrf}`;
  r.env.fetchImpl = async () => response({ code: 400, msg: echoed });
  const error = await r.plugin.search({ query: "fixture", kind: "tracks" }).catch((reason) => reason);
  assert.equal(error.code, "failed");
  for (const sensitive of [secret, csrf, encodeURIComponent(secret), "bearer-value-abcdef"]) {
    assert.equal(error.message.includes(sensitive), false, `error leaked ${sensitive.slice(0, 12)}`);
  }
  assert.match(error.message, /redacted/);
  assert.match(error.message, /MUSIC_U=\[redacted\]/);
  // The actual stored session remains usable; only display text was filtered.
  assert.equal(store.get("cookies").MUSIC_U, secret);
});

test("会话原子提交：账号信息写入抛错或静默失败时恢复 Cookie、账号、epoch，保留旧密文与旧缓存", async () => {
  for (const storageKind of ["legacy-encrypted", "plaintext"]) {
    for (const mode of ["throw", "silent"]) {
      const legacy = storageKind === "legacy-encrypted";
      const store = legacy
        ? new Map([["credentials.v1", { v: 1, ciphertext: "fixture-old" }], ["account", { id: "42", name: "Old" }], ["likedIds", ["old-like"]]])
        : signed("42", "old-plain-token");
      if (!legacy) { store.set("account", { id: "42", name: "Old" }); store.set("likedIds", ["old-like"]); }
      const r = await runtime({ store });
      r.env.fetchImpl = ({ url }) => {
        if (url.endsWith("/unikey")) return response({ code: 200, unikey: "fixture" });
        if (url.endsWith("/client/login")) return response({ code: 803 }, ["MUSIC_U=new-account-token; Path=/"]);
        if (url.endsWith("/account/get")) return response({ code: 200, profile: { userId: 43, nickname: "New Account" } });
        throw new Error(`unexpected fixture route ${url}`);
      };
      store.set = function set(key, value) {
        if (key === "account") {
          if (mode === "throw") throw new Error("fixture account write failure");
          return this; // silent no-op: readback still sees the old account
        }
        return Map.prototype.set.call(this, key, value);
      };
      const result = await r.plugin.signIn().catch(() => null);
      assert.equal(result, null, `${storageKind}/${mode}: login must fail`);
      assert.equal(store.get("account")?.id, "42");
      assert.equal(store.get("account")?.name, "Old");
      assert.equal(store.get("sessionEpoch") || 0, 0);
      assert.deepEqual(Array.from(store.get("likedIds")), ["old-like"], "old caches stay until the whole session commits");
      if (legacy) {
        assert.equal(store.get("credentials.v1").ciphertext, "fixture-old");
        assert.equal(store.has("cookies"), false, "new plaintext cookie must be rolled back");
      } else {
        assert.equal(store.get("cookies").MUSIC_U, "old-plain-token");
        assert.equal(store.has("credentials.v1"), false);
      }
    }
  }
});

test("会话原子提交成功：Cookie、账号和回读都通过后才清旧密文与旧账号缓存", async () => {
  const store = new Map([["credentials.v1", { v: 1, ciphertext: "fixture-old" }], ["account", { id: "42", name: "Old" }], ["likedIds", ["old-like"]], ["likedListId", "555"]]);
  const r = await runtime({ store });
  r.env.fetchImpl = ({ url }) => {
    if (url.endsWith("/unikey")) return response({ code: 200, unikey: "fixture" });
    if (url.endsWith("/client/login")) return response({ code: 803 }, ["MUSIC_U=new-account-token; Path=/"]);
    if (url.endsWith("/account/get")) return response({ code: 200, profile: { userId: 43, nickname: "New Account", avatarUrl: "https://example.invalid/a.jpg" } });
    throw new Error(`unexpected fixture route ${url}`);
  };
  const account = await r.plugin.signIn();
  assert.equal(account.id, "43");
  assert.equal(store.get("account").id, "43");
  assert.equal(store.get("account").name, "New Account");
  assert.equal(store.get("cookies").MUSIC_U, "new-account-token");
  assert.equal(store.get("sessionEpoch"), 1);
  assert.equal(store.has("credentials.v1"), false);
  assert.equal(store.has("likedIds"), false);
  assert.equal(store.has("likedListId"), false);
});

async function qrRenewalRuntime(store, id = 43) {
  const r = await runtime({ store });
  const login = ({ url }) => {
    if (url.endsWith("/unikey")) return response({ code: 200, unikey: "fixture" });
    if (url.endsWith("/client/login")) return response({ code: 803 }, ["MUSIC_U=fixture-renewed; Path=/"]);
    if (url.endsWith("/account/get")) return response({ code: 200, profile: { userId: id, nickname: `User ${id}` } });
    throw new Error(`unexpected fixture route ${url}`);
  };
  r.env.fetchImpl = login;
  return { r, login };
}

for (const outcome of ["ok", "expired"]) {
  test(`迟到旧账号校验（${outcome}）不得登出新账号`, { timeout: 3000 }, async () => {
    const store = new Map([["cookies", { MUSIC_U: "fixture-old" }], ["account", { id: "42" }], ["sessionEpoch", 7]]);
    const { r, login } = await qrRenewalRuntime(store, 43);
    let startedResolve, releaseLogin; const started = new Promise((resolve) => { startedResolve = resolve; }); const gate = new Promise((resolve) => { releaseLogin = resolve; });
    let first = true;
    r.env.fetchImpl = async (request) => {
      if (first && request.url.endsWith("/account/get")) {
        first = false; startedResolve(); await gate;
        return response(outcome === "ok" ? { code: 200, profile: { userId: 42, nickname: "Old" } } : { code: 301 });
      }
      return login(request);
    };
    const pending = r.plugin.account().catch(() => null);
    await started;
    assert.equal((await r.plugin.signIn()).id, "43");
    assert.equal(store.get("account").id, "43");
    assert.equal(store.get("cookies").MUSIC_U, "fixture-renewed");
    releaseLogin(); await pending;
    assert.equal(store.get("account").id, "43");
    assert.equal(store.get("cookies").MUSIC_U, "fixture-renewed");
    assert.equal(store.get("sessionEpoch"), 8);
  });
}

test("同账号重新扫码生成新 epoch：迟到旧校验不得覆盖新 Cookie", { timeout: 3000 }, async () => {
  const store = new Map([["cookies", { MUSIC_U: "fixture-old" }], ["account", { id: "42" }], ["sessionEpoch", 7]]);
  const { r, login } = await qrRenewalRuntime(store, 42);
  let startedResolve, releaseLogin; const started = new Promise((resolve) => { startedResolve = resolve; }); const gate = new Promise((resolve) => { releaseLogin = resolve; });
  let first = true;
  r.env.fetchImpl = async (request) => {
    if (first && request.url.endsWith("/account/get") && request.cookie.includes("fixture-old")) {
      first = false; startedResolve(); await gate;
      return response({ code: 200, profile: { userId: 42, nickname: "Old session" } }, ["MUSIC_U=stale-old-token; Path=/"]);
    }
    return login(request);
  };
  const pending = r.plugin.account().catch(() => null);
  await started;
  assert.equal((await r.plugin.signIn()).id, "42");
  assert.equal(store.get("cookies").MUSIC_U, "fixture-renewed");
  assert.equal(store.get("sessionEpoch"), 8);
  releaseLogin(); await pending;
  assert.equal(store.get("cookies").MUSIC_U, "fixture-renewed");
  assert.equal(store.get("sessionEpoch"), 8);
});

test("账号私有红心缓存按账号+epoch 隔离：旧请求迟到不写入，新账号只取新列表", { timeout: 3000 }, async () => {
  const store = new Map([["cookies", { MUSIC_U: "fixture-old" }], ["account", { id: "42" }], ["sessionEpoch", 7]]);
  store.set("likedSessionKey", "41:6");
  store.set("likedIds", ["999"]);
  store.set("likedAt", Date.now());
  const { r, login } = await qrRenewalRuntime(store, 43);
  let startedResolve, releaseLogin; const started = new Promise((resolve) => { startedResolve = resolve; }); const gate = new Promise((resolve) => { releaseLogin = resolve; });
  let first = true, newLikes = 0;
  r.env.fetchImpl = async (request) => {
    if (request.url.endsWith("/song/like/get")) {
      if (first) { first = false; startedResolve(); await gate; return response({ code: 200, ids: [11] }); }
      newLikes++; return response({ code: 200, ids: [22] });
    }
    return login(request);
  };
  const pending = r.plugin.isLiked({ ids: ["11", "22", "999"] }).catch(() => null);
  await started;
  assert.equal((await r.plugin.signIn()).id, "43");
  releaseLogin(); await pending;
  assert.equal(store.has("likedSessionKey"), false, "new QR session cleared the old cache; stale response did not recreate it");
  assert.equal(store.has("likedIds"), false, "stale old response must not enter the new account cache");
  const actual = await r.plugin.isLiked({ ids: ["11", "22", "999"] });
  assert.deepEqual({ ...actual }, { 11: false, 22: true, 999: false });
  assert.equal(newLikes, 1, "new account cache was cleared and fetched exactly once");
  assert.equal(store.get("likedSessionKey"), "43:8");
  assert.deepEqual(Array.from(store.get("likedIds")), ["22"]);
});

for (const mode of ["guest-only", "verify", "expired", "qr-failed", "logout", "normal-expiry"]) {
  test(`same-session late cookie concurrency: ${mode}`, { timeout: 3000 }, async () => {
    const store = new Map([["cookies", { MUSIC_U: "fixture-old" }], ["account", { id: "42" }], ["sessionEpoch", 7]]);
    const r = await runtime({ store });
    let start, release;
    const started = new Promise((resolve) => { start = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    r.env.fetchImpl = async ({ url }) => {
      if (url.endsWith("/account/get") || url.endsWith("/unikey")) {
        start(); await gate;
        if (mode === "qr-failed") return response({ code: 400 });
        if (mode.includes("expir")) return response({ code: 301 });
        return response({ code: 200, profile: { userId: 42, nickname: "A" } });
      }
      if (url.includes("search")) return response({ code: 200, result: { songs: [], songCount: 0 } }, mode === "guest-only" ? ["NMTID=fixture-guest; Path=/"] : ["MUSIC_U=fixture-new; Path=/", "NMTID=fixture-guest; Path=/"]);
      throw new Error(`unexpected fixture route ${url}`);
    };
    const pending = (mode === "qr-failed" ? r.plugin.signIn() : r.plugin.account()).catch((error) => ({ error: error.code }));
    await started;
    if (mode === "logout") await r.plugin.signOut();
    else if (mode !== "normal-expiry") {
      await r.plugin.search({ kind: "tracks", query: "fixture" });
      assert.equal(store.get("cookies")?.NMTID, "fixture-guest");
      assert.equal(store.get("cookies")?.MUSIC_U, mode === "guest-only" ? "fixture-old" : "fixture-new");
    }
    release(); const result = await pending;
    if (mode === "normal-expiry" || mode === "logout") {
      assert.equal(store.get("account"), undefined);
      assert.equal(store.get("cookies")?.MUSIC_U, undefined);
      return;
    }
    if (mode === "qr-failed") assert.equal(result?.error, "failed");
    assert.equal(store.get("cookies")?.MUSIC_U, mode === "guest-only" ? "fixture-old" : "fixture-new");
    assert.equal(store.get("cookies")?.NMTID, "fixture-guest");
    assert.equal(store.get("account")?.id, "42");
  });
}

test("ordinary verification merges only its changed cookie fields and never overwrites a newer conflicting field", { timeout: 3000 }, async () => {
  const store = new Map([["cookies", { MUSIC_U: "fixture-old", __csrf: "old-csrf" }], ["account", { id: "42" }], ["sessionEpoch", 7]]);
  const r = await runtime({ store });
  let startedResolve, releaseLogin; const started = new Promise((resolve) => { startedResolve = resolve; }); const gate = new Promise((resolve) => { releaseLogin = resolve; });
  let first = true;
  r.env.fetchImpl = async ({ url }) => {
    if (url.endsWith("/account/get")) {
      first = false; startedResolve(); await gate;
      // __csrf actually changed in this response; NMTID conflicts with a newer search update and must not win.
      return response({ code: 200, profile: { userId: 42, nickname: "A" } }, ["__csrf=verify-csrf; Path=/", "NMTID=verify-guest; Path=/"]);
    }
    if (url.includes("search")) return response({ code: 200, result: { songs: [], songCount: 0 } }, ["NMTID=search-guest; Path=/"]);
    throw new Error(`unexpected fixture route ${url}`);
  };
  const pending = r.plugin.account();
  await started;
  assert.equal(first, false);
  await r.plugin.search({ kind: "tracks", query: "fixture" });
  releaseLogin();
  assert.equal((await pending).id, "42");
  assert.equal(store.get("cookies").MUSIC_U, "fixture-old");
  assert.equal(store.get("cookies").__csrf, "verify-csrf", "verification's own changed field is applied");
  assert.equal(store.get("cookies").NMTID, "search-guest", "newer search field is preserved");
});
