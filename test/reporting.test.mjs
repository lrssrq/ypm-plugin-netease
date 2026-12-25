// Reliable scrobble outbox tests: isolated VM, fake network/time, no real account.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const dictionaries = Object.fromEntries(readdirSync(path.join(root, "locales")).map((name) => [
  name.slice(0, -5), JSON.parse(readFileSync(path.join(root, "locales", name))),
]));
const OUTBOX = "reporting.outbox.v1";
const T0 = 1_800_000_000_000;
const SECRET1 = "fixture-scrobble-account-one";
const SECRET2 = "fixture-scrobble-account-two";

async function runtime({ store = new Map(), env: initial = {} } = {}) {
  const env = { now: T0, online: true, requests: [], fetchImpl: null, ...initial };
  let payload;
  const context = vm.createContext({
    URL, URLSearchParams, AbortSignal, console,
    Date: class extends Date { static now() { return env.now; } },
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 1)),
    host: {
      platform: "windows", arch: "amd64", dataDir: "C:/scrobble-fixture", dir: "C:/scrobble-fixture",
      setting: () => "",
      t: (message) => dictionaries["zh-CN"]?.[message] ?? message,
      storage: { get: (key) => store.get(key), set: (key, value) => store.set(key, value), remove: (key) => store.delete(key) },
      crypto: {
        md5: (text) => crypto.createHash("md5").update(text).digest("hex"),
        aesEcbEncrypt: (_, text) => { payload = JSON.parse(text.split("-36cd479b6b5-")[1]); return "fixture"; },
      },
      network: { isOnline: () => env.online },
      ui: { toast() {} }, signInPrompt() {}, openURL() {},
    },
    fetch: async (url, options) => {
      const request = { url, payload, cookie: options?.headers?.Cookie };
      env.requests.push(request);
      if (env.fetchImpl) return env.fetchImpl(request, env);
      return { ok: true, status: 200, headers: { getSetCookie: () => [] }, json: async () => ({ code: 200 }) };
    },
  });
  const modules = new Map();
  function load(file) {
    if (modules.has(file)) return modules.get(file);
    assert.ok(!path.relative(root, file).startsWith(".."));
    const mod = new vm.SourceTextModule(readFileSync(file, "utf8"), { context, identifier: file });
    modules.set(file, mod);
    return mod;
  }
  const main = load(path.join(root, "index.js"));
  await main.link((specifier, ref) => load(path.resolve(path.dirname(ref.identifier), specifier)));
  await main.evaluate();
  return { env, store, plugin: main.namespace, modules };
}

function signed(account = "42", cookie = SECRET1) {
  const store = new Map();
  store.set("cookies", { MUSIC_U: cookie });
  store.set("account", { id: account, name: `Fixture ${account}` });
  return store;
}
const track = (id = "9", duration = 180000) => ({ id, name: "fixture-name-not-for-storage", duration, source: "netease" });
const play = (startedAt, id, seconds = 150000) => ({ track: track(id), played: seconds, startedAt });
const events = (store, account = "42") => store.get(OUTBOX)?.accounts?.[account] || [];
const actionOf = (request) => JSON.parse(request.payload.logs)[0].action;
const logsOf = (request) => JSON.parse(request.payload.logs);

test("先落盘后发送；重复回调只发送一次，不同 startedAt 是新的播放", async () => {
  const store = signed();
  const r = await runtime({ store });
  const args = play("2026-12-21T10:00:00.000Z", "9");
  await Promise.all([r.plugin.playEnded(args), r.plugin.playEnded(args)]);
  assert.equal(r.env.requests.length, 1);
  const entry = logsOf(r.env.requests[0])[0];
  assert.equal(entry.action, "play");
  assert.equal(entry.json.time, 150);
  assert.equal(entry.json.id, 9);
  let list = events(store);
  assert.equal(list.length, 1);
  assert.equal(list[0].state, "completed");
  assert.deepEqual(Object.keys(list[0]).sort(), ["accountId", "attemptedAt", "attempts", "completedAt", "createdAt", "id", "seconds", "sessionEpoch", "songId", "state", "type", "updatedAt"]);
  assert.equal(JSON.stringify(store.get(OUTBOX)).includes("fixture-name-not-for-storage"), false, "只保存最少字段");
  // A duplicate callback hours later still sees the completed event record.
  r.env.now += 60_000;
  await r.plugin.playEnded(args);
  assert.equal(r.env.requests.length, 1);
  // A genuinely new play has a different host-provided start time.
  await r.plugin.playEnded(play("2026-12-21T10:05:00.000Z", "9", 160000));
  assert.equal(r.env.requests.length, 2);
  assert.equal(logsOf(r.env.requests[1])[0].json.time, 160);
});

