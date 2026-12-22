// 资料库 library 导出：tracks/albums 委托与包装，artists 聚合、头像补全与缓存。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";

// vm 上下文里的对象原型属于另一个 realm，先 JSON 化再做严格比较。
const json = (x) => JSON.parse(JSON.stringify(x));

const root = fileURLToPath(new URL("../", import.meta.url));

async function runtime() {
  const store = new Map();
  const requests = [];
  let payload;
  const env = { status: 200, statusFor: null, reply: null, hold: null, timeouts: [] };
  const context = vm.createContext({
    URL, URLSearchParams, console,
    // 记下每次 AbortSignal.timeout 的毫秒数，才钉得住各接口的请求超时。
    AbortSignal: new Proxy(AbortSignal, {
      get(target, prop) {
        if (prop === "timeout") return (ms) => { env.timeouts.push(ms); return AbortSignal.timeout(ms); };
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
    Date: class extends Date { static now() { return env.now ?? Date.now(); } },
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 1)),
    host: {
      setting: () => "",
      t: (message) => message,
      storage: { get: (key) => store.get(key), set: (key, value) => store.set(key, value), remove: (key) => store.delete(key) },
      crypto: { md5: () => "fixture", aesEcbEncrypt: (_, text) => { payload = JSON.parse(text.split("-36cd479b6b5-")[1]); return "fixture"; } },
      signInPrompt: () => {},
    },
    fetch: async (url) => {
      // 并发调用会覆盖共享的 payload，进入时同步快照。
      const params = payload;
      requests.push({ url, payload: params });
      // 让并发真正重叠，才量得到 in-flight 峰值。
      env.inflight = (env.inflight || 0) + 1;
      env.peak = Math.max(env.peak || 0, env.inflight);
      // 测试用：按条件卡住响应，制造重叠的轮次或切号窗口。
      if (env.hold && env.hold.test(url, params)) await (env.hold.gate ? env.hold.gate(Number(params.id)) : env.hold.promise);
      await new Promise((resolve) => setTimeout(resolve, 1));
      env.inflight--;
      if (url.includes("head/info")) env.avatarDone = (env.avatarDone || 0) + 1;
      const body = env.reply ? env.reply(params, url) : { code: 200 };
      const status = env.statusFor ? env.statusFor(url) : env.status;
      return { ok: status === 200, status, headers: { getSetCookie: () => [] }, json: async () => body };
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
  return { env, store, requests, plugin: main.namespace, models: modules.get(path.join(root, "models.js")).namespace };
}

function login(r) {
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
}

// 红心歌单 555：101(甲)、102(乙+群星) 随歌单详情返回，103(甲) 走歌曲详情补齐。
function likedReply(version) {
  return (p, url) => {
    if (url.endsWith("/eapi/user/playlist")) {
      return { code: 200, more: false, playlist: [{ id: 555, specialType: 5, creator: { userId: 42 } }] };
    }
    if (url.endsWith("/eapi/v6/playlist/detail")) {
      const ids = version === 1 ? [101, 102, 103] : [104, 101, 102, 103];
      const tracks = [
        { id: 101, name: "歌一", ar: [{ id: 11, name: "歌手甲" }], al: { id: 1, name: "专辑一", picUrl: "http://p1.music.126.net/al1.jpg" }, dt: 1000 },
        { id: 102, name: "歌二", ar: [{ id: 22, name: "歌手乙" }, { id: 0, name: "群星" }], al: { id: 2, name: "专辑二" }, dt: 1000 },
        ...(version === 1 ? [] : [{ id: 104, name: "歌四", ar: [{ id: 33, name: "歌手丙" }], al: { id: 3, name: "专辑三" }, dt: 1000 }]),
      ].filter((x) => ids.includes(x.id));
      return {
        code: 200,
        playlist: { id: 555, specialType: 5, trackCount: ids.length, tracks, trackIds: ids.map((id, i) => ({ id, at: 1730000000000 - i * 1000 })) },
        privileges: [],
      };
    }
    if (url.endsWith("/eapi/v3/song/detail")) {
      return { code: 200, songs: [{ id: 103, name: "歌三", ar: [{ id: 11, name: "歌手甲" }], al: { id: 1, name: "专辑一" }, dt: 1000 }], privileges: [] };
    }
    if (url.endsWith("/eapi/radio/like")) return { code: 200 };
    if (url.endsWith("/eapi/artist/head/info/get")) {
      return { code: 200, data: { artist: { id: Number(p.id), name: "名字", avatar: `http://p1.music.126.net/avatar-${p.id}.jpg`, cover: "http://p1.music.126.net/cover.jpg" } } };
    }
    throw new Error(`unexpected url: ${url}`);
  };
}

const avatarCalls = (r) => r.requests.filter((q) => q.url.endsWith("/eapi/artist/head/info/get"));

test("无效艺人编号 0 归一为空，正常编号不受影响", async () => {
  const r = await runtime();
  assert.deepEqual(json(r.models.artist({ id: 0, name: "群星" })), { id: "", name: "群星", imageUrl: "" });
  assert.equal(r.models.artist({ id: 105 }).id, "105");
  assert.equal(r.models.artist({}).id, "");
});

test("资料库 tracks/albums 委托现有数据源并包装分页标志", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/album/sublist")) {
      return { code: 200, data: [{ id: 9, name: "收藏专辑", picUrl: "http://p1.music.126.net/al.jpg", artists: [{ id: 11, name: "歌手甲" }], size: 3 }] };
    }
    return likedReply(1)(p, url);
  };
  const tracks = await r.plugin.library({ kind: "tracks", offset: 0 });
  assert.equal(json(tracks.tracks.map((t) => t.id)).join(","), "101,102,103");
  assert.equal(tracks.more, false);

  const albums = await r.plugin.library({ kind: "albums", offset: 0 });
  assert.equal(albums.albums[0].id, "9");
  assert.equal(albums.albums[0].saved, true);
  assert.equal(albums.more, false);

  const empty = await r.plugin.library({ kind: "playlists", offset: 0 });
  assert.deepEqual(json(empty.playlists), []);
  assert.equal(empty.more, false);
});

test("资料库艺人按频次聚合真实头像，无效编号按名字聚合且不请求头像", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = likedReply(1);
  const page = await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(page.more, false);
  assert.deepEqual(json(page.artists.map((a) => [a.id, a.name])), [["11", "歌手甲"], ["22", "歌手乙"], ["", "群星"]]);
  // 头像换成 https 并带上 176 方形的缩略参数。
  assert.equal(page.artists[0].imageUrl, "https://p1.music.126.net/avatar-11.jpg?param=176y176");
  assert.equal(page.artists[1].imageUrl, "https://p1.music.126.net/avatar-22.jpg?param=176y176");
  assert.equal(page.artists[2].imageUrl, "");
  // 头像走官方客户端的轻量接口，且只对有编号的艺人请求。
  assert.deepEqual(json(avatarCalls(r).map((q) => q.payload.id)), ["11", "22"]);
  assert.ok(avatarCalls(r).every((q) => q.url === "https://interface3.music.163.com/eapi/artist/head/info/get"));
  const stored = r.store.get("libraryAvatars:42");
  assert.deepEqual(json(Object.keys(stored).sort()), ["11", "22"]);
  assert.equal(stored["11"].url, "https://p1.music.126.net/avatar-11.jpg");
  assert.equal(stored["22"].url, "https://p1.music.126.net/avatar-22.jpg");

  // 聚合与头像都命中缓存：翻页和刷新不再发任何请求。
  const before = r.requests.length;
  const again = await r.plugin.library({ kind: "artists", offset: 0 });
  const tail = await r.plugin.library({ kind: "artists", offset: 50 });
  assert.equal(r.requests.length, before);
  assert.equal(again.artists[0].imageUrl, page.artists[0].imageUrl);
  assert.deepEqual(json(tail), { artists: [], more: false });
});

