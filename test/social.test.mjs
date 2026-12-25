// Comment and followed-artist tests with mocked responses only. No public
// comment, like, follow, or any other real-account write is performed here.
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
const T0 = 1_800_000_000_000;
async function runtime({ store = new Map(), env: initial = {} } = {}) {
  const env = { now: T0, requests: [], invalidated: [], reply: null, fetchImpl: null, ...initial };
  let payload;
  const context = vm.createContext({
    URL, URLSearchParams, AbortSignal, console,
    Date: class extends Date { static now() { return env.now; } },
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 1)),
    host: {
      platform: "windows", arch: "amd64", dataDir: "C:/social-fixture", dir: "C:/social-fixture",
      setting: () => "", t: (message) => dictionaries["zh-CN"]?.[message] ?? message,
      storage: { get: (key) => store.get(key), set: (key, value) => store.set(key, value), remove: (key) => store.delete(key) },
      crypto: {
        md5: (text) => crypto.createHash("md5").update(text).digest("hex"),
        aesEcbEncrypt: (_, text) => { payload = JSON.parse(text.split("-36cd479b6b5-")[1]); return "fixture"; },
      },
      cache: { invalidate: (paths) => env.invalidated.push(paths) },
      ui: { toast() {} }, signInPrompt() {}, openURL() {},
    },
    fetch: async (url, options) => {
      const request = { url, payload, cookie: options?.headers?.Cookie };
      env.requests.push(request);
      if (env.fetchImpl) {
        const custom = await env.fetchImpl(request);
        if (custom !== undefined) return custom;
      }
      const body = env.reply ? env.reply(payload, url, request) : { code: 200 };
      if (body?.__error) throw body.__error;
      return { ok: true, status: 200, headers: { getSetCookie: () => [] }, json: async () => body };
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
  return { env, store, plugin: main.namespace };
}
function signed(account = "42", cookie = "fixture-comment-session") {
  const store = new Map();
  store.set("cookies", { MUSIC_U: cookie });
  store.set("account", { id: account, name: `Fixture ${account}` });
  return store;
}
function response(body) { return { ok: true, status: 200, headers: { getSetCookie: () => [] }, json: async () => body }; }
function timeoutError() { const error = new Error("fixture timeout after dispatch"); error.name = "TimeoutError"; return error; }
function deferred() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }
const rawComment = (overrides = {}) => ({
  commentId: 9001, content: "hello", time: T0, likedCount: 0, liked: false,
  user: { userId: 42, nickname: "Fixture", avatarUrl: "http://p1.music.126.net/a.jpg" }, beReplied: [], ...overrides,
});
const requestsTo = (env, suffix) => env.requests.filter((request) => request.url.endsWith(suffix));

test("评论只读：热门/最新评论映射与分页，写入口不再导出", async () => {
  assert.equal("postComment" in (await runtime()).plugin, false);
  assert.equal("likeComment" in (await runtime()).plugin, false);
  const r = await runtime({ store: signed() });
  r.env.reply = (payload, url) => {
    assert.equal(url.endsWith("/eapi/v1/resource/comments/R_SO_4_42"), true);
    assert.equal(payload.rid, "42");
    if (payload.limit === 200) return { code: 200, comments: [], hotComments: [] };
    return { code: 200, comments: [rawComment()], hotComments: [rawComment({ commentId: 9002, content: "hot" })], total: 31, more: true };
  };
  const latest = await r.plugin.comments({ id: "42", sort: "new", offset: 0 });
  assert.equal(latest.comments.length, 1);
  assert.equal(latest.comments[0].text, "hello");
  assert.equal(latest.total, 31);
  assert.equal(latest.more, true);
  const hot = await r.plugin.comments({ id: "42", sort: "hot" });
  assert.equal(hot.comments[0].text, "hot");
  assert.equal(hot.more, false);
  assert.equal(r.env.requests.length, 2);
});

function artistReplyFactory(environment) {
  return (payload, url) => {
    if (url.endsWith("/eapi/v1/artist/100")) return { code: 200, artist: { id: 100, name: "Fixture Artist", picUrl: "http://p1.music.126.net/a.jpg" }, hotSongs: [{ id: 5, name: "Hot", dt: 1000, ar: [], al: {} }] };
    if (url.endsWith("/eapi/artist/albums/100")) return { code: 200, hotAlbums: [{ id: 8, name: "Album", picUrl: "http://p1.music.126.net/b.jpg", artists: [], size: 2 }] };
    if (url.endsWith("/eapi/artist/detail/dynamic")) return { code: 200, followed: environment.followed.has(String(payload.id)) };
    if (url.endsWith("/eapi/artist/sublist")) {
      const all = environment.followedList ? [...environment.followedList] : [...environment.followed];
      const rows = all.slice(payload.offset, payload.offset + payload.limit).map((artistId) => ({ id: artistId, name: `Artist ${artistId}`, picUrl: "", info: { id: artistId, name: `Artist ${artistId}` } }));
      return { code: 200, data: rows, count: all.length, hasMore: payload.offset + rows.length < all.length };
    }
    if (url.endsWith("/eapi/artist/sub")) { environment.subRequests.push(payload); environment.followed.add(String(payload.artistId)); return { code: 200 }; }
    if (url.endsWith("/eapi/artist/unsub")) { environment.unsubRequests.push(payload); environment.followed.delete(String(payload.artistId)); return { code: 200 }; }
    throw new Error(`unexpected ${url}`);
  };
}