test("明确离线：不发请求、持久待发、退避到期后才补报", async () => {
  const store = signed();
  const r = await runtime({ store });
  r.env.online = false;
  const args = play("2026-12-21T11:00:00.000Z", "10");
  await r.plugin.playEnded(args);
  assert.equal(r.env.requests.length, 0);
  let list = events(store);
  assert.equal(list.length, 1);
  assert.equal(list[0].state, "queued");
  assert.equal(list[0].attempts, 1);
  assert.equal(list[0].nextAttemptAt, T0 + 5000);

  r.env.now += 4999;
  await r.plugin.playEnded(args);
  assert.equal(r.env.requests.length, 0);
  assert.equal(events(store)[0].attempts, 1, "未到期不重复累计发送尝试");

  r.env.now += 1;
  r.env.online = true;
  await r.plugin.playEnded(args);
  assert.equal(r.env.requests.length, 1);
  assert.equal(actionOf(r.env.requests[0]), "play");
  assert.equal(logsOf(r.env.requests[0])[0].json.time, 150);
  assert.equal(events(store)[0].state, "completed");
});

test("发送后超时、响应丢失或 5xx：标为结果未知且不自动重发，重启后仍不重发", async () => {
  for (const kind of ["timeout", "lost-response", "http-500"]) {
    const store = signed();
    const r = await runtime({ store });
    if (kind === "http-500") {
      r.env.fetchImpl = async () => ({ ok: false, status: 500, headers: { getSetCookie: () => [] }, json: async () => ({}) });
    } else {
      r.env.fetchImpl = async () => { const error = new Error("fixture transport failure"); if (kind === "timeout") error.name = "TimeoutError"; throw error; };
    }
    const args = play("2026-12-21T12:00:00.000Z", "11");
    await r.plugin.playEnded(args);
    assert.equal(r.env.requests.length, 1, kind);
    let entry = events(store)[0];
    assert.equal(entry.state, "unknown", kind);
    assert.equal(entry.reason, kind === "timeout" ? "timeout" : kind === "lost-response" ? "network" : "http-500");
    r.env.fetchImpl = null;
    r.env.now += 60 * 60 * 1000;
    await r.plugin.playEnded(args);
    assert.equal(r.env.requests.length, 1, `${kind}: 同事件不重发`);
    const restarted = await runtime({ store, env: { now: r.env.now + 1 } });
    await restarted.plugin.playEnded(args);
    assert.equal(restarted.env.requests.length, 0, `${kind}: 重启后也不重发`);
    assert.equal(events(store)[0].state, "unknown");
  }
});

test("崩溃恢复与连续重启：sending 一律升级为 unknown，不再发送", async () => {
  const store = signed();
  store.set(OUTBOX, { version: 1, accounts: { 42: [{
    id: "play:42:0:9:crash", type: "play", songId: "9", seconds: 120, state: "sending",
    accountId: "42", sessionEpoch: 0,
    createdAt: T0, attemptedAt: T0, attempts: 1, updatedAt: T0,
  }] } });
  const args = play("crash", "9", 120000);
  for (let restart = 0; restart < 3; restart++) {
    const r = await runtime({ store, env: { now: T0 + restart * 1000 } });
    await r.plugin.playEnded(args);
    assert.equal(r.env.requests.length, 0, `restart ${restart}`);
    const entry = events(store)[0];
    assert.equal(entry.state, "unknown");
    assert.equal(entry.reason, "interrupted");
  }
  assert.equal(events(store)[0].attempts, 1);
});

test("账号隔离：旧账号离线队列不会用新账号 Cookie 补报，切回旧账号后才发送", async () => {
  const store = signed("42", SECRET1);
  const oldArgs = play("2026-12-21T13:00:00.000Z", "21");
  const offline = await runtime({ store });
  offline.env.online = false;
  await offline.plugin.playEnded(oldArgs);
  assert.equal(events(store, "42")[0].state, "queued");

  store.set("cookies", { MUSIC_U: SECRET2 });
  store.set("account", { id: "43", name: "Other" });
  const other = await runtime({ store, env: { now: T0 + 10_000 } });
  await other.plugin.playEnded(play("2026-12-21T13:01:00.000Z", "22", 90000));
  assert.equal(other.env.requests.length, 1);
  assert.match(other.env.requests[0].cookie, new RegExp(SECRET2));
  assert.doesNotMatch(other.env.requests[0].cookie, new RegExp(SECRET1));
  assert.equal(events(store, "42")[0].state, "queued", "不得替旧账号补报");
  assert.equal(events(store, "43")[0].state, "completed");

  store.set("cookies", { MUSIC_U: SECRET1 });
  store.set("account", { id: "42", name: "Fixture 42" });
  const back = await runtime({ store, env: { now: T0 + 20_000 } });
  await back.plugin.playEnded(oldArgs);
  assert.equal(back.env.requests.length, 1);
  assert.match(back.env.requests[0].cookie, new RegExp(SECRET1));
  assert.equal(logsOf(back.env.requests[0])[0].json.id, 21);
  assert.equal(events(store, "42")[0].state, "completed");
  assert.equal(events(store, "43")[0].state, "completed");
});