test("红心新歌后重建聚合，已缓存的头像不再请求", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = likedReply(1);
  await r.plugin.library({ kind: "artists", offset: 0 });
  r.env.reply = likedReply(2);
  await r.plugin.like({ id: "104", on: true });
  const page = await r.plugin.library({ kind: "artists", offset: 0 });
  // 频次降序、同频次按先出现顺序：甲有两首居首，丙在乙之前加入。
  assert.deepEqual(json(page.artists.map((a) => a.name)), ["歌手甲", "歌手丙", "歌手乙", "群星"]);
  assert.equal(page.artists[1].imageUrl, "https://p1.music.126.net/avatar-33.jpg?param=176y176");
  assert.deepEqual(json(avatarCalls(r).map((q) => q.payload.id)), ["11", "22", "33"]);
});

test("头像请求失败不写缓存，下次刷新重试成功", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = likedReply(1);
  r.env.statusFor = (url) => (url.includes("head/info") ? 503 : 200);
  const failed = await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(failed.artists[0].imageUrl, "");
  assert.equal(r.store.has("libraryAvatars:42"), false);

  r.env.statusFor = null;
  const retry = await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(retry.artists[0].imageUrl, "https://p1.music.126.net/avatar-11.jpg?param=176y176");
  assert.deepEqual(json(avatarCalls(r).map((q) => q.payload.id)), ["11", "22", "11", "22"]);
});

test("200 但缺少艺人结构按失败处理：不缓存，下次刷新重试", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/artist/head/info/get")) return { code: 200 };
    return likedReply(1)(p, url);
  };
  const first = await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(first.artists[0].imageUrl, "");
  assert.equal(r.store.has("libraryAvatars:42"), false);

  r.env.reply = likedReply(1);
  const retry = await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(retry.artists[0].imageUrl, "https://p1.music.126.net/avatar-11.jpg?param=176y176");
  assert.deepEqual(json(avatarCalls(r).map((q) => q.payload.id)), ["11", "22", "11", "22"]);
});

// count 首歌、每首一个独立艺人（1000+i），credit 不带头像：全部待补。
function manyArtistsReply(count, { failIds = new Set() } = {}) {
  const tracks = Array.from({ length: count }, (_, i) => ({
    id: 5000 + i, name: `歌${i}`, ar: [{ id: 1000 + i, name: `歌手${i}` }],
    al: { id: 1, name: "专辑", picUrl: "http://p1.music.126.net/al.jpg" }, dt: 1000,
  }));
  return (p, url) => {
    if (url.endsWith("/eapi/user/playlist")) {
      return { code: 200, more: false, playlist: [{ id: 555, specialType: 5, creator: { userId: 42 } }] };
    }
    if (url.endsWith("/eapi/v6/playlist/detail")) {
      return {
        code: 200,
        playlist: { id: 555, specialType: 5, trackCount: count, tracks, trackIds: tracks.map((x, i) => ({ id: x.id, at: 1730000000000 - i * 1000 })) },
        privileges: [],
      };
    }
    if (url.endsWith("/eapi/artist/head/info/get")) {
      // 缺 data.artist 等价线上 200 空 body，按失败处理。
      if (failIds.has(Number(p.id))) return { code: 200 };
      return { code: 200, data: { artist: { id: Number(p.id), name: "名字", avatar: `http://p1.music.126.net/avatar-${p.id}.jpg` } } };
    }
    throw new Error(`unexpected url: ${url}`);
  };
}

// 模拟 App v3.1.1：从 offset 0 一路翻到 more === false。
async function pumpAllArtists(r) {
  const artists = [];
  for (let offset = 0; ; offset += 50) {
    const page = await r.plugin.library({ kind: "artists", offset });
    artists.push(...page.artists);
    if (!page.more) break;
  }
  return artists;
}

// 轮询到条件成立，避免依赖固定时序。
async function waitFor(predicate) {
  for (let i = 0; i < 200 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(predicate(), "等待条件超时");
}

// 卡住某个艺人的头像响应。
const holdAvatar = (artistId, promise) => ({
  test: (url, params) => url.includes("head/info") && Number(params.id) === artistId,
  promise,
});

test("一次刷新把整张艺人表的头像补齐，后续刷新不再发请求", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = manyArtistsReply(151);

  const first = await pumpAllArtists(r);
  assert.equal(first.length, 151);
  assert.deepEqual(
    json(avatarCalls(r).map((q) => Number(q.payload.id))),
    Array.from({ length: 151 }, (_, i) => 1000 + i),
  );
  assert.equal(first.filter((a) => a.imageUrl).length, 151);
  assert.ok(r.env.peak <= 10, `并发峰值 ${r.env.peak} 超过 10`);

  const before = avatarCalls(r).length;
  await pumpAllArtists(r);
  assert.equal(avatarCalls(r).length, before);
  assert.equal(new Set(avatarCalls(r).map((q) => q.payload.id)).size, 151);
});

test("失败的艺人不进持久缓存，下一次刷新只重试它们", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = manyArtistsReply(151, { failIds: new Set(Array.from({ length: 60 }, (_, i) => 1000 + i)) });
  const ids = (from, count) => Array.from({ length: count }, (_, i) => from + i);

  // 一次刷新把 151 个都试一遍，失败的不落盘。
  const first = await pumpAllArtists(r);
  assert.deepEqual(json(avatarCalls(r).map((q) => Number(q.payload.id))), ids(1000, 151));
  assert.equal(first.filter((a) => a.imageUrl).length, 91);
  const cached = Object.keys(r.store.get("libraryAvatars:42")).map(Number).sort((x, y) => x - y);
  assert.deepEqual(json(cached), ids(1060, 91));

  // 下一次刷新只重试失败过的那 60 个。
  const second = await pumpAllArtists(r);
  assert.deepEqual(json(avatarCalls(r).slice(151).map((q) => Number(q.payload.id))), ids(1000, 60));
  assert.equal(second.filter((a) => a.imageUrl).length, 91);
});

