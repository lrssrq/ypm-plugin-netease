import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRuntime, json, login, repoRoot, timeoutError } from "./helpers/vm-runtime.mjs";

const manifest = JSON.parse(readFileSync(path.join(repoRoot, "plugin.json"), "utf8"));

function dailySong(id) {
  return { id, name: `Daily ${id}`, dt: 180000, ar: [{ id: 7, name: "Artist" }], al: { id: 8, name: "Album", picUrl: "http://p1.music.126.net/al.jpg" } };
}

// Minimal NetEase fixture router for home/browse tests; customize via handlers.
function baseReply(handlers = {}) {
  return (payload, url) => {
    for (const [suffix, fn] of Object.entries(handlers)) {
      if (url.endsWith(suffix)) {
        const r = fn(payload, url);
        if (r !== undefined) return r;
      }
    }
    if (url.endsWith("/eapi/personalized/playlist")) {
      return { code: 200, result: [{ id: 88, name: "推荐歌单", trackCount: 10, playCount: 1200, creator: { nickname: "官方" } }] };
    }
    if (url.endsWith("/eapi/user/playlist")) {
      if (String(payload.uid) !== "42") return { code: 200, playlist: [] };
      return { code: 200, more: false, playlist: [{ id: 555, name: "我喜欢的音乐", specialType: 5, trackCount: 2, creator: { userId: 42 } }] };
    }
    if (url.endsWith("/eapi/v6/playlist/detail")) {
      return { code: 200, playlist: { id: payload.id, name: "歌单", coverImgUrl: "http://p1.music.126.net/c.jpg", trackCount: 0, tracks: [], trackIds: [], specialType: 0 } };
    }
    if (url.endsWith("/eapi/play-record/song/list")) return { code: 200, data: { list: [] } };
    if (url.endsWith("/eapi/homepage/block/page")) return { code: 200, data: { blocks: [] } };
    if (url.endsWith("/eapi/toplist/detail")) return { code: 200, list: [] };
    if (url.endsWith("/eapi/personalized/newsong")) return { code: 200, result: [] };
    if (url.endsWith("/eapi/v3/song/detail")) return { code: 200, songs: [], privileges: [] };
    return { code: 200 };
  };
}

function allModes(homePage) {
  return homePage.sections.filter((s) => s.style === "modes").flatMap((s) => s.modes || []);
}

test("M0: manifest has no navigation and keeps permissions and lists all settings", async () => {
  assert.equal(manifest.navigation, undefined);
  assert.equal(manifest.minAppVersion, "3.2.0");
  assert.deepEqual(json(manifest.permissions.network), ["clientlog.music.163.com", "interfacepc.music.163.com", "music.163.com"]);
  assert.equal(manifest.permissions.process, undefined);
  assert.deepEqual(json(manifest.settings.map((s) => s.key)), ["quality", "hideLyricTranslation", "profileRankingPeriod"]);
});

test("M0: Discover places new-albums after cloud, keeps exactly one selected tab, works on empty albums", async () => {
  const r = await createRuntime();
  const nav = r.modNs("core/navigation.js");
  assert.deepEqual(json(nav.TABS.slice(0, 5).map(([, page]) => page)), ["feature", "square", "chart", "cloud-v2:?g=0", "new-albums"]);
  assert.equal(nav.TABS[5][1], "style:欧美");

  r.env.reply = baseReply({
    "/eapi/album/new": () => ({ code: 200, albums: [{ id: 12, name: "新专辑", picUrl: "http://p1.music.126.net/a.jpg", size: 10, publishTime: 1735689600000 }] }),
  });
  const albumsPage = await r.plugin.browse({ page: "new-albums" });
  assert.equal(albumsPage.tabs.filter((t) => t.selected).length, 1);
  assert.equal(albumsPage.tabs.find((t) => t.selected).page, "new-albums");
  assert.equal(albumsPage.sections[0].title, "最新专辑");
  assert.equal(albumsPage.sections[0].style, "grid");
  assert.equal(albumsPage.sections[0].albums[0].name, "新专辑");
  assert.equal(albumsPage.sections[0].albums[0].imageUrl, "https://p1.music.126.net/a.jpg");
  assert.ok(albumsPage.sections.every((s) => !s.links));

  r.env.reply = baseReply({ "/eapi/album/new": () => ({ code: 200, albums: [] }) });
  const emptyAlbums = await r.plugin.browse({ page: "new-albums" });
  assert.equal(emptyAlbums.sections[0].albums.length, 0);
  assert.equal(emptyAlbums.tabs.length, albumsPage.tabs.length);
  assert.deepEqual(json(emptyAlbums.tabs.filter((t) => t.selected).map((t) => t.page)), ["new-albums"]);

  for (const pageName of ["chart", "square", "style:摇滚"]) {
    r.env.reply = baseReply();
    const p = await r.plugin.browse({ page: pageName });
    assert.equal(p.tabs.filter((t) => t.selected).length, 1, pageName);
  }
  const cloudSel = nav.discoverTabs("cloud-v2:?g=2").filter((t) => t.selected);
  assert.equal(cloudSel.length, 1);
  assert.equal(cloudSel[0].page, "cloud-v2:?g=0");
  const albumSel = nav.discoverTabs("new-albums").filter((t) => t.selected);
  assert.equal(albumSel.length, 1);
  assert.equal(albumSel[0].page, "new-albums");
});

test("M0: Home has no links-only sections and guest Home has no daily or retry card", async () => {
  const guest = await createRuntime();
  guest.env.reply = baseReply();
  const guestHome = await guest.plugin.home();
  assert.ok(guestHome.sections.every((s) => !s.links));
  assert.equal(allModes(guestHome).some((m) => String(m.playlist || "").includes("daily-recommendations")), false);
  assert.ok(guest.env.requests.every((q) => !q.url.endsWith("/eapi/v3/discovery/recommend/songs")));

  const r = await createRuntime();
  login(r.store);
  r.env.reply = baseReply({ "/eapi/v3/discovery/recommend/songs": () => ({ code: 200, data: { dailySongs: [dailySong(101)] } }) });
  const home = await r.plugin.home();
  assert.ok(home.sections.every((s) => !s.links));
  const dailyModes = allModes(home).filter((m) => m.title === "每日推荐");
  assert.equal(dailyModes.length, 1);
  assert.equal(dailyModes[0].playlist, "daily-recommendations-2027-01-15");
  assert.equal(dailyModes[0].tracks.length, 1);
  const normalDetail = await r.plugin.playlist({ id: dailyModes[0].playlist });
  assert.equal(normalDetail.mine, false);
  assert.equal(normalDetail.fixed, true);
  assert.equal(normalDetail.tracks[0].id, "101");
});

