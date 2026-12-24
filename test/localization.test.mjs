// 使用独立 ESM 上下文加载真实插件，验证翻译不会改变接口参数或音乐元数据。
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(root, "plugin.json")));
const dictionaries = Object.fromEntries(readdirSync(path.join(root, "locales")).map((name) => [
  name.slice(0, -5), JSON.parse(readFileSync(path.join(root, "locales", name))),
]));
const sourceKeys = new Set();
for (const file of ["index.js", "client.js", "models.js"]) {
  for (const match of readFileSync(path.join(root, file), "utf8").matchAll(/"([^"\n]*[\u3400-\u9fff][^"\n]*)"/g)) {
    if (match[1] !== "playlists:全部:0") sourceKeys.add(match[1]);
  }
}
sourceKeys.add(manifest.name);
sourceKeys.add(manifest.description);
for (const entry of manifest.navigation) if (entry.title) sourceKeys.add(entry.title);
for (const item of manifest.settings || []) {
  sourceKeys.add(item.label); if (item.help) sourceKeys.add(item.help);
  for (const option of item.options || []) sourceKeys.add(option.label);
}

async function runtime(language = "en") {
  const store = new Map();
  const prompts = [], requests = [], openedURLs = [];
  let payload;
  const env = { language, status: 200, body: null, settings: {} };
  const context = vm.createContext({
    URL, URLSearchParams, AbortSignal, console,
    Date: class extends Date { static now() { return env.now ?? Date.now(); } },
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 1)),
    host: {
      setting: (key) => env.settings[key] ?? "",
      t: (message) => dictionaries[env.language]?.[message] ?? message,
      storage: { get: (key) => store.get(key), set: (key, value) => store.set(key, value), remove: (key) => store.delete(key) },
      crypto: { md5: () => "fixture", aesEcbEncrypt: (_, text) => { payload = JSON.parse(text.split("-36cd479b6b5-")[1]); return "fixture"; } },
      signInPrompt: (value = {}) => prompts.push(value),
      openURL: (url) => openedURLs.push(url),
    },
    fetch: async (url) => {
      requests.push({ url, payload });
      const body = env.reply ? env.reply(payload, url) : env.body ?? (url.includes("/unikey") ? { code: 200, unikey: "fixture-qr" }
        : url.includes("/client/login") ? { code: -462 } : { code: 200, more: true, playlists: [] });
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
  return { env, store, prompts, requests, openedURLs, plugin: main.namespace, models: modules.get(path.join(root, "models.js")).namespace, i18n: modules.get(path.join(root, "i18n.js")).namespace };
}

test("添加到歌单使用原始歌曲编号，且不会重复发送同一编号", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42" });
  r.env.body = { code: 200 };
  await r.plugin.addToPlaylist({ id: "7", trackIds: ["9007199254740993", "9", "9"] });
  assert.equal(r.requests.length, 1);
  const { url, payload: { op, pid, trackIds, imme } } = r.requests[0];
  assert.equal(url, "https://interfacepc.music.163.com/eapi/playlist/manipulate/tracks");
  assert.deepEqual({ op, pid, trackIds, imme }, {
    op: "add", pid: "7", trackIds: '["9007199254740993","9"]', imme: "true",
  });
});

test("添加到歌单检查登录和编号，并传递服务错误", async () => {
  const r = await runtime("zh-CN");
  const args = { id: "7", trackIds: ["9"] };
  await assert.rejects(r.plugin.addToPlaylist(args), { code: "signIn" });
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42" });
  await assert.rejects(r.plugin.addToPlaylist({ ...args, trackIds: ["invalid"] }), { code: "unavailable" });
  await r.plugin.addToPlaylist({ ...args, trackIds: [] });
  assert.equal(r.requests.length, 0);
  r.env.body = { code: 403, message: "无权操作该歌单" };
  await assert.rejects(r.plugin.addToPlaylist(args), { code: "failed", message: /无权操作该歌单/ });
});

test("收藏专辑兼容音乐库的数组读取，保留分页参数且空页结束", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
  for (const offset of [0, 50]) {
    r.env.body = { code: 200, hasMore: offset === 0, data: [{
      id: offset + 1, name: "测试专辑", picUrl: "http://p1.music.126.net/cover.jpg",
      artists: [{ id: 3, name: "歌手" }], size: 12, publishTime: 1700000000000,
    }] };
    const albums = await r.plugin.savedAlbums({ offset });
    // 播放器音乐库直接按 List 读取，包括 hasMore 为 false 的最后一个非空页。
    assert.ok(Array.isArray(albums));
    assert.equal(albums.length, 1);
    assert.equal(albums[0].id, String(offset + 1));
    assert.equal(albums[0].saved, true);
    assert.equal(albums[0].artists[0].name, "歌手");
    assert.equal(albums[0].imageUrl, "https://p1.music.126.net/cover.jpg");
    assert.equal(r.requests.at(-1).payload.offset, offset);
    assert.equal(r.requests.at(-1).payload.limit, 50);
  }
  r.env.body = { code: 200, hasMore: false, data: [] };
  assert.equal((await r.plugin.savedAlbums({ offset: 100 })).length, 0);
  r.env.body = { code: 200 };
  assert.ok(Array.isArray(await r.plugin.savedAlbums({ offset: 0 })));
});

test("收藏歌曲按收藏时间倒序，并缓存排序结果", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
  r.env.reply = (payload) => {
    if (payload.uid && payload.limit) return { code: 200, more: false, playlist: [{ id: 7, specialType: 5 }] };
    if (payload.id === "7") return { code: 200, playlist: { trackIds: [{ id: 1, at: 100 }, { id: 2, at: 300 }, { id: 3, at: 200 }] } };
    if (payload.c) {
      return { code: 200, songs: JSON.parse(payload.c).map((x) => ({ id: x.id, name: `歌曲${x.id}`, ar: [], al: {}, dt: 1000 })), privileges: [] };
    }
    return { code: 200, ids: [1, 2, 3] };
  };
  const page = await r.plugin.liked({ offset: 0 });
  assert.equal(page.tracks.map((t) => t.id).join(","), "2,3,1");
  assert.equal(page.more, false);
  // 详情请求必须带上按收藏时间排好的 id，而不是接口原始顺序。
  assert.equal(r.requests.at(-1).payload.c, '[{"id":"2"},{"id":"3"},{"id":"1"}]');
  // 只需要 trackIds，不拉整张歌单的详情。
  assert.equal(r.requests.find((q) => q.payload.id === "7").payload.n, 0);
  assert.equal(r.store.get("likedIds").join(","), "2,3,1");
  const before = r.requests.length;
  const cached = await r.plugin.liked({ offset: 0 });
  // 排序结果和本页详情都走缓存：不重新查找歌单，也不重复拉详情。
  assert.equal(r.requests.length, before);
  assert.equal(r.requests.filter((q) => q.payload.uid && q.payload.limit).length, 1);
  assert.equal(cached.tracks.map((t) => t.id).join(","), "2,3,1");
});

test("拿不到收藏时间时退回 like/get 的原始顺序", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
  r.env.reply = (payload) => {
    if (payload.uid && payload.limit) return { code: 200, more: false, playlist: [{ id: 7, specialType: 0 }] };
    if (payload.c) {
      return { code: 200, songs: JSON.parse(payload.c).map((x) => ({ id: x.id, name: `歌曲${x.id}`, ar: [], al: {}, dt: 1000 })), privileges: [] };
    }
    return { code: 200, ids: [5, 4] };
  };
  const page = await r.plugin.liked({ offset: 0 });
  assert.equal(page.tracks.map((t) => t.id).join(","), "5,4");
});

test("心动模式按当前歌曲续推，过滤 seed 与重复项", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
  r.store.set("likedListId", "7");
  const song = (id, name) => ({ id, name, ar: [{ id: 1, name: "歌手" }], al: { id: 2, name: "专辑" }, dt: 1000, privilege: { st: 0 } });
  r.env.reply = (payload) => {
    if (payload.type === "fromPlayOne") {
      return { code: 200, data: [
        { id: 1, songInfo: song(1, "推荐一") },
        { id: 2, songInfo: song(2, "推荐二") },
        { id: 3, songInfo: song(3, "推荐三") },
        { id: 1, songInfo: song(1, "推荐一") },
        { id: 99, songInfo: song(99, "当前歌曲") },
      ] };
    }
    if (payload.c) return { code: 200, songs: [song(99, "当前歌曲")], privileges: [] };
    return { code: 200, data: [] };
  };
  const page = await r.plugin.station({ id: "heartbeat", seed: "99" });
  // 队首是 seed 本身：宿主换队列时会继续播完当前歌曲，再进入推荐
  assert.equal(page.tracks.map((t) => t.id).join(","), "99,1,2,3");
  assert.equal(page.more, true);
  const request = r.requests.find((q) => q.payload.type === "fromPlayOne").payload;
  assert.equal(request.songId, "99");
  assert.equal(request.startMusicId, "99");
  assert.equal(request.playlistId, "7");
  assert.equal(request.count, 100);
  assert.equal(r.requests.find((q) => q.payload.c).payload.c, '[{"id":"99"}]');

  // 右键菜单把这首歌作为 seed 交给电台。
  const action = r.plugin.menuAction({ id: "heartbeat", track: { id: "99" } });
  assert.equal(action.station.id, "heartbeat");
  assert.equal(action.station.seed, "99");
  assert.ok(r.plugin.trackMenu().some((item) => item.id === "heartbeat"));

  // 登录后首页有心动模式入口。
  const home = await r.plugin.home();
  assert.ok(home.sections.find((section) => section.style === "modes").modes.some((m) => m.station === "heartbeat"));
});

