// Playlist count/version, fresh reload, in-flight generation, description and search metadata.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";
import test from "node:test";
const root = fileURLToPath(new URL("../", import.meta.url));
const T0 = 1_800_000_000_000;
const zh = JSON.parse(readFileSync(path.join(root, "locales/zh-CN.json"), "utf8"));
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }
async function runtime({ store = new Map(), env: initial = {} } = {}) {
  const env = { now: T0, settings: {}, reply: null, fetchImpl: null, requests: [], invalidated: [], toasts: [], ...initial };
  let payload;
  const context = vm.createContext({
    URL, URLSearchParams, AbortSignal, console,
    Date: class extends Date { static now() { return env.now; } },
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 1)),
    host: {
      platform: "windows", arch: "amd64", dataDir: "C:/v144", dir: "C:/v144",
      setting: (key) => env.settings[key] ?? "",
      t: (message, values = {}) => Object.entries(values).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, String(v)), zh[message] ?? message),
      storage: { get: (key) => store.get(key), set: (key, value) => store.set(key, value), remove: (key) => store.delete(key) },
      crypto: { md5: (text) => crypto.createHash("md5").update(text).digest("hex"), aesEcbEncrypt: (_, text) => { payload = JSON.parse(text.split("-36cd479b6b5-")[1]); return "fixture"; } },
      cache: { invalidate: (paths) => env.invalidated.push(paths) },
      ui: { toast: (text) => env.toasts.push(text) }, signInPrompt() {}, openURL() {},
    },
    fetch: async (url, options) => {
      const request = { url, payload, cookie: options?.headers?.Cookie };
      env.requests.push(request);
      if (env.fetchImpl) return env.fetchImpl(request);
      const body = env.reply ? env.reply(payload, url) : { code: 200 };
      if (body?.__error) throw body.__error;
      return { ok: true, status: 200, headers: { getSetCookie: () => [] }, json: async () => body };
    },
  });
  const modules = new Map();
  const load = (file) => { if (!modules.has(file)) modules.set(file, new vm.SourceTextModule(readFileSync(file, "utf8"), { context, identifier: file })); return modules.get(file); };
  const main = load(path.join(root, "index.js"));
  await main.link((specifier, ref) => load(path.resolve(path.dirname(ref.identifier), specifier)));
  await main.evaluate();
  return { env, store, plugin: main.namespace };
}
function signed(account = "42") { const s = new Map(); s.set("cookies", { MUSIC_U: "fixture" }); s.set("account", { id: account, name: `U${account}` }); return s; }
function rawTrack(id) { return { id: Number(id), name: `Track ${id}`, dt: 180000, ar: [{ id: 1, name: "Artist" }], al: { id: 2, name: "Album" } }; }
function makeServer(ids, options = {}) {
  const server = { ids: [...ids], version: options.version ?? 100, rawCount: options.rawCount ?? ids.length, description: options.description ?? "原始简介", reject: null };
  server.reply = (payload, url) => {
    if (url.endsWith("/eapi/user/playlist")) return { code: 200, more: false, playlist: [{ id: 888, name: "长歌单", specialType: 0, creator: { userId: 42, nickname: "作者甲" }, coverImgUrl: "", ...(server.rawCount === undefined ? {} : { trackCount: server.rawCount }), updateTime: server.version }] };
    if (url.endsWith("/eapi/v6/playlist/detail")) {
      const n = Math.min(Number(payload.n) || 0, server.ids.length);
      return { code: 200, playlist: { id: 888, name: "长歌单", description: server.description, specialType: 0, creator: { userId: 42, nickname: "作者甲" }, ...(server.rawCount === undefined ? {} : { trackCount: server.rawCount }), updateTime: server.version, trackIds: server.ids.map((id, i) => ({ id, at: T0 + i * 1000 })), tracks: server.ids.slice(0, n).map(rawTrack) } };
    }
    if (url.endsWith("/eapi/v3/song/detail")) return { code: 200, songs: JSON.parse(payload.c).map(({ id }) => rawTrack(id)), privileges: [] };
    if (url.endsWith("/eapi/playlist/manipulate/tracks")) {
      if (server.reject) return server.reject;
      const list = JSON.parse(payload.trackIds).map(String);
      if (payload.op === "add") {
        for (const id of list) if (!server.ids.map(String).includes(id)) server.ids.push(id);
      } else {
        server.ids = server.ids.filter((id) => !list.includes(String(id)));
      }
      server.version++;
      if (server.rawCount !== undefined) server.rawCount = server.ids.length;
      return { code: 200 };
    }
    if (url.endsWith("/eapi/radio/like")) return { code: 200 };
    throw new Error(`unexpected ${url}`);
  };
  return server;
}
const idsOf = (page) => Array.from(page.tracks, (track) => track.id);
const detailCalls = (r) => r.env.requests.filter((request) => request.url.endsWith("/eapi/v3/song/detail"));