test("M0: daily retry route bypasses cached empty detail and succeeds after initial failure", async () => {
  const r = await createRuntime();
  login(r.store);
  let mode = "fail"; // fail -> empty -> recover
  r.env.reply = baseReply({
    "/eapi/v3/discovery/recommend/songs": () => {
      if (mode === "fail") return { __throw: timeoutError() };
      if (mode === "empty") return { code: 200, data: { dailySongs: [] } };
      return { code: 200, data: { dailySongs: [dailySong(201), dailySong(202)] } };
    },
  });
  // Simulated stock-host detail map: caches successful detail payloads by playlist ID.
  const hostDetailCache = new Map();
  async function openHostPlaylist(routeId) {
    if (hostDetailCache.has(routeId)) return hostDetailCache.get(routeId);
    const detail = await r.plugin.playlist({ id: routeId });
    hostDetailCache.set(routeId, detail);
    return detail;
  }

  const home1 = await r.plugin.home();
  assert.ok(home1.sections.every((s) => !s.links));
  const dailyEntries1 = allModes(home1).filter((m) => m.title === "每日推荐");
  assert.equal(dailyEntries1.length, 1);
  const retryId1 = dailyEntries1[0].playlist;
  assert.match(retryId1, /^daily-recommendations-2027-01-15-r1$/);
  assert.equal("tracks" in dailyEntries1[0], false);

  // Open while server returns empty: genuine empty detail gets cached under retryId1 by host.
  mode = "empty";
  const emptyOpen = await openHostPlaylist(retryId1);
  assert.equal(emptyOpen.mine, false);
  assert.equal(emptyOpen.fixed, true);
  assert.equal(emptyOpen.tracks.length, 0);
  assert.ok(hostDetailCache.has(retryId1));

  // Fresh home while still failing builds a new retry route ID without embedded tracks.
  const home2 = await r.plugin.home();
  const dailyEntries2 = allModes(home2).filter((m) => m.title === "每日推荐");
  assert.equal(dailyEntries2.length, 1);
  const retryId2 = dailyEntries2[0].playlist;
  assert.notEqual(retryId2, retryId1);
  assert.equal("tracks" in dailyEntries2[0], false);
  const dailyCallsBeforeOpen = r.env.requests.filter((q) => q.url.endsWith("/eapi/v3/discovery/recommend/songs")).length;
  mode = "recover";
  const opened = await openHostPlaylist(retryId2);
  assert.deepEqual(json(opened.tracks.map((t) => t.id)), ["201", "202"]);
  assert.equal(opened.mine, false);
  assert.equal(opened.fixed, true);
  const dailyCallsAfterOpen = r.env.requests.filter((q) => q.url.endsWith("/eapi/v3/discovery/recommend/songs")).length;
  assert.equal(dailyCallsAfterOpen, dailyCallsBeforeOpen + 1, "retry card open fetches fresh daily songs once");
  assert.equal(hostDetailCache.get(retryId1).tracks.length, 0);

  const legacyDaily = await r.plugin.browse({ page: "daily" });
  assert.equal(legacyDaily.sections[0].tracks.length, 2);
});

test("M0: two consecutive daily detail failures surface errors; auth failure propagates from Home", async () => {
  const r = await createRuntime();
  login(r.store);
  r.env.reply = baseReply({
    "/eapi/v3/discovery/recommend/songs": () => ({ __throw: timeoutError() }),
  });
  const home1 = await r.plugin.home();
  const retry1 = allModes(home1).find((m) => m.title === "每日推荐");
  await assert.rejects(r.plugin.playlist({ id: retry1.playlist }), (e) => e.code === "failed" && e.timedOut);
  await assert.rejects(r.plugin.playlist({ id: retry1.playlist }), (e) => e.code === "failed");
  const home2 = await r.plugin.home();
  const retry2 = allModes(home2).find((m) => m.title === "每日推荐");
  assert.notEqual(retry2.playlist, retry1.playlist);
  assert.ok(home2.sections.every((s) => !s.links));

  r.env.reply = baseReply({
    "/eapi/v3/discovery/recommend/songs": () => ({ code: 301, message: "expired" }),
  });
  await assert.rejects(r.plugin.home(), (e) => e.code === "signIn");
});

// ── M1 · Discovery and presentation ──

test("M1: playlist tags and subtitle normalization across mapper and manual cards", async () => {
  const r = await createRuntime();
  const models = r.modNs("models.js");
  const vols = r.modNs("core/playlistVolumes.js");
  const mapped = models.playlist({
    id: 5, name: "列表", trackCount: 13000, subtitle: "  ",
    tags: [" 流行 ", "流行", "", "华语", { name: " 摇滚 ", count: 12 }, { name: "摇滚", count: 99 }, { name: "民谣", count: -3 }, { name: "电音", count: 4 }, { name: "", count: 5 }],
  }, "42");
  assert.equal("subtitle" in mapped, false);
  // R3：原生 tags 只保留有可靠计数的标签；无计数标签不放进 tags（宿主会把缺省 count 画成 0 首角标）。
  assert.deepEqual(json(mapped.tags), [
    { name: "摇滚", count: 12 },
    { name: "电音", count: 4 },
  ]);
  const groups = models.playlistTagGroups(["Rock", { name: "Rock", count: 3 }, { name: "Zero", count: 0 }, "Live", "Rock"]);
  assert.deepEqual(json(groups), { counted: [{ name: "Rock", count: 3 }, { name: "Zero", count: 0 }], uncounted: ["Live"] });
  const volumes = vols.splitPlaylistCards(mapped);
  assert.ok(volumes.length > 1);
  assert.ok(volumes.every((v) => v.subtitle && v.subtitle !== mapped.subtitle && v.mine === false && v.fixed === true));

  const withSub = models.playlist({ id: 6, name: "有副标题", subtitle: "副标题文案", tags: [] }, "42");
  assert.equal(withSub.subtitle, "副标题文案");
  assert.equal("tags" in withSub, false);

  // Manual discovery cards omit blank subtitles.
  login(r.store);
  r.env.reply = baseReply({
    "/eapi/user/playlist": (payload) => payload.uid === "1463586082"
      ? { code: 200, playlist: [{ id: 900, name: "无竖线官方歌单", trackCount: 5, playCount: 5000000, updateTime: 9, coverImgUrl: "http://p1.music.126.net/o.jpg" }] }
      : { code: 200, more: false, playlist: [] },
    "/eapi/homepage/block/page": () => ({ code: 200, data: { blocks: [{ blockCode: "HOMEPAGE_BLOCK_PLAYLIST_RCMD", creatives: [{ resources: [{ resourceId: "77", uiElement: { mainTitle: { title: "纯标题无副标题" }, image: { imageUrl: "http://p1.music.126.net/f.jpg" } }, resourceExtInfo: { playCount: 42 } }] }] }] } }),
  });
  const home = await r.plugin.home();
  const shelfCards = home.sections.filter((s) => s.style === "shelf").flatMap((s) => s.playlists || []);
  assert.ok(shelfCards.length >= 1);
  assert.ok(shelfCards.every((c) => !("subtitle" in c && !c.subtitle)));
  assert.ok(shelfCards.some((c) => c.name === "纯标题无副标题" && !("subtitle" in c)));

  // chart grid cards omit blank subtitle
  r.env.reply = baseReply({
    "/eapi/toplist/detail/v2": () => ({ code: 200, data: [{ name: "其他榜", displayType: "OTHER", list: [{ id: 301, name: "榜一", targetType: "PLAYLIST", updateFrequency: "" }] }] }),
  });
  const chartPage = await r.plugin.browse({ page: "chart" });
  const gridCards = chartPage.sections.find((s) => s.style === "grid").playlists;
  assert.equal("subtitle" in gridCards[0], false);
});

