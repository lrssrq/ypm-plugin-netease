// 资料库 library 导出（tracks/albums 委托与包装）与关注歌手 followedArtists（含 images 三档）。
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
  const env = { status: 200, reply: null };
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
      // 并发调用会覆盖共享的 payload，进入时同步快照。
      const params = payload;
      requests.push({ url, payload: params });
      const body = env.reply ? env.reply(params, url) : { code: 200 };
      return { ok: env.status === 200, status: env.status, headers: { getSetCookie: () => [] }, json: async () => body };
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
function likedReply(p, url) {
  if (url.endsWith("/eapi/user/playlist")) {
    return { code: 200, more: false, playlist: [{ id: 555, specialType: 5, creator: { userId: 42 } }] };
  }
  if (url.endsWith("/eapi/v6/playlist/detail")) {
    const ids = [101, 102, 103];
    const tracks = [
      { id: 101, name: "歌一", ar: [{ id: 11, name: "歌手甲" }], al: { id: 1, name: "专辑一", picUrl: "http://p1.music.126.net/al1.jpg" }, dt: 1000 },
      { id: 102, name: "歌二", ar: [{ id: 22, name: "歌手乙" }, { id: 0, name: "群星" }], al: { id: 2, name: "专辑二" }, dt: 1000 },
    ];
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
  throw new Error(`unexpected url: ${url}`);
}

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
    return likedReply(p, url);
  };
  const tracks = await r.plugin.library({ kind: "tracks", offset: 0 });
  assert.equal(json(tracks.tracks.map((t) => t.id)).join(","), "101,102,103");
  assert.equal(tracks.more, false);

  const albums = await r.plugin.library({ kind: "albums", offset: 0 });
  assert.equal(albums.albums[0].id, "9");
  assert.equal(albums.albums[0].saved, true);
  assert.equal(albums.more, false);

  // 3.2.0 只问 tracks 与 albums；别的 kind 给空页，不报错。
  const empty = await r.plugin.library({ kind: "playlists", offset: 0 });
  assert.deepEqual(json(empty.playlists), []);
  assert.equal(empty.more, false);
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
        // 真实接口给的是 hasMore，不是 more（真机上漏读它，宿主翻完第一页就停）。
        hasMore: true,
        count: 2,
      };
    }
    return likedReply(p, url);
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
  r.env.reply = (p, url) => (url.endsWith("/eapi/artist/sublist") ? { code: 200, data: [], hasMore: false } : likedReply(p, url));
  const page = await r.plugin.followedArtists({});
  assert.deepEqual(json(page), { artists: [], more: false });

  const guest = await runtime();
  await assert.rejects(guest.plugin.followedArtists({}), (e) => e.code === "signIn");
});

test("关注歌手最后一页 hasMore 为假时不再翻页", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = (p, url) => (url.endsWith("/eapi/artist/sublist")
    ? { code: 200, data: [{ id: 11, name: "歌手甲" }], hasMore: false }
    : likedReply(p, url));
  const page = await r.plugin.followedArtists({ offset: 100, limit: 50 });
  assert.equal(page.more, false);
  assert.equal(page.artists.length, 1);
});

test("关注歌手与艺人页都带三档方形缩略，imageUrl 保持原图", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/artist/sublist")) {
      return { code: 200, data: [{ id: 11, name: "歌手甲", picUrl: "http://p1.music.126.net/a11.jpg" }, { id: 12, name: "歌手乙" }], hasMore: false };
    }
    if (url.endsWith("/eapi/v1/artist/11")) {
      return { code: 200, artist: { id: 11, name: "歌手甲", picUrl: "http://p1.music.126.net/a11.jpg" }, hotSongs: [] };
    }
    if (url.endsWith("/eapi/artist/albums/11")) return { code: 200, hotAlbums: [] };
    return likedReply(p, url);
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

test("插件清单要求 3.2.0 及以上", () => {
  const manifest = JSON.parse(readFileSync(path.join(root, "plugin.json"), "utf8"));
  assert.equal(manifest.minAppVersion, "3.2.0");
  // 3.2.0 的艺人标签走 followedArtists，不需要为头像聚合申请 interface3。
  assert.ok(!manifest.permissions.network.includes("interface3.music.163.com"));
});