test("P0 普通歌单 3→4→2：增删成功清除计数/布局并推进在途代次，立即刷新卡片与详情；失败保留原状态", async () => {
  const server = makeServer([1, 2, 3]);
  const r = await runtime({ store: signed(), env: { reply: server.reply } });
  let cards = await r.plugin.playlists();
  assert.equal(cards[0].trackCount, 3);
  let page = await r.plugin.playlist({ id: "888" });
  assert.equal(page.description, "原始简介", "可编辑歌单不再注入静态计数前缀，保留作者原文");
  assert.equal(page.trackCount, 3);
  assert.equal(r.store.get("playlistCounts.v2").records["42:0"]["888"].count, 3);

  await r.plugin.addToPlaylist({ id: "888", trackIds: ["4"] });
  assert.equal(r.store.get("playlistCounts.v2").records["42:0"]["888"], undefined, "增删成功立即清除计数");
  assert.ok(r.env.invalidated.some((paths) => Array.isArray(paths) && paths.includes("playlist/888") && paths.includes("library/playlists")));
  cards = await r.plugin.playlists();
  assert.equal(cards.length, 1);
  assert.equal(cards[0].trackCount, 4, "加歌后卡片为 4 而非旧记录 3");
  page = await r.plugin.playlist({ id: "888" });
  assert.deepEqual(idsOf(page), ["1", "2", "3", "4"]);
  assert.equal(page.description, "原始简介");
  assert.equal(page.trackCount, 4);

  await r.plugin.removeFromPlaylist({ id: "888", trackIds: ["3", "4"] });
  cards = await r.plugin.playlists();
  assert.equal(cards[0].trackCount, 2, "减歌后卡片为 2 而非旧记录 3");
  page = await r.plugin.playlist({ id: "888" });
  assert.deepEqual(idsOf(page), ["1", "2"]);
  assert.equal(page.description, "原始简介");
  assert.equal(page.trackCount, 2);

  server.reject = { code: 403, message: "无权限编辑" };
  await assert.rejects(r.plugin.addToPlaylist({ id: "888", trackIds: ["5"] }), (error) => error.code === "failed");
  assert.equal(r.store.get("playlistCounts.v2").records["42:0"]["888"].count, 2, "明确失败保留原状态");
  cards = await r.plugin.playlists();
  assert.equal(cards[0].trackCount, 2);
});

test("P0 12,000↔12,001 阈值：增删后清除旧布局，12001 生成 4 卷且 ID 合并不丢，缩回单卡", async () => {
  const initial = Array.from({ length: 12000 }, (_, i) => i + 1);
  const server = makeServer(initial);
  const r = await runtime({ store: signed(), env: { reply: server.reply } });
  let cards = await r.plugin.playlists();
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, "888");
  assert.equal(cards[0].trackCount, 12000);
  await r.plugin.addToPlaylist({ id: "888", trackIds: ["12001"] });
  assert.equal(server.ids.length, 12001);
  cards = await r.plugin.playlists();
  assert.equal(cards.length, 4, "12,001 首立即变为 4 张分卷卡");
  assert.deepEqual(Array.from(cards, (card) => card.volume.part), [1, 2, 3, 4]);
  assert.deepEqual(Array.from(cards, (card) => card.trackCount), [3001, 3000, 3000, 3000]);
  const union = cards.flatMap((card) => Array.from({ length: card.trackCount }, (_, i) => card.volume.offset + i + 1));
  assert.equal(union.length, 12001);
  assert.equal(union[0], 1);
  assert.equal(union.at(-1), 12001);
  await r.plugin.removeFromPlaylist({ id: "888", trackIds: ["12001"] });
  cards = await r.plugin.playlists();
  assert.equal(cards.length, 1, "缩回 12,000 后不遗留旧卷");
  assert.equal(cards[0].id, "888");
  assert.equal(cards[0].trackCount, 12000);
  assert.equal(cards[0].volume, undefined);
});