test("心动模式没有 seed 时用最近播放，未登录和未知电台给出对应错误", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
  r.store.set("likedListId", "7");
  r.env.reply = (payload) => {
    if (payload.type === "fromPlayOne") return { code: 200, data: [{ songInfo: { id: 5, name: "推荐", ar: [], al: {}, dt: 1 } }] };
    if (payload.limit === 50) return { code: 200, data: { list: [{ data: { id: 77, name: "最近播放", ar: [], al: {}, dt: 1 } }] } };
    return { code: 200 };
  };
  await r.plugin.station({ id: "heartbeat" });
  assert.equal(r.requests.find((q) => q.payload.type === "fromPlayOne").payload.songId, "77");
  // 没有显式 seed 时不往队首塞歌，直接播推荐
  assert.ok(!r.requests.some((q) => q.payload.c));
  await assert.rejects(r.plugin.station({ id: "unknown" }), (e) => e.code === "unsupported");
  const guest = await runtime("zh-CN");
  await assert.rejects(guest.plugin.station({ id: "heartbeat", seed: "1" }), (e) => e.code === "signIn");
});

test("歌单详情带上心动模式电台 id", async () => {
  const r = await runtime("zh-CN");
  r.env.reply = () => ({
    code: 200,
    playlist: { id: 9, name: "测试歌单", trackCount: 0, trackIds: [], tracks: [], creator: { userId: 1 } },
  });
  const page = await r.plugin.playlist({ id: "9" });
  assert.equal(page.station, "heartbeat");
  assert.equal(page.name, "测试歌单");
});

test("首页把心动模式排在小行，前两张大卡有内容", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
  const track = (id, name) => ({
    id, name, ar: [{ id: 1, name: "歌手" }],
    al: { id: 2, name: "专辑", picUrl: "http://p1.music.126.net/a.jpg" }, dt: 1000,
  });
  r.env.reply = (payload) => {
    if (payload.limit === 24) {
      return { code: 200, result: [
        { id: 77, name: "推荐歌单一", picUrl: "http://p1.music.126.net/a.jpg", creator: { nickname: "网易云" }, playCount: 10, trackCount: 5 },
        { id: 88, name: "推荐歌单二", picUrl: "http://p1.music.126.net/b.jpg", creator: { nickname: "网易云" }, playCount: 5, trackCount: 3 },
      ] };
    }
    if (payload.uid) return { code: 200, playlist: [{ id: 7, specialType: 5, coverImgUrl: "http://p1.music.126.net/liked.jpg" }] };
    if (payload.limit === 50) return { code: 200, data: { list: [{ data: track(5, "最近一") }] } };
    return { code: 200, data: { dailySongs: [track(1, "日推一"), track(2, "日推二")] } };
  };
  r.env.now = Date.parse("2026-12-19T15:59:59Z");
  const home = await r.plugin.home();
  const modes = home.sections.find((s) => s.style === "modes").modes;
  // 大卡：每日推荐 + 推荐歌单；小行：心动模式 / 我喜欢的音乐 / 最近播放 / 私人漫游
  assert.equal(modes.length, 6);
  assert.equal(modes[0].tracks.map((t) => t.id).join(","), "1,2");
  assert.equal(modes[0].playlist, "daily-recommendations-2026-12-19");
  const daily = await r.plugin.playlist({ id: modes[0].playlist });
  assert.equal(daily.id, modes[0].playlist);
  assert.equal(daily.name, "每日推荐");
  assert.equal(daily.fixed, true);
  assert.equal(daily.mine, false);
  assert.equal(daily.trackCount, 2);
  assert.equal(daily.tracks.map((t) => t.id).join(","), "1,2");
  assert.ok(r.requests.at(-1).url.endsWith("/eapi/v3/discovery/recommend/songs"));
  assert.equal(modes[1].playlist, "77");
  assert.equal(modes[2].station, "heartbeat");
  assert.equal(modes[3].playlist, "7");
  assert.equal(modes[3].imageUrl, "http://p1.music.126.net/liked.jpg");
  assert.equal(modes[4].tracks.map((t) => t.id).join(","), "5");
  assert.equal(modes[5].station, "roam");
  // 大卡用掉的推荐歌单不再重复出现在下面的歌单架里
  assert.equal(home.sections.find((s) => s.style === "shelf").playlists.map((p) => p.id).join(","), "88");
  // 有日推大卡时不再重复放每日推荐链接
  assert.ok(!home.sections.some((s) => s.links?.some((l) => l.page === "daily")));
  // 北京时间跨日后，刷新首页必须引用新的详情缓存键。
  r.env.now += 1000;
  const nextHome = await r.plugin.home();
  assert.equal(nextHome.sections.find((s) => s.style === "modes").modes[0].playlist, "daily-recommendations-2026-12-20");
});

test("九种语言覆盖全部文案，动态占位符保持一致", () => {
  assert.deepEqual(Object.keys(dictionaries).sort(), ["de", "en", "es", "fr", "ja", "ko", "ru", "zh-CN", "zh-TW"].sort());
  for (const [locale, messages] of Object.entries(dictionaries)) {
    assert.deepEqual(Object.keys(messages).sort(), [...sourceKeys].sort(), locale);
    for (const [key, value] of Object.entries(messages)) {
      assert.ok(typeof value === "string" && value.length > 0, `${locale}: ${key}`);
      const slots = (text) => [...text.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort();
      assert.deepEqual(slots(value), slots(key), `${locale}: ${key}`);
      if (locale === "zh-CN") assert.equal(value, key);
      else if (locale !== "zh-TW" && locale !== "ja") assert.ok(!/[\u3400-\u9fff]/.test(value), `${locale}: ${key}`);
    }
  }
});

for (const locale of Object.keys(dictionaries)) {
  test(`${locale}：导航、分类、占位、错误和扫码提示均使用当前语言`, async () => {
    const r = await runtime(locale);
    const d = dictionaries[locale];
    const page = await r.plugin.browse({ page: "square:华语" });
    assert.equal(page.title, d["歌单广场"]);
    const tabs = await r.plugin.browse({});
    assert.equal(tabs.title, d["精选"]);
    assert.ok(tabs.tabs.some((t) => t.title === d["精选"] && t.page === "feature" && t.selected));
    assert.ok(tabs.tabs.some((t) => t.title === d["歌单广场"] && t.page === "square"));
    assert.ok(tabs.tabs.some((t) => t.title === d["排行榜"] && t.page === "chart"));
    assert.ok(tabs.tabs.some((t) => t.title === d["我的云盘"] && t.page === "cloud"));
    assert.ok(tabs.tabs.some((t) => t.title === d["华语"] && t.page === "style:华语"));
    assert.equal(page.filters[0].find((c) => c.selected).title, d["华语"]);
    assert.ok(r.requests.some((q) => q.payload.cat === "华语"));
    assert.equal(r.models.track({}).name, d["未知歌曲"]);
    assert.equal(r.models.track({ name: "每日推荐" }).name, "每日推荐");
    await assert.rejects(r.plugin.liked({}), (e) => e.code === "signIn" && e.message === d["请先登录网易云音乐"]);
    await assert.rejects(r.plugin.signIn(), (e) => e.code === "failed");
    assert.ok(r.prompts.some((p) => p.text === d["请用网易云音乐 App 扫码，并在手机上确认登录"]));
    assert.ok(r.prompts.some((p) => p.qr === "https://music.163.com/login?codekey=fixture-qr"));
  });
}

test("切换语言立即生效，服务端占位符不被二次替换", async () => {
  const r = await runtime("en");
  assert.equal((await r.plugin.home()).title, "NetEase Cloud Music");
  r.env.language = "zh-TW";
  assert.equal((await r.plugin.home()).title, "網易雲音樂");
  r.env.language = "en";
  r.env.status = 503;
  await assert.rejects(r.plugin.home(), (e) => e.retryable && e.message.includes("HTTP 503"));
  r.env.status = 200;
  r.env.body = { code: 403, message: "服务端消息 {status}" };
  await assert.rejects(r.plugin.home(), (e) => e.message === "NetEase request failed (403): 服务端消息 {status}");
  assert.equal(r.i18n.t("网易云请求失败（{code}）：{message}", { code: 1, message: "$& {code}" }), "NetEase request failed (1): $& {code}");
});

test("README 互链、仓库安装地址和许可证一致", () => {
  for (const name of ["README.md", "README.zh-CN.md"]) {
    const text = readFileSync(path.join(root, name), "utf8");
    assert.ok(text.includes("github.com/lymzzyh/ypm-plugin-netease"));
    assert.ok(text.includes(name === "README.md" ? "(README.zh-CN.md)" : "(README.md)"));
    assert.ok(text.includes("[MIT](LICENSE)"));
  }
  assert.ok(readFileSync(path.join(root, "LICENSE"), "utf8").startsWith("MIT License"));
});

test("音质设置优先于播放器默认值，空设置跟随播放器", async () => {
  const levels = { standard: "standard", high: "exhigh", lossless: "lossless", hires: "hires" };
  for (const [selected, expected] of Object.entries(levels)) {
    const r = await runtime("zh-CN");
    r.env.settings.quality = selected;
    r.env.reply = (payload) => ({ code: 200, data: [{ url: "https://m.music.126.net/fixture", level: payload.level }] });
    assert.equal((await r.plugin.stream({ id: "42", quality: "high" })).quality, expected);
    assert.equal(r.requests[0].payload.level, expected);
  }
  for (const selected of ["", "invalid"]) {
    const r = await runtime(); r.env.settings.quality = selected;
    r.env.reply = (payload) => ({ code: 200, data: [{ url: "https://m.music.126.net/fixture", level: payload.level }] });
    assert.equal((await r.plugin.stream({ id: "42", quality: "lossless" })).quality, "lossless");
  }
});

test("Hi-Res 无完整音频时按序降级，不返回试听，也不向上请求", async () => {
  const r = await runtime("zh-CN"); r.env.settings.quality = "hires";
  r.env.reply = (payload) => ({ code: 200, data: [payload.level === "exhigh" ? { url: "https://m.music.126.net/full", level: "exhigh" } : { url: "https://m.music.126.net/preview", freeTrialInfo: { start: 0 } }] });
  assert.equal((await r.plugin.stream({ id: "42" })).quality, "exhigh");
  assert.deepEqual(r.requests.map(q => q.payload.level), ["hires", "lossless", "exhigh"]);
  r.env.settings.quality = "standard"; r.requests.length = 0;
  await assert.rejects(r.plugin.stream({ id: "42" }), e => e.code === "unavailable");
  assert.deepEqual(r.requests.map(q => q.payload.level), ["standard"]);
});

test("登录失效和网络错误立即报告，不伪装成音质降级", async () => {
  const r = await runtime(); r.env.settings.quality = "hires";
  r.env.body = { code: 301 };
  await assert.rejects(r.plugin.stream({ id: "42" }), e => e.code === "signIn");
  assert.equal(r.requests.length, 1);
  r.requests.length = 0; r.env.status = 503;
  await assert.rejects(r.plugin.stream({ id: "42" }), e => e.retryable === true);
  assert.equal(r.requests.length, 1);
});

test("隐藏翻译设置保留原文，关闭后下次获取恢复翻译", async () => {
  const r = await runtime("zh-CN");
  const original = "[00:01.00]Original 原文\n[00:02.00]中文歌词";
  const translated = "[00:01.00]翻译\n[00:02.00]Translated lyrics";
  r.env.body = { code: 200, lrc: { lyric: original }, tlyric: { lyric: translated } };
  for (const [setting, expected] of [[undefined, translated], ["true", ""], ["", translated], ["false", translated]]) {
    r.env.settings.hideLyricTranslation = setting;
    assert.deepEqual({ ...(await r.plugin.lyrics({ id: "1" })) }, { lrc: original, translation: expected });
  }
});

test("隐藏翻译设置同样适用于云盘内嵌歌词的字符串和对象格式", async () => {
  for (const asObject of [false, true]) {
    const r = await runtime("zh-CN");
    r.store.set("cookies", { MUSIC_U: "fixture-session" });
    r.store.set("account", { id: "42" });
    const original = "[00:01.00]Embedded 原文";
    const translated = "[00:01.00]内嵌翻译";
    const field = (lyric) => asObject ? { lyric } : lyric;
    r.env.reply = (payload) => payload.songId
      ? { code: 200, lrc: field(original), tlyric: field(translated) }
      : { code: 200, lrc: { lyric: "" } };
    for (const [setting, expected] of [["true", ""], ["", translated]]) {
      r.env.settings.hideLyricTranslation = setting;
      assert.deepEqual({ ...(await r.plugin.lyrics({ id: "77" })) }, { lrc: original, translation: expected });
    }
    assert.equal(r.requests.filter((q) => q.payload.songId === "77").length, 2);
  }
});

test("在线歌词为空时回退到云盘内嵌歌词", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
  r.env.reply = (payload) => {
    if (payload.songId) return { code: 200, lrc: "[00:01.00]内嵌歌词", tlyric: "[00:01.00]Embedded" };
    return { code: 200, lrc: { lyric: "" }, tlyric: { lyric: "" } };
  };
  assert.deepEqual({ ...(await r.plugin.lyrics({ id: "77" })) }, {
    lrc: "[00:01.00]内嵌歌词", translation: "[00:01.00]Embedded",
  });
  const fallback = r.requests.find(q => q.payload.songId);
  assert.equal(fallback.payload.userId, "42");
  assert.equal(fallback.payload.songId, "77");
  assert.equal(fallback.payload.lv, -1);
  assert.equal(fallback.payload.kv, -1);
});

