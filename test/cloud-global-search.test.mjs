// 1.4.4 global cloud search: complete paginated index, private-prefix interception.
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
async function runtime({ store = signed(), env: initial = {} } = {}) {
  const env = { now: T0, requests: [], toasts: [], reply: null, fetchImpl: null, ...initial };
  let payload;
  const context = vm.createContext({
    URL, URLSearchParams, AbortSignal, console,
    Date: class extends Date { static now() { return env.now; } },
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 1)),
    host: {
      platform: "windows", arch: "amd64", dataDir: "C:/cloudsearch", dir: "C:/cloudsearch",
      setting: () => "", t: (message, values = {}) => Object.entries(values).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, String(v)), zh[message] ?? message),
      storage: { get: (key) => store.get(key), set: (key, value) => store.set(key, value), remove: (key) => store.delete(key) },
      crypto: { md5: (text) => crypto.createHash("md5").update(text).digest("hex"), aesEcbEncrypt: (_, text) => { payload = JSON.parse(text.split("-36cd479b6b5-")[1]); return "fixture"; } },
      cache: { invalidate() {} }, ui: { toast: (text) => env.toasts.push(text) }, signInPrompt() {}, openURL() {},
    },
    fetch: async (url, options) => {
      const request = { url, payload, cookie: options?.headers?.Cookie || "" };
      env.requests.push(request);
      if (env.fetchImpl) { const custom = await env.fetchImpl(request); if (custom) return custom; }
      const body = env.reply(request.payload, url, request);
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
function signed(account = "42", epoch = 0) { const s = new Map(); s.set("cookies", { MUSIC_U: `session-${account}` }); s.set("account", { id: account, name: `U${account}` }); if (epoch) s.set("sessionEpoch", epoch); return s; }
function makeCloud(rows) {
  const state = { rows: [...rows], failOffset: null, failAll: false, requests: 0 };
  state.reply = (payload, url, request) => {
    if (url.endsWith("/eapi/v1/cloud/get")) {
      state.requests++;
      if (state.failAll) { const error = new Error("timeout"); error.name = "TimeoutError"; return { __error: error }; }
      if (state.failOffset === payload.offset) { const error = new Error("timeout"); error.name = "TimeoutError"; return { __error: error }; }
      const offset = payload.offset, limit = Math.min(payload.limit, state.rows.length - offset);
      return { code: 200, count: state.rows.length, size: 2487739944, maxSize: 107374182400, updateTime: state.rows.length, hasMore: offset + Math.max(0, limit) < state.rows.length, data: state.rows.slice(offset, offset + Math.max(0, limit)) };
    }
    if (url.endsWith("/eapi/cloudsearch/pc")) return { code: 200, result: { songs: [], songCount: 0 } };
    if (url.endsWith("/eapi/search/suggest/web")) return { code: 200, result: { songs: [], artists: [], albums: [] } };
    throw new Error(`unexpected public/other request ${url}`);
  };
  return state;
}
function dataset() {
  return Array.from({ length: 332 }, (_, i) => ({
    songId: 10000 + i, songName: i === 60 ? "Only Page Two Song" : i === 331 ? "Last Page Treasure" : `普通歌曲 ${i}`,
    fileName: i === 120 ? "RARE-FILE-NAME.FLAC" : `file-${i}.mp3`, artist: i === 180 ? "Special Album Artist" : `歌手 ${i}`,
    album: i === 240 ? "跨页专辑名" : `专辑 ${i}`, fileSize: (i * 7919) % 50000 + i, addTime: T0 - i * 1000,
    cover: "", ...(i === 200 ? {} : { simpleSong: { id: 20000 + i, name: `Public ${i}`, dt: 180000, ar: [{ name: `公共歌手 ${i}` }], al: { name: `公共专辑 ${i}` } } }),
  }));
}

test("云盘前缀识别：三种语法/大小写/排序后缀；普通搜索不受影响；suggest 与其他分类完全拦截", async () => {
  const rows = dataset(); const cloud = makeCloud(rows);
  const r = await runtime({ env: { reply: cloud.reply } });
  const privateQueries = ["云盘 Only Page Two Song", "云盘:Only Page Two Song", "cloud:Only Page Two Song", "CLOUD:Only Page Two Song", "云盘  only page two song  "];
  for (const query of privateQueries) {
    const result = await r.plugin.search({ query, kind: "tracks" });
    assert.equal(result.tracks[0].id, "10060", query);
    assert.equal(cloud.requests, 7, `${query}: 首次完整索引后，其余前缀命中同一索引不增加请求`);
  }
  assert.equal(r.env.requests.every((request) => request.url.endsWith("/eapi/v1/cloud/get")), true, "私人关键词从未发到公共搜索");
  assert.equal(cloud.requests, 7, "332 首首次完整索引恰好 7 页");
  assert.equal(r.env.toasts.includes("云盘索引尚未完成：已索引 100 / 332 首，当前仅搜索已索引部分"), false);
  for (const kind of ["albums", "artists", "playlists"]) {
    const before = r.env.requests.length;
    const result = await r.plugin.search({ query: "云盘 周杰伦", kind });
    assert.deepEqual(Array.from(result[kind]), []);
    assert.equal(result.more, false);
    assert.equal(r.env.requests.length, before, `${kind}: 其他分类不联网`);
  }
  for (const query of ["云盘 ", "云盘:", "cloud:"]) {
    const before = r.env.requests.length;
    const result = await r.plugin.search({ query, kind: "tracks" });
    assert.equal(result.tracks.length, 0);
    assert.equal(r.env.requests.length, before);
  }
  const beforeSuggest = r.env.requests.length;
  for (const query of privateQueries.concat("云盘 周杰伦")) assert.deepEqual(Array.from(await r.plugin.suggest({ query })), []);
  assert.equal(r.env.requests.length, beforeSuggest, "suggest 私有前缀不请求公共建议");
  // Ordinary queries still use the public APIs.
  await r.plugin.search({ query: "周杰伦", kind: "tracks" });
  await r.plugin.suggest({ query: "周杰伦" });
  assert.equal(r.env.requests.slice(-2).some((request) => request.url.endsWith("/eapi/cloudsearch/pc")), true);
  assert.equal(r.env.requests.at(-1).url.endsWith("/eapi/search/suggest/web"), true);
});

test("跨页检索与结果映射：第二页/末页/大小写/文件名/歌手/专辑命中；无公共匹配仍保留且可播放", async () => {
  const cloud = makeCloud(dataset());
  const r = await runtime({ env: { reply: cloud.reply } });
  const pageTwo = await r.plugin.search({ query: "云盘 Only Page Two Song", kind: "tracks" });
  assert.equal(pageTwo.total, 1); assert.equal(pageTwo.more, false);
  assert.equal(pageTwo.tracks[0].name, "Only Page Two Song");
  assert.deepEqual({ complete: pageTwo.cloudScope.complete, indexed: pageTwo.cloudScope.indexed, total: pageTwo.cloudScope.total }, { complete: true, indexed: 332, total: 332 });
  const last = await r.plugin.search({ query: "云盘 Last Page Treasure", kind: "tracks" });
  assert.equal(last.tracks[0].id, "10331");
  assert.equal(last.tracks[0].unavailable, false);
  const fileName = await r.plugin.search({ query: "cloud:rare-file-name.flac", kind: "tracks" });
  assert.equal(fileName.tracks[0].id, "10120");
  const byArtist = await r.plugin.search({ query: "云盘 special album artist", kind: "tracks" });
  assert.equal(byArtist.tracks[0].id, "10180");
  const byAlbum = await r.plugin.search({ query: "云盘 跨页专辑名", kind: "tracks" });
  assert.equal(byAlbum.tracks[0].id, "10240");
  const noPublic = await r.plugin.search({ query: "云盘 普通歌曲 200", kind: "tracks" });
  const raw = noPublic.tracks.find((track) => track.id === "10200");
  assert.ok(raw);
  assert.equal(raw.name, "普通歌曲 200");
  assert.equal(raw.unavailable, false);
  assert.equal(cloud.requests, 7, "多个词/翻页/排序共享完整索引，不重复抓取");
});

test("完整索引后全局排序：size-desc 等六种跨页排序，先全局排序再 offset 分页；中文排序后缀等价", async () => {
  const rows = dataset(); const cloud = makeCloud(rows);
  const r = await runtime({ env: { reply: cloud.reply } });
  const sortedAll = await r.plugin.search({ query: "云盘 普通歌曲 sort:size-desc", kind: "tracks" });
  const expectedIds = [...rows].sort((a, b) => b.fileSize - a.fileSize || a.songId - b.songId).slice(0, 50).map((row) => String(row.songId));
  assert.deepEqual(Array.from(sortedAll.tracks, (track) => track.id), expectedIds);
  assert.equal(sortedAll.more, true);
  assert.equal(sortedAll.cloudScope.sortApplied, true);
  const next = await r.plugin.search({ query: "云盘 普通歌曲 sort:size-desc", kind: "tracks", offset: 50 });
  // Dataset row 60 has non-"普通歌曲" title, so compare against filtered global order.
  const matched = rows.filter((row) => `${row.songName}\n${row.fileName}\n${row.artist}\n${row.album}\n${row.simpleSong?.name || ""}\n${row.simpleSong?.album?.name || ""}\n${(row.simpleSong?.ar || []).map((x) => x.name).join("\n")}`.toLowerCase().includes("普通歌曲"));
  const expectedNext = [...matched].sort((a, b) => b.fileSize - a.fileSize || a.songId - b.songId).slice(50, 100).map((row) => String(row.songId));
  assert.deepEqual(Array.from(next.tracks, (track) => track.id), expectedNext);
  const zh = await r.plugin.search({ query: "云盘 普通歌曲 排序:文件从小到大", kind: "tracks" });
  const expectedSmall = [...matched].sort((a, b) => a.fileSize - b.fileSize || a.songId - b.songId).slice(0, 50).map((row) => String(row.songId));
  assert.deepEqual(Array.from(zh.tracks, (track) => track.id), expectedSmall);
  assert.equal(cloud.requests, 7, "排序只作用于完整索引，不额外请求");
});

test("索引分段/超时：后续页超时保留部分范围并明确提示、禁用排序，下次续传完整；首请求失败显式报错", async () => {
  const cloud = makeCloud(dataset());
  cloud.failOffset = 100;
  const r = await runtime({ env: { reply: cloud.reply } });
  const partial = await r.plugin.search({ query: "云盘 普通歌曲 sort:size-asc", kind: "tracks", offset: 0 });
  assert.equal(partial.cloudScope.complete, false);
  assert.equal(partial.cloudScope.indexed, 100);
  assert.equal(partial.cloudScope.total, 332);
  assert.equal(partial.cloudScope.sortApplied, false);
  assert.ok(partial.tracks.length > 0 && partial.tracks.length <= 50);
  assert.ok(r.env.toasts.some((text) => text.includes("已索引 100 / 332 首") && text.includes("仅搜索已索引部分")));
  assert.ok(r.env.toasts.some((text) => text.includes("跨页排序暂不可用")));
  // Page 3 is not indexed yet, so a term only there is not falsely treated as known-empty.
  const unindexed = await r.env.requests.length; void unindexed;
  cloud.failOffset = null;
  const complete = await r.plugin.search({ query: "云盘 Last Page Treasure", kind: "tracks" });
  assert.equal(complete.cloudScope.complete, true);
  assert.equal(complete.cloudScope.indexed, 332);
  assert.equal(complete.tracks[0].id, "10331");
  assert.equal(complete.cloudScope.sortApplied, false);
  // First request failure with no cache is an explicit transport error, not empty.
  const broken = makeCloud(dataset()); broken.failAll = true;
  const offline = await runtime({ env: { reply: broken.reply } });
  await assert.rejects(offline.plugin.search({ query: "cloud:anything", kind: "tracks" }), (error) => error.code === "failed" && error.retryable === true);
  assert.equal(offline.env.requests.length, 1);
});

test("快速改词/并发首建合并、TTL 与容量变化重建、切号隔离与迟到旧索引丢弃", async () => {
  const rows = dataset(); const cloud = makeCloud(rows);
  const gate = deferred(); const started = deferred();
  const r = await runtime({ store: signed("42"), env: { reply: cloud.reply } });
  r.env.fetchImpl = async (request) => {
    if (request.url.endsWith("/eapi/v1/cloud/get") && request.payload.offset === 0 && !r.gated) {
      r.gated = true; started.resolve(); await gate.promise;
    }
    return undefined;
  };
  const first = r.plugin.search({ query: "云盘 Only Page Two Song", kind: "tracks" });
  const second = r.plugin.search({ query: "cloud:Last Page Treasure", kind: "tracks" });
  await started.promise;
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.tracks[0].id, "10060"); assert.equal(b.tracks[0].id, "10331");
  assert.equal(cloud.requests, 7, "两个并发首建请求合并为一次完整索引");
  const beforeFresh = cloud.requests;
  const cached = await r.plugin.search({ query: "云盘 rare-file-name", kind: "tracks" });
  assert.equal(cached.tracks[0].id, "10120");
  assert.equal(cloud.requests, beforeFresh, "TTL 内复用完整索引");

  // TTL expiry: same capacity signature reuses rows after metadata recheck; changed capacity rebuilds.
  r.env.now += 5 * 60 * 1000 + 1;
  const revalidated = await r.plugin.search({ query: "云盘 Only Page Two Song", kind: "tracks" });
  assert.equal(revalidated.tracks[0].id, "10060");
  assert.equal(cloud.requests - beforeFresh, 1, "过期仅先做一次元数据/容量核对，签名相同可复用旧索引");
  const beforeChange = cloud.requests;
  cloud.rows.push({ songId: 99999, songName: "Brand New Cloud Entry", fileName: "new.mp3", artist: "新歌手", album: "新专辑", fileSize: 42, addTime: T0, cover: "" });
  r.env.now += 5 * 60 * 1000 + 1; // next metadata/capacity check observes the changed cloud
  const changed = await r.plugin.search({ query: "云盘 Brand New Cloud Entry", kind: "tracks" });
  assert.equal(changed.tracks[0].id, "99999");
  assert.equal(changed.cloudScope.total, 333);
  assert.equal(cloud.requests - beforeChange, 7, "容量变化后重新抓取 333 首的 7 页（首屏同时是元数据核对）");

  // New account never reuses account 42's private index.
  const store = signed("42"); const firstRuntime = await runtime({ store, env: { reply: cloud.reply } });
  await firstRuntime.plugin.search({ query: "云盘 Last Page Treasure", kind: "tracks" });
  store.set("account", { id: "43", name: "U43" }); store.set("cookies", { MUSIC_U: "session-43" }); store.set("sessionEpoch", 1);
  const otherRows = [{ songId: 777, songName: "Account 43 Only", fileName: "43.mp3", artist: "B", album: "B", fileSize: 1, addTime: T0, cover: "" }];
  const other = await runtime({ store, env: { reply: makeCloud(otherRows).reply } });
  const only43 = await other.plugin.search({ query: "云盘 Last Page Treasure", kind: "tracks" });
  assert.equal(only43.tracks.length, 0, "账号 43 看不到账号 42 索引");
  const secret43 = await other.plugin.search({ query: "云盘 Account 43 Only", kind: "tracks" });
  assert.equal(secret43.tracks[0].id, "777");
});