test("P0 外端编辑/版本/同数量替换/迟到旧响应：不能覆盖新结果", async () => {
  const server = makeServer([1, 2, 3]);
  const r = await runtime({ store: signed(), env: { reply: server.reply } });
  let page = await r.plugin.playlist({ id: "888" });
  assert.deepEqual(idsOf(page), ["1", "2", "3"]);
  const record = () => r.store.get("playlistCounts.v2").records["42:0"]["888"];
  assert.equal(record().version, "100");
  // External same-count replacement: version changes, IDs differ.
  server.ids = [10, 11, 12]; server.version = 101;
  let cards = await r.plugin.playlists();
  assert.equal(cards[0].trackCount, 3);
  const recordAfterList = r.store.get("playlistCounts.v2").records["42:0"]["888"];
  assert.ok(!recordAfterList || recordAfterList.version === "101", "版本变化立即失效旧记录");
  page = await r.plugin.playlist({ id: "888" });
  assert.deepEqual(idsOf(page), ["10", "11", "12"]);
  assert.equal(record().version, "101");
  // Same count and same (missing) version but different IDs: a fresh load must reflect changed IDs.
  server.ids = [20, 21, 22];
  page = await r.plugin.playlist({ id: "888" });
  assert.deepEqual(idsOf(page), ["20", "21", "22"]);
  // External add reflected in list version/count invalidates override.
  server.ids = [20, 21, 22, 23]; server.version = 102; server.rawCount = 4;
  cards = await r.plugin.playlists();
  assert.equal(cards[0].trackCount, 4);

  // Delayed response from pre-mutation generation cannot populate cache/count.
  const fresh = makeServer([1, 2, 3]);
  const live = await runtime({ store: signed(), env: { reply: fresh.reply } });
  const reached = deferred(); const release = deferred();
  live.env.fetchImpl = async (request) => {
    if (request.url.endsWith("/eapi/v6/playlist/detail") && !live.releasedOnce) {
      live.releasedOnce = true;
      const body = fresh.reply(request.payload, request.url);
      reached.resolve(); await release.promise;
      return { ok: true, status: 200, headers: { getSetCookie: () => [] }, json: async () => body };
    }
    const body = fresh.reply(request.payload, request.url);
    return { ok: true, status: 200, headers: { getSetCookie: () => [] }, json: async () => body };
  };
  const oldCall = live.plugin.playlist({ id: "888" });
  await reached.promise;
  await live.plugin.addToPlaylist({ id: "888", trackIds: ["4"] });
  release.resolve();
  assert.deepEqual(idsOf(await oldCall), ["1", "2", "3"], "旧调用返回的是旧结果，但不写缓存");
  assert.equal(live.store.get("playlistCounts.v2")?.records?.["42:0"]?.["888"], undefined);
  const newest = await live.plugin.playlist({ id: "888" });
  assert.deepEqual(idsOf(newest), ["1", "2", "3", "4"]);
  assert.equal(live.store.get("playlistCounts.v2").records["42:0"]["888"].count, 4);
});

test("P0 账号/过期隔离：旧账号计数不用于新账号；5 分钟后旧覆盖失效并由后续详情重新验证", async () => {
  const server = makeServer([1, 2, 3, 4], { rawCount: 3, version: 77 });
  const store = signed("42");
  const r = await runtime({ store, env: { reply: server.reply } });
  await r.plugin.playlist({ id: "888" });
  assert.equal(r.store.get("playlistCounts.v2").records["42:0"]["888"].count, 4);
  let cards = await r.plugin.playlists();
  assert.equal(cards[0].trackCount, 4, "有效期内详情纠正的 4 覆盖陈旧列表 3");
  r.env.now += 5 * 60 * 1000 + 1;
  cards = await r.plugin.playlists();
  assert.equal(cards[0].trackCount, 3, "过期后不盲信旧覆盖，回退当前远端列表");
  await r.plugin.playlist({ id: "888" });
  assert.equal(r.store.get("playlistCounts.v2").records["42:0"]["888"].count, 4);

  store.set("sessionEpoch", 1); store.set("account", { id: "43", name: "U43" }); store.set("cookies", { MUSIC_U: "fixture43" });
  const other = await runtime({ store, env: { reply: server.reply } });
  cards = await other.plugin.playlists();
  assert.equal(cards[0].trackCount, 3, "账号 43 不继承账号 42 的 4 首覆盖");
  assert.equal(store.get("playlistCounts.v2").records["42:0"]["888"].count, 4, "旧账号记录仍只在其命名空间");
});