test("在线歌词只有占位提示时仍回退到云盘内嵌歌词", async () => {
  const r = await runtime();
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
  r.env.reply = (payload) => payload.songId
    ? { code: 200, lrc: "[00:00.000]内嵌歌词" }
    : { code: 200, uncollected: true, lrc: { lyric: "[00:00.00]暂无歌词" }, tlyric: { lyric: "" } };
  const out = await r.plugin.lyrics({ id: "7" });
  assert.equal(out.lrc, "[00:00.000]内嵌歌词");
  assert.equal(r.requests.filter(q => q.payload.songId).length, 1);
});

test("在线歌词可用时不再请求云盘歌词", async () => {
  const r = await runtime();
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
  r.env.reply = (payload) => payload.songId
    ? { code: 200, lrc: "[00:02.00]云盘歌词" }
    : { code: 200, lrc: { lyric: "[00:01.00]在线歌词" }, tlyric: { lyric: "[00:01.00]Online" } };
  assert.deepEqual({ ...(await r.plugin.lyrics({ id: "1" })) }, {
    lrc: "[00:01.00]在线歌词", translation: "[00:01.00]Online",
  });
  assert.equal(r.requests.filter(q => q.payload.songId).length, 0);
});

test("未登录时不请求云盘歌词", async () => {
  const r = await runtime();
  r.env.reply = () => ({ code: 200, lrc: { lyric: "" } });
  assert.deepEqual({ ...(await r.plugin.lyrics({ id: "1" })) }, { lrc: "", translation: "" });
  assert.equal(r.requests.length, 1);
});

test("逐字歌词解析出字级时间，正文不残留时间标签", async () => {
  // 行头是 [行起点,行时长]，每个 (起点,时长,0) 之后是本段文字。
  const yrc = "[0,1000](0,200,0)Hel(200,200,0)lo (400,300,0)wor(700,300,0)ld\n[1000,800](1000,400,0)第二(1400,400,0)行";
  const r = await runtime();
  r.env.body = { code: 200, lrc: { lyric: "[00:00.00]Hello world\n[00:01.00]第二行" }, yrc: { lyric: yrc } };
  const out = await r.plugin.lyrics({ id: "1" });
  assert.equal(out.lines.length, 2);
  // 宿主显示的是 text 字段，逐字时间标签不能漏进正文。
  assert.equal(out.lines[0].text, "Hello world");
  assert.equal(out.lines[0].start, 0);
  assert.equal(out.lines[0].end, 1000);
  assert.deepEqual(JSON.parse(JSON.stringify(out.lines[0].words)), [
    { start: 0, end: 200, text: "Hel" },
    { start: 200, end: 400, text: "lo " },
    { start: 400, end: 700, text: "wor" },
    { start: 700, end: 1000, text: "ld" },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(out.lines[1].words.map((w) => w.text))), ["第二", "行"]);
  assert.equal(out.lines[1].text, "第二行");
});

test("逐字歌词保留段内和跨段的括号正文", async () => {
  const r = await runtime();
  for (const [yrc, words] of [
    ["[0,1000](0,500,0)Hello (live) (500,500,0)world!", [
      { start: 0, end: 500, text: "Hello (live) " },
      { start: 500, end: 1000, text: "world!" },
    ]],
    ["[0,1000](0,400,0)Hello (live(400,600,0)) world!(1000,0,0)", [
      { start: 0, end: 400, text: "Hello (live" },
      { start: 400, end: 1000, text: ") world!" },
    ]],
  ]) {
    r.env.body = { code: 200, yrc: { lyric: yrc } };
    const out = await r.plugin.lyrics({ id: "1" });
    assert.deepEqual(JSON.parse(JSON.stringify(out.lines)), [
      { start: 0, end: 1000, text: "Hello (live) world!", words },
    ]);
  }
});

test("逐字歌词仅按合法时间戳切分，保留嵌套括号和不完整标签", async () => {
  const r = await runtime();
  r.env.body = {
    code: 200,
    yrc: { lyric: "[1000,1000](1000,0,0)(1000,500,0)Hello (12,34) (1500,500,0)(1,2,x) (live (acoustic))!" },
  };
  const out = await r.plugin.lyrics({ id: "1" });
  assert.deepEqual(JSON.parse(JSON.stringify(out.lines)), [{
    start: 1000, end: 2000, text: "Hello (12,34) (1,2,x) (live (acoustic))!",
    words: [
      { start: 1000, end: 1500, text: "Hello (12,34) " },
      { start: 1500, end: 2000, text: "(1,2,x) (live (acoustic))!" },
    ],
  }]);
});

test("逐字歌词的翻译按时间戳对齐而不是按行号", async () => {
  const yrc = "[5000,600](5000,300,0)第二(5300,300,0)行\n[1000,500](1000,500,0)第一行";
  const r = await runtime();
  r.env.body = {
    code: 200,
    lrc: { lyric: "[00:01.00]第一行\n[00:05.00]第二行" },
    tlyric: { lyric: "[00:01.00]Line one\n[00:05.60]偏移过的译文" },
    yrc: { lyric: yrc },
  };
  const out = await r.plugin.lyrics({ id: "1" });
  // yrc 行序与 lrc 相反时仍按时间升序输出。
  assert.deepEqual(JSON.parse(JSON.stringify(out.lines.map((l) => l.start))), [1000, 5000]);
  assert.equal(out.lines[0].translation, "Line one");
  // 只有秒级时间戳时按整秒对齐。
  assert.equal(out.lines[1].translation, "偏移过的译文");
});

test("没有逐字歌词时只返回行级歌词，不伪造 words", async () => {
  const r = await runtime();
  r.env.body = { code: 200, lrc: { lyric: "[00:01.00]普通歌词" } };
  const out = await r.plugin.lyrics({ id: "1" });
  assert.equal(out.lines, undefined);
  assert.equal(out.lrc, "[00:01.00]普通歌词");
});

test("逐字歌词里缺字级标签的行只保留行时间", async () => {
  const r = await runtime();
  r.env.body = { code: 200, lrc: { lyric: "" }, yrc: { lyric: "[0,500][by:作者]纯行级\n[600,400](600,400,0)有(1000,0,0)字" } };
  const out = await r.plugin.lyrics({ id: "1" });
  assert.equal(out.lines[0].text, "纯行级");
  assert.equal(out.lines[0].words, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(out.lines[1].words.map((w) => w.text))), ["有", "字"]);
});