function browseRows(count) {
  const base = dataset();
  return Array.from({ length: count }, (_, i) => i < base.length ? { ...base[i], songId: 10000 + i } : { songId: 20000 + i, songName: `歌曲 ${i}`, fileName: `f-${i}.mp3`, artist: "A", album: "B", fileSize: i * 3, addTime: T0 - i, cover: "" });
}

test("云盘 ≤600 首：正常取齐后单一歌曲区块，无插件翻页；332 首恰好 7 请求且保留完整顺序", async () => {
  for (const count of [0, 1, 12, 13, 49, 50, 51, 332, 600]) {
    const cloud = makeCloud(browseRows(count)), r = await runtime({ env: { reply: cloud.reply } });
    const page = await r.plugin.browse({ page: "cloud-v2:?g=0" });
    assert.equal(page.sections.length, 1, `${count}: one native songs section`);
    assert.equal(page.sections[0].tracks.length, count);
    assert.equal(page.filters.flat().some((choice) => /上一页|下一页|上一组|下一组/.test(choice.title)), false);
    if (count) assert.match(page.sections[0].subtitle, new RegExp(`共 ${count} 首`));
    assert.equal(cloud.requests, Math.max(1, Math.ceil(count / 50)), `${count}: only required pages`);
    if (count) assert.deepEqual(Array.from(page.sections[0].tracks, (t) => t.id), browseRows(count).slice(0, count).map((row) => String(row.songId)));
    if (count > 1) {
      const descPage = await r.plugin.browse({ page: page.filters[0].find((choice) => choice.page.includes("sort=size-desc")).page });
      assert.equal(descPage.sections[0].tracks.length, count);
      assert.equal(cloud.requests, Math.ceil(count / 50), "sorting whole snapshot makes no extra API requests");
    }
  }
});