test("M1: similar validates seed, strips seed/duplicates, restores rank, preserves unavailable", async () => {
  const r = await createRuntime();
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/v1/discovery/simiSong")) {
      return { code: 200, songs: [{ id: 100 }, { id: 102 }, { id: 101 }, { id: 102 }, { id: 999 }, { id: 103 }] };
    }
    if (url.endsWith("/eapi/v3/song/detail")) {
      const ids = JSON.parse(payload.c).map((x) => String(x.id));
      assert.deepEqual(ids, ["102", "101", "999", "103"]);
      return {
        code: 200,
        // Intentionally shuffled detail response order to verify rank restoration by ID.
        songs: [
          { id: 103, name: "曲三", ar: [], al: { name: "A" }, dt: 1000 },
          { id: 101, name: "曲二", ar: [], al: { name: "A" }, dt: 1000 },
          { id: 102, name: "曲一", ar: [], al: { name: "A" }, dt: 1000 },
        ],
        privileges: [{ id: 103, st: -1 }],
      };
    }
    throw new Error(`unexpected ${url}`);
  };
  const tracks = await r.plugin.similar({ id: "100" });
  assert.ok(Array.isArray(tracks));
  assert.deepEqual(json(tracks.map((t) => [t.id, t.name, t.unavailable])), [
    ["102", "曲一", false],
    ["101", "曲二", false],
    ["999", "歌曲暂不可用", true],
    ["103", "曲三", true],
  ]);
  const simiCall = r.env.requests.find((q) => q.url.endsWith("/eapi/v1/discovery/simiSong"));
  assert.deepEqual(json({ songid: simiCall.payload.songid, limit: simiCall.payload.limit, offset: simiCall.payload.offset }), { songid: "100", limit: 50, offset: 0 });

  // Confirmed empty and seed-only lists return [] without detail hydration.
  r.env.requests.length = 0;
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/v1/discovery/simiSong")) return { code: 200, songs: [{ id: 100 }, { id: 100 }] };
    throw new Error("details should not be called for empty remaining IDs");
  };
  assert.deepEqual(json(await r.plugin.similar({ id: "100" })), []);
  assert.equal(r.env.requests.length, 1);

  // Invalid seed rejected locally with zero requests.
  r.env.requests.length = 0;
  await assert.rejects(r.plugin.similar({ id: "bad-id" }), (e) => e.code === "unavailable");
  assert.equal(r.env.requests.length, 0);

  // Malformed simiSong payload propagates an error.
  r.env.reply = () => ({ code: 200, songs: "broken" });
  await assert.rejects(r.plugin.similar({ id: "100" }), (e) => e.code === "failed");

  // Details hydration failure propagates (never returns silent empty/partial success).
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/v1/discovery/simiSong")) return { code: 200, songs: [{ id: 102 }] };
    return { code: 500, message: "detail unavailable" };
  };
  await assert.rejects(r.plugin.similar({ id: "100" }), (e) => e.code === "failed");
});

test("M1: hotSearches primary mapping, cap, dedupe and hints limit", async () => {
  const r = await createRuntime();
  const longHint = "长".repeat(120);
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/hotsearchlist/get")) {
      assert.deepEqual(Object.keys(payload), ["header"]); // {} plus header added by api()
      return {
        code: 200,
        data: [
          { searchWord: "  周杰伦  ", content: "新专辑上线", score: 999 },
          { searchWord: "周杰伦", content: "重复词应丢弃", score: 1 },
          { searchWord: "   ", content: "空白词跳过" },
          { word: "备用字段词", content: longHint },
          { searchWord: "无提示词" },
        ],
      };
    }
    throw new Error("fallback should not run");
  };
  const terms = await r.plugin.hotSearches();
  assert.deepEqual(json(terms.slice(0, 2)), [{ word: "周杰伦", hint: "新专辑上线" }, { word: "备用字段词", hint: "长".repeat(80) }]);
  assert.deepEqual(json(terms[2]), { word: "无提示词" });
  assert.equal(terms.length, 3);

  // 25 items -> capped at 20
  r.env.reply = () => ({ code: 200, data: Array.from({ length: 25 }, (_, i) => ({ searchWord: `热词${i}`, content: "" })) });
  const capped = await r.plugin.hotSearches();
  assert.equal(capped.length, 20);
  assert.equal(capped[0].word, "热词0");
});

test("M1: hotSearches fallback, empty vs error distinction and auth propagation", async () => {
  const r = await createRuntime();
  // 1. Primary empty -> fallback non-empty.
  let calls = [];
  r.env.reply = (payload, url) => {
    calls.push(url);
    if (url.endsWith("/eapi/hotsearchlist/get")) return { code: 200, data: [] };
    if (url.endsWith("/eapi/search/hot")) {
      assert.equal(payload.type, 1111);
      return { code: 200, result: { hots: [{ first: "备用一" }, { word: "备用二" }, { first: "备用一" }] } };
    }
    throw new Error(url);
  };
  assert.deepEqual(json(await r.plugin.hotSearches()), [{ word: "备用一" }, { word: "备用二" }]);
  assert.equal(calls.length, 2);

  // 2. Primary recoverable failure -> fallback succeeds.
  r.env.reply = (payload, url) => {
    if (url.endsWith("/eapi/hotsearchlist/get")) return { __throw: timeoutError() };
    return { code: 200, result: { hots: [{ first: "恢复词" }] } };
  };
  assert.deepEqual(json(await r.plugin.hotSearches()), [{ word: "恢复词" }]);

  // 3. Both confirmed empty -> [].
  r.env.reply = (payload, url) => url.endsWith("/eapi/hotsearchlist/get") ? { code: 200, data: [] } : { code: 200, result: { hots: [] } };
  assert.deepEqual(json(await r.plugin.hotSearches()), []);

  // 4. Primary confirmed empty, fallback network fails -> still confirmed empty from primary.
  r.env.reply = (payload, url) => url.endsWith("/eapi/hotsearchlist/get") ? { code: 200, data: [] } : { __throw: timeoutError() };
  assert.deepEqual(json(await r.plugin.hotSearches()), []);

  // 5. Neither source valid (both network failures / malformed) -> throws, never [].
  r.env.reply = (payload, url) => ({ __throw: timeoutError() });
  await assert.rejects(r.plugin.hotSearches(), (e) => e.code === "failed");
  r.env.reply = (payload, url) => url.endsWith("/eapi/hotsearchlist/get") ? { code: 200, data: "bad" } : { code: 200, result: { hots: "bad" } };
  await assert.rejects(r.plugin.hotSearches(), (e) => e.code === "failed");

  // 6. Auth failure propagates immediately without calling fallback.
  r.env.requests.length = 0;
  r.env.reply = (payload, url) => url.endsWith("/eapi/hotsearchlist/get") ? { code: 301 } : { code: 200, result: { hots: [{ first: "不应出现" }] } };
  await assert.rejects(r.plugin.hotSearches(), (e) => e.code === "signIn");
  assert.equal(r.env.requests.length, 1);

  // 7. Auth failure in fallback after empty primary -> rejects signIn.
  r.env.reply = (payload, url) => url.endsWith("/eapi/hotsearchlist/get") ? { code: 200, data: [] } : { code: 401 };
  await assert.rejects(r.plugin.hotSearches(), (e) => e.code === "signIn");

  // Normal suggest unchanged.
  r.env.reply = () => ({ code: 200, result: { songs: [{ name: "建议歌" }] } });
  assert.deepEqual(json(await r.plugin.suggest({ query: "测试" })), ["建议歌"]);
});