test("红心中间换歌后重建聚合", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = likedReply(1);
  await r.plugin.library({ kind: "artists", offset: 0 });

  // [101,102,103] → [101,104,103]：长度、首尾 id 都不变，只有中间换了。
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/v6/playlist/detail")) {
      return {
        code: 200,
        playlist: {
          id: 555, specialType: 5, trackCount: 3,
          tracks: [
            { id: 101, name: "歌一", ar: [{ id: 11, name: "歌手甲" }], al: { id: 1, name: "专辑一", picUrl: "http://p1.music.126.net/al1.jpg" }, dt: 1000 },
            { id: 104, name: "歌四", ar: [{ id: 33, name: "歌手丙" }], al: { id: 3, name: "专辑三" }, dt: 1000 },
            { id: 103, name: "歌三", ar: [{ id: 11, name: "歌手甲" }], al: { id: 1, name: "专辑一" }, dt: 1000 },
          ],
          trackIds: [{ id: 101, at: 1730000000000 }, { id: 104, at: 1729999999000 }, { id: 103, at: 1729999998000 }],
        },
        privileges: [],
      };
    }
    return likedReply(1)(p, url);
  };
  await r.plugin.like({ id: "102", on: false });
  await r.plugin.like({ id: "104", on: true });

  const page = await r.plugin.library({ kind: "artists", offset: 0 });
  assert.deepEqual(json(page.artists.map((a) => a.name)), ["歌手甲", "歌手丙"]);
  // 只有新出现的艺人丙要头像，甲乙的头像已在缓存里。
  assert.deepEqual(json(avatarCalls(r).map((q) => q.payload.id)), ["11", "22", "33"]);

  // 内容没变就不再重建，也不再发请求。
  const before = r.requests.length;
  await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(r.requests.length, before);
});

test("加载中再次触发 offset 0 不重复发头像请求", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = manyArtistsReply(151);
  let release;
  r.env.hold = holdAvatar(1000, new Promise((resolve) => { release = resolve; }));

  // 第一路：发出第一批 10 个头像请求，其中 9 个已完成、1000 还卡着。
  const first = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => avatarCalls(r).length === 10 && r.env.avatarDone === 9);

  // 第二路：加载中再次触发 offset 0（新一轮）。它的第一批全是内存命中与在飞 join，卡在 1000 上，
  // 所以放行前不会再发任何请求。
  const second = r.plugin.library({ kind: "artists", offset: 0 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const during = avatarCalls(r).map((q) => q.payload.id);
  assert.equal(during.length, 10);
  assert.equal(new Set(during).size, during.length);

  release();
  const [a, b] = await Promise.all([first, second]);
  const after = avatarCalls(r).map((q) => q.payload.id);
  assert.equal(new Set(after).size, after.length);
  // 两路都拿到头像：第二路复用第一路的请求结果，而不是自己再问一遍。
  assert.equal(a.artists[0].imageUrl, "https://p1.music.126.net/avatar-1000.jpg?param=176y176");
  assert.equal(b.artists[0].imageUrl, "https://p1.music.126.net/avatar-1000.jpg?param=176y176");

  // 落盘并淘汰请求表之后再来一轮：靠持久缓存兜底，已解决的艺人不会被重发。
  await r.plugin.library({ kind: "artists", offset: 0 });
  const third = avatarCalls(r).map((q) => q.payload.id);
  assert.equal(new Set(third).size, third.length);
});

// 两个账号各有一张红心歌单：42 → 555（歌手 11/22），7 → 777（歌手 2001/2002）。
function twoAccountsReply(p, url) {
  if (url.endsWith("/eapi/user/playlist")) {
    const uid = Number(p.uid);
    return { code: 200, more: false, playlist: [{ id: uid === 42 ? 555 : 777, specialType: 5, creator: { userId: uid } }] };
  }
  if (url.endsWith("/eapi/v6/playlist/detail")) {
    const tracks = Number(p.id) === 555
      ? [
        { id: 101, name: "歌一", ar: [{ id: 11, name: "歌手甲" }], al: { id: 1, name: "专辑一" }, dt: 1000 },
        { id: 102, name: "歌二", ar: [{ id: 22, name: "歌手乙" }], al: { id: 2, name: "专辑二" }, dt: 1000 },
      ]
      : [
        { id: 201, name: "歌甲", ar: [{ id: 2001, name: "歌手丙" }], al: { id: 3, name: "专辑三" }, dt: 1000 },
        { id: 202, name: "歌乙", ar: [{ id: 2002, name: "歌手丁" }], al: { id: 4, name: "专辑四" }, dt: 1000 },
      ];
    return {
      code: 200,
      playlist: { id: Number(p.id), specialType: 5, trackCount: tracks.length, tracks, trackIds: tracks.map((x, i) => ({ id: x.id, at: 1730000000000 - i * 1000 })) },
      privileges: [],
    };
  }
  if (url.endsWith("/eapi/artist/head/info/get")) {
    return { code: 200, data: { artist: { id: Number(p.id), name: "名字", avatar: `http://p1.music.126.net/avatar-${p.id}.jpg` } } };
  }
  throw new Error(`unexpected url: ${url}`);
}

// 切号：按 client.js resetSession() 的口径清掉账号级存储，再写入新账号。
function switchAccount(r, id, name) {
  r.store.set("sessionEpoch", (r.store.get("sessionEpoch") || 0) + 1);
  for (const key of ["account", "likedIds", "likedAt", "likedListId", "likedCover"]) r.store.delete(key);
  r.store.set("cookies", { MUSIC_U: `fixture-session-${id}` });
  r.store.set("account", { id, name });
}

// 扫码直接换账号：按 client.js verify() 的口径——只换 cookies/account 并清账号级存储，不动 sessionEpoch。
function switchAccountInPlace(r, id, name) {
  for (const key of ["likedIds", "likedAt", "likedListId", "likedCover"]) r.store.delete(key);
  r.store.set("cookies", { MUSIC_U: `fixture-session-${id}` });
  r.store.set("account", { id, name });
}

test("换账号后不把上一账号的头像带进新账号", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = twoAccountsReply;
  let release;
  r.env.hold = holdAvatar(11, new Promise((resolve) => { release = resolve; }));

  // 账号 42 的一轮：11、22 都在飞，11 被卡住、22 已完成，切号时这一轮还没落盘。
  const stale = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => avatarCalls(r).length === 2 && r.env.avatarDone === 1);

  switchAccount(r, "7", "另一个用户");
  const fresh = await r.plugin.library({ kind: "artists", offset: 0 });
  assert.deepEqual(json(fresh.artists.map((a) => a.id)), ["2001", "2002"]);
  // 新账号只拿到自己的头像：上一账号还在内存里的结果不带进它的持久缓存。
  assert.deepEqual(json(Object.keys(r.store.get("libraryAvatars:7")).sort()), ["2001", "2002"]);

  // 切号前那一轮收尾时，结果只写回它自己的账号。
  release();
  await stale;
  assert.deepEqual(json(Object.keys(r.store.get("libraryAvatars:42")).sort()), ["11", "22"]);
  assert.deepEqual(json(Object.keys(r.store.get("libraryAvatars:7")).sort()), ["2001", "2002"]);
});