test("已收藏歌手分页：传递 offset/limit，映射 id/name/imageUrl/following，空列表和无效响应处理正确", async () => {
  const env = { followed: new Set(["100", "101", "102"]), followedList: null, subRequests: [], unsubRequests: [] };
  const r = await runtime({ store: signed() });
  r.env.reply = artistReplyFactory(env);
  const first = await r.plugin.followedArtists({ offset: 0, limit: 2 });
  assert.deepEqual(Array.from(first.artists, (artist) => artist.id), ["100", "101"]);
  assert.equal(first.artists.every((artist) => artist.following === true), true);
  assert.equal(first.more, true);
  assert.equal(first.total, 3);
  let call = requestsTo(r.env, "/eapi/artist/sublist").at(-1);
  assert.deepEqual([call.payload.limit, call.payload.offset, call.payload.total], [2, 0, true]);
  const next = await r.plugin.followedArtists({ offset: 2, limit: 2 });
  assert.deepEqual(Array.from(next.artists, (artist) => artist.id), ["102"]);
  assert.equal(next.artists[0].imageUrl, "");
  assert.equal(next.more, false);
  env.followed.clear();
  r.env.followedList = [];
  const empty = await r.plugin.followedArtists({ offset: 0, limit: 25 });
  assert.deepEqual(Array.from(empty.artists), []);
  assert.equal(empty.more, false);
  r.env.followedList = null;
  r.env.reply = () => ({ code: 200, data: {} });
  await assert.rejects(r.plugin.followedArtists({ offset: 0 }), (error) => error.code === "failed");
  const guest = await runtime();
  await assert.rejects(guest.plugin.followedArtists({ offset: 0 }), (error) => error.code === "signIn");
  assert.equal(guest.env.requests.length, 0);
});

test("歌手详情状态与关注/取消关注同步：先防重复点击，再更新列表/详情并通知宿主失效缓存", async () => {
  const env = { followed: new Set(), followedList: null, subRequests: [], unsubRequests: [] };
  const r = await runtime({ store: signed() });
  r.env.reply = artistReplyFactory(env);
  const initial = await r.plugin.artist({ id: "100" });
  assert.equal(initial.artist.id, "100");
  assert.equal(initial.artist.following, false);
  assert.equal(initial.artist.imageUrl, "https://p1.music.126.net/a.jpg");
  assert.equal(initial.albums.length, 1);
  assert.equal(initial.tracks[0].name, "Hot");
  assert.deepEqual(Array.from((await r.plugin.followedArtists({ offset: 0 })).artists), []);

  const gate = deferred();
  r.env.fetchImpl = async (request) => {
    if (request.url.endsWith("/eapi/artist/sub")) { await gate.promise; return response(artistReplyFactory(env)(request.payload, request.url)); }
    return undefined;
  };
  const a = r.plugin.followArtist({ id: "100", on: true });
  const b = r.plugin.followArtist({ id: "100", on: true });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(r.plugin.followArtist({ id: "100", on: false }), (error) => error.code === "failed" && /正在处理中/.test(error.message));
  assert.equal(requestsTo(r.env, "/eapi/artist/sub").length, 1);
  gate.resolve();
  await a;
  assert.deepEqual([env.subRequests[0].artistId, env.subRequests[0].artistIds], ["100", "[100]"]);
  assert.equal(env.followed.has("100"), true);
  assert.ok(r.env.invalidated.some((paths) => Array.isArray(paths) && paths.includes("library/artists") && paths.includes("artist/100")));
  const afterFollow = await r.plugin.artist({ id: "100" });
  assert.equal(afterFollow.artist.following, true);
  const listed = await r.plugin.followedArtists({ offset: 0 });
  assert.deepEqual(Array.from(listed.artists, (artist) => artist.id), ["100"]);
  assert.equal(listed.artists[0].following, true);

  // Simulate a temporarily stale server list: the just-followed artist still
  // appears from the local snapshot, then disappears immediately on unfollow.
  r.env.fetchImpl = null;
  env.followedList = [];
  const optimistic = await r.plugin.followedArtists({ offset: 0 });
  assert.deepEqual(Array.from(optimistic.artists, (artist) => artist.id), ["100"]);
  await r.plugin.followArtist({ id: "100", on: false });
  assert.deepEqual([env.unsubRequests[0].artistId, env.unsubRequests[0].artistIds], ["100", "[100]"]);
  assert.equal(env.followed.has("100"), false);
  assert.equal((await r.plugin.artist({ id: "100" })).artist.following, false);
  const afterUnfollow = await r.plugin.followedArtists({ offset: 0 });
  assert.deepEqual(Array.from(afterUnfollow.artists), []);
  assert.equal(afterUnfollow.total, 0);
  // Restore a normal server view for a fresh follow assertion.
  env.followedList = null;
  await r.plugin.followArtist({ id: "100", on: true });
  const refreshed = await r.plugin.followedArtists({ offset: 0 });
  assert.deepEqual(Array.from(refreshed.artists, (artist) => artist.id), ["100"]);
});