// ── M2 · Current account profile ──

const flushTicks = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

function profileBaseReply(overrides = {}) {
  return (payload, url) => {
    for (const [suffix, fn] of Object.entries(overrides)) {
      if (url.endsWith(suffix)) return fn(payload, url);
    }
    if (/\/eapi\/v1\/user\/detail\/\d+$/.test(url)) {
      return {
        code: 200, level: 9, listenSongs: 12345,
        profile: { userId: 42, nickname: "测试用户", avatarUrl: "http://p1.music.126.net/avatar.jpg", signature: "个性签名", follows: 10, followeds: 20 },
      };
    }
    if (url.endsWith("/eapi/user/level")) return { code: 200, data: { level: 11 } };
    if (url.endsWith("/eapi/subcount")) return { code: 200, albumCount: 8, playlistCount: 12 };
    if (url.endsWith("/eapi/v1/play/record")) {
      if (payload.type === 1) {
        return { code: 200, weekData: [{ playCount: 30, score: 0.99, song: { id: 9001, name: "歌A", dt: 1000, ar: [{ id: 1, name: "甲" }], al: { name: "专" } } }] };
      }
      return { code: 200, allData: [{ playCount: 500, score: 1, song: { id: 9005, name: "总榜歌", dt: 1000, ar: [], al: {} } }] };
    }
    if (url.endsWith("/eapi/user/playlist")) {
      return { code: 200, more: false, total: 3, playlist: [
        { id: 555, specialType: 5, trackCount: 100, creator: { userId: 42 } },
        { id: 777, name: "自建列表", specialType: 0, trackCount: 2, creator: { userId: 42, nickname: "测试用户" } },
        { id: 888, name: "收藏别人的", specialType: 0, trackCount: 5, creator: { userId: 99 }, subscribed: true },
      ] };
    }
    throw new Error(`unexpected url in profile test: ${url}`);
  };
}

test("M2: profile guest rejection, identity validation and storage untouched", async () => {
  const guest = await createRuntime();
  await assert.rejects(guest.plugin.profile(), (e) => e.code === "signIn");
  assert.equal(guest.env.requests.length, 0);

  const r = await createRuntime();
  login(r.store);
  r.store.set("deviceId", "fixture-device");
  r.env.reply = profileBaseReply();
  const beforeKeys = Array.from(r.store.keys()).sort();
  const p = await r.plugin.profile();
  assert.equal(p.name, "测试用户");
  assert.equal(p.imageUrl, "https://p1.music.126.net/avatar.jpg");
  assert.equal(p.images.small, "https://p1.music.126.net/avatar.jpg?param=256y256");
  assert.equal(p.signature, "个性签名");
  assert.deepEqual(json(p.badges), ["Lv.9"]);
  assert.ok(!("topArtists" in p));
  assert.deepEqual(json(p.facts), [
    { label: "关注", value: "10" },
    { label: "粉丝", value: "20" },
    { label: "累计听歌", value: "12345" },
  ]);
  assert.deepEqual(json(p.stats.map((s) => [s.value, s.link])), [[8, "albums"], [2, "playlists"]]);
  const libCards = await r.plugin.playlists();
  const createdTile = p.stats.find((s) => s.link === "playlists");
  assert.equal(createdTile.value, libCards.filter((c) => c.mine).length, "tile equals Library mine card count");
  assert.equal(createdTile.label, "自建歌单");
  assert.ok(p.stats.every((s) => typeof s.value === "number" && ["songs", "albums", "playlists"].includes(s.link)));
  assert.deepEqual(json(p.topTracks.title), "每周听歌排行");
  assert.equal(p.topTracks.tracks[0].plays, 30);
  assert.equal(p.playlists.length, 1);
  assert.equal(p.playlists[0].id, "777");
  assert.equal(p.playlists[0].mine, true);
  assert.deepEqual(Array.from(r.store.keys()).sort(), beforeKeys, "profile writes nothing to host.storage");
  assert.equal(r.store.get("deviceId"), "fixture-device");
  // Main detail already supplied a valid level: level endpoint is not queried.
  assert.equal(r.env.requests.some((q) => q.url.endsWith("/eapi/user/level")), false);

  // Missing profile or conflicting identity rejected.
  r.env.reply = profileBaseReply({ "/eapi/v1/user/detail/42": () => ({ code: 200, profile: { userId: 99, nickname: "别人" } }) });
  await assert.rejects(r.plugin.profile(), (e) => e.code === "failed");
  r.env.reply = profileBaseReply({ "/eapi/v1/user/detail/42": () => ({ code: 200 }) });
  await assert.rejects(r.plugin.profile());

  // Blank nickname falls back to same-session stored name/avatar, but requires nonempty final name.
  r.store.set("account", { id: "42", name: "存储昵称", imageUrl: "http://p1.music.126.net/stored.jpg" });
  r.env.reply = profileBaseReply({
    "/eapi/v1/user/detail/42": () => ({ code: 200, profile: { userId: 42, nickname: " ", avatarUrl: "" } }),
  });
  const fallbackP = await r.plugin.profile();
  assert.equal(fallbackP.name, "存储昵称");
  assert.equal(fallbackP.imageUrl, "https://p1.music.126.net/stored.jpg");

  r.store.set("account", { id: "42", name: "", imageUrl: "" });
  await assert.rejects(r.plugin.profile(), (e) => e.code === "failed");
});