// 账号 42 的歌单详情只带回 101，102 要走歌曲详情接口：可被 hold 卡住，制造「补详情期间切号」的窗口。
function twoAccountsSparseReply(p, url) {
  if (url.endsWith("/eapi/v6/playlist/detail") && Number(p.id) === 555) {
    return {
      code: 200,
      playlist: {
        id: 555, specialType: 5, trackCount: 2,
        tracks: [{ id: 101, name: "歌一", ar: [{ id: 11, name: "歌手甲" }], al: { id: 1, name: "专辑一" }, dt: 1000 }],
        trackIds: [{ id: 101, at: 1730000000000 }, { id: 102, at: 1729999999000 }],
      },
      privileges: [],
    };
  }
  if (url.endsWith("/eapi/v3/song/detail")) {
    return { code: 200, songs: [{ id: 102, name: "歌二", ar: [{ id: 22, name: "歌手乙" }], al: { id: 2, name: "专辑二" }, dt: 1000 }], privileges: [] };
  }
  return twoAccountsReply(p, url);
}

test("切号发生在补详情期间时，这一轮不会串到新账号", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = twoAccountsSparseReply;
  let release;
  r.env.hold = { test: (url) => url.includes("song/detail"), promise: new Promise((resolve) => { release = resolve; }) };

  // 账号 42 的一轮卡在补歌曲详情上：还没进头像补全。
  const stale = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => r.requests.some((q) => q.url.includes("song/detail")));

  switchAccount(r, "7", "另一个用户");
  r.env.hold = null;
  const fresh = await r.plugin.library({ kind: "artists", offset: 0 });
  assert.deepEqual(json(fresh.artists.map((a) => a.id)), ["2001", "2002"]);

  release();
  const done = await stale;
  assert.deepEqual(json(done.artists.map((a) => a.id)), ["11", "22"]);
  // 旧账号这一轮只写自己的缓存：新账号表里的结果不被并进来，预算也不记到新账号头上。
  assert.deepEqual(json(Object.keys(r.store.get("libraryAvatars:42")).sort()), ["11", "22"]);
  assert.deepEqual(json(Object.keys(r.store.get("libraryAvatars:7")).sort()), ["2001", "2002"]);
});

// 账号 7 有 151 个艺人（3000+i），账号 42 只有 2 个：用来看新账号的轮次预算有没有被中途重置。
function twoAccountsWideReply(p, url) {
  if (url.endsWith("/eapi/v6/playlist/detail") && Number(p.id) === 777) {
    const tracks = Array.from({ length: 151 }, (_, i) => ({
      id: 7000 + i, name: `歌${i}`, ar: [{ id: 3000 + i, name: `歌手${i}` }],
      al: { id: 1, name: "专辑", picUrl: "http://p1.music.126.net/al.jpg" }, dt: 1000,
    }));
    return {
      code: 200,
      playlist: { id: 777, specialType: 5, trackCount: tracks.length, tracks, trackIds: tracks.map((x, i) => ({ id: x.id, at: 1730000000000 - i * 1000 })) },
      privileges: [],
    };
  }
  return twoAccountsReply(p, url);
}

test("切号发生在补红心快照期间时，不会重置新账号的轮次", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = twoAccountsWideReply;
  let release;
  r.env.hold = { test: (url) => url.includes("v6/playlist/detail"), promise: new Promise((resolve) => { release = resolve; }) };

  // 账号 42 的一轮卡在红心快照上：还没同步轮次。
  const stale = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => r.requests.some((q) => q.url.includes("v6/playlist/detail")));

  switchAccount(r, "7", "另一个用户");
  r.env.hold = null;
  // 账号 7 的第一页：一次刷新把 151 个头像全填完。
  await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(avatarCalls(r).length, 151);

  // 旧调用恢复：不应把模块状态钉回旧账号。
  release();
  await stale;

  // 账号 7 同一轮的续页：整表已填完，不该再发头像请求。
  await r.plugin.library({ kind: "artists", offset: 50 });
  assert.deepEqual(
    json(avatarCalls(r).map((q) => q.payload.id).filter((x) => Number(x) >= 3000).map(Number)),
    Array.from({ length: 151 }, (_, i) => 3000 + i),
  );
});

test("扫码直接换账号（epoch 不变）时也不会重置新账号的轮次", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = twoAccountsWideReply;
  let release;
  r.env.hold = { test: (url) => url.includes("v6/playlist/detail"), promise: new Promise((resolve) => { release = resolve; }) };

  // 账号 42 的一轮卡在红心快照上：还没同步轮次。
  const stale = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => r.requests.some((q) => q.url.includes("v6/playlist/detail")));

  // 扫码直换：sessionEpoch 不变，旧调用的键和模块状态的 epoch 相同。
  switchAccountInPlace(r, "7", "另一个用户");
  r.env.hold = null;
  await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(avatarCalls(r).length, 151);

  release();
  await stale;

  await r.plugin.library({ kind: "artists", offset: 50 });
  assert.deepEqual(
    json(avatarCalls(r).map((q) => q.payload.id).filter((x) => Number(x) >= 3000).map(Number)),
    Array.from({ length: 151 }, (_, i) => 3000 + i),
  );
});

test("重叠轮次写盘不抹掉别的轮次已落盘的条目", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = manyArtistsReply(151);
  let release;
  r.env.hold = holdAvatar(1000, new Promise((resolve) => { release = resolve; }));

  // 这一轮的第一批已派发，被 1000 卡住。
  const round = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => avatarCalls(r).length === 10);

  // 另一轮在批间把 1150 落盘了（本轮预算内不会去取它）。
  const otherAt = Date.now();
  r.store.set("libraryAvatars:42", { 1150: { url: "https://p1.music.126.net/other-1150.jpg", at: otherAt } });

  release();
  await round;
  // 写盘前要重读：不能用开始时的旧视图整表覆盖别的轮次写进去的条目。
  const stored = r.store.get("libraryAvatars:42");
  assert.equal(stored["1150"]?.url, "https://p1.music.126.net/other-1150.jpg");
  assert.equal(stored["1150"]?.at, otherAt);
  assert.equal(Object.keys(stored).length, 151);
});

