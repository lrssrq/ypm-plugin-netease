// Large-playlist and cloud-page behaviour tests on synthetic data only.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";
import { performance } from "node:perf_hooks";

const root = fileURLToPath(new URL("../", import.meta.url));
const dictionaries = Object.fromEntries(readdirSync(path.join(root, "locales")).map((name) => [
  name.slice(0, -5), JSON.parse(readFileSync(path.join(root, "locales", name))),
]));

async function runtime({ store = new Map(), settings = {}, reply = null } = {}) {
  const env = { settings, reply, requests: [], invalidated: [], maxInFlight: 0, inFlight: 0, fetchDelay: false };
  let payload;
  const context = vm.createContext({
    URL, URLSearchParams, AbortSignal, console,
    Date, setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 1)),
    host: {
      platform: "windows", arch: "amd64", dataDir: "C:/scalability-fixture", dir: "C:/scalability-fixture",
      setting: (key) => env.settings[key] ?? "",
      t: (message) => dictionaries["zh-CN"]?.[message] ?? message,
      storage: { get: (key) => store.get(key), set: (key, value) => store.set(key, value), remove: (key) => store.delete(key) },
      crypto: {
        md5: (text) => crypto.createHash("md5").update(text).digest("hex"),
        aesEcbEncrypt: (_, text) => { payload = JSON.parse(text.split("-36cd479b6b5-")[1]); return "fixture"; },
      },
      cache: { invalidate: (paths) => env.invalidated.push(paths) },
      ui: { toast() {} }, signInPrompt() {}, openURL() {},
    },
    fetch: async (url, options) => {
      const request = { url, payload };
      env.requests.push(request);
      if (env.fetchDelay) {
        env.inFlight++;
        env.maxInFlight = Math.max(env.maxInFlight, env.inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        env.inFlight--;
      }
      const body = env.reply ? env.reply(payload, url, request) : { code: 200 };
      if (body && body.__error) throw body.__error;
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
  return { env, store, plugin: main.namespace, modules };
}

function signed(store = new Map()) {
  store.set("cookies", { MUSIC_U: "fixture-cloud-session" });
  store.set("account", { id: "42", name: "Fixture" });
  return store;
}

function playlistReply(totals, idBase = 1_000_000) {
  return (payload, url) => {
    if (url.endsWith("/eapi/v6/playlist/detail")) {
      assert.equal(payload.n === 1000 || payload.n === 0 || payload.n === 0 || payload.n === 0, true);
      const total = totals[payload.id];
      assert.ok(total !== undefined, `unexpected playlist id ${payload.id}`);
      if (payload.id === "missing") return { code: 200, playlist: { id: 1, name: "Bad", trackCount: 20000, trackIds: [], tracks: [] } };
      return { code: 200, playlist: {
        id: Number(payload.id), name: `Fixture ${payload.id}`, trackCount: total, creator: { userId: 1 },
        trackIds: Array.from({ length: total }, (_, i) => ({ id: idBase + i, at: 1730000000000 + i })),
        tracks: [],
      } };
    }
    if (url.endsWith("/eapi/v3/song/detail")) {
      const ids = JSON.parse(payload.c).map((x) => x.id);
      assert.ok(ids.length <= 500);
      return {
        code: 200,
        songs: ids.map((id) => ({ id: Number(id), name: `Song ${id}`, dt: 180000, ar: [{ id: 1, name: "Artist" }], al: { id: 2, name: "Album" } })),
        privileges: ids.map((id) => ({ id: Number(id), st: 0 })),
      };
    }
    throw new Error(`unexpected url ${url}`);
  };
}

for (const total of [9999, 10000, 10001]) {
  test(`大型歌单 ${total} 首：并发分批补全、按原顺序完整返回`, async () => {
    const r = await runtime({ reply: playlistReply({ [String(total)]: total, }), store: signed() });
    r.env.fetchDelay = true;
    const started = performance.now();
    const page = await r.plugin.playlist({ id: String(total) });
    const elapsed = performance.now() - started;
    assert.equal(page.tracks.length, total);
    assert.equal(page.trackCount, total);
    assert.equal(page.volume, undefined, "未超过阈值的歌单保持普通歌单");
    assert.equal(page.tracks[0].id, "1000000");
    assert.equal(page.tracks[total - 1].id, String(1000000 + total - 1));
    for (let i = 0; i < total; i++) assert.equal(page.tracks[i].id, String(1000000 + i));
    const detailCalls = r.env.requests.filter((request) => request.url.endsWith("/eapi/v3/song/detail"));
    assert.equal(detailCalls.length, Math.ceil(total / 500));
    assert.ok(r.env.maxInFlight > 1 && r.env.maxInFlight <= 4, `并发应在 2..4，实际 ${r.env.maxInFlight}`);
    const uniqueRequested = new Set(detailCalls.flatMap((request) => JSON.parse(request.payload.c).map((x) => x.id)));
    assert.equal(uniqueRequested.size, total, "重复的详情请求应被去除");
    console.log(`BENCH playlist full ${total}: ${elapsed.toFixed(1)} ms in VM, ${detailCalls.length} batches, peak in-flight ${r.env.maxInFlight}`);
  });
}

test("20,000 首超出资源预算：按原顺序只读分卷，分卷合并等于原列表，不调用任何写入接口", async () => {
  const total = 20000;
  const base = 1_000_000;
  const store = signed();
  const r = await runtime({ reply: playlistReply({ "20000": total }, base), store });
  r.env.fetchDelay = false;
  r.env.reply = ((original) => (payload, url) => {
    if (url.endsWith("/eapi/user/playlist")) return { code: 200, more: false, playlist: [{ id: 20000, name: "Huge", trackCount: total, creator: { userId: 42 }, specialType: 0 }] };
    return original(payload, url);
  })(r.env.reply);
  const cards = await r.plugin.playlists();
  assert.equal(cards.length, 5);
  assert.deepEqual(Array.from(cards, (card) => card.trackCount), [4000, 4000, 4000, 4000, 4000]);
  assert.deepEqual(Array.from(cards, (card) => card.volume.part), [1, 2, 3, 4, 5]);
  assert.deepEqual(Array.from(cards, (card) => card.volume.offset), [0, 4000, 8000, 12000, 16000]);
  assert.equal(cards.every((card) => card.fixed && !card.mine && !card.saved), true);
  assert.equal(cards.every((card) => card.id.startsWith("netease-volume:20000:")), true);
  assert.match(cards[0].name, /第 1\/5 卷/);
  assert.ok(cards.every((card) => card.subtitle.includes("只读分卷")));

  const merged = [];
  for (const [index, card] of cards.entries()) {
    const page = await r.plugin.playlist({ id: card.id });
    assert.equal(page.id, card.id);
    assert.equal(page.fixed, true);
    assert.equal(page.tracks.length, 4000);
    assert.equal(page.trackCount, 4000);
    assert.equal(typeof page.tracks[0].added, "string", "保留原歌单附加时间");
    assert.equal(page.description.split("\n")[0], `本卷 4,000 首 · 全单 20,000 首 · 第 ${index + 1}/5 卷`);
    assert.match(page.description, /只读分卷/);
    for (const track of page.tracks) merged.push(track.id);
  }
  assert.equal(merged.length, total);
  for (let i = 0; i < total; i++) assert.equal(merged[i], String(base + i), `第 ${i} 首顺序`);
  assert.equal(new Set(merged).size, total);
  // Full numeric opening after the threshold returns the first read-only volume,
  // never a silently truncated "whole" playlist.
  const direct = await r.plugin.playlist({ id: "20000" });
  assert.equal(direct.id, "netease-volume:20000:1");
  assert.equal(direct.tracks.length, 4000);
  // Synthetic volume IDs are rejected by edit operations locally, before any request.
  const countBefore = r.env.requests.length;
  await assert.rejects(r.plugin.addToPlaylist({ id: cards[0].id, trackIds: ["1000000"] }), (error) => error.code === "unavailable");
  await assert.rejects(r.plugin.removeFromPlaylist({ id: cards[0].id, trackIds: ["1000000"] }), (error) => error.code === "unavailable");
  assert.equal(r.env.requests.length, countBefore, "只读分卷编辑不能发请求");
  assert.equal(r.env.requests.some((request) => /manipulate|cloud\/del|cloud\/match|upload/.test(request.url)), false);
  // Each volume detail call asks only for its own slice, and n=0 avoids p.tracks.
  const metadata = r.env.requests.filter((request) => request.url.endsWith("/eapi/v6/playlist/detail") && request.payload.id === "20000");
  assert.equal(metadata.length, 6, "playlists() + five volume opens + direct open");
  assert.equal(metadata.slice(0, 5).every((request) => request.payload.n === 0), true);
  assert.equal(metadata[5].payload.n, 1000);
  const detailRequests = r.env.requests.filter((request) => request.url.endsWith("/eapi/v3/song/detail"));
  assert.equal(detailRequests.length, 5 * 8 + 8);
  assert.equal(detailRequests.every((request) => JSON.parse(request.payload.c).length <= 500), true);
});

test("歌单重复项按原位置保留，唯一 ID 才去重请求详情", async () => {
  const entryIds = [101, 102, 101, 103, 102, 101];
  const r = await runtime({ store: signed(), reply: (payload, url) => {
    if (url.endsWith("/eapi/v6/playlist/detail")) return { code: 200, playlist: {
      id: 777, name: "Duplicates", trackCount: entryIds.length, creator: { userId: 1 },
      trackIds: entryIds.map((id, i) => ({ id, at: 1730000000000 + i })), tracks: [],
    } };
    if (url.endsWith("/eapi/v3/song/detail")) {
      const ids = JSON.parse(payload.c).map((x) => x.id);
      assert.deepEqual(ids, ["101", "102", "103"]);
      return { code: 200, songs: ids.map((id) => ({ id: Number(id), name: `S${id}`, dt: 1, ar: [], al: {} })), privileges: ids.map((id) => ({ id: Number(id), st: 0 })) };
    }
    throw new Error("unexpected");
  } });
  const page = await r.plugin.playlist({ id: "777" });
  assert.deepEqual(page.tracks.map((track) => track.id), entryIds.map(String));
  assert.equal(page.tracks[0].name, "S101");
  assert.notEqual(page.tracks[0].added, page.tracks[2].added);
  assert.equal(r.env.requests.filter((request) => request.url.endsWith("/eapi/v3/song/detail")).length, 1);
});

test("分卷识别拒绝非法编号；超大型歌单缺少完整 trackIds 时明确失败而不是返回部分列表", async () => {
  const r = await runtime({ store: signed(), reply: playlistReply({ "20000": 20000, "5": 5 }) });
  for (const id of ["netease-volume:abc:1", "netease-volume:5:0", "netease-volume:5:999", "netease-volume:5"]) {
    await assert.rejects(r.plugin.playlist({ id }), (error) => error.code === "unavailable");
  }
  const bad = await runtime({ store: signed(), reply: (payload, url) => {
    if (url.endsWith("/eapi/v6/playlist/detail")) return { code: 200, playlist: { id: 9, name: "Broken", trackCount: 20000, trackIds: [{ id: 1 }], tracks: [] } };
    throw new Error("should not fetch details");
  } });
  await assert.rejects(bad.plugin.playlist({ id: "9" }), (error) => error.code === "unavailable" && /缺少完整曲目编号/.test(error.message));
  assert.equal(bad.env.requests.length, 1);
});

test("所有规模歌单统一校验完整性：声明多于实际且无法补全时明确失败，完整 tracks 后备可恢复", async () => {
  const playlistBody = (count, ids, tracks) => (_, url) => {
    if (url.endsWith("/eapi/v6/playlist/detail")) return { code: 200, playlist: { id: 123, name: "fixture", trackCount: count, tracks, trackIds: ids.map((id) => ({ id })) } };
    if (url.endsWith("/eapi/v3/song/detail")) {
      return { code: 200, songs: JSON.parse(_.c).map(({ id }) => ({ id, name: `track${id}`, dt: 123000, ar: [], al: { id: 5, name: "album" } })), privileges: [] };
    }
    throw new Error(`unexpected ${url}`);
  };
  const makeTracks = (number) => Array.from({ length: number }, (_, i) => ({ id: i + 1, name: `track${i + 1}`, dt: 123000, ar: [], al: { id: 5, name: "album" } }));
  for (const [count, ids, firstTracks] of [[10001, Array.from({ length: 10000 }, (_, i) => i + 1), 1000], [12000, [], 1000]]) {
    const r = await runtime({ store: signed(), reply: playlistBody(count, ids, makeTracks(firstTracks)) });
    await assert.rejects(r.plugin.playlist({ id: "123" }), (error) => error.code === "unavailable" && /缺少完整曲目编号/.test(error.message));
    assert.equal(r.env.requests.length, 1, `${count}: 缺少编号时不应静默拉详情返回部分列表`);
  }
  // Declared 3, complete trackIds with only first 2 details: the missing ID is
  // fetched by ID and the full 3-track list is returned.
  const hydrate = await runtime({ store: signed(), reply: playlistBody(3, [1, 2, 3], makeTracks(2)) });
  const completed = await hydrate.plugin.playlist({ id: "123" });
  assert.equal(completed.tracks.length, 3);
  assert.equal(completed.trackCount, 3);
  // trackIds absent but first-page tracks already cover the declared count:
  // the full ordered tracks may be used as a backwards-compatible fallback.
  for (const ids of [[], [1, 2]]) {
    const fallback = await runtime({ store: signed(), reply: playlistBody(3, ids, makeTracks(3)) });
    const page = await fallback.plugin.playlist({ id: "123" });
    assert.deepEqual(Array.from(page.tracks, (track) => track.id), ["1", "2", "3"]);
    assert.equal(page.trackCount, 3);
  }
});

test("歌单计数同步：喜欢的音乐详情/红心实际数量覆盖陈旧的列表计数，并失效宿主歌单列表缓存", async () => {
  const store = signed();
  const r = await runtime({ store });
  const rows = Array.from({ length: 6 }, (_, i) => ({ id: 100 + i, name: `Liked ${i}`, dt: 180000, ar: [{ id: 1, name: "A" }], al: { id: 2, name: "B" } }));
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/user/playlist")) return { code: 200, more: false, playlist: [{ id: 555, name: "我喜欢的音乐", specialType: 5, trackCount: 5, creator: { userId: 42 }, coverImgUrl: "" }] };
    if (url.endsWith("/eapi/v6/playlist/detail")) return { code: 200, playlist: { id: 555, name: "我喜欢的音乐", specialType: 5, creator: { userId: 42 }, trackCount: 5, trackIds: rows.map((row, i) => ({ id: row.id, at: 1730000000000 + i })), tracks: rows }, privileges: [] };
    if (url.endsWith("/eapi/song/detail")) return { code: 200, songs: [], privileges: [] };
    throw new Error(`unexpected ${url}`);
  };
  const page = await r.plugin.liked({ offset: 0 });
  assert.equal(page.tracks.length, 6, "红心详情按 trackIds 完整返回 6 首");
  assert.equal(store.get("likedIds").length, 6);
  assert.equal(store.get("playlistCounts.v2").records["42:0"]["555"].count, 6);
  assert.ok(r.env.invalidated.some((paths) => paths === "library/playlists" || (Array.isArray(paths) && paths.includes("library/playlists"))));
  // /user/playlist still claims 5; the card must show the authoritative six.
  const cards = await r.plugin.playlists();
  assert.equal(cards[0].trackCount, 6);
  assert.equal(cards[0].id, "555");
});

test("歌单计数同步：普通歌单打开后记录真实曲目数，之后列表卡片应用覆盖；点赞/取消即时调整喜欢计数", async () => {
  const store = signed();
  const r = await runtime({ store });
  let rawCount = 2;
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/user/playlist")) return { code: 200, more: false, playlist: [{ id: 888, name: "普通歌单", specialType: 0, trackCount: rawCount, creator: { userId: 42 } }] };
    if (url.endsWith("/eapi/v6/playlist/detail")) return { code: 200, playlist: { id: 888, name: "普通歌单", specialType: 0, creator: { userId: 42 }, trackCount: 2, trackIds: [{ id: 11 }, { id: 12 }, { id: 13 }], tracks: [{ id: 11, name: "11", dt: 1, ar: [], al: {} }, { id: 12, name: "12", dt: 1, ar: [], al: {} }, { id: 13, name: "13", dt: 1, ar: [], al: {} }] }, privileges: [] };
    if (url.endsWith("/eapi/radio/like")) return { code: 200 };
    throw new Error(`unexpected ${url}`);
  };
  const detail = await r.plugin.playlist({ id: "888" });
  assert.equal(detail.trackCount, 3);
  assert.equal(detail.tracks.length, 3);
  assert.equal(store.get("playlistCounts.v2").records["42:0"]["888"].count, 3);
  rawCount = 2;
  let cards = await r.plugin.playlists();
  assert.equal(cards[0].trackCount, 3, "卡片应使用详情确认的实际曲目数");

  store.set("likedListId", "555");
  store.set("likedIds", ["1", "2", "3"]);
  store.set("likedSessionKey", "42:0");
  store.set("account", { id: "42", name: "Fixture" });
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/radio/like")) return { code: 200 };
    if (url.endsWith("/eapi/user/playlist")) return { code: 200, more: false, playlist: [{ id: 555, name: "我喜欢的音乐", specialType: 5, trackCount: 3, creator: { userId: 42 } }] };
    throw new Error(`unexpected ${url}`);
  };
  await r.plugin.like({ id: "4", on: true });
  assert.equal(store.get("playlistCounts.v2").records["42:0"]["555"].count, 4);
  const likeInvalidation = r.env.invalidated.filter(Array.isArray).at(-1);
  for (const path of ["home", "library/tracks", "library/playlists", "playlist/555"]) {
    assert.ok(likeInvalidation.includes(path), `like success invalidates YPM ${path}`);
  }
  cards = await r.plugin.playlists();
  const likedAfter = cards.find((card) => card.name === "我喜欢的音乐");
  assert.equal(likedAfter.trackCount, 4, "红心后喜欢的音乐卡片立即 +1");
  assert.equal(likedAfter.id, "liked-songs:1:555", "红心后喜欢歌单使用新的宿主路由，避开旧的进程内详情");
  await r.plugin.like({ id: "4", on: false });
  assert.equal(store.get("playlistCounts.v2").records["42:0"]["555"].count, 3);
  const unlikeInvalidation = r.env.invalidated.filter(Array.isArray).at(-1);
  for (const path of ["home", "library/tracks", "library/playlists", "playlist/555"]) {
    assert.ok(unlikeInvalidation.includes(path), `unlike success invalidates YPM ${path}`);
  }
  cards = await r.plugin.playlists();
  const likedAfterUnlike = cards.find((card) => card.name === "我喜欢的音乐");
  assert.equal(likedAfterUnlike.trackCount, 3, "取消红心后立即 -1");
  assert.equal(likedAfterUnlike.id, "liked-songs:2:555", "每次成功的喜欢写入都推进路由版本");
  // A failed like must leave both plugin caches and host cached pages intact.
  r.env.reply = () => ({ code: 403, message: "cannot like" });
  const invalidationsBeforeFailure = r.env.invalidated.length;
  await assert.rejects(r.plugin.like({ id: "5", on: true }), (error) => error.code === "failed" && error.retryable === false);
  assert.equal(r.env.invalidated.length, invalidationsBeforeFailure);
});