test("M2: profile level fallback, real zeros vs omitted values and top track rules", async () => {
  const r = await createRuntime();
  login(r.store);
  r.env.reply = profileBaseReply({
    "/eapi/v1/user/detail/42": () => ({
      code: 200, listenSongs: 0,
      profile: { userId: 42, nickname: "零值用户", follows: 0, followeds: 0 }, // level omitted -> query /user/level
    }),
    "/eapi/subcount": () => ({ code: 200, albumCount: 0, playlistCount: 0 }),
    "/eapi/user/playlist": () => ({ code: 200, more: false, total: 0, playlist: [] }),
    "/eapi/v1/play/record": (payload) => {
      if (payload.type === 1) {
        return { code: 200, weekData: [
          { song: { id: 1, name: "零播放", ar: [], al: {} }, playCount: 0, score: 0.5 },
          { song: { id: 2, name: "只有分数无播放次数", ar: [], al: {} }, score: 0.95 },
          ...Array.from({ length: 30 }, (_, i) => ({ song: { id: 100 + i, name: `歌${i}`, ar: [], al: {} }, playCount: i + 1 })),
        ] };
      }
      return { code: 200, allData: [{ song: { id: 888, name: "不应回退" }, playCount: 10 }] };
    },
  });
  const p = await r.plugin.profile();
  assert.deepEqual(json(p.badges), ["Lv.11"]);
  assert.ok(r.env.requests.some((q) => q.url.endsWith("/eapi/user/level")), "level endpoint queried when main level missing");
  assert.deepEqual(json(p.facts), [
    { label: "关注", value: "0" },
    { label: "粉丝", value: "0" },
    { label: "累计听歌", value: "0" },
  ]);
  assert.deepEqual(json(p.stats.map((s) => s.value)), [0, 0]);
  assert.equal(p.topTracks.title, "每周听歌排行");
  assert.equal(p.topTracks.tracks.length, 20);
  assert.equal(p.topTracks.tracks[0].plays, 0);
  assert.ok(p.topTracks.tracks.every((tr) => Number.isInteger(tr.plays)));
  assert.ok(!p.topTracks.tracks.some((tr) => tr.id === "2"), "row without reliable playCount omitted");
  assert.equal(r.env.requests.filter((q) => q.url.endsWith("/eapi/v1/play/record")).length, 1, "type 0 not queried when weekData non-empty");

  // Genuinely empty weekData -> one type 0 read and changed title.
  r.env.requests.length = 0;
  r.env.reply = profileBaseReply({
    "/eapi/v1/play/record": (payload) => payload.type === 1
      ? { code: 200, weekData: [] }
      : { code: 200, allData: [{ song: { id: 77, name: "累计曲", ar: [], al: {} }, playCount: 12 }] },
  });
  const pAll = await r.plugin.profile();
  assert.equal(pAll.topTracks.title, "累计听歌排行");
  assert.equal(pAll.topTracks.tracks[0].plays, 12);
  assert.deepEqual(json(r.env.requests.filter((q) => q.url.endsWith("/eapi/v1/play/record")).map((q) => q.payload.type)), [1, 0]);

  // Omitted values are omitted (not fake zeros); omitted topArtists.
  r.env.reply = profileBaseReply({
    "/eapi/v1/user/detail/42": () => ({ code: 200, profile: { userId: 42, nickname: "A" } }),
    "/eapi/subcount": () => ({ code: 200, playlistCount: 3 }), // albumCount omitted
    "/eapi/user/playlist": () => ({ code: 200, more: false, playlist: [] }),
  });
  const pOmit = await r.plugin.profile();
  assert.deepEqual(json(pOmit.facts), []);
  assert.equal(pOmit.stats.length, 1);
  assert.equal(pOmit.stats[0].link, "playlists");
  assert.equal(pOmit.stats[0].value, 0);
  assert.equal(pOmit.stats[0].label, "自建歌单");
  assert.ok(!("topArtists" in pOmit));
});

test("M2: stats fall back to counted saved albums when subcount omits/fails; topTracks falls back when week rows are unusable", async () => {
  const r = await createRuntime();
  login(r.store);
  const song = (id) => ({ id, name: `歌${id}`, ar: [], al: {} });
  r.env.reply = profileBaseReply({
    "/eapi/subcount": () => ({ code: 500, message: "subcount broken" }),
    "/eapi/album/sublist": () => ({ code: 200, data: [{ id: 11 }, { id: 12 }] }),
    "/eapi/v1/play/record": (payload) => payload.type === 1
      ? { code: 200, weekData: [{ song: song(1) }, { playCount: "many", song: song(2) }] } // rows present but unusable
      : { code: 200, allData: [{ playCount: 9, song: song(99) }] },
  });
  const p = await r.plugin.profile();
  assert.deepEqual(json(p.stats.map((s) => [s.value, s.link, s.label])), [[2, "albums", "收藏专辑"], [2, "playlists", "自建歌单"]], "album tile proven by counting the saved-albums list, alongside the playlist tile");
  assert.equal(p.topTracks.title, "累计听歌排行");
  assert.equal(p.topTracks.tracks[0].id, "99");
  assert.equal(p.topTracks.tracks[0].plays, 9);
  assert.deepEqual(json(r.env.requests.filter((q) => q.url.endsWith("/eapi/v1/play/record")).map((q) => q.payload.type)), [1, 0]);

  // Malformed/duplicate fallback pages stay unproven: no fabricated album tile.
  r.env.reply = profileBaseReply({
    "/eapi/subcount": () => ({ code: 200, playlistCount: 3 }), // albumCount omitted
    "/eapi/album/sublist": () => ({ code: 200, data: [{ id: 11 }, { id: 11 }] }),
  });
  const p2 = await r.plugin.profile();
  assert.ok(!(p2.stats || []).some((s) => s.link === "albums"), "duplicate album rows do not prove an album count (playlist tile still shows)");
  assert.equal(p2.stats.find((s) => s.link === "playlists").value, 2);

  // Missing weekData entirely also falls back to all-time once.
  r.env.reply = profileBaseReply({
    "/eapi/v1/play/record": (payload) => payload.type === 1
      ? { code: 200, weekData: null }
      : { code: 200, allData: [{ playCount: 3, song: song(7) }] },
  });
  const p3 = await r.plugin.profile();
  assert.equal(p3.topTracks.title, "累计听歌排行");
  assert.equal(p3.topTracks.tracks[0].id, "7");

  // Contradictory fallback paging stays unproven: never stop on more=true,
  // and a supplied total must equal the distinct albums actually read.
  r.env.reply = profileBaseReply({
    "/eapi/subcount": () => ({ code: 200, playlistCount: 3 }),
    "/eapi/album/sublist": (payload) => payload.offset === 0
      ? { code: 200, data: [{ id: 1 }], more: true, total: 4 }
      : { code: 200, data: [], more: true, total: 4 },
  });
  const p4 = await r.plugin.profile();
  assert.ok(!(p4.stats || []).some((s) => s.link === "albums"), "more=true/total=4 with one row proves no album count");
  assert.equal(p4.stats.find((s) => s.link === "playlists").value, 2, "playlist tile unaffected by album fallback failure");

  r.env.reply = profileBaseReply({
    "/eapi/subcount": () => ({ code: 200, playlistCount: 3 }),
    "/eapi/album/sublist": () => ({ code: 200, data: [{ id: 1 }, { id: 2 }], total: 4 }),
  });
  const p5 = await r.plugin.profile();
  assert.ok(!(p5.stats || []).some((s) => s.link === "albums"), "short page contradicting total=4 proves no album count");
});