test("聚合缓存命中时，内存已淘汰且持久条目过期的头像会重新取", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = manyArtistsReply(600);

  // 十轮把 600 个全部取回：内存只留最近 500 个，最早的 1000–1099 被 LRU 淘汰。
  for (let i = 0; i < 10; i++) await r.plugin.library({ kind: "artists", offset: 0 });
  const all = await pumpAllArtists(r);
  assert.equal(all.filter((a) => a.imageUrl).length, 600);

  // 把被淘汰的那 100 个的持久条目标成过期。
  const stored = r.store.get("libraryAvatars:42");
  for (let i = 0; i < 100; i++) stored[1000 + i] = { url: stored[1000 + i].url, at: Date.now() - 8 * 24 * 60 * 60 * 1000 };
  r.store.set("libraryAvatars:42", stored);

  // 红心列表没变：聚合缓存命中、imageUrl 还在，但内存已淘汰、持久条目过期——只有这 100 个要重取。
  const before = avatarCalls(r).length;
  for (let i = 0; i < 2; i++) await r.plugin.library({ kind: "artists", offset: 0 });
  assert.deepEqual(
    json(avatarCalls(r).slice(before).map((q) => Number(q.payload.id)).sort((x, y) => x - y)),
    Array.from({ length: 100 }, (_, i) => 1000 + i),
  );
});

test("歌曲 credit 自带头像的艺人不发头像请求", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/v6/playlist/detail")) {
      return {
        code: 200,
        playlist: {
          id: 555, specialType: 5, trackCount: 1,
          tracks: [{ id: 101, name: "歌一", ar: [{ id: 11, name: "歌手甲", picUrl: "http://p1.music.126.net/credit-11.jpg" }], al: { id: 1, name: "专辑一" }, dt: 1000 }],
          trackIds: [{ id: 101, at: 1730000000000 }],
        },
        privileges: [],
      };
    }
    return likedReply(1)(p, url);
  };
  const first = await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(first.artists[0].imageUrl, "https://p1.music.126.net/credit-11.jpg");
  assert.equal(avatarCalls(r).length, 0);
  // 第二轮走聚合缓存命中：credit 头像不是我们缓存的，不该因此去请求。
  await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(avatarCalls(r).length, 0);
});

test("别的轮次已落盘的条目在批间被复用：不重发，也不刷新写入时间", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = manyArtistsReply(151);
  let release;
  r.env.hold = holdAvatar(1000, new Promise((resolve) => { release = resolve; }));

  // 这一轮的第一批已派发，被 1000 卡住；1011 落在第二批。
  const round = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => avatarCalls(r).length === 10);

  // 另一轮在批间把 1011 落盘并从请求表淘汰：这一轮的第二批只能靠持久缓存兜底。
  const seededAt = Date.now();
  r.store.set("libraryAvatars:42", { 1011: { url: "https://p1.music.126.net/seeded-1011.jpg", at: seededAt } });

  release();
  const page = await round;
  assert.equal(avatarCalls(r).some((q) => q.payload.id === "1011"), false);
  assert.equal(page.artists.find((a) => a.id === "1011").imageUrl, "https://p1.music.126.net/seeded-1011.jpg?param=176y176");
  // 复用已落盘的条目时沿用它自己的写入时间，不当成新写入。
  assert.equal(r.store.get("libraryAvatars:42")["1011"].at, seededAt);
});

test("头像缓存未过期时命中，过期时重新取", async () => {
  const hit = await runtime();
  login(hit);
  hit.env.reply = likedReply(1);
  const seededAt = Date.now();
  hit.store.set("libraryAvatars:42", { 11: { url: "https://p1.music.126.net/cached-11.jpg", at: seededAt } });
  const page = await hit.plugin.library({ kind: "artists", offset: 0 });
  assert.deepEqual(json(avatarCalls(hit).map((q) => q.payload.id)), ["22"]);
  assert.equal(page.artists[0].imageUrl, "https://p1.music.126.net/cached-11.jpg?param=176y176");
  // 过期口径是写入时间：命中不刷新 at。
  assert.equal(hit.store.get("libraryAvatars:42")["11"].at, seededAt);

  const expired = await runtime();
  login(expired);
  expired.env.reply = likedReply(1);
  expired.store.set("libraryAvatars:42", { 11: { url: "https://p1.music.126.net/cached-11.jpg", at: Date.now() - 8 * 24 * 60 * 60 * 1000 } });
  const again = await expired.plugin.library({ kind: "artists", offset: 0 });
  assert.deepEqual(json(avatarCalls(expired).map((q) => q.payload.id)), ["11", "22"]);
  assert.equal(again.artists[0].imageUrl, "https://p1.music.126.net/avatar-11.jpg?param=176y176");
});

test("持久头像缓存超过上限时淘汰最旧的条目", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = manyArtistsReply(3);
  const now = Date.now();
  const seeded = {};
  for (let i = 0; i < 2000; i++) seeded[`9${i}`] = { url: `https://p1.music.126.net/seed-${i}.jpg`, at: now - i * 60000 };
  r.store.set("libraryAvatars:42", seeded);

  await r.plugin.library({ kind: "artists", offset: 0 });

  const stored = r.store.get("libraryAvatars:42");
  assert.equal(Object.keys(stored).length, 2000);
  for (const artistId of ["1000", "1001", "1002"]) assert.ok(stored[artistId], `本轮新增的 ${artistId} 应保留`);
  for (const artistId of ["91997", "91998", "91999"]) assert.equal(stored[artistId], undefined, `最旧的 ${artistId} 应被淘汰`);
});

test("确认无图的艺人写缓存且不再请求", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/artist/head/info/get")) return { code: 200, data: { artist: { id: Number(p.id), name: "名字" } } };
    return likedReply(1)(p, url);
  };
  const first = await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(first.artists[0].imageUrl, "");
  assert.equal(r.store.get("libraryAvatars:42")["11"].url, "");
  const before = avatarCalls(r).length;
  await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(avatarCalls(r).length, before);
});

test("切号来回（42→7→42）仍复用之前的在飞请求", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = twoAccountsReply;
  let release;
  r.env.hold = holdAvatar(11, new Promise((resolve) => { release = resolve; }));

  // 账号 42 的一轮：11、22 发出，11 卡住。
  const stale = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => avatarCalls(r).length === 2 && r.env.avatarDone === 1);

  switchAccountInPlace(r, "7", "另一个用户");
  r.env.hold = null;
  await r.plugin.library({ kind: "artists", offset: 0 });

  switchAccountInPlace(r, "42", "测试用户");
  // 红心多一首（艺人 1099 排在最前）：again 重建后会真的派发 1099——这就是「已进入头像阶段」的确定信号。
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/radio/like")) return { code: 200 };
    if (url.endsWith("/eapi/v6/playlist/detail") && Number(p.id) === 555) {
      return {
        code: 200,
        playlist: {
          id: 555, specialType: 5, trackCount: 3,
          tracks: [
            { id: 5999, name: "新歌", ar: [{ id: 1099, name: "新歌手" }], al: { id: 1, name: "专辑" }, dt: 1000 },
            { id: 101, name: "歌一", ar: [{ id: 11, name: "歌手甲" }], al: { id: 1, name: "专辑一" }, dt: 1000 },
            { id: 102, name: "歌二", ar: [{ id: 22, name: "歌手乙" }], al: { id: 2, name: "专辑二" }, dt: 1000 },
          ],
          trackIds: [{ id: 5999, at: 1730000000000 }, { id: 101, at: 1729999999000 }, { id: 102, at: 1729999998000 }],
        },
        privileges: [],
      };
    }
    return twoAccountsReply(p, url);
  };
  await r.plugin.like({ id: "5999", on: true });
  const again = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => avatarCalls(r).some((q) => q.payload.id === "1099"));
  // 11 仍在飞：复用它，不重发。
  assert.equal(avatarCalls(r).map((q) => q.payload.id).filter((x) => x === "11").length, 1);

  release();
  const [, page] = await Promise.all([stale, again]);
  assert.equal(page.artists.find((a) => a.id === "11").imageUrl, "https://p1.music.126.net/avatar-11.jpg?param=176y176");
});