test("重复打开不保留完成快照：1200 首批+1 详情批每次重取，并发在途合并，外端追加后完整刷新", async () => {
  const server = makeServer(Array.from({ length: 1200 }, (_, i) => i + 1));
  const r = await runtime({ store: signed(), env: { reply: server.reply } });
  const first = await r.plugin.playlist({ id: "888" });
  assert.equal(first.tracks.length, 1200);
  assert.equal(detailCalls(r).length, 1);
  assert.equal(r.env.requests.filter((request) => request.url.endsWith("/v6/playlist/detail")).at(-1).payload.n, 1000);
  assert.equal(detailCalls(r)[0].payload.c, JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ id: String(1001 + i) }))));

  const beforeWarmDetails = detailCalls(r).length;
  const warm = await r.plugin.playlist({ id: "888" });
  assert.deepEqual(idsOf(warm), idsOf(first));
  assert.equal(detailCalls(r).length, beforeWarmDetails + 1, "完成后再次调用重新补全未包含在首批内的详情");
  assert.equal(r.env.requests.filter((request) => request.url.endsWith("/v6/playlist/detail")).at(-1).payload.n, 1000, "再次调用重新取完整首批");

  const callsBeforeJoin = r.env.requests.length;
  const [a, b] = await Promise.all([r.plugin.playlist({ id: "888" }), r.plugin.playlist({ id: "888" })]);
  assert.equal(a.tracks.length, 1200); assert.equal(b.tracks.length, 1200);
  assert.equal(r.env.requests.length - callsBeforeJoin, 2, "仅在请求真实重叠时合并：一次歌单详情加一次歌曲详情批");

  // Remote append with version bump: a fresh call fetches the whole list and
  // only asks song details for entries not included in the first response.
  server.ids.push(1201); server.version++;
  const detailsBefore = detailCalls(r).length;
  const grew = await r.plugin.playlist({ id: "888" });
  assert.equal(grew.tracks.length, 1201);
  assert.equal(grew.tracks.at(-1).id, "1201");
  assert.equal(detailCalls(r).length, detailsBefore + 1, "只补新增歌曲的一个详情批");
  assert.deepEqual(JSON.parse(detailCalls(r).at(-1).payload.c), Array.from({ length: 201 }, (_, i) => ({ id: String(1001 + i) })));
  assert.deepEqual(idsOf(grew).slice(0, 1200), idsOf(first));
});

test("详情/搜索计数展示数据：trackCount 准确且保留作者原文简介不注入静态计数；搜索不额外取详情", async () => {
  const server = makeServer(Array.from({ length: 11007 }, (_, i) => i + 1), { description: "原有介绍\n第二行" });
  const r = await runtime({ store: signed(), env: { reply: (payload, url) => {
    if (url.endsWith("/eapi/cloudsearch/pc")) {
      assert.equal(payload.type, 1000);
      return { code: 200, result: { playlistCount: 3, playlists: [
        { id: 1, name: "五位数", creator: { userId: 9, nickname: "作者甲" }, trackCount: 11007, coverImgUrl: "http://p1.music.126.net/a.jpg" },
        { id: 2, name: "未知数量", creator: { userId: 9, nickname: "只有作者" } },
        { id: 3, name: "零首", creator: {}, trackCount: 0 },
      ] } };
    }
    return server.reply(payload, url);
  } } });
  const result = await r.plugin.search({ query: "歌单", kind: "playlists" });
  assert.equal(result.playlists.length, 3);
  assert.equal(result.playlists[0].owner, "作者甲");
  assert.equal(result.playlists[0].trackCount, 11007);
  assert.equal("trackCount" in result.playlists[1], false, "数量未知不能虚构 0");
  assert.equal(result.playlists[1].owner, "只有作者");
  assert.equal(result.playlists[2].trackCount, 0, "明确 0 首保留");
  assert.equal(r.env.requests.filter((request) => request.url.endsWith("/eapi/v3/song/detail")).length, 0, "搜索结果不逐条请求详情");
  // 11,007 首 < 12,000，仍是一张普通歌单；没有完成后复用的快照，再次调用重新分页补详情。
  await r.plugin.playlist({ id: "888" });
  const details = detailCalls(r).length;
  const grown = await r.plugin.playlist({ id: "888" });
  assert.equal(grown.tracks.length, 11007);
  assert.equal(grown.description, "原有介绍\n第二行");
  assert.equal(grown.trackCount, 11007);
  assert.equal(detailCalls(r).length, details + 21);
  assert.equal(r.env.requests.filter((request) => request.url.endsWith("/cloudsearch/pc")).length, 1);

  // Provider description that itself contains count-like text is preserved verbatim (never stripped or duplicated).
  server.description = `${zh["共 {count} 首"].replace("{count}", "11,007")}\n本来就在简介里`;
  server.version++; // same IDs + version bump refreshes metadata/details
  const noDup = await r.plugin.playlist({ id: "888" });
  assert.equal(noDup.description, server.description);
  assert.equal(noDup.description.split("\n").filter((line) => line === "共 11,007 首").length, 1);
  server.ids = []; server.rawCount = 0; server.version++; server.description = "";
  const zero = await r.plugin.playlist({ id: "888" });
  assert.equal(zero.tracks.length, 0);
  assert.equal(zero.description, "", "可编辑歌单空简介保持原文空字符串，不生成静态计数文本");
  assert.equal(zero.trackCount, 0);
});