test("M2: profile partial optional failures and private history leave identity visible", async () => {
  const r = await createRuntime();
  login(r.store);
  r.env.reply = profileBaseReply({
    "/eapi/subcount": () => ({ code: 500, message: "subcount broken" }),
    "/eapi/v1/play/record": () => ({ code: 403, message: "用户隐私设置不可见" }),
    "/eapi/user/playlist": () => ({ code: 200, more: true, total: 5, playlist: [
      { id: 701, name: "列表一", specialType: 0, creator: { userId: 42 } },
      { id: 702, name: "列表二", specialType: 0, creator: { userId: 42 } },
    ] }), // short page with more:true -> contradictory flag -> complete=false
  });
  const p = await r.plugin.profile();
  assert.equal(p.name, "测试用户");
  assert.ok(!("topTracks" in p), "private/inaccessible history omitted");
  assert.equal(r.env.requests.filter((q) => q.url.endsWith("/eapi/v1/play/record")).length, 1, "no probing type 0 on private ranking error");
  // Incomplete/contradictory raw read cannot be used for count; contradictory first page contributes no cards.
  assert.ok((p.stats || []).every((s) => s.label !== "自建歌单"));
  assert.equal((p.playlists || []).length, 0);

  // Library parity: volumes carry mine:false so they do not count in Library「我创建的」or the tile.
  r.env.reply = profileBaseReply({
    "/eapi/subcount": () => ({ __throw: timeoutError() }),
    "/eapi/user/playlist": () => ({ code: 200, more: false, total: 2, playlist: [
      { id: 711, name: "超大歌单", specialType: 0, trackCount: 20000, creator: { userId: 42 } },
      { id: 712, name: "小歌单", specialType: 0, trackCount: 3, creator: { userId: 42 } },
    ] }),
  });
  const p2 = await r.plugin.profile();
  const ownedStat = p2.stats.find((s) => s.label === "自建歌单");
  assert.ok(ownedStat);
  assert.equal(ownedStat.value, 1, "only non-volume mine cards counted; split volumes have mine:false");
  const lib2 = await r.plugin.playlists();
  assert.equal(ownedStat.value, lib2.filter((c) => c.mine).length);
  assert.ok(p2.playlists.length > 2, "volume cards expanded");
  assert.ok(p2.playlists.some((pl) => pl.fixed === true && pl.mine === false));
  assert.ok(p2.playlists.length <= 24);
});

test("M2: profile rejects auth failures at every optional level", async () => {
  for (const suffix of ["/eapi/user/level", "/eapi/subcount", "/eapi/v1/play/record", "/eapi/user/playlist"]) {
    const r = await createRuntime();
    login(r.store);
    r.env.reply = (payload, url) => {
      if (url.endsWith(suffix)) return { code: 301 };
      if (suffix === "/eapi/user/level" && /\/eapi\/v1\/user\/detail\/\d+$/.test(url)) return { code: 200, profile: { userId: 42, nickname: "A" } };
      return profileBaseReply()(payload, url);
    };
    await assert.rejects(r.plugin.profile(), (e) => e.code === "signIn", suffix);
  }
});

test("M2: profile optional requests in flight never exceed 3", async () => {
  const r = await createRuntime();
  login(r.store);
  const pending = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const base = profileBaseReply();
  envFetchSetup(r, pending, () => { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); }, () => { inFlight--; });
  function envFetchSetup(runtime, queue, onStart, onEnd) {
    runtime.env.fetchImpl = async (req) => {
      if (/\/eapi\/v1\/user\/detail\/\d+$/.test(req.url)) return base(req.payload, req.url);
      onStart();
      try {
        return await new Promise((resolve) => { queue.push({ req, resolve }); });
      } finally { onEnd(); }
    };
  }
  let settled = false;
  const pPromise = r.plugin.profile().then((v) => { settled = true; return v; }, (e) => { settled = true; throw e; });
  await flushTicks();
  assert.equal(pending.length, 3, "only 3 optional requests dispatched initially");
  assert.equal(inFlight, 3);
  let idx = 0;
  while (!settled) {
    const batch = pending.splice(0, pending.length);
    for (const item of batch) item.resolve(base(item.req.payload, item.req.url));
    await flushTicks(5);
    if (idx++ > 50) throw new Error("profile did not settle");
  }
  const result = await pPromise;
  assert.equal(result.name, "测试用户");
  assert.ok(maxInFlight <= 3, `max in flight was ${maxInFlight}`);
});