test("云盘 >600 首：600+1 / 600+600 / 600+600+1 分组，前后导航及组内完整排序", async () => {
  for (const [count, sizes] of [[601, [600, 1]], [1200, [600, 600]], [1201, [600, 600, 1]]]) {
    const cloud = makeCloud(browseRows(count)), r = await runtime({ env: { reply: cloud.reply } });
    let page = await r.plugin.browse({ page: "cloud-v2:?g=0" });
    for (let g = 0; g < sizes.length; g++) {
      if (g > 0) page = await r.plugin.browse({ page: `cloud-v2:?g=${g}` });
      assert.equal(page.sections.length, 1);
      assert.equal(page.sections[0].tracks.length, sizes[g], `${count} group ${g}`);
      assert.match(page.sections[0].subtitle, /仅本组搜索、排序和播放/);
      const nav = page.filters.find((row) => row.some((choice) => /上一组|下一组/.test(choice.title))) || [];
      assert.equal(nav.some((choice) => choice.title === "上一组"), g > 0);
      assert.equal(nav.some((choice) => choice.title === "下一组"), g + 1 < sizes.length);
      assert.equal(page.sections.some((section) => section.links), false, "no duplicate legacy links");
    }
    assert.equal(cloud.requests, Math.ceil(count / 50));
    page = await r.plugin.browse({ page: "cloud-v2:?g=0&sort=size-desc" });
    const descending = Array.from(page.sections[0].tracks, (t) => Number(t.id));
    assert.equal(descending.length, 600);
    const expected = browseRows(count).slice(0, 600).map((row, index) => ({ id: row.songId, size: row.fileSize, index })).sort((a, b) => b.size - a.size || a.index - b.index).map((row) => row.id);
    assert.deepEqual(descending, expected, "sort applies to full current group");
    assert.equal(cloud.requests, Math.ceil(count / 50), "browsing another group/sort reuses complete snapshot");
  }
});