test("切号竞态：A 的播放结束回调尚未入队时切到 B，不得写入 B 队列或用 B Cookie 发送", async () => {
  const store = signed("42", SECRET1);
  const r = await runtime({ store });
  const callback = r.plugin.playEnded(play("switch-between-await", "70", 120000));
  // playEnded suspended after capturing A's context. Switch the host account
  // before its serialized enqueue task gets to run.
  store.set("cookies", { MUSIC_U: SECRET2 });
  store.set("account", { id: "43", name: "B" });
  await callback;
  assert.equal(r.env.requests.length, 0, "不能用 B 的 Cookie 发出 A 的事件");
  assert.equal(events(store, "43").length, 0, "A 的事件不得落入 B 的队列");
  assert.equal(events(store, "42").length, 0, "捕获到旧会话后应丢弃，而不是按新上下文补入");
});

test("会话版本绑定：旧 epoch 的待发事件在重新登录后的同账号也不发送", async () => {
  const store = signed("42", SECRET1);
  const r = await runtime({ store });
  r.env.online = false;
  const args = play("old-epoch", "71", 120000);
  await r.plugin.playEnded(args);
  const queued = events(store, "42")[0];
  assert.equal(queued.accountId, "42");
  assert.equal(queued.sessionEpoch, 0);
  assert.equal(queued.state, "queued");

  // Logout increments epoch; a new login of the same account is a new session.
  store.set("sessionEpoch", 1);
  store.set("cookies", { MUSIC_U: SECRET2 });
  store.set("account", { id: "43", name: "B" });
  const other = await runtime({ store, env: { now: T0 + 10_000 } });
  await other.plugin.playEnded(play("other-account", "72", 120000));
  assert.equal(other.env.requests.length, 1);
  assert.match(other.env.requests[0].cookie, new RegExp(SECRET2));
  assert.equal(events(store, "42")[0].state, "queued", "B 的会话不处理 A 的事件");

  store.set("sessionEpoch", 2);
  store.set("cookies", { MUSIC_U: SECRET1 });
  store.set("account", { id: "42", name: "A again" });
  const relogin = await runtime({ store, env: { now: T0 + 20_000 } });
  await relogin.plugin.playEnded(args);
  const old = events(store, "42")[0];
  assert.equal(old.state, "unknown");
  assert.equal(old.reason, "session-changed");
  // The explicit callback above creates a fresh event bound to epoch 2; only
  // that new event may send. The old epoch-0 record remains terminal unknown.
  assert.equal(events(store, "42").filter((event) => event.state === "completed").length, 1);
  assert.equal(events(store, "42").filter((event) => event.state === "completed")[0].sessionEpoch, 2);
  assert.equal(events(store, "42").filter((event) => event.state === "completed")[0].id.includes(":2:"), true);
});

test("缺少 startedAt：nowPlaying 之后的重复 playEnded 只统计一次，新一次起播仍可再计", async () => {
  const store = signed();
  const r = await runtime({ store });
  const track = { id: "73", name: "fixture", duration: 180000, source: "netease" };
  await r.plugin.nowPlaying({ track });
  assert.equal(r.env.requests.length, 1);
  assert.equal(actionOf(r.env.requests[0]), "startplay");

  const ended = { track, played: 120000 };
  await r.plugin.playEnded(ended);
  assert.equal(r.env.requests.length, 2);
  assert.equal(actionOf(r.env.requests[1]), "play");
  const playId = events(store).find((event) => event.type === "play").id;
  // Both callbacks lack startedAt. The second is a duplicate of the same play
  // and must reuse the token consumed from nowPlaying rather than "legacy".
  await r.plugin.playEnded(ended);
  await r.plugin.playEnded({ ...ended, played: 121000 });
  assert.equal(r.env.requests.length, 2, "重复结束回调不能再计一次");
  const plays = events(store).filter((event) => event.type === "play");
  assert.equal(plays.length, 1);
  assert.equal(plays[0].id, playId);
  assert.equal(plays[0].state, "completed");

  // A genuinely new play has a new nowPlaying generation and therefore a new
  // event ID, even without any host-provided startedAt.
  await r.plugin.nowPlaying({ track });
  await r.plugin.playEnded(ended);
  assert.equal(r.env.requests.length, 4);
  const later = events(store).filter((event) => event.type === "play");
  assert.equal(later.length, 2);
  assert.notEqual(later[1].id, later[0].id);
});