test("隐藏翻译设置同时清掉逐字行的译文", async () => {
  const r = await runtime();
  r.env.body = {
    code: 200, lrc: { lyric: "" }, tlyric: { lyric: "[00:01.00]Translated" },
    yrc: { lyric: "[1000,500](1000,500,0)原文" },
  };
  const shown = await r.plugin.lyrics({ id: "1" });
  assert.equal(shown.lines[0].translation, "Translated");
  r.env.settings.hideLyricTranslation = "true";
  const hidden = await r.plugin.lyrics({ id: "1" });
  assert.equal(hidden.translation, "");
  assert.equal(hidden.lines[0].translation, undefined);
  assert.equal(hidden.lines[0].text, "原文");
});

test("回退到云盘内嵌歌词时不保留在线逐字歌词", async () => {
  const r = await runtime();
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
  r.env.reply = (payload) => payload.songId
    ? { code: 200, lrc: "[00:01.00]内嵌歌词" }
    : { code: 200, uncollected: true, lrc: { lyric: "" }, yrc: { lyric: "[1000,500](1000,500,0)在线逐字" } };
  const out = await r.plugin.lyrics({ id: "7" });
  assert.equal(out.lrc, "[00:01.00]内嵌歌词");
  assert.equal(out.lines, undefined);
});

test("云盘歌词不可用时保持空歌词而不是报错", async () => {
  const r = await runtime();
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
  r.env.reply = (payload) => payload.songId
    ? { code: 404 }
    : { code: 200, lrc: { lyric: "" } };
  assert.deepEqual({ ...(await r.plugin.lyrics({ id: "1" })) }, { lrc: "", translation: "" });
  assert.ok(r.requests.some(q => q.payload.songId === "1"));
});

test("云盘要求登录；未登录不请求个人数据", async () => {
  const r = await runtime("zh-CN");
  await assert.rejects(r.plugin.browse({ page: "cloud" }), e => e.code === "signIn");
  assert.equal(r.requests.length, 0);
});

test("云盘分页保留歌曲编号、元数据和翻页位置", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture" }); r.store.set("account", { id: "42" });
  r.env.reply = (p, url) => {
    assert.ok(url.endsWith("/eapi/v1/cloud/get")); assert.equal(p.limit, 50);
    return { code: 200, count: 100, hasMore: p.offset === 0, data: Array.from({ length: 50 }, (_, i) => ({
      songId: String(1000 + p.offset + i), songName: "个人上传", artist: "原始歌手", album: "个人专辑", cover: "http://p1.music.126.net/cover.jpg",
      simpleSong: { id: 1, name: "公共曲库名称", dt: 180000, ar: [{ id: 2, name: "歌手" }], al: { id: 3, name: "专辑" }, privilege: { st: -200 }, noCopyrightRcmd: { type: 1 } },
    })) };
  };
  const page = await r.plugin.browse({ page: "cloud" });
  assert.equal(page.title, "我的云盘"); assert.equal(page.sections[0].tracks.length, 50);
  const t = page.sections[0].tracks[0];
  assert.equal(t.id, "1000"); assert.equal(t.name, "个人上传"); assert.equal(t.duration, 180000); assert.equal(t.unavailable, false);
  assert.equal(t.album.name, "个人专辑"); assert.equal(t.album.imageUrl, "https://p1.music.126.net/cover.jpg");
  assert.equal(page.sections[1].links[0].page, "cloud:50");
  const last = await r.plugin.browse({ page: "cloud:50" });
  assert.equal(r.requests.at(-1).payload.offset, 50);
  assert.equal(last.sections[1].links.length, 1); assert.equal(last.sections[1].links[0].page, "cloud:0");
});

test("云盘原始文件无需公共匹配；缺少编号不允许播放", async () => {
  const r = await runtime("zh-CN");
  const t = r.models.cloudTrack({ songId: "900001", fileName: "我的录音.flac", artist: "本人", album: "录音" });
  assert.equal(t.id, "900001"); assert.equal(t.name, "我的录音.flac"); assert.equal(t.artists[0].name, "本人"); assert.equal(t.unavailable, false);
  assert.equal(r.models.cloudTrack({ fileName: "无编号文件" }).unavailable, true);
  r.env.settings.quality = "lossless";
  r.env.reply = p => { assert.deepEqual(JSON.parse(p.ids), ["900001"]); return { code: 200, data: [{ url: "https://m.music.126.net/private-file", level: "lossless", type: "flac" }] }; };
  assert.equal((await r.plugin.stream({ id: t.id })).quality, "lossless");
});

test("空云盘、空末页与缺少 hasMore 时均正确停止分页", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture" }); r.store.set("account", { id: "42" });
  r.env.body = { code: 200, data: [], count: 0, hasMore: false };
  const empty = await r.plugin.browse({ page: "cloud" });
  assert.equal(empty.sections.length, 1); assert.equal(empty.sections[0].tracks.length, 0); assert.equal(empty.sections[0].empty, "云盘中还没有歌曲");
  r.env.body = { code: 200, data: [], hasMore: true };
  const last = await r.plugin.browse({ page: "cloud:50" });
  assert.equal(last.sections[1].links.length, 1); assert.equal(last.sections[1].links[0].title, "上一页");
  r.env.body = { code: 200, data: [{ songId: 1 }], count: 2 };
  assert.equal((await r.plugin.browse({ page: "cloud" })).sections[1].links[0].page, "cloud:1");
});

test("云盘参数和异常响应不会伪装成空音乐库", async () => {
  const r = await runtime();r.store.set("cookies", { MUSIC_U: "fixture" });r.store.set("account", { id: "42" });
  for (const page of ["cloud:-1", "cloud:abc", "cloud:9007199254740993", "cloud:0:1"]) await assert.rejects(r.plugin.browse({ page }), e => e.code === "unsupported");
  assert.equal(r.requests.length, 0);
  r.env.body = { code: 200, data: {} };
  await assert.rejects(r.plugin.browse({ page: "cloud" }), e => e.code === "failed");
  r.env.body = { code: 301 };
  await assert.rejects(r.plugin.browse({ page: "cloud" }), e => e.code === "signIn");
});

test("云盘可从发现页进入，新版宿主通过筛选标签翻页", async () => {
  const r = await runtime("zh-CN");
  r.env.body = { code: 200, playlists: [], more: false };
  assert.ok((await r.plugin.browse({})).tabs.some(t => t.page === "cloud" && t.title === "我的云盘"));
  r.store.set("cookies", { MUSIC_U: "fixture" });r.store.set("account", { id: "42" });
  r.env.body = { code: 200, data: [{ songId: 123 }], hasMore: true };
  const page = await r.plugin.browse({ page: "cloud" });
  assert.equal(page.filters[0][0].page, "cloud:1");
  assert.ok(page.tabs.some(t => t.page === "cloud" && t.selected));
  assert.ok(page.tabs.some(t => t.page === "feature"));
});

test("喜欢的歌曲按红心歌单顺序返回并附带收藏时间，分页复用快照且补齐缺失曲目", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture" });
  r.store.set("account", { id: "42", name: "测试用户" });
  const total = 52;
  const baseAt = 1730000000000;
  const trackIds = Array.from({ length: total }, (_, i) => ({
    id: 2000 - i,
    at: i === total - 1 ? 0 : baseAt - i * 1000,
  }));
  const firstBatch = trackIds.slice(0, 50).map(({ id }) => ({
    id, name: `Song ${id}`, dt: 180000, ar: [{ id: 1, name: "Artist" }], al: { id: 2, name: "Album" },
  }));
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/user/playlist")) {
      return {
        code: 200, more: false, playlist: [
          { id: 100, name: "别人的红心", specialType: 5, creator: { userId: 99 } },
          { id: 101, name: "普通歌单", specialType: 0, creator: { userId: 42 } },
          { id: 555, name: "我喜欢的音乐", specialType: 5, creator: { userId: 42 } },
        ],
      };
    }
    if (url.endsWith("/eapi/v6/playlist/detail")) {
      assert.equal(p.id, "555");
      return {
        code: 200,
        playlist: { id: 555, name: "我喜欢的音乐", specialType: 5, creator: { userId: 42 }, trackCount: total, tracks: firstBatch, trackIds },
        privileges: firstBatch.map((x) => ({ id: x.id, st: 0 })),
      };
    }
    if (url.endsWith("/eapi/v3/song/detail")) {
      const ids = JSON.parse(p.c).map((x) => Number(x.id));
      return {
        code: 200,
        songs: ids.map((id) => ({ id, name: `Song ${id}`, dt: 200000, ar: [{ id: 1, name: "Artist" }], al: { id: 2, name: "Album" } })),
        privileges: ids.map((id) => ({ id, st: 0 })),
      };
    }
    throw new Error(`unexpected url: ${url}`);
  };
  const page1 = await r.plugin.liked({ offset: 0 });
  assert.equal(page1.tracks.length, 50);
  assert.equal(page1.more, true);
  assert.equal(page1.tracks[0].id, "2000");
  assert.equal(page1.tracks[0].added, new Date(baseAt).toISOString());
  assert.equal(page1.tracks[1].id, "1999");
  assert.equal(page1.tracks[1].added, new Date(baseAt - 1000).toISOString());
  assert.equal(r.requests.filter((q) => q.url.endsWith("/eapi/v3/song/detail")).length, 0);

  const page2 = await r.plugin.liked({ offset: 50 });
  assert.equal(page2.tracks.length, 2);
  assert.equal(page2.more, false);
  assert.equal(page2.tracks[0].id, "1950");
  assert.equal(page2.tracks[0].added, new Date(baseAt - 50 * 1000).toISOString());
  assert.equal(page2.tracks[1].id, "1949");
  assert.equal("added" in page2.tracks[1], false);
  assert.equal(r.requests.filter((q) => q.url.endsWith("/eapi/user/playlist")).length, 1);
  assert.equal(r.requests.filter((q) => q.url.endsWith("/eapi/v6/playlist/detail")).length, 1);
  assert.equal(r.requests.filter((q) => q.url.endsWith("/eapi/v3/song/detail")).length, 1);
});