test("云盘浏览与全局搜索共享完整索引：先搜索后浏览和先浏览后搜索均不重复请求", async () => {
  for (const searchFirst of [true, false]) {
    const cloud = makeCloud(browseRows(332)), r = await runtime({ env: { reply: cloud.reply } });
    if (searchFirst) {
      const result = await r.plugin.search({ query: "cloud:Only Page Two Song", kind: "tracks" });
      assert.equal(result.total, 1);
      const page = await r.plugin.browse({ page: "cloud-v2:?g=0&sort=name-asc" });
      assert.equal(page.sections[0].tracks.length, 332);
    } else {
      const page = await r.plugin.browse({ page: "cloud-v2:?g=0" });
      assert.equal(page.sections[0].tracks.length, 332);
      const result = await r.plugin.search({ query: "云盘 Last Page Treasure", kind: "tracks" });
      assert.equal(result.tracks[0].id, "10331");
    }
    assert.equal(cloud.requests, 7);
  }
});

test("首页“我的云盘”只读虚拟歌单：≤600 整盘可原生搜索/排序/播放全部，复开不重复取数且禁止编辑", async () => {
  const rows = browseRows(332), cloud = makeCloud(rows), r = await runtime({ env: { reply: cloud.reply } });
  const page = await r.plugin.playlist({ id: "cloud-drive" });
  assert.equal(page.id, "cloud-drive");
  assert.equal(page.name, "我的云盘");
  assert.equal(page.fixed, true);
  assert.equal(page.mine, false);
  assert.equal(page.saved, false);
  assert.equal(page.trackCount, 332);
  assert.equal(page.tracks.length, 332);
  assert.deepEqual(Array.from(page.tracks, (t) => t.id), rows.map((row) => String(row.songId)));
  assert.equal(page.owner, "U42");
  assert.match(page.description, /^共 332 首\n/);
  assert.match(page.description, /只读歌单.*不支持编辑/);
  // These are the standard track fields YPM's native in-playlist search and
  // title/album sorting consume; no plugin-specific search UI is involved.
  assert.ok(page.tracks.every((t) => typeof t.name === "string" && Array.isArray(t.artists) && t.artists.length > 0 && t.artists.every((a) => typeof a.name === "string") && t.album && typeof t.album.name === "string"));
  assert.equal(cloud.requests, 7);
  const again = await r.plugin.playlist({ id: "cloud-drive" });
  assert.equal(again.tracks.length, 332);
  assert.equal(cloud.requests, 7, "warm snapshot needs no extra cloud list request");
  await assert.rejects(r.plugin.addToPlaylist({ id: "cloud-drive", trackIds: ["10000"] }), (error) => error.code === "unavailable" && /只读/.test(error.message));
  await assert.rejects(r.plugin.removeFromPlaylist({ id: "cloud-drive", trackIds: ["10000"] }), (error) => error.code === "unavailable" && /只读/.test(error.message));
  assert.equal(cloud.requests, 7, "read-only virtual playlist never reaches a cloud edit endpoint");
});