test("内存命中与在飞 join 不重复发请求：重叠的两轮合起来每个艺人只发一次", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = manyArtistsReply(151);
  let release;
  // 卡住第一轮第一批里的 1000：其余 9 个已落定未落盘。
  r.env.hold = holdAvatar(1000, new Promise((resolve) => { release = resolve; }));
  const first = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => avatarCalls(r).length === 10 && r.env.avatarDone === 9);

  // 第二轮（offset 0）重叠进来：第一批全是内存命中与 join，不会自己再问一遍。
  const second = r.plugin.library({ kind: "artists", offset: 0 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(avatarCalls(r).length, 10);

  release();
  const [a, b] = await Promise.all([first, second]);
  const ids = avatarCalls(r).map((q) => Number(q.payload.id));
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 151);
  assert.ok(a.artists.every((x) => x.imageUrl), "第一轮也要把整表填满");
  assert.ok(b.artists.every((x) => x.imageUrl), "第二轮也要把整表填满");
});

// 四个账号各有一张红心歌单、三个艺人：用来把会话条目挤出上限。
function fourAccountsReply(p, url) {
  if (url.endsWith("/eapi/user/playlist")) {
    const uid = Number(p.uid);
    return { code: 200, more: false, playlist: [{ id: 1000 + uid, specialType: 5, creator: { userId: uid } }] };
  }
  if (url.endsWith("/eapi/v6/playlist/detail")) {
    const uid = Number(String(p.id).slice(1));
    const tracks = [0, 1, 2].map((i) => ({
      id: uid * 10 + i, name: `歌${i}`, ar: [{ id: uid * 100 + i, name: `歌手${uid}-${i}` }],
      al: { id: 1, name: "专辑", picUrl: "http://p1.music.126.net/al.jpg" }, dt: 1000,
    }));
    return {
      code: 200,
      playlist: { id: Number(p.id), specialType: 5, trackCount: tracks.length, tracks, trackIds: tracks.map((x, i) => ({ id: x.id, at: 1730000000000 - i * 1000 })) },
      privileges: [],
    };
  }
  if (url.endsWith("/eapi/artist/head/info/get")) {
    return { code: 200, data: { artist: { id: Number(p.id), name: "名字", avatar: `http://p1.music.126.net/avatar-${p.id}.jpg` } } };
  }
  throw new Error(`unexpected url: ${url}`);
}

test("会话条目超过上限时淘汰最久未用的，回到被淘汰的会话仍能正常聚合", async () => {
  const r = await runtime();
  r.env.reply = fourAccountsReply;

  for (const id of ["42", "7", "8", "9"]) {
    switchAccount(r, id, `用户${id}`);
    const page = await r.plugin.library({ kind: "artists", offset: 0 });
    assert.equal(page.artists.length, 3);
    assert.ok(page.artists.every((a) => a.imageUrl), `账号 ${id} 的头像应全部取回`);
  }

  // 最早的 42 已被淘汰：回到它时条目重建，头像走持久缓存，不该重发请求。
  const before = avatarCalls(r).length;
  switchAccount(r, "42", "用户42");
  const page = await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(page.artists.length, 3);
  assert.ok(page.artists.every((a) => a.imageUrl));
  assert.equal(avatarCalls(r).length, before);
});

test("join 到失败的请求：同一轮的续页不重发，也不写缓存", async () => {
  const r = await runtime();
  login(r);
  let release;
  r.env.hold = holdAvatar(11, new Promise((resolve) => { release = resolve; }));
  r.env.reply = (p, url) => {
    // 11 缺 artist 结构：按失败处理。
    if (url.endsWith("/eapi/artist/head/info/get") && Number(p.id) === 11) return { code: 200 };
    return likedReply(1)(p, url);
  };

  // 第一路：11、22 发出，11 卡住。
  const first = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => avatarCalls(r).length === 2 && r.env.avatarDone === 1);

  // 红心多一首（丙 33）：第二路的聚合里丙排在甲后面，它会真的发请求——
  // 这就是「第二路已进入头像阶段、11 已被 join」的确定信号，不靠固定等待。
  await r.plugin.like({ id: "104", on: true });
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/artist/head/info/get") && Number(p.id) === 11) return { code: 200 };
    return likedReply(2)(p, url);
  };
  const second = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => avatarCalls(r).some((q) => q.payload.id === "33"));

  release();
  await Promise.all([first, second]);

  // 同一轮的续页：11 已失败、未落盘；没有「本轮已试」就会重发。
  await r.plugin.library({ kind: "artists", offset: 50 });
  assert.equal(avatarCalls(r).map((q) => q.payload.id).filter((x) => x === "11").length, 1);
  assert.equal(r.store.get("libraryAvatars:42")?.["11"], undefined);
});

// v1：120 首歌、每首一个独立艺人（1000+i）；v2：在最前面多一首，艺人 2000。
function budgetLeakReply(version) {
  return (p, url) => {
    if (url.endsWith("/eapi/user/playlist")) {
      return { code: 200, more: false, playlist: [{ id: 555, specialType: 5, creator: { userId: 42 } }] };
    }
    if (url.endsWith("/eapi/v6/playlist/detail")) {
      const tracks = Array.from({ length: 120 }, (_, i) => ({
        id: 5000 + i, name: `歌${i}`, ar: [{ id: 1000 + i, name: `歌手${i}` }],
        al: { id: 1, name: "专辑", picUrl: "http://p1.music.126.net/al.jpg" }, dt: 1000,
      }));
      if (version === 2) {
        tracks.unshift({ id: 5999, name: "新歌", ar: [{ id: 2000, name: "新歌手" }], al: { id: 1, name: "专辑", picUrl: "http://p1.music.126.net/al.jpg" }, dt: 1000 });
      }
      return {
        code: 200,
        playlist: { id: 555, specialType: 5, trackCount: tracks.length, tracks, trackIds: tracks.map((x, i) => ({ id: x.id, at: 1730000000000 - i * 1000 })) },
        privileges: [],
      };
    }
    if (url.endsWith("/eapi/artist/head/info/get")) {
      return { code: 200, data: { artist: { id: Number(p.id), name: "名字", avatar: `http://p1.music.126.net/avatar-${p.id}.jpg` } } };
    }
    if (url.endsWith("/eapi/radio/like")) return { code: 200 };
    throw new Error(`unexpected url: ${url}`);
  };
}