test("红心操作、登出和切换账号均会失效喜欢歌曲缓存", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "u1" });
  r.store.set("account", { id: "42", name: "用户一" });
  let version = 1;
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/user/playlist")) {
      const pid = p.uid === "42" ? 555 : 666;
      return { code: 200, more: false, playlist: [{ id: pid, name: "我喜欢的音乐", specialType: 5, creator: { userId: Number(p.uid) } }] };
    }
    if (url.endsWith("/eapi/v6/playlist/detail")) {
      const ids = p.id === "555" ? (version === 1 ? [10] : [20, 10]) : [30];
      return {
        code: 200,
        playlist: {
          id: Number(p.id), specialType: 5, trackCount: ids.length,
          tracks: ids.map((id) => ({ id, name: `Song ${id}`, dt: 1000 })),
          trackIds: ids.map((id, i) => ({ id, at: 1730000000000 - i * 1000 })),
        },
        privileges: ids.map((id) => ({ id, st: 0 })),
      };
    }
    if (url.endsWith("/eapi/radio/like")) return { code: 200 };
    throw new Error(`unexpected url: ${url}`);
  };
  assert.deepEqual((await r.plugin.liked({ offset: 0 })).tracks.map((t) => t.id), ["10"]);
  version = 2;
  await r.plugin.like({ id: "20", on: true });
  assert.deepEqual((await r.plugin.liked({ offset: 0 })).tracks.map((t) => t.id), ["20", "10"]);
  assert.equal(r.requests.filter((q) => q.url.endsWith("/eapi/user/playlist")).length, 1);

  r.plugin.signOut();
  r.store.set("cookies", { MUSIC_U: "u2" });
  r.store.set("account", { id: "43", name: "用户二" });
  assert.deepEqual((await r.plugin.liked({ offset: 0 })).tracks.map((t) => t.id), ["30"]);
  assert.equal(r.requests.filter((q) => q.url.endsWith("/eapi/user/playlist")).length, 2);
});

test("缺少红心歌单时回退到喜欢编号列表，登录失效错误直接上报", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture" });
  r.store.set("account", { id: "42", name: "新用户" });
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/user/playlist")) return { code: 200, more: false, playlist: [] };
    if (url.endsWith("/eapi/song/like/get")) return { code: 200, ids: [7, 8] };
    if (url.endsWith("/eapi/v3/song/detail")) {
      const ids = JSON.parse(p.c).map((x) => Number(x.id));
      return { code: 200, songs: ids.map((id) => ({ id, name: `Song ${id}`, dt: 1000 })), privileges: ids.map((id) => ({ id, st: 0 })) };
    }
    throw new Error(`unexpected url: ${url}`);
  };
  const fallback = await r.plugin.liked({ offset: 0 });
  assert.deepEqual(fallback.tracks.map((t) => t.id), ["7", "8"]);
  assert.equal("added" in fallback.tracks[0], false);

  const r2 = await runtime("zh-CN");
  r2.store.set("cookies", { MUSIC_U: "expired" });
  r2.store.set("account", { id: "42", name: "用户" });
  r2.env.reply = (p, url) => {
    if (url.endsWith("/eapi/user/playlist")) {
      return { code: 200, more: false, playlist: [{ id: 555, specialType: 5, creator: { userId: 42 } }] };
    }
    if (url.endsWith("/eapi/v6/playlist/detail")) return { code: 301 };
    throw new Error(`unexpected url: ${url}`);
  };
  await assert.rejects(r2.plugin.liked({ offset: 0 }), (e) => e.code === "signIn");
  assert.equal(r2.requests.filter((q) => q.url.endsWith("/eapi/song/like/get")).length, 0);
});

test("歌单详情保留添加时间，且读取歌单列表后喜欢的歌曲复用了红心歌单编号", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture" });
  r.store.set("account", { id: "42", name: "用户" });
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/user/playlist")) {
      return { code: 200, more: false, playlist: [{ id: 555, name: "我喜欢的音乐", specialType: 5, creator: { userId: 42 } }] };
    }
    if (url.endsWith("/eapi/v6/playlist/detail")) {
      return {
        code: 200,
        playlist: {
          id: 555, name: "我喜欢的音乐", specialType: 5, creator: { userId: 42 }, trackCount: 2,
          tracks: [{ id: 101, name: "First", dt: 1000 }],
          trackIds: [{ id: 101, at: 1730000000000 }, { id: 102, at: 0 }],
        },
        privileges: [{ id: 101, st: 0 }],
      };
    }
    if (url.endsWith("/eapi/v3/song/detail")) {
      return { code: 200, songs: [{ id: 102, name: "Second", dt: 1000 }], privileges: [{ id: 102, st: 0 }] };
    }
    throw new Error(`unexpected url: ${url}`);
  };
  const pls = await r.plugin.playlists();
  assert.equal(pls[0].fixed, true);
  const pl = await r.plugin.playlist({ id: "555" });
  assert.equal(pl.tracks[0].added, new Date(1730000000000).toISOString());
  assert.equal("added" in pl.tracks[1], false);
  const lk = await r.plugin.liked({ offset: 0 });
  assert.deepEqual(lk.tracks.map((t) => t.id), ["101", "102"]);
  assert.equal(r.requests.filter((q) => q.url.endsWith("/eapi/user/playlist")).length, 1);
});

test("歌曲评论按热门/最新返回并映射字段，分页参数与资源编号校验一致", async () => {
  const r = await runtime("zh-CN");
  const comment = (id, content, reply = false) => ({
    commentId: id,
    content,
    time: 1700000000000,
    likedCount: 3,
    liked: false,
    user: { userId: 9, nickname: "评论者", avatarUrl: "http://p1.music.126.net/a.jpg" },
    beReplied: reply ? [{ beRepliedCommentId: 77, content: "被回复内容", user: { nickname: "楼主" } }] : [],
  });
  r.env.reply = (p, url) => {
    assert.equal(url.endsWith("/eapi/v1/resource/comments/R_SO_4_42"), true);
    assert.equal(p.rid, "42");
    assert.equal(p.limit, 20);
    return {
      code: 200,
      total: 4,
      more: true,
      hotComments: [comment(1, "热门评论")],
      comments: [comment(2, "最新一", true), comment(3, "最新二")],
    };
  };

  const hot = await r.plugin.comments({ id: "42", sort: "hot" });
  assert.equal(hot.comments.map((c) => c.text).join(","), "热门评论");
  assert.equal(hot.more, false);
  assert.equal(hot.total, 4);

  const newest = await r.plugin.comments({ id: "42", sort: "new", offset: 20 });
  assert.equal(newest.comments.map((c) => c.text).join(","), "最新一,最新二");
  assert.equal(newest.more, true);
  assert.equal(newest.total, 4);
  assert.equal(newest.comments[0].id, "2");
  assert.equal(newest.comments[0].time, 1700000000000);
  assert.equal(newest.comments[0].likes, 3);
  assert.equal(newest.comments[0].liked, false);
  assert.equal(newest.comments[0].user.name, "评论者");
  assert.equal(newest.comments[0].user.imageUrl, "https://p1.music.126.net/a.jpg");
  assert.equal(newest.comments[0].replyTo.id, "77");
  assert.equal(newest.comments[0].replyTo.user.name, "楼主");
  assert.equal(newest.comments[0].replyTo.text, "被回复内容");
  assert.equal("replyTo" in newest.comments[1], false);
  assert.equal(r.requests.at(-1).payload.offset, 20);
  await assert.rejects(r.plugin.comments({ id: "abc" }), (e) => e.code === "unavailable");
});

test("从歌单中删除只向指定歌单发送 del 操作，并传递服务错误", async () => {
  const r = await runtime("zh-CN");
  const args = { id: "7", trackIds: ["9007199254740993", "9", "9"] };
  await assert.rejects(r.plugin.removeFromPlaylist(args), { code: "signIn" });
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42" });
  await assert.rejects(r.plugin.removeFromPlaylist({ ...args, id: "invalid" }), { code: "unavailable" });
  assert.equal(r.requests.length, 0);

  r.env.body = { code: 200 };
  await r.plugin.removeFromPlaylist(args);
  assert.equal(r.requests.length, 1);
  const { url, payload: { op, pid, trackIds, imme } } = r.requests[0];
  assert.equal(url, "https://interfacepc.music.163.com/eapi/playlist/manipulate/tracks");
  assert.deepEqual({ op, pid, trackIds, imme }, {
    op: "del", pid: "7", trackIds: '["9007199254740993","9"]', imme: "true",
  });

  r.env.body = { code: 403, message: "无权操作该歌单" };
  await assert.rejects(r.plugin.removeFromPlaylist(args), { code: "failed", message: /无权操作该歌单/ });
});

test("发现页默认是精选，tab 结构照客户端：精选/歌单广场/排行榜/云盘/风格频道", async () => {
  const r = await runtime("zh-CN");
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/user/playlist")) {
      return { code: 200, playlist: [
        { id: 1, name: "一周新歌推荐", playCount: 5e6, updateTime: 2, coverImgUrl: "http://p1.music.126.net/a.jpg" },
        { id: 2, name: "私人雷达 | 每日更新", playCount: 9e6, updateTime: 3, coverImgUrl: "http://p1.music.126.net/b.jpg" },
        { id: 3, name: "小众冷门", playCount: 100, updateTime: 9, coverImgUrl: "http://p1.music.126.net/c.jpg" },
      ] };
    }
    if (url.endsWith("/eapi/personalized/newsong")) {
      return { code: 200, result: [{ song: { id: 11, name: "新歌一", ar: [], al: {}, dt: 1000 } }] };
    }
    if (url.endsWith("/eapi/toplist/detail")) {
      return { code: 200, list: [{ id: 5, name: "飙升榜", tracks: [{ first: "甲", second: "乙" }] }] };
    }
    if (payload.c) return { code: 200, songs: [], privileges: [] };
    return { code: 200 };
  };
  const page = await r.plugin.browse({});
  assert.equal(page.title, "精选");
  assert.equal(JSON.stringify(page.tabs.slice(0, 4).map((t) => [t.title, t.page])),
    JSON.stringify([["精选", "feature"], ["歌单广场", "square"], ["排行榜", "chart"], ["我的云盘", "cloud"]]));
  assert.ok(page.tabs.find((t) => t.page === "feature").selected);
  assert.ok(page.tabs.some((t) => t.title === "华语" && t.page === "style:华语"));
  // 雷达歌单不进官方歌单 shelf，播放量不足百万的也不进
  const shelf = page.sections.find((s) => s.style === "shelf");
  assert.equal(JSON.stringify(shelf.playlists.map((p) => p.id)), JSON.stringify(["1"]));
  assert.equal(shelf.playlists[0].imageUrl, "https://p1.music.126.net/a.jpg?param=512y512");
  assert.equal(page.sections.find((s) => s.style === "songs").tracks[0].name, "新歌一");
  assert.equal(page.sections.find((s) => s.style === "charts").playlists[0].tracks[0].name, "甲");
});