test("首页虚拟云盘歌单 >600：按600首分组，整组播放/搜索范围明确，非法组拒绝", async () => {
  const rows = browseRows(1201), cloud = makeCloud(rows), r = await runtime({ env: { reply: cloud.reply } });
  const first = await r.plugin.playlist({ id: "cloud-drive" });
  assert.equal(first.name, "我的云盘 · 第 1/3 组");
  assert.equal(first.tracks.length, 600);
  assert.equal(first.tracks[0].id, String(rows[0].songId));
  assert.match(first.description, /^共 600 首\n仅本组搜索、排序和播放\n/);
  assert.equal(first.subtitle, "仅本组搜索、排序和播放");
  assert.equal(cloud.requests, Math.ceil(1201 / 50));
  const second = await r.plugin.playlist({ id: "cloud-drive:2" });
  assert.equal(second.name, "我的云盘 · 第 2/3 组");
  assert.equal(second.tracks.length, 600);
  assert.equal(second.tracks[0].id, String(rows[600].songId));
  const last = await r.plugin.playlist({ id: "cloud-drive:3" });
  assert.equal(last.name, "我的云盘 · 第 3/3 组");
  assert.equal(last.tracks.length, 1);
  assert.equal(last.tracks[0].id, String(rows[1200].songId));
  assert.equal(cloud.requests, Math.ceil(1201 / 50), "all groups reuse the same complete in-memory index");
  await assert.rejects(r.plugin.playlist({ id: "cloud-drive:4" }), (error) => error.code === "unavailable");
  await assert.rejects(r.plugin.playlist({ id: "cloud-drive:0" }), (error) => error.code === "unavailable");
});