test("M2: profile discards results on account switch or same-account epoch renewal, then recovers on re-login", async () => {
  for (const mode of ["switch", "renew"]) {
    const r = await createRuntime();
    login(r.store, "42", "A");
    const base = profileBaseReply();
    const pending = [];
    r.env.fetchImpl = async (req) => {
      if (/\/eapi\/v1\/user\/detail\/\d+$/.test(req.url)) return base(req.payload, req.url);
      return new Promise((resolve) => { pending.push({ req, resolve }); });
    };
    const promise = r.plugin.profile();
    await flushTicks();
    assert.ok(pending.length > 0);
    if (mode === "switch") login(r.store, "43", "B", 1);
    else r.store.set("sessionEpoch", 5); // same-account re-login epoch
    for (const item of pending.splice(0, pending.length)) item.resolve(base(item.req.payload, item.req.url));
    await assert.rejects(promise, (e) => e.code === "signIn");
    assert.equal(String(r.store.get("account").id), mode === "switch" ? "43" : "42");

    // Signing in again with a valid session works afterwards (no poisoned global state).
    r.env.fetchImpl = null;
    r.env.reply = profileBaseReply();
    login(r.store, mode === "switch" ? "42" : "42", "A", 6);
    r.env.reply = (payload, url) => {
      const body = profileBaseReply()(payload, url);
      if (/\/eapi\/v1\/user\/detail\/\d+$/.test(url)) return { ...body, profile: { ...body.profile, userId: Number(r.store.get("account").id) } };
      return body;
    };
    const recovered = await r.plugin.profile();
    assert.equal(typeof recovered.name, "string");
    assert.ok(recovered.name.length > 0);
  }
});
// ── R3 · Tag counts and Library-aligned profile tile ──
test("R3 tags: native badges only for verified counts (incl. explicit 0); uncounted names as plain text line", async () => {
  const r = await createRuntime();
  login(r.store);
  const pTags = ["Rock", { name: "Live", count: 3 }, { name: "Zero", count: 0 }, "Live", { name: "Rock", count: 5 }, "Jazz", { name: "Jazz", count: -1 }];
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/v6/playlist/detail")) {
      return { code: 200, playlist: { id: 77, name: "标签歌单", description: "作者原文简介", tags: pTags, specialType: 0, trackCount: 0, trackIds: [], tracks: [], creator: { userId: 42 } } };
    }
    return { code: 200 };
  };
  const detail = await r.plugin.playlist({ id: "77" });
  assert.deepEqual(json(detail.tags), [{ name: "Rock", count: 5 }, { name: "Live", count: 3 }, { name: "Zero", count: 0 }]);
  assert.ok(detail.description.includes("作者原文简介"));
  assert.ok(detail.description.includes("标签：Jazz"), `uncounted tag in plain text line: ${detail.description}`);
  assert.ok(!detail.tags.some((t) => t.name === "Jazz"), "no fake zero badge for uncounted tag");
  r.env.reply = () => ({ code: 200, playlist: { id: "78", name: "纯文字标签", description: "原文", tags: ["Rock", "Live"], specialType: 0, trackCount: 0, trackIds: [], tracks: [], creator: { userId: 42 } } });
  const d2 = await r.plugin.playlist({ id: "78" });
  assert.equal("tags" in d2, false, "no native count badges when all tags uncounted");
  assert.ok(d2.description.includes("Rock") && d2.description.includes("Live") && d2.description.startsWith("原文"));
});
test("R3 tile: equals Library mine cards (identities and totals) across fixed, saved, missing owner, split, zero, >24 and partial", async () => {
  const rawRows = [
    ...Array.from({ length: 13 }, (_, i) => ({ id: String(100 + i), name: `自建${i}`, specialType: 0, trackCount: 2, creator: { userId: 42 } })),
    { id: "555", name: "我喜欢的音乐", specialType: 5, trackCount: 9, creator: { userId: 42 } },
    { id: "999", name: "收藏他人", specialType: 0, trackCount: 3, creator: { userId: 43 } },
    { id: "777", name: "缺属主", specialType: 0, trackCount: 1, subscribed: true },
    { id: "888", name: "拆分根", specialType: 0, trackCount: 20000, creator: { userId: 42 } },
  ];
  const r = await createRuntime();
  login(r.store);
  let page = { playlist: rawRows, more: false, total: rawRows.length };
  r.env.reply = (p, url) => {
    if (/\/eapi\/v1\/user\/detail\/\d+$/.test(url)) return { code: 200, level: 5, profile: { userId: 42, nickname: "A" } };
    if (url.endsWith("/eapi/subcount")) return { code: 200, albumCount: 6, playlistCount: 999 };
    if (url.endsWith("/eapi/v1/play/record")) return { code: 200, weekData: [] };
    if (url.endsWith("/eapi/user/playlist")) return { code: 200, ...page };
    return { code: 200 };
  };
  const p = await r.plugin.profile();
  const lib = await r.plugin.playlists();
  const libMineIds = lib.filter((c) => c.mine).map((c) => (c.volume ? c.volume.id : c.id)).sort();
  const expectedMine = r.modNs("services/playlists.js").mapLibraryCards(rawRows, "42").filter((c) => c.mine);
  const expectedIds = expectedMine.map((c) => c.volume ? c.volume.id : c.id).sort();
  const tile = p.stats.find((s) => s.link === "playlists");
  assert.equal(tile.label, "自建歌单");
  assert.equal(tile.value, 14, "13 ordinary owned + 1 liked mine = 14; volumes/saved/missing-owner excluded");
  assert.equal(tile.value, libMineIds.length);
  assert.deepEqual(json(expectedIds), json(libMineIds), "profile and Library include identical mine card identities");
  assert.ok(!(p.playlists || []).some((c) => c.id === "777"));
  assert.ok(!(p.playlists || []).some((c) => c.id === "555"));
  assert.ok((p.playlists || []).length <= 24);
  page = { playlist: [...rawRows, ...Array.from({ length: 30 }, (_, i) => ({ id: String(200 + i), name: `追加${i}`, specialType: 0, creator: { userId: 42 } }))], more: false };
  const pMore = await r.plugin.profile();
  const libMore = await r.plugin.playlists();
  assert.equal(pMore.playlists.length, 24);
  assert.equal(pMore.stats.find((s) => s.link === "playlists").value, libMore.filter((c) => c.mine).length);
  assert.ok(pMore.stats.find((s) => s.link === "playlists").value > 24);
  page = { playlist: [], more: false, total: 0 };
  const pEmpty = await r.plugin.profile();
  assert.equal(pEmpty.stats.find((s) => s.link === "playlists").value, 0);
  page = { playlist: [{ id: "301", name: "新建后", specialType: 0, creator: { userId: 42 } }], more: false, total: 1 };
  const pAfterCreate = await r.plugin.profile();
  const libAfterCreate = await r.plugin.playlists();
  assert.equal(pAfterCreate.stats.find((s) => s.link === "playlists").value, 1);
  assert.equal(libAfterCreate.filter((c) => c.mine).length, 1);
  page = { playlist: [], more: false, total: 0 };
  const pAfterDelete = await r.plugin.profile();
  assert.equal(pAfterDelete.stats.find((s) => s.link === "playlists").value, 0);
  page = { playlist: [{ id: "301", name: "单条", specialType: 0, creator: { userId: 42 } }], more: false, total: 3 };
  const pPartial = await r.plugin.profile();
  assert.equal(pPartial.name, "A");
  assert.ok(!pPartial.stats?.some((s) => s.link === "playlists"), "incomplete read suppresses playlist tile");
});
// ── Fix-plan R4 discovery timing & malformed data ──
test("R4 hotSearches: mixed rows preserve valid entries; exhausted 25s budget skips fallback; two unusable reject", async () => {
  const mixed = await createRuntime();
  mixed.env.reply = () => ({ code: 200, data: [{}, { searchWord: "有效词", content: "提示" }] });
  assert.deepEqual(json(await mixed.plugin.hotSearches()), [{ word: "有效词", hint: "提示" }]);
  // Budget exhausted (>25s simulated) -> no fallback scheduled at all.
  const exhausted = await createRuntime();
  exhausted.env.reply = () => {
    exhausted.env.now += 25600;
    return { code: 200, data: [{}] };
  };
  await assert.rejects(exhausted.plugin.hotSearches(), (e) => e.code === "failed");
  assert.equal(exhausted.env.requests.length, 1, "fallback not scheduled after 25s deadline exhausted");
  // Only confirmed empty array yields [] even if other source unusable.
  const oneEmpty = await createRuntime();
  oneEmpty.env.reply = (p, url) => url.endsWith("/eapi/hotsearchlist/get") ? { code: 200, data: [{}] } : { code: 200, result: { hots: [] } };
  assert.deepEqual(json(await oneEmpty.plugin.hotSearches()), []);
});
test("R4 similar: shared 25s deadline bounds details hydration and stops hydration when budget exhausted", async () => {
  const timeouts = [];
  const r = await createRuntime();
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/v1/discovery/simiSong")) { r.env.now += 19000; return { code: 200, songs: [{ id: "88" }] }; }
    return { code: 200, songs: [{ id: 88, name: "T", ar: [], al: {} }], privileges: [] };
  };
  r.context.AbortSignal = { timeout(ms) { timeouts.push(ms); return AbortSignal.timeout(ms); } };
  await r.plugin.similar({ id: "77" });
  assert.equal(timeouts[1], 6000);
  const spent = await createRuntime();
  spent.env.reply = (p, url) => {
    if (url.endsWith("/eapi/v1/discovery/simiSong")) { spent.env.now += 26000; return { code: 200, songs: [{ id: "88" }] }; }
    return { code: 200, songs: [] };
  };
  await assert.rejects(spent.plugin.similar({ id: "77" }), (e) => e.code === "failed");
  assert.equal(spent.env.requests.filter((q) => q.url.endsWith("/eapi/v3/song/detail")).length, 0, "no hydration request after deadline spent");
});

