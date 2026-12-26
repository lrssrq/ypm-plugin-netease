// Streaming Library and followed artist contracts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { createRuntime } from "./helpers/vm-runtime.mjs";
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

test("Streaming Library preserves liked order and pages albums until an empty array", async () => {
  const r = await runtime();
  login(r);
  assert.equal("library" in r.plugin, false);
  for (const name of ["search", "liked", "like", "isLiked", "savedAlbums", "saveAlbum", "followedArtists", "followArtist", "playlists", "playlist"]) {
    assert.equal(typeof r.plugin[name], "function", name);
  }
  r.env.reply = likedReply;
  const page = await r.plugin.liked({ offset: 0 });
  assert.deepEqual(json(page.tracks.map(t => t.id)), ["101", "102", "103"]);
  assert.equal(page.more, false);
  for (const size of [0, 1, 49, 50, 51, 100]) {
    const data = Array.from({ length: size }, (_, i) => ({ id: i + 1 }));
    const albums = [];
    const offsets = [];
    r.env.reply = ({ limit, offset }, url) => {
      assert.ok(url.endsWith("/eapi/album/sublist"));
      assert.equal(limit, 50);
      offsets.push(offset);
      return { code: 200, data: data.slice(offset, offset + limit) };
    };
    for (;;) {
      const rows = await r.plugin.savedAlbums({ offset: albums.length });
      if (!rows.length) break;
      albums.push(...rows);
      assert.ok(albums.length <= size);
    }
    assert.deepEqual(offsets, [...Array.from({ length: Math.ceil(size / 50) }, (_, i) => i * 50), size]);
    assert.deepEqual(albums.map(a => a.id), data.map(a => String(a.id)));
    assert.ok(albums.every(a => a.saved));
  }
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

test("Album writes reject ambiguous or denied outcomes and late account changes without replay", async () => {
  const r = await runtime();
  login(r);
  const save = () => r.plugin.saveAlbum({ id: "7", on: true });
  r.env.reply = () => ({ code: 403 });
  await assert.rejects(save(), { code: "failed" });
  r.env.reply = () => ({});
  await assert.rejects(save(), { outcomeUnknown: true });
  r.env.reply = () => {
    r.store.set("sessionEpoch", (r.store.get("sessionEpoch") || 0) + 1);
    return { code: 200, data: [{ id: 7 }] };
  };
  await assert.rejects(save(), { code: "signIn" });
  await assert.rejects(r.plugin.savedAlbums(), { code: "signIn" });
  assert.equal(r.requests.length, 4);
});

test("A repeated saved-album page fails before the host appends duplicates", async () => {
  const r = await runtime();
  login(r);
  r.env.reply = () => ({ code: 200, data: [{ id: 7 }] });
  await r.plugin.savedAlbums();
  await assert.rejects(r.plugin.savedAlbums({ offset: 1 }), { code: "failed" });
  assert.equal(r.requests.length, 2);
});

test("Library reload fills 1,051 liked tracks in three detail requests without changing host pages", async () => {
  const r = await createRuntime();
  login(r);
  const trackIds = Array.from({ length: 1051 }, (_, i) => ({ id: i + 1, at: 1800000000000 - i }));
  const batches = [];
  r.env.reply = (p, url) => {
    if (url.endsWith("/playlist/detail")) return { code: 200, playlist: { id: 555, trackCount: trackIds.length, trackIds } };
    if (url.endsWith("/song/detail")) {
      const songs = JSON.parse(p.c);
      batches.push(songs.length);
      return { code: 200, songs: songs.reverse().filter(x => x.id !== "501") };
    }
    return likedReply(p, url);
  };
  const tracks = [];
  for (;;) {
    const page = await r.plugin.liked({ offset: tracks.length });
    assert.equal(page.tracks.length, page.more ? 50 : 1);
    tracks.push(...page.tracks);
    if (!page.more) break;
  }
  assert.deepEqual(batches, [500, 500, 51]);
  assert.deepEqual(tracks.map(t => t.id), trackIds.map(t => String(t.id)));
  assert.equal(tracks[500].unavailable, true);
  assert.deepEqual(json(await r.plugin.isLiked({ ids: ["1", "501", "1051", "1052"] })), { 1: true, 501: true, 1051: true, 1052: false });
});

test("A late heart query cannot replace a newer Library snapshot or undo a confirmed like", async () => {
  for (const action of ["reload", "like"]) {
    const r = await createRuntime();
    login(r);
    let start, resume;
    const started = new Promise(resolve => { start = resolve; });
    const gate = new Promise(resolve => { resume = resolve; });
    r.env.fetchImpl = async ({ payload, url }) => {
      if (url.endsWith("/song/like/get")) {
        start();
        await gate;
        return { code: 200, ids: [101] };
      }
      return likedReply(payload, url);
    };
    const pending = r.plugin.isLiked({ ids: ["101", "102"] });
    await started;
    if (action === "reload") await r.plugin.liked();
    else await r.plugin.like({ id: "102", on: true });
    resume();
    if (action === "reload") {
      assert.deepEqual(json(await pending), { 101: true, 102: true });
      assert.deepEqual(json(r.store.get("likedIds")), ["101", "102", "103"]);
    } else {
      await assert.rejects(pending, { retryable: true });
      assert.equal(r.store.has("likedIds"), false);
    }
  }
});

test("Malformed heart data never marks the entire Library unliked", async () => {
  const r = await createRuntime();
  login(r);
  for (const ids of [undefined, null, [1, null]]) {
    r.env.reply = () => ({ code: 200, ids });
    await assert.rejects(r.plugin.isLiked({ ids: ["1"] }), { code: "failed" });
    assert.equal(r.store.has("likedIds"), false);
  }
});

test("A truncated liked playlist falls back to the membership list before caching hearts", async () => {
  const r = await createRuntime();
  login(r);
  r.env.reply = (p, url) => {
    if (url.endsWith("/playlist/detail")) return { code: 200, playlist: { id: 555, trackCount: 2, trackIds: [{ id: 1 }] } };
    if (url.endsWith("/song/like/get")) return { code: 200, ids: [2, 1] };
    if (url.endsWith("/song/detail")) return { code: 200, songs: JSON.parse(p.c) };
    return likedReply(p, url);
  };
  assert.deepEqual(json((await r.plugin.liked()).tracks.map(t => t.id)), ["2", "1"]);
  assert.deepEqual(json(await r.plugin.isLiked({ ids: ["1", "2"] })), { 1: true, 2: true });
});