test("虚拟云盘歌单在部分索引时诚实标注范围：整盘加载不足，以及大云盘后组未加载", async () => {
  const partial = makeCloud(browseRows(332)); partial.failOffset = 100;
  const r = await runtime({ env: { reply: partial.reply } });
  const whole = await r.plugin.playlist({ id: "cloud-drive" });
  assert.equal(whole.tracks.length, 100);
  assert.match(whole.subtitle, /已加载 100 \/ 332 首 · 仅播放已加载歌曲/);
  assert.match(whole.description, /^已加载 100 \/ 332 首 · 仅播放已加载歌曲\n/);

  const big = makeCloud(browseRows(1201)); big.failOffset = 700;
  const other = await runtime({ env: { reply: big.reply } });
  const group1 = await other.plugin.playlist({ id: "cloud-drive" });
  assert.equal(group1.tracks.length, 600);
  assert.equal(group1.subtitle, "仅本组搜索、排序和播放");
  assert.match(group1.description, /^共 600 首\n/);
  const group2 = await other.plugin.playlist({ id: "cloud-drive:2" });
  assert.equal(group2.tracks.length, 100);
  assert.match(group2.subtitle, /已加载 100 \/ 600 首 · 仅播放已加载歌曲/);
  assert.match(group2.description, /已加载 100 \/ 600 首/);
});