test("Ranking reads the saved period per profile and never substitutes a forced period", async () => {
  const r = await createRuntime();
  login(r.store);
  const setting = manifest.settings.find(s => s.key === "profileRankingPeriod");
  assert.equal(setting.default, "auto");
  assert.deepEqual(setting.options.map(o => o.value), ["auto", "week", "all"]);
  for (const [period, expected] of [["week", [1]], ["all", [0]], ["week", [1]], ["auto", [1, 0]], ["unknown", [1, 0]], ["", [1, 0]]]) {
    r.env.settings.profileRankingPeriod = period;
    const calls = [];
    r.env.reply = profileBaseReply({ "/eapi/v1/play/record": ({ type }) => {
      calls.push(type);
      return { code: 200, weekData: [{ song: dailySong(1), playCount: 0.5 }], allData: [{ song: dailySong(2), playCount: 0 }] };
    } });
    const profile = await r.plugin.profile();
    assert.deepEqual(calls, expected);
    assert.ok(profile.name);
    if (period === "week") assert.equal(profile.topTracks, undefined);
    else {
      assert.equal(profile.topTracks.title, "累计听歌排行");
      assert.equal(profile.topTracks.tracks[0].plays, 0);
    }
  }
});

test("Catalog routes preserve area, offset, IDs, empty navigation and tab selection", async () => {
  const r = await createRuntime();
  for (const area of ["ALL", "ZH", "EA", "KR", "JP"]) {
    const route = n => n === 0 && area === "ALL" ? "new-albums" : "new-albums:" + area + ":" + n;
    const seen = new Set();
    for (const offset of [0, 30, 60, 90]) {
      const albums = Array.from({ length: Math.max(0, Math.min(30, 65 - offset)) }, (_, i) => ({ id: 100 - offset - i }));
      r.env.reply = (p, url) => {
        assert.ok(url.endsWith("/eapi/album/new"));
        assert.deepEqual([p.area, p.limit, p.offset, p.total], [area, 30, offset, true]);
        return { code: 200, total: 65, albums };
      };
      const page = await r.plugin.browse({ page: route(offset) });
      assert.deepEqual(json(page.tabs.filter(t => t.selected).map(t => t.page)), ["new-albums"]);
      const [regions, nav = []] = page.filters;
      assert.deepEqual(json(regions.filter(t => t.selected).map(t => t.page)), [route(0)]);
      assert.deepEqual(json(regions.map(t => t.page)), ["new-albums", "new-albums:ZH:0", "new-albums:EA:0", "new-albums:KR:0", "new-albums:JP:0"]);
      assert.deepEqual(json(nav.map(t => t.page)), [...(offset ? [route(offset - 30)] : []), ...(offset < 60 ? [route(offset + 30)] : [])]);
      const ids = page.sections[0].albums.map(a => a.id);
      assert.deepEqual(json(ids), albums.map(a => String(a.id)));
      ids.forEach(id => seen.add(id));
    }
    assert.equal(seen.size, 65);
  }
  assert.equal(r.env.requests.length, 20);
});

test("Catalog rejects invalid routes before dispatch and isolates Featured from regional results", async () => {
  const r = await createRuntime();
  for (const suffix of ["", "US:0", "JP:-30", "KR:1", "ZH:03", "EA:30.0", "ALL:0:x", "JP:9007199254741020"]) {
    await assert.rejects(r.plugin.browse({ page: "new-albums:" + suffix }), { code: "unsupported" });
  }
  assert.equal(r.env.requests.length, 0);
  const browse = () => r.plugin.browse({ page: "new-albums:KR:30" });
  const albums = Array.from({ length: 30 }, (_, i) => ({ id: i + 1 }));
  for (const meta of [{ more: false }, { total: 60, more: true }, { total: 100, more: false }, { total: "100" }, {}]) {
    r.env.reply = () => ({ code: 200, albums, ...meta });
    assert.equal((await browse()).filters[1].length, Object.keys(meta).length ? 1 : 2);
  }
  r.env.reply = () => ({ code: 301 });
  await assert.rejects(browse(), { code: "signIn" });
  r.env.reply = () => ({ code: 404 });
  const missing = await browse();
  assert.equal(missing.sections.length, 0);
  r.env.reply = baseReply({ "/eapi/discovery/newAlbum": () => ({ code: 200, albums }) });
  const featured = await r.plugin.browse({ page: missing.filters[0][0].page });
  assert.equal(featured.filters, undefined);
  assert.match(featured.sections[0].title, /精选/);
  assert.equal(featured.sections[0].albums.length, 30);
});

test("A late weekly response cannot publish its ranking after reopening with all-time selected", async () => {
  const r = await createRuntime();
  login(r.store);
  let release, started;
  const pending = new Promise(resolve => { release = resolve; });
  const dispatched = new Promise(resolve => { started = resolve; });
  r.env.settings.profileRankingPeriod = "week";
  r.env.fetchImpl = async ({ url, payload }) => {
    if (!url.endsWith("/v1/play/record")) return profileBaseReply()(payload, url);
    if (payload.type === 1) {
      started();
      await pending;
      return { code: 200, weekData: [{ song: dailySong(1), playCount: 1 }] };
    }
    return { code: 200, allData: [{ song: dailySong(2), playCount: 2 }] };
  };
  const previous = r.plugin.profile();
  await dispatched;
  r.env.settings.profileRankingPeriod = "all";
  const current = await r.plugin.profile();
  release();
  assert.equal((await previous).topTracks, undefined);
  assert.equal(current.topTracks.title, "累计听歌排行");
});