test("歌单广场按分类出网格，更多分类按组折叠", async () => {
  const r = await runtime("zh-CN");
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/playlist/list")) return { code: 200, playlists: [{ id: 7, name: "华语热门", coverImgUrl: "http://p1.music.126.net/a.jpg" }] };
    if (url.endsWith("/eapi/playlist/catalogue")) {
      return { code: 200, categories: { "0": "语种", "1": "风格" }, sub: [
        { name: "华语", category: 0 }, { name: "摇滚", category: 1 },
      ] };
    }
    return { code: 200, playlist: [] };
  };
  const page = await r.plugin.browse({ page: "square:华语" });
  assert.equal(page.title, "歌单广场");
  assert.equal(page.filters[0].find((c) => c.selected).title, "华语");
  const more = page.filters[0].find((c) => c.title === "更多分类");
  assert.equal(JSON.stringify(more.groups.map((g) => g.title)), JSON.stringify(["语种", "风格"]));
  assert.equal(more.groups[0].options[0].page, "square:华语");
  assert.equal(page.sections[0].playlists[0].name, "华语热门");
  assert.ok(page.tabs.find((t) => t.page === "square").selected);
  // 未知的分类也会出现在筛选行里并保持选中
  const custom = await r.plugin.browse({ page: "square:古风" });
  assert.equal(custom.filters[0].find((c) => c.selected).title, "古风");
});

test("排行榜 tab 用 v2 分组，官方榜带前三名", async () => {
  const r = await runtime("zh-CN");
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/toplist/detail/v2")) {
      return { code: 200, data: [
        { name: "官方榜", displayType: "TOP_3", list: [
          { id: 1, targetType: "PLAYLIST", name: "飙升榜", coverUrl: "http://p1.music.126.net/a.jpg", updateFrequency: "每天更新", tracks: [{ first: "歌一", second: "歌手一" }] },
          { id: 2, targetType: "ARTIST", name: "不是歌单" },
        ] },
        { name: "全球榜", list: [{ id: 3, targetType: "PLAYLIST", name: "全球榜一", coverUrl: "http://p1.music.126.net/b.jpg" }] },
      ] };
    }
    return { code: 200 };
  };
  const page = await r.plugin.browse({ page: "chart" });
  assert.equal(page.title, "排行榜");
  const official = page.sections.find((s) => s.title === "官方榜");
  assert.equal(official.style, "charts");
  assert.equal(official.playlists.length, 1);
  assert.equal(official.playlists[0].tracks[0].artists[0].name, "歌手一");
  assert.equal(official.playlists[0].imageUrl, "https://p1.music.126.net/a.jpg?param=512y512");
  const global = page.sections.find((s) => s.title === "全球榜");
  assert.equal(global.style, "grid");
  assert.equal(global.playlists[0].id, "3");
});

test("风格频道取精品和热门歌单，未知名称原样查询，非法页面报错", async () => {
  const r = await runtime("zh-CN");
  const cats = [];
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/playlist/highquality/list")) { cats.push(["best", payload.cat]); return { code: 200, playlists: [{ id: 1, name: "精品一" }] }; }
    if (url.endsWith("/eapi/playlist/list")) { cats.push(["hot", payload.cat]); return { code: 200, playlists: [{ id: 2, name: "热门一" }] }; }
    return { code: 200 };
  };
  const page = await r.plugin.browse({ page: "style:摇滚" });
  assert.equal(page.title, "摇滚");
  assert.equal(JSON.stringify(cats), JSON.stringify([["best", "摇滚"], ["hot", "摇滚"]]));
  assert.equal(page.sections.find((s) => s.title === "精品歌单").playlists[0].name, "精品一");
  assert.equal(page.sections.find((s) => s.title === "热门歌单").playlists[0].name, "热门一");
  // 电音映射到电子分类
  cats.length = 0;
  await r.plugin.browse({ page: "style:电音" });
  assert.equal(JSON.stringify(cats[0]), JSON.stringify(["best", "电子"]));
  // 空风格参数落到第一个频道（欧美）
  const first = await r.plugin.browse({ page: "style" });
  assert.ok(first.tabs.find((t) => t.page === "style:欧美").selected);
  await assert.rejects(r.plugin.browse({ page: "nonsense" }), (e) => e.code === "unsupported");
});

test("旧的分类分页链接重定向进歌单广场", async () => {
  const r = await runtime("zh-CN");
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/playlist/list")) return { code: 200, playlists: [] };
    if (url.endsWith("/eapi/playlist/catalogue")) return { code: 200 };
    return { code: 200 };
  };
  const page = await r.plugin.browse({ page: "playlists:华语:0" });
  assert.equal(page.title, "歌单广场");
  assert.equal(page.filters[0].find((c) => c.selected).title, "华语");
  assert.ok(page.tabs.find((t) => t.page === "square").selected);
});

test("首页接入客户端推荐流：为你推荐、雷达歌单、榜单精选", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
  const track = (id, name) => ({
    id, name, ar: [{ id: 1, name: "歌手" }],
    al: { id: 2, name: "专辑", picUrl: "http://p1.music.126.net/a.jpg" }, dt: 1000,
  });
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/homepage/block/page")) {
      return { code: 200, data: { blocks: [
        { blockCode: "HOMEPAGE_BLOCK_PLAYLIST_RCMD", creatives: [{ resources: [
          { resourceId: 77, uiElement: { mainTitle: { title: "流内歌单" }, image: { imageUrl: "http://p1.music.126.net/feed.jpg" } }, resourceExtInfo: { playCount: 100 } },
        ] }] },
        { blockCode: "HOMEPAGE_BLOCK_STYLE_RCMD", uiElement: { subTitle: { title: "按你口味推荐" } }, creatives: [{ resources: [
          { resourceId: 201, uiElement: {}, resourceExtInfo: { songData: track(201, "口味一"), songPrivilege: { st: 0 } } },
        ] }] },
        { blockCode: "HOMEPAGE_BLOCK_MGC_PLAYLIST", uiElement: { subTitle: { title: "猜你喜欢" } }, creatives: [{ resources: [
          { resourceId: 301, uiElement: { mainTitle: { title: "华语私人雷达 | 每日更新35首" }, image: { imageUrl: "http://p1.music.126.net/radar.jpg" } }, resourceExtInfo: {} },
        ] }] },
      ] } };
    }
    if (payload.limit === 24) return { code: 200, result: [{ id: 88, name: "推荐歌单二", picUrl: "http://p1.music.126.net/b.jpg", creator: { nickname: "网易云" } }] };
    if (payload.uid === "42") return { code: 200, playlist: [{ id: 7, specialType: 5 }] };
    if (payload.uid === "1463586082") {
      return { code: 200, playlist: [
        { id: 301, name: "华语私人雷达 | 最懂你的华语推荐", coverImgUrl: "http://p1.music.126.net/radar.jpg", playCount: 9e6 },
        { id: 302, name: "宝藏雷达 | 每日更新", coverImgUrl: "http://p1.music.126.net/r2.jpg", playCount: 1e6 },
      ] };
    }
    if (String(payload.id) === "3136952023") return { code: 200, playlist: { tracks: [track(1, "雷达第一首")], coverImgUrl: "http://p1.music.126.net/pr.jpg" } };
    if (url.endsWith("/eapi/toplist/detail")) {
      return { code: 200, list: [{ id: 5, name: "飙升榜", updateFrequency: "每天更新", tracks: [{ first: "榜一", second: "歌手" }] }] };
    }
    if (url.endsWith("/eapi/v3/song/detail")) {
      return { code: 200, songs: JSON.parse(payload.c).map((x) => ({ id: x.id, name: `歌曲${x.id}`, ar: [], al: {}, dt: 1000 })), privileges: [] };
    }
    if (payload.limit === 50) return { code: 200, data: { list: [] } };
    return { code: 200, data: { dailySongs: [track(1, "日推一")] } };
  };
  const home = await r.plugin.home();
  // 为你推荐：用 feed 的块标题，歌曲详情补齐
  const songs = home.sections.find((s) => s.style === "songs");
  assert.equal(songs.title, "按你口味推荐");
  assert.equal(songs.tracks[0].name, "歌曲201");
  // 雷达歌单：feed 在前、官方账号补齐、按 | 拆名、去重
  const radar = home.sections.find((s) => s.title === "猜你喜欢");
  assert.equal(radar.style, "shelf");
  assert.equal(JSON.stringify(radar.playlists.map((p) => p.id)), JSON.stringify(["301", "302"]));
  assert.equal(radar.playlists[0].name, "华语私人雷达");
  assert.equal(radar.playlists[0].subtitle, "每日更新35首");
  assert.equal(radar.playlists[1].subtitle, "每日更新");
  // 榜单精选带前三名
  const charts = home.sections.find((s) => s.style === "charts");
  assert.equal(charts.title, "榜单精选");
  assert.equal(charts.playlists[0].tracks[0].name, "榜一");
  assert.equal(charts.playlists[0].description, "每天更新");
  // 私人雷达大卡今天的第一首做副标题
  const modes = home.sections.find((s) => s.style === "modes").modes;
  const personalRadar = modes.find((m) => m.playlist === "3136952023");
  assert.equal(personalRadar.subtitle, "今天从「雷达第一首」听起");
  // 私人漫游在小行
  assert.ok(modes.some((m) => m.station === "roam"));
});