test("重叠的两轮各自钉住自己的轮次：都把整表填满，也不重复发请求", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = budgetLeakReply(1);
  const releases = {};
  const gates = new Map();
  r.env.hold = {
    test: (url, params) => url.includes("head/info") && (Number(params.id) === 1000 || Number(params.id) === 2000),
    gate: (artistId) => {
      if (!gates.has(artistId)) gates.set(artistId, new Promise((resolve) => { releases[artistId] = resolve; }));
      return gates.get(artistId);
    },
  };

  // A：发出第一批 1000–1009，被 1000 卡住。
  const first = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => avatarCalls(r).length === 10 && r.env.avatarDone === 9);

  // 红心多一首（艺人 2000 排在最前）：B 是新一轮，它的第一批里有 2000——卡住它，让 A 先跑完。
  await r.plugin.like({ id: "5999", on: true });
  r.env.reply = budgetLeakReply(2);
  const second = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => avatarCalls(r).some((q) => q.payload.id === "2000"));

  // 放行 1000：A 把 120 个发完并落盘；B 仍卡在 2000 上。
  releases[1000]();
  await waitFor(() => avatarCalls(r).length === 121 && r.env.avatarDone === 120);

  releases[2000]();
  const [a, b] = await Promise.all([first, second]);

  const ids = avatarCalls(r).map((q) => Number(q.payload.id));
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 121);
  assert.ok(a.artists.every((x) => x.imageUrl), "旧调用也要把自己那份填满");
  assert.ok(b.artists.every((x) => x.imageUrl), "新轮次也要把自己那份填满");
});

test("同会话重建换了聚合数组时，旧调用仍返回自己填好头像的那一份", async () => {
  const r = await runtime();
  login(r);
  const releases = {};
  const gates = new Map();
  r.env.hold = {
    test: (url, params) => url.includes("head/info") && (Number(params.id) === 11 || Number(params.id) === 33),
    gate: (artistId) => {
      if (!gates.has(artistId)) gates.set(artistId, new Promise((resolve) => { releases[artistId] = resolve; }));
      return gates.get(artistId);
    },
  };
  r.env.reply = likedReply(1);

  // A：11、22 发出，11 卡住。
  const first = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => avatarCalls(r).length === 2 && r.env.avatarDone === 1);

  // 红心多一首（丙 33）：B 重建聚合、换掉数组；它的第一批里有 33——卡住 33。
  await r.plugin.like({ id: "104", on: true });
  r.env.reply = likedReply(2);
  const second = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => avatarCalls(r).some((q) => q.payload.id === "33"));

  // 只放行 11：A 收尾并返回；B 仍卡在 33 上，它那份数组还没填头像。
  releases[11]();
  const page = await first;
  assert.equal(page.artists.find((a) => a.id === "11").imageUrl, "https://p1.music.126.net/avatar-11.jpg?param=176y176");
  assert.equal(page.artists.find((a) => a.id === "22").imageUrl, "https://p1.music.126.net/avatar-22.jpg?param=176y176");

  releases[33]();
  await second;
});

// 两个账号的艺人集合互不重叠：42 → 1000–1059（60 个），7 → 2000–2599（600 个）；extra 给 42 多一首新歌（艺人 1099）。
function disjointAccountsReply(extra) {
  return (p, url) => {
    if (url.endsWith("/eapi/user/playlist")) {
      const uid = Number(p.uid);
      return { code: 200, more: false, playlist: [{ id: uid === 42 ? 555 : 777, specialType: 5, creator: { userId: uid } }] };
    }
    if (url.endsWith("/eapi/v6/playlist/detail")) {
      const is42 = Number(p.id) === 555;
      const base = is42 ? 1000 : 2000;
      const count = is42 ? 60 : 600;
      const tracks = Array.from({ length: count }, (_, i) => ({
        id: base * 10 + i, name: `歌${i}`, ar: [{ id: base + i, name: `歌手${base + i}` }],
        al: { id: 1, name: "专辑", picUrl: "http://p1.music.126.net/al.jpg" }, dt: 1000,
      }));
      if (is42 && extra) {
        tracks.unshift({ id: 5999, name: "新歌", ar: [{ id: 1099, name: "新歌手" }], al: { id: 1, name: "专辑", picUrl: "http://p1.music.126.net/al.jpg" }, dt: 1000 });
      }
      return {
        code: 200,
        playlist: { id: Number(p.id), specialType: 5, trackCount: tracks.length, tracks, trackIds: tracks.map((x, i) => ({ id: x.id, at: 1730000000000 - i * 1000 })) },
        privileges: [],
      };
    }
    if (url.endsWith("/eapi/artist/head/info/get")) {
      return { code: 200, data: { artist: { id: Number(p.id), name: "名字", avatar: `http://p1.music.126.net/avatar-${p.id}.jpg` } } };
    }
    if (url.endsWith("/eapi/radio/like")) return { code: 200 };
    throw new Error(`unexpected url: ${url}`);
  };
}

test("内存只淘汰已落盘的条目：别的轮次卡住时，它已取回的头像不会被挤掉", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = disjointAccountsReply(false);
  let release;
  r.env.hold = holdAvatar(1059, new Promise((resolve) => { release = resolve; }));

  // 账号 42 的一轮：1000–1059 发出，1059 卡住 → 59 个已落定但没落盘。
  const stalled = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => avatarCalls(r).length === 60 && r.env.avatarDone === 59);

  // 账号 7 连开九轮把内存灌过 500：trim 只能淘汰已落盘的，卡住那轮的条目必须留下。
  switchAccount(r, "7", "另一个用户");
  r.env.hold = null;
  for (let i = 0; i < 9; i++) await r.plugin.library({ kind: "artists", offset: 0 });

  // 回到账号 42，多一首新歌（艺人 1099 会被真的派发——确定信号）。
  switchAccount(r, "42", "测试用户");
  await r.plugin.like({ id: "5999", on: true });
  r.env.reply = disjointAccountsReply(true);
  const back = r.plugin.library({ kind: "artists", offset: 0 });
  await waitFor(() => avatarCalls(r).some((q) => Number(q.payload.id) === 1099));

  release();
  await Promise.all([stalled, back]);
  // 1000–1058 仍在内存里：只被第一轮请求过一次。
  const refetched = avatarCalls(r).map((q) => Number(q.payload.id)).filter((x) => x >= 1000 && x <= 1058);
  assert.equal(refetched.length, 59);
  assert.equal(new Set(refetched).size, 59);
});