test("点赞后新版喜欢路由绕过宿主进程内旧详情：新路由直接返回完整新列表", async () => {
  const store = signed();
  store.set("likedListId", "555");
  store.set("likedIds", ["1", "2", "3"]);
  store.set("likedSessionKey", "42:0");
  const state = { ids: ["1", "2", "3"] };
  const rawTrack = (id) => ({ id: Number(id), name: `Song ${id}`, dt: 180000, ar: [{ id: 1, name: "Artist" }], al: { id: 2, name: "Album" } });
  const r = await runtime({ store, reply: (payload, url) => {
    if (url.endsWith("/eapi/user/playlist")) {
      return { code: 200, playlist: [{ id: 555, name: "我喜欢的音乐", specialType: 5, trackCount: state.ids.length, creator: { userId: 42 } }] };
    }
    if (url.endsWith("/eapi/radio/like")) {
      const id = String(payload.trackId);
      state.ids = state.ids.filter((x) => x !== id);
      if (payload.like) state.ids.unshift(id);
      return { code: 200 };
    }
    if (url.endsWith("/eapi/v6/playlist/detail") && String(payload.id) === "555") {
      return { code: 200, playlist: {
        id: 555, name: "我喜欢的音乐", specialType: 5, trackCount: state.ids.length, creator: { userId: 42 },
        coverImgUrl: "https://p1.music.126.net/liked.jpg",
        trackIds: state.ids.map((id, i) => ({ id: Number(id), at: 1730000000000 - i })),
        tracks: state.ids.map(rawTrack),
      } };
    }
    throw new Error(`unexpected url ${url}`);
  } });
  // Simulate YPM 3.2.0's own process-memory detail map: host.cache.invalidate
  // does not delete entries from it. Only a new requested ID misses the map.
  const hostDetails = new Map();
  const hostOpen = async (id) => {
    if (!hostDetails.has(id)) hostDetails.set(id, await r.plugin.playlist({ id }));
    return hostDetails.get(id);
  };
  const firstCard = (await r.plugin.playlists()).find((card) => card.name === "我喜欢的音乐");
  assert.equal(firstCard.id, "555");
  const startupDetail = await hostOpen(firstCard.id);
  assert.deepEqual(Array.from(startupDetail.tracks, (t) => t.id), ["1", "2", "3"]);

  await r.plugin.like({ id: "4", on: true });
  const afterLike = (await r.plugin.playlists()).find((card) => card.name === "我喜欢的音乐");
  assert.equal(afterLike.id, "liked-songs:1:555");
  assert.equal(afterLike.trackCount, 4);
  assert.deepEqual(Array.from((await hostOpen("555")).tracks, (t) => t.id), ["1", "2", "3"], "宿主旧内存项不需要被它自己的失效接口清除");
  const freshDetail = await hostOpen(afterLike.id);
  assert.equal(freshDetail.id, afterLike.id);
  assert.equal(freshDetail.fixed, true);
  assert.equal(freshDetail.trackCount, 4);
  assert.deepEqual(Array.from(freshDetail.tracks, (t) => t.id), ["4", "1", "2", "3"]);

  await r.plugin.like({ id: "4", on: false });
  const afterUnlike = (await r.plugin.playlists()).find((card) => card.name === "我喜欢的音乐");
  assert.equal(afterUnlike.id, "liked-songs:2:555");
  assert.equal(afterUnlike.trackCount, 3);
  const afterUnlikeDetail = await hostOpen(afterUnlike.id);
  assert.deepEqual(Array.from(afterUnlikeDetail.tracks, (t) => t.id), ["1", "2", "3"]);
});

function cloudRows() {
  return [
    { songId: 1, songName: "Beta Live", fileName: "beta.mp3", artist: "Artist B", album: "Album B", fileSize: 900, addTime: 3000, simpleSong: { id: 11, name: "Beta", dt: 1000, ar: [{ name: "Artist B" }] } },
    { songId: 2, songName: "Alpha Studio", fileName: "alpha.flac", artist: "Artist A", album: "Album A", fileSize: 300, addTime: 1000, simpleSong: { id: 12, name: "Alpha", dt: 2000 } },
    { songId: 3, songName: "Gamma Live", fileName: "gamma.flac", artist: "Artist C", album: "Album C", fileSize: 600, addTime: 4000, simpleSong: { id: 13, name: "Gamma", dt: 3000 } },
    { songId: 4, songName: "本地录音", fileName: "我的录音.flac", artist: "本人", album: "录音", fileSize: 1200, addTime: 2000 },
  ];
}