test("首页推荐流失败时退回个性化歌单，未登录不请求 feed", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/homepage/block/page")) return { code: 500 };
    if (payload.limit === 24) return { code: 200, result: [{ id: 86, name: "大卡一", picUrl: "", creator: {} }, { id: 87, name: "大卡二", picUrl: "", creator: {} }, { id: 88, name: "推荐歌单", picUrl: "", creator: {} }] };
    if (payload.uid) return { code: 200, playlist: [] };
    if (payload.limit === 50) return { code: 200, data: { list: [] } };
    return { code: 200, data: {} };
  };
  const home = await r.plugin.home();
  const shelf = home.sections.find((s) => s.style === "shelf");
  assert.equal(shelf.playlists[0].id, "88");

  const guest = await runtime("zh-CN");
  guest.env.reply = (payload) => {
    if (payload.limit === 24) return { code: 200, result: [] };
    return { code: 200 };
  };
  const guestHome = await guest.plugin.home();
  assert.ok(guestHome.sections.every((s) => s.style === "shelf" || s.links));
  assert.ok(!guest.requests.some((q) => String(q.url).endsWith("/eapi/homepage/block/page")));
});

test("私人漫游电台不需要 seed，未登录报错", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/v1/radio/get")) {
      return { code: 200, data: [{ id: 9, name: "漫游一", ar: [], al: {}, dt: 1000 }] };
    }
    return { code: 200 };
  };
  const page = await r.plugin.station({ id: "roam" });
  assert.equal(page.tracks[0].name, "漫游一");
  assert.equal(page.more, true);
  const guest = await runtime("zh-CN");
  await assert.rejects(guest.plugin.station({ id: "roam" }), (e) => e.code === "signIn");
});

const playLog = (runtime) => {
  const payload = runtime.requests.at(-1)?.payload;
  assert.ok(payload, "应该发出了播放上报请求");
  return JSON.parse(payload.logs).find((entry) => entry.action === "play");
};

// 「我喜欢的音乐」封面跟着最新收藏的歌走：缓存要能过期，收藏新歌后立刻失效。
function likedCoverFixture(r) {
  const state = { cover: "https://p1.music.126.net/liked-old.jpg" };
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/homepage/block/page")) return { code: 200, data: { blocks: [] } };
    if (url.endsWith("/eapi/toplist/detail")) return { code: 200, list: [] };
    if (url.endsWith("/eapi/play-record/song/list")) return { code: 200, data: { list: [] } };
    if (url.endsWith("/eapi/radio/like")) return { code: 200 };
    if (payload.limit === 24) return { code: 200, result: [] };
    if (payload.uid === "42") return { code: 200, playlist: [{ id: 7, specialType: 5, creator: { userId: 42 } }] };
    if (String(payload.id) === "7") return { code: 200, playlist: { id: 7, specialType: 5, coverImgUrl: state.cover } };
    return { code: 200, data: { dailySongs: [] } };
  };
  const card = async () => {
    const home = await r.plugin.home();
    return home.sections.find((s) => s.style === "modes").modes.find((m) => m.playlist === "7");
  };
  const detailCalls = () => r.requests
    .filter((q) => String(q.url).endsWith("/eapi/v6/playlist/detail") && String(q.payload.id) === "7").length;
  return { state, card, detailCalls };
}

async function likedCoverRuntime() {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "测试用户" });
  return { r, ...likedCoverFixture(r) };
}

test("「我喜欢的音乐」封面过期后重新取，跟上最新收藏", async () => {
  const { r, state, card, detailCalls } = await likedCoverRuntime();
  r.env.now = Date.parse("2026-12-24T00:00:00Z");
  assert.equal((await card()).imageUrl, state.cover);
  assert.equal(detailCalls(), 1, "第一次取封面应该请求一次歌单详情");

  // 5 分钟内复用缓存，不再重复请求。
  r.env.now += 60 * 1000;
  assert.equal((await card()).imageUrl, state.cover);
  assert.equal(detailCalls(), 1);

  // 收藏了新歌，线上封面已经换掉：过期后首页要跟着换，而不是一直显示旧封面。
  state.cover = "https://p1.music.126.net/liked-new.jpg";
  r.env.now += 6 * 60 * 1000;
  assert.equal((await card()).imageUrl, state.cover);
  assert.equal(detailCalls(), 2);
});

test("收藏或取消收藏后首页封面立即失效", async () => {
  const { r, state, card, detailCalls } = await likedCoverRuntime();
  r.env.now = Date.parse("2026-12-24T00:00:00Z");
  assert.equal((await card()).imageUrl, state.cover);
  assert.equal(detailCalls(), 1);

  state.cover = "https://p1.music.126.net/liked-new.jpg";
  await r.plugin.like({ id: "150617", on: true });
  assert.equal((await card()).imageUrl, state.cover, "刚收藏完不该等缓存过期");
  assert.equal(detailCalls(), 2);
});

test("退出登录清掉封面缓存，换账号不沿用", async () => {
  const { r, card } = await likedCoverRuntime();
  await card();
  assert.ok(r.store.has("likedCover"));
  r.plugin.signOut();
  assert.ok(!r.store.has("likedCover"));
  assert.ok(!r.store.has("likedCoverAt"));
});

// 把一次歌单详情响应挂起，模拟「封面请求在途时又收藏或退出登录」的竞态。
function holdDetail(r) {
  const base = r.env.reply;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let held = false;
  r.env.reply = (payload, url) => {
    if (!held && url.endsWith("/eapi/v6/playlist/detail") && String(payload.id) === "7") {
      held = true;
      const body = base(payload, url);
      return gate.then(() => body);
    }
    return base(payload, url);
  };
  return { release: () => release(), started: () => held };
}

async function waitUntil(condition, message) {
  for (let i = 0; i < 500 && !condition(); i++) await new Promise((done) => setTimeout(done, 1));
  assert.ok(condition(), message);
}

test("封面请求在途时收藏，晚到的响应不写回旧封面", async () => {
  const { r, state, card, detailCalls } = await likedCoverRuntime();
  const hold = holdDetail(r);
  const pending = card();
  await waitUntil(hold.started, "歌单详情请求应该已经发出");
  state.cover = "https://p1.music.126.net/liked-new.jpg";
  await r.plugin.like({ id: "150617", on: true });
  hold.release();
  await pending;
  assert.ok(!r.store.has("likedCover"), "在途响应不该把刚清掉的封面写回缓存");
  assert.equal((await card()).imageUrl, state.cover);
  assert.equal(detailCalls(), 2);
});

test("封面请求在途时退出登录，晚到的响应不再写缓存", async () => {
  const { r, card } = await likedCoverRuntime();
  const hold = holdDetail(r);
  const pending = card();
  await waitUntil(hold.started, "歌单详情请求应该已经发出");
  r.plugin.signOut();
  hold.release();
  await pending;
  assert.ok(!r.store.has("likedCover"));
  assert.ok(!r.store.has("likedCoverAt"));
});

// 延迟 /api/user/playlist：A 的歌单列表还在路上时切到 B，旧结果不能算到 B 头上。
test("取歌单编号期间切换账号，上一账号的封面不挂到新账号", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42", name: "甲" });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let held = false;
  r.env.reply = (payload, url) => {
    if (!held && url.endsWith("/eapi/user/playlist") && payload.uid === "42") {
      held = true;
      return gate.then(() => ({
        code: 200,
        playlist: [{ id: 7, specialType: 5, creator: { userId: 42 }, coverImgUrl: "https://p1.music.126.net/a7.jpg" }],
      }));
    }
    if (url.endsWith("/eapi/w/nuser/account/get")) return { code: 200, profile: { userId: 43, nickname: "乙" } };
    if (url.endsWith("/eapi/user/playlist") && payload.uid === "43") {
      return { code: 200, playlist: [{ id: 8, specialType: 5, creator: { userId: 43 }, coverImgUrl: "https://p1.music.126.net/b8.jpg" }] };
    }
    if (String(payload.id) === "7") return { code: 200, playlist: { id: 7, coverImgUrl: "https://p1.music.126.net/a7.jpg" } };
    if (String(payload.id) === "8") return { code: 200, playlist: { id: 8, coverImgUrl: "https://p1.music.126.net/b8.jpg" } };
    if (url.endsWith("/eapi/homepage/block/page")) return { code: 200, data: { blocks: [] } };
    if (url.endsWith("/eapi/toplist/detail")) return { code: 200, list: [] };
    if (url.endsWith("/eapi/play-record/song/list")) return { code: 200, data: { list: [] } };
    if (payload.limit === 24) return { code: 200, result: [] };
    return { code: 200, data: { dailySongs: [] } };
  };
  const pending = r.plugin.home();
  await waitUntil(() => held, "歌单列表请求应该已经发出");
  // 切换账号：verify 看到账号变了，清掉 A 的歌单编号与封面缓存。
  await r.plugin.account();
  release();
  const home = await pending;
  const modes = home.sections.find((s) => s.style === "modes").modes;
  assert.ok(!modes.some((m) => m.playlist === "7"), "上一账号的歌单不该出现在新账号首页");
  assert.ok(!r.store.has("likedCover"), "上一账号的封面不该写入缓存");

  // B 自己的首页照常拿到自己的歌单与封面。
  const next = (await r.plugin.home()).sections.find((s) => s.style === "modes").modes;
  assert.equal(next.find((m) => m.playlist === "8")?.imageUrl, "https://p1.music.126.net/b8.jpg");
});

const signedIn = async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42" });
  const track = (id, duration) => ({ id, name: "fixture", duration, source: "netease" });
  return { r, track };
};

