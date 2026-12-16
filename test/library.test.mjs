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
  const env = { status: 200, statusFor: null, reply: null };
  const context = vm.createContext({
    URL, URLSearchParams, AbortSignal, console,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 1)),
    host: {
      setting: () => "",
      t: (message) => message,
      storage: { get: (key) => store.get(key), set: (key, value) => store.set(key, value), remove: (key) => store.delete(key) },
      crypto: { md5: () => "fixture", aesEcbEncrypt: (_, text) => { payload = JSON.parse(text.split("-36cd479b6b5-")[1]); return "fixture"; } },
      signInPrompt: () => {},
    },
    fetch: async (url) => {
      requests.push({ url, payload });
      const body = env.reply ? env.reply(payload, url) : { code: 200 };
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
  assert.deepEqual(json(r.store.get("libraryAvatars:42")), { 11: "https://p1.music.126.net/avatar-11.jpg", 22: "https://p1.music.126.net/avatar-22.jpg" });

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