test("队列容量 200：离线持续入队时淘汰最旧记录，存储有界", async () => {
  const store = signed();
  const r = await runtime({ store });
  r.env.online = false;
  for (let i = 0; i < 205; i++) {
    r.env.now = T0 + i;
    await r.plugin.playEnded(play(`batch-${i}`, String(1000 + i), 120000));
  }
  const list = events(store);
  assert.equal(list.length, 200);
  assert.equal(list.some((entry) => entry.id.endsWith(":batch-0")), false);
  assert.equal(list.some((entry) => entry.id.endsWith(":batch-4")), false);
  assert.equal(list.at(-1).id.endsWith(":batch-204"), true);
  assert.equal(list.every((entry) => entry.state === "queued"), true);
  assert.equal(r.env.requests.length, 0);
});

test("有效期清理：completed、unknown、queued 到期分别清理，未到期及新事件保留", async () => {
  const store = signed();
  const at = T0;
  const hour = 60 * 60 * 1000;
  const event = (id, state, age, extra = {}) => ({ id, type: "play", songId: "31", seconds: 60, state, accountId: "42", sessionEpoch: 0, createdAt: at - age, nextAttemptAt: 0, attempts: 0, ...extra });
  store.set(OUTBOX, { version: 1, accounts: { 42: [
    event("old-completed", "completed", 2 * hour),
    event("fresh-completed", "completed", 30 * 60 * 1000),
    event("old-unknown", "unknown", 25 * hour),
    event("fresh-unknown", "unknown", 23 * hour),
    event("old-queued", "queued", 8 * 24 * hour),
    event("fresh-queued", "queued", 6 * 24 * hour),
  ] } });
  const r = await runtime({ store });
  r.env.online = false;
  await r.plugin.playEnded(play("retention-new", "32", 120000));
  const ids = events(store).map((entry) => entry.id);
  for (const dropped of ["old-completed", "old-unknown", "old-queued"]) assert.equal(ids.includes(dropped), false, dropped);
  for (const kept of ["fresh-completed", "fresh-unknown", "fresh-queued"]) assert.equal(ids.includes(kept), true, kept);
  assert.equal(ids.some((id) => id.endsWith(":retention-new")), true);
  assert.equal(events(store).length, 4);
});

test("起播与结束是独立事件；重复 nowPlaying 不重复起播，结束之后再次起播是新事件", async () => {
  const store = signed();
  const r = await runtime({ store });
  const first = { track: track("44") };
  await r.plugin.nowPlaying(first);
  await r.plugin.nowPlaying(first);
  assert.equal(r.env.requests.length, 1);
  assert.equal(actionOf(r.env.requests[0]), "startplay");
  await r.plugin.playEnded(play("2026-12-21T14:00:00.000Z", "44"));
  assert.equal(r.env.requests.length, 2);
  assert.equal(actionOf(r.env.requests[1]), "play");
  await r.plugin.nowPlaying(first);
  assert.equal(r.env.requests.length, 3);
  assert.equal(actionOf(r.env.requests[2]), "startplay");
  const list = events(store);
  assert.equal(list.length, 3);
  assert.equal(list.every((entry) => entry.state === "completed"), true);
});

test("未登录、锁定或不满足门槛时不入队也不发请求", async () => {
  const guestStore = new Map();
  const guest = await runtime({ store: guestStore });
  await guest.plugin.playEnded(play("guest", "9"));
  await guest.plugin.nowPlaying({ track: track("9") });
  assert.equal(guest.env.requests.length, 0);
  assert.equal(guestStore.has(OUTBOX), false);

  const store = signed();
  const r = await runtime({ store });
  await r.plugin.playEnded({ track: track("55", 200000), played: 50000, startedAt: "below-threshold" });
  assert.equal(r.env.requests.length, 0);
  assert.equal(store.has(OUTBOX), false);
});