test("播放上报：长曲听满 4 分钟才计，time 用实际收听秒数", async () => {
  const { r, track } = await signedIn();
  const long = track("9", 20 * 60 * 1000);
  await r.plugin.playEnded({ track: long, played: 239000 });
  assert.equal(r.requests.length, 0);
  await r.plugin.playEnded({ track: long, played: 245000 });
  assert.equal(r.requests.length, 1);
  assert.equal(playLog(r).json.time, 245);
  assert.equal(playLog(r).json.end, "playend");
});

test("播放上报：短曲按半首计，跳过的不足门槛不报", async () => {
  const { r, track } = await signedIn();
  const short = track("10", 40000);
  await r.plugin.playEnded({ track: short, played: 8000 });
  assert.equal(r.requests.length, 0);
  await r.plugin.playEnded({ track: short, played: 25000 });
  assert.equal(r.requests.length, 1);
  assert.equal(playLog(r).json.time, 25);
});

test("播放上报：拖回开头重听照实上报，不按曲长截断", async () => {
  const { r, track } = await signedIn();
  await r.plugin.playEnded({ track: track("11", 180000), played: 300000 });
  assert.equal(r.requests.length, 1);
  assert.equal(playLog(r).json.time, 300);
});

test("播放上报：未登录或非本音源不上报", async () => {
  const r = await runtime("zh-CN");
  await r.plugin.playEnded({ track: { id: "12", duration: 200000, source: "netease" }, played: 120000 });
  assert.equal(r.requests.length, 0);
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42" });
  await r.plugin.playEnded({ track: { id: "12", duration: 200000, source: "local" }, played: 120000 });
  await r.plugin.playEnded({ track: { id: "abc", duration: 200000, source: "netease" }, played: 120000 });
  assert.equal(r.requests.length, 0);
});

test("播放上报：曲长短于 30 秒不计，正好 30 秒按半首计", async () => {
  const { r, track } = await signedIn();
  const twentyNine = track("13", 29000);
  await r.plugin.playEnded({ track: twentyNine, played: 29000 });
  assert.equal(r.requests.length, 0);
  const thirty = track("14", 30000);
  await r.plugin.playEnded({ track: thirty, played: 14000 });
  assert.equal(r.requests.length, 0);
  await r.plugin.playEnded({ track: thirty, played: 15000 });
  assert.equal(r.requests.length, 1);
  assert.equal(playLog(r).json.time, 15);
});

test("歌曲菜单可复制公开网页链接，不登录、不打开网页，也不请求网络", async () => {
  const r = await runtime("en");
  const track = { id: "9007199254740993", source: "netease", url: "https://example.invalid/private" };
  const items = r.plugin.trackMenu({ track });
  assert.equal(items.find((item) => item.id === "copy-song-link")?.title, "Copy song link");
  assert.ok(items.some((item) => item.id === "heartbeat"));
  assert.ok(items.some((item) => item.id === "open-netease"));
  const expected = "https://music.163.com/song?id=9007199254740993";
  assert.deepEqual({ ...r.plugin.menuAction({ id: "copy-song-link", track }) }, { copy: expected });
  assert.deepEqual(r.openedURLs, []);
  assert.equal(r.requests.length, 0);
  assert.deepEqual({ ...r.plugin.menuAction({ id: "open-netease", track }) }, {});
  assert.deepEqual(r.openedURLs, [expected]);
});

test("无有效歌曲编号或非网易云音源时不提供复制链接", async () => {
  const r = await runtime("zh-CN");
  for (const track of [undefined, { id: "0" }, { id: "11&foo=1" }, { id: "11", source: "local" }]) {
    assert.ok(!r.plugin.trackMenu({ track }).some((item) => item.id === "copy-song-link"));
    assert.throws(() => r.plugin.menuAction({ id: "copy-song-link", track }), (e) => e.code === "unavailable");
  }
  assert.equal(r.openedURLs.length, 0);
  assert.equal(r.requests.length, 0);
});

test("每日推荐详情未登录时不请求数据，且虚拟歌单不能加歌或删歌", async () => {
  const r = await runtime("zh-CN");
  const id = "daily-recommendations-2026-12-20";
  await assert.rejects(r.plugin.playlist({ id }), (e) => e.code === "signIn");
  assert.equal(r.requests.length, 0);
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42" });
  await assert.rejects(r.plugin.addToPlaylist({ id, trackIds: ["11"] }), (e) => e.code === "unavailable");
  await assert.rejects(r.plugin.removeFromPlaylist({ id, trackIds: ["11"] }), (e) => e.code === "unavailable");
  assert.equal(r.requests.length, 0);
});

test("每日推荐为空时仍返回只读详情，旧入口仍使用推荐接口", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42" });
  r.env.body = { code: 200, data: { dailySongs: [] } };
  const detail = await r.plugin.playlist({ id: "daily-recommendations-2026-12-20" });
  assert.ok(detail.fixed);
  assert.equal(detail.trackCount, 0);
  assert.equal(detail.tracks.length, 0);
  const page = await r.plugin.browse({ page: "daily" });
  assert.equal(page.sections[0].tracks.length, 0);
  assert.equal(r.requests.length, 2);
  assert.ok(r.requests.every((q) => q.url.endsWith("/eapi/v3/discovery/recommend/songs")));
});

test("专辑详情按当前账号读取单张专辑的收藏布尔值", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42" });
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/album/detail/dynamic")) {
      assert.equal(payload.id, "9");
      return { code: 200, isSub: r.store.get("account").id === "42" };
    }
    assert.ok(url.endsWith("/eapi/v1/album/9"));
    return { code: 200, album: { id: 9, name: "专辑" }, songs: [{ id: 90, name: "歌曲" }] };
  };
  const saved = await r.plugin.album({ id: "9" });
  assert.equal(saved.album.saved, true);
  assert.equal(saved.tracks[0].id, "90");
  assert.equal(r.requests.length, 2);
  r.store.set("cookies", { MUSIC_U: "other-fixture-session" });
  r.store.set("account", { id: "43" });
  r.store.set("sessionEpoch", 1);
  assert.equal((await r.plugin.album({ id: "9" })).album.saved, false);
  assert.equal(r.requests.length, 4);
  assert.ok(!r.requests.some(({ url }) => url.includes("/sublist")));
});

test("专辑详情未登录不读收藏，状态失败或非布尔值时仍返回曲目", async () => {
  const r = await runtime("zh-CN");
  let status = { code: 503 };
  r.env.reply = (_, url) => url.endsWith("/eapi/album/detail/dynamic")
    ? status : { code: 200, album: { id: 9, name: "专辑" }, songs: [{ id: 90, name: "歌曲" }] };
  const guest = await r.plugin.album({ id: "9" });
  assert.equal(r.requests.length, 1);
  assert.ok(!Object.hasOwn(guest.album, "saved"));
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42" });
  for (const reply of [{ code: 503 }, { code: 200 }, { code: 200, isSub: "false" }]) {
    status = reply;
    const detail = await r.plugin.album({ id: "9" });
    assert.ok(!Object.hasOwn(detail.album, "saved"));
    assert.equal(detail.tracks[0].id, "90");
  }
});

test("读取专辑中切换账号时不沿用上一账号的收藏状态", async () => {
  const r = await runtime("zh-CN");
  r.store.set("cookies", { MUSIC_U: "fixture-session" });
  r.store.set("account", { id: "42" });
  r.env.reply = (_, url) => {
    if (url.endsWith("/eapi/album/detail/dynamic")) {
      r.store.set("sessionEpoch", 1);
      r.store.set("account", { id: "43" });
      return { code: 200, isSub: true };
    }
    return { code: 200, album: { id: 9, name: "专辑" }, songs: [] };
  };
  assert.ok(!Object.hasOwn((await r.plugin.album({ id: "9" })).album, "saved"));
});

const cloudCoverA = "https://p1.music.126.net/a.jpg";
const cloudCoverB = "https://p2.music.126.net/b.jpg";
for (const [label, fields, expected] of [
  ["顶层 HTTP 封面优先并转 HTTPS", { cover: cloudCoverA.replace("https:", "http:"), simpleSong: { al: { picUrl: cloudCoverB } } }, cloudCoverA],
  ["使用新结构专辑封面", { simpleSong: { al: { picUrl: cloudCoverB } } }, cloudCoverB],
  ["使用旧结构专辑封面", { simpleSong: { album: { picUrl: cloudCoverB } } }, cloudCoverB],
  ["使用新结构备用封面", { simpleSong: { al: { blurPicUrl: cloudCoverB } } }, cloudCoverB],
  ["忽略数字封面编号", { cover: 12345, simpleSong: { al: { picUrl: cloudCoverB } } }, cloudCoverB],
  ["忽略空白封面", { cover: "   ", simpleSong: { al: { picUrl: cloudCoverB } } }, cloudCoverB],
  ["空 al 不挡住旧结构备用封面", { simpleSong: { al: {}, album: { blurPicUrl: cloudCoverB } } }, cloudCoverB],
  ["无封面数据时留空", {}, ""],
  ["拒绝无效链接并继续找封面", { cover: "https://", simpleSong: { al: { picUrl: "file:///a.jpg" }, album: { blurPicUrl: cloudCoverB } } }, cloudCoverB],
  ["全部候选链接无效时留空", { cover: "0", simpleSong: { al: { blurPicUrl: "file:///a.jpg" } } }, ""],
]) {
  test(`云盘封面：${label}`, async () => {
    const r = await runtime("zh-CN");
    r.store.set("cookies", { MUSIC_U: "fixture-session" });
    r.store.set("account", { id: "42" });
    r.env.body = { code: 200, count: 1, hasMore: false, data: [{
      ...fields, songId: "900001", simpleSong: { id: 1, noCopyrightRcmd: { type: 1 }, ...fields.simpleSong },
    }] };
    const page = await r.plugin.browse({ page: "cloud" });
    const [track] = page.sections[0].tracks;
    assert.equal(track.id, "900001");
    assert.equal(track.unavailable, false);
    assert.equal(r.requests.length, 1);
    assert.ok(r.requests[0].url.endsWith("/eapi/v1/cloud/get"));
    assert.equal(track.album.imageUrl, expected);
  });
}