test("一次刷新超过时间预算就收手，剩下的留给下一次刷新", async () => {
  const r = await runtime();
  login(r);
  const base = manyArtistsReply(151);
  r.env.now = Date.now();
  r.env.reply = (p, url) => {
    // 每个头像请求把时钟拨快 10 秒：一批之后就该超时收手。
    if (url.endsWith("/eapi/artist/head/info/get")) r.env.now += 10000;
    return base(p, url);
  };

  const first = await pumpAllArtists(r);
  const sent = avatarCalls(r).length;
  assert.ok(sent >= 10 && sent < 151, `超时应提前收手，实际发了 ${sent} 个`);
  assert.equal(first.filter((a) => a.imageUrl).length, sent);

  // 时钟回到现在：下一次刷新把剩下的补齐。
  r.env.reply = base;
  r.env.now = Date.now();
  const second = await pumpAllArtists(r);
  assert.equal(avatarCalls(r).length, 151);
  assert.equal(second.filter((a) => a.imageUrl).length, 151);
});

test("关注歌手列表：followedArtists 分页返回关注艺人", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/artist/sublist")) {
      return {
        code: 200,
        data: [
          { id: 11, name: "歌手甲", picUrl: "http://p1.music.126.net/a11.jpg" },
          { id: 0, name: "群星" },
        ],
        more: true,
        count: 2,
      };
    }
    return likedReply(1)(p, url);
  };
  const page = await r.plugin.followedArtists({ offset: 50, limit: 50 });
  assert.deepEqual(json(page.artists.map((a) => [a.id, a.name, a.imageUrl])), [
    ["11", "歌手甲", "https://p1.music.126.net/a11.jpg"],
    ["", "群星", ""],
  ]);
  assert.equal(page.more, true);
  const call = r.requests.find((q) => q.url.endsWith("/eapi/artist/sublist"));
  assert.equal(call.payload.offset, 50);
  assert.equal(call.payload.limit, 50);
});

test("没有关注歌手时返回空列表且不再翻页；未登录报错", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = (p, url) => (url.endsWith("/eapi/artist/sublist") ? { code: 200, data: [], more: false } : likedReply(1)(p, url));
  const page = await r.plugin.followedArtists({});
  assert.deepEqual(json(page), { artists: [], more: false });

  const guest = await runtime();
  await assert.rejects(guest.plugin.followedArtists({}), (e) => e.code === "signIn");
});

test("插件清单允许在 3.0.0 上加载", () => {
  const manifest = JSON.parse(readFileSync(path.join(root, "plugin.json"), "utf8"));
  // 3.0.0 起宿主就具备我们用到的全部 host 能力，未知导出被忽略，所以下限是 3.0.0。
  assert.equal(manifest.minAppVersion, "3.0.0");
});

test("关注歌手与艺人页都带三档方形缩略，imageUrl 保持原图", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/artist/sublist")) {
      return { code: 200, data: [{ id: 11, name: "歌手甲", picUrl: "http://p1.music.126.net/a11.jpg" }, { id: 12, name: "歌手乙" }], more: false };
    }
    if (url.endsWith("/eapi/v1/artist/11")) {
      return { code: 200, artist: { id: 11, name: "歌手甲", picUrl: "http://p1.music.126.net/a11.jpg" }, hotSongs: [] };
    }
    if (url.endsWith("/eapi/artist/albums/11")) return { code: 200, hotAlbums: [] };
    return likedReply(1)(p, url);
  };
  const followed = await r.plugin.followedArtists({});
  assert.equal(followed.artists[0].imageUrl, "https://p1.music.126.net/a11.jpg");
  assert.deepEqual(json(followed.artists[0].images), {
    small: "https://p1.music.126.net/a11.jpg?param=256y256",
    medium: "https://p1.music.126.net/a11.jpg?param=512y512",
    large: "https://p1.music.126.net/a11.jpg?param=1024y1024",
  });
  // 没有头像的不带 images
  assert.equal(followed.artists[1].images, undefined);

  const page = await r.plugin.artist({ id: "11" });
  assert.deepEqual(json(page.artist.images), {
    small: "https://p1.music.126.net/a11.jpg?param=256y256",
    medium: "https://p1.music.126.net/a11.jpg?param=512y512",
    large: "https://p1.music.126.net/a11.jpg?param=1024y1024",
  });
});

test("旧版直接存字符串的头像升级后不被抹掉：迁成 { url, at } 并直接命中", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = likedReply(1);
  r.store.set("libraryAvatars:42", {
    11: "https://p1.music.126.net/legacy-11.jpg",
    22: "https://p1.music.126.net/legacy-22.jpg",
  });

  const page = await r.plugin.library({ kind: "artists", offset: 0 });
  // 旧条目直接命中，不该为它们再发头像请求。
  assert.equal(avatarCalls(r).length, 0);
  assert.equal(page.artists[0].imageUrl, "https://p1.music.126.net/legacy-11.jpg?param=176y176");
  assert.equal(page.artists[1].imageUrl, "https://p1.music.126.net/legacy-22.jpg?param=176y176");

  const cached = r.store.get("libraryAvatars:42");
  assert.equal(typeof cached[11], "object");
  assert.equal(cached[11].url, "https://p1.music.126.net/legacy-11.jpg");
  assert.ok(cached[11].at > 0);
  assert.equal(cached[22].url, "https://p1.music.126.net/legacy-22.jpg");
});

test("接口返回默认占位图时按无头像处理：落盘空串，不再重取", async () => {
  const r = await runtime();
  login(r);
  const base = likedReply(1);
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/artist/head/info/get")) {
      return { code: 200, data: { artist: { id: Number(p.id), name: "名字", avatar: "http://p1.music.126.net/VnZiScyynLG7atLIZ2YPkw==/18686200114669622.jpg" } } };
    }
    return base(p, url);
  };

  const page = await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(page.artists[0].imageUrl, "");
  assert.equal(page.artists[1].imageUrl, "");
  assert.equal(r.store.get("libraryAvatars:42")["11"].url, "");

  // 确认无头像后不再重取。
  await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(avatarCalls(r).length, 2);
});

test("持久缓存里已存的默认占位图会被丢弃并重新取", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = likedReply(1);
  r.store.set("libraryAvatars:42", {
    11: { url: "https://p1.music.126.net/VnZiScyynLG7atLIZ2YPkw==/18686200114669622.jpg", at: Date.now() },
  });

  const page = await r.plugin.library({ kind: "artists", offset: 0 });
  assert.deepEqual(json(avatarCalls(r).map((q) => q.payload.id)), ["11", "22"]);
  assert.equal(page.artists[0].imageUrl, "https://p1.music.126.net/avatar-11.jpg?param=176y176");
});

test("头像请求带 5 秒超时：卡住的请求不会把整次调用拖过宿主的 30 秒", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = likedReply(1);

  await r.plugin.library({ kind: "artists", offset: 0 });
  assert.equal(avatarCalls(r).length, 2);
  // 两个头像请求各带 5 秒超时；去掉它就会退回 api 的默认 20 秒，整次调用可能踩宿主 30 秒。
  assert.equal(r.env.timeouts.filter((ms) => ms === 5000).length, 2);
});