test("歌手收藏超时：刷新详情核对，一致视为成功；不一致不自动重复提交；明确失败不改本地状态", async () => {
  const env = { followed: new Set(), followedList: null, subRequests: [], unsubRequests: [] };
  const r = await runtime({ store: signed() });
  const base = artistReplyFactory(env);
  await r.plugin.artist({ id: "100" });
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/artist/sub")) { env.followed.add("100"); return { __error: timeoutError() }; }
    return base(payload, url);
  };
  await r.plugin.followArtist({ id: "100", on: true });
  assert.equal(requestsTo(r.env, "/eapi/artist/sub").length, 1);
  assert.equal(requestsTo(r.env, "/eapi/artist/detail/dynamic").length >= 2, true, "超时后应只读刷新详情");
  assert.equal((await r.plugin.artist({ id: "100" })).artist.following, true);

  for (const failure of ["timeout-not-applied", "explicit-reject"]) {
    const e = { followed: new Set(), followedList: null, subRequests: [], unsubRequests: [] };
    const run = await runtime({ store: signed() });
    const reply = artistReplyFactory(e);
    await run.plugin.artist({ id: "100" });
    run.env.reply = failure === "timeout-not-applied"
      ? (payload, url) => url.endsWith("/eapi/artist/sub") ? { __error: timeoutError() } : reply(payload, url)
      : (payload, url) => url.endsWith("/eapi/artist/sub") ? { code: 403, message: "不能收藏该歌手" } : reply(payload, url);
    await assert.rejects(run.plugin.followArtist({ id: "100", on: true }), (error) => error.code === "failed" && error.retryable === false);
    assert.equal(requestsTo(run.env, "/eapi/artist/sub").length, 1);
    assert.equal(e.followed.has("100"), false);
    assert.equal((await run.plugin.artist({ id: "100" })).artist.following, false);
    assert.deepEqual(Array.from((await run.plugin.followedArtists({ offset: 0 })).artists), []);
  }
});

test("切换账号会丢弃旧的歌手详情/列表/关注写入响应，不污染新账号状态", async () => {
  const env = { followed: new Set(), followedList: null, subRequests: [], unsubRequests: [] };
  const r = await runtime({ store: signed("42") });
  const reply = artistReplyFactory(env);
  const gate = deferred();
  r.env.fetchImpl = async (request) => {
    if (request.url.endsWith("/eapi/artist/sub")) { env.followed.add("100"); await gate.promise; return response({ code: 200 }); }
    return undefined;
  };
  r.env.reply = reply;
  const following = r.plugin.followArtist({ id: "100", on: true });
  await new Promise((resolve) => setImmediate(resolve));
  r.store.set("cookies", { MUSIC_U: "fixture-account-43" });
  r.store.set("account", { id: "43", name: "Other" });
  gate.resolve();
  await assert.rejects(following, (error) => error.code === "signIn");
  r.env.fetchImpl = null;
  env.followed.clear();
  const account43 = await r.plugin.artist({ id: "100" });
  assert.equal(account43.artist.following, false, "账号 42 的收藏结果不能写给 43");
  assert.deepEqual(Array.from((await r.plugin.followedArtists({ offset: 0 })).artists), []);

  // Stale followedArtists response for the old account is rejected, not returned.
  const s = await runtime({ store: signed("42") });
  const sEnv = { followed: new Set(["100"]), followedList: null, subRequests: [], unsubRequests: [] };
  const listGate = deferred();
  s.env.fetchImpl = async (request) => {
    if (request.url.endsWith("/eapi/artist/sublist")) { await listGate.promise; return response({ code: 200, data: [{ id: 100, name: "Artist 100" }], count: 1, hasMore: false }); }
    return undefined;
  };
  const oldList = s.plugin.followedArtists({ offset: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  s.store.set("cookies", { MUSIC_U: "fixture-account-43" });
  s.store.set("account", { id: "43", name: "Other" });
  listGate.resolve();
  await assert.rejects(oldList, (error) => error.code === "signIn");
});
