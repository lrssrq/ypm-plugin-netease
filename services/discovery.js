import { api, fail, hasSession, requireAccount } from "../core/http.js";
import * as model from "../models.js";
import { t } from "../i18n.js";
import { HEARTBEAT, PERSONAL_RADAR, ROAM, dailyPlaylistId, currentId, offsetOf, sessionKey } from "../core/runtime.js";
import { STYLES, TABS, discoverTabs } from "../core/navigation.js";
import { details } from "../core/details.js";
import { dailyTracks, likedCover, likedPlaylistId, likedPlaylistRouteId } from "./playlists.js";
import { recent } from "./library.js";
import { CLOUD_VIEW_PREFIX, CLOUD_V2_PREFIX, cloudPage } from "./cloud.js";
import { splitPlaylistCards } from "../core/playlistVolumes.js";

// 首页结构照网易云客户端：/api/homepage/block/page 的推荐流打底，
// 再补客户端首页有而 feed 里没有的（每日推荐、私人雷达、榜单精选）。
async function feedBlocks() {
  const j = await api("/api/homepage/block/page", { refresh: false, cursor: "" });
  return j.data?.blocks || [];
}

const feedResources = (b) => (b.creatives || []).flatMap((c) => c.resources || []);
const feedTitle = (b) => ((b.uiElement?.subTitle?.title) || "").trim();

function feedPlaylist(r, split = false) {
  const ui = r.uiElement || {};
  const ext = r.resourceExtInfo || {};
  const raw = (ui.mainTitle?.title) || "";
  const s = String(raw).trim();
  const i = s.indexOf("|");
  const [name, subtitle] = split && i > 0 ? [s.slice(0, i).trim(), s.slice(i + 1).trim()] : [s, ""];
  return {
    id: String(r.resourceId), name, subtitle,
    imageUrl: String(ui.image?.imageUrl || "").replace(/^http:\/\//, "https://"),
    plays: ext.playCount || 0,
  };
}

function feedSong(r) {
  const ext = r.resourceExtInfo || {};
  const song = ext.songData || ext.song;
  if (!song) return null;
  const track = model.track(song, ext.songPrivilege);
  if (!track.album.imageUrl) {
    track.album = { ...track.album, imageUrl: String(r.uiElement?.image?.imageUrl || "").replace(/^http:\/\//, "https://") };
  }
  return track;
}

// 客户端首页的「按你口味推荐」雷达歌单用feed里给的名字；官方账号下其余的雷达补齐。
const OFFICIAL_RADAR_OWNER = "1463586082";
let radarCache = null;
function officialRadars() {
  if (!radarCache) {
    radarCache = api("/api/user/playlist", { uid: OFFICIAL_RADAR_OWNER, limit: 1000, offset: 0 })
      .then((r) => (r.playlist || []).filter((p) => /雷达/.test(p.name)))
      .catch((e) => {
        radarCache = null;
        throw e;
      });
  }
  return radarCache;
}

export async function home() {
  const j = await api("/api/personalized/playlist", { limit: 24, total: true, n: 1000 });
  const sections = [];
  let featured = 0;
  if (await hasSession()) {
    // 宿主把前两个 Mode 画成大卡、第三个起画成小行。小行一行放 3 个，所以这里排成
    // 「心动模式 / 我喜欢的音乐 / 最近播放」正好填满一行；前两张大卡用每日推荐和推荐歌单填。
    const extra = [];
    const account = host.storage.get("account");
    if (account?.id) {
      const key = sessionKey(account.id);
      const sameSession = () => sessionKey(currentId()) === key;
      try {
        const listId = await likedPlaylistId(account);
        if (listId && sameSession()) {
          let cover = "";
          try { cover = await likedCover(listId); } catch (_) { /* 封面拿不到就留空 */ }
          if (sameSession()) extra.push({ title: t("我喜欢的音乐"), subtitle: t("从你收藏的歌曲继续"), playlist: likedPlaylistRouteId(listId), imageUrl: cover });
        }
      } catch (_) { /* 取不到就不放这一行 */ }
    }
    // A read-only virtual playlist: YPM's normal detail page supplies native
    // in-playlist search, title/album sorting and Play All over these tracks.
    extra.push({ title: t("我的云盘"), subtitle: t("个人云盘 · 只读歌单"), playlist: "cloud-drive" });
    try {
      const tracks = (await recent()).slice(0, 50);
      if (tracks.length) extra.push({ title: t("最近播放"), subtitle: t("接着上次的收听"), tracks });
    } catch (_) { /* 最近播放取不到就不放这一行 */ }
    // 私人漫游：客户端首页的常驻入口。
    extra.push({ title: t("私人漫游"), subtitle: t("根据你的口味无限推荐"), station: ROAM });

    const heroes = [];
    let daily = false;
    try {
      const tracks = await dailyTracks();
      if (tracks.length) {
        heroes.push({ title: t("每日推荐"), subtitle: t("根据你的听歌喜好更新"), playlist: dailyPlaylistId(), tracks });
        daily = true;
      }
    } catch (e) {
      if (e.code === "signIn") throw e;
    }
    // 私人雷达：和客户端一样用大卡，今天的第一首做副标题。
    try {
      const radar = await api("/api/v6/playlist/detail", { id: PERSONAL_RADAR, n: 1000, s: 0 });
      const p = radar.playlist;
      if (p) {
        const first = (p.tracks || [])[0];
        heroes.push({
          title: t("私人雷达"),
          subtitle: first ? t("今天从「{name}」听起", { name: first.name || "" }) : t("每天更新 35 首"),
          playlist: PERSONAL_RADAR,
          imageUrl: String(p.coverImgUrl || "").replace(/^http:\/\//, "https://"),
        });
      }
    } catch (_) { /* 雷达取不到就用推荐歌单补位 */ }
    const playlists = (j.result || []).flatMap((x) => splitPlaylistCards(model.playlist(x, currentId())));
    while (heroes.length < 2 && featured < playlists.length) {
      const p = playlists[featured++];
      heroes.push({ title: p.name, subtitle: p.owner, playlist: p.id, imageUrl: p.imageUrl });
    }
    while (heroes.length < 2 && extra.length) heroes.push(extra.shift());
    sections.push({ style: "modes", modes: [...heroes, { title: t("心动模式"), subtitle: t("接着当前歌曲继续推荐"), station: HEARTBEAT }, ...extra] });
    if (!daily) sections.push({ title: t("每日推荐"), links: [{ title: t("每日推荐歌曲"), page: "daily", subtitle: t("根据你的听歌喜好更新") }] });

    // 推荐流：推荐歌单、为你推荐的歌曲、雷达歌单，顺序照客户端首页。
    let feed = [];
    try {
      feed = await feedBlocks();
    } catch (_) { /* feed 失败时退回个性化歌单 */ }
    const by = new Map(feed.map((b) => [b.blockCode, b]));
    const rcmd = by.get("HOMEPAGE_BLOCK_PLAYLIST_RCMD");
    const seen = new Set();
    const lists = [
      ...(rcmd ? feedResources(rcmd).map((r) => feedPlaylist(r)) : []),
      ...playlists.slice(featured),
    ].filter((p) => p.id && !seen.has(String(p.id)) && seen.add(String(p.id)));
    if (lists.length) sections.push({ title: t("推荐歌单"), style: "shelf", playlists: lists.slice(0, 24) });

    const style = by.get("HOMEPAGE_BLOCK_STYLE_RCMD");
    if (style) {
      const raw = feedResources(style).map(feedSong).filter(Boolean);
      try {
        const hydrated = await details([...new Set(raw.map((x) => x.id))]);
        const full = new Map(hydrated.filter((x) => x.name && x.name !== t("歌曲暂不可用")).map((x) => [x.id, x]));
        const tracks = raw.map((x) => full.get(x.id) || x);
        if (tracks.length) sections.push({ title: feedTitle(style) || t("为你推荐"), style: "songs", tracks: tracks.slice(0, 24) });
      } catch (_) {
        if (raw.length) sections.push({ title: feedTitle(style) || t("为你推荐"), style: "songs", tracks: raw.slice(0, 24) });
      }
    }

    const mgc = by.get("HOMEPAGE_BLOCK_MGC_PLAYLIST");
    let radars = [];
    try {
      radars = await officialRadars();
    } catch (_) { /* 官方雷达取不到就只放 feed 里的 */ }
    const radarSeen = new Set();
    const radarLists = [
      ...(mgc ? feedResources(mgc).map((r) => feedPlaylist(r, true)) : []),
      ...radars.map((p) => {
        const s = String(p.name || "").trim();
        const i = s.indexOf("|");
        return {
          id: String(p.id),
          name: i > 0 ? s.slice(0, i).trim() : s,
          subtitle: i > 0 ? s.slice(i + 1).trim() : "",
          imageUrl: String(p.coverImgUrl || "").replace(/^http:\/\//, "https://"),
          plays: p.playCount || 0,
        };
      }),
    ].filter((p) => p.id && !radarSeen.has(String(p.id)) && radarSeen.add(String(p.id)));
    if (radarLists.length) sections.push({ title: (mgc && feedTitle(mgc)) || t("雷达歌单"), style: "shelf", playlists: radarLists });
  } else {
    sections.push({ title: t("推荐歌单"), style: "shelf", playlists: (j.result || []).flatMap((x) => splitPlaylistCards(model.playlist(x, currentId()))) });
  }
  // 榜单精选：客户端首页的歌单榜前几名，前三名可见。
  try {
    const tops = await api("/api/toplist/detail");
    const charts = (tops.list || [])
      .filter((x) => x.tracks && x.tracks.length)
      .slice(0, 4)
      .map((x) => ({
        ...model.playlist(x, currentId()),
        description: x.updateFrequency || "",
        tracks: x.tracks.slice(0, 3).map((song, i) => ({
          id: `${x.id}-${i}`,
          name: song.first || "",
          artists: [{ id: "", name: song.second || "" }],
        })),
      }));
    if (charts.length) sections.push({ title: t("榜单精选"), style: "charts", playlists: charts });
  } catch (_) { /* 榜单取不到就省略 */ }
  sections.push({ title: t("发现音乐"), links: [{ title: t("排行榜"), page: "chart" }, { title: t("最新专辑"), page: "new-albums" }, { title: t("歌单广场"), page: "square" }] });
  return { title: t("网易云音乐"), sections };
}

// ── 发现 ──
// 照搬网易云客户端「发现」的结构：精选、歌单广场、排行榜和一排风格频道。
// page 形如「tab:参数」；云盘页保留「cloud[:偏移]」的旧格式，宿主导航直接指向它。

const FEATURED_OFFICIAL = "1463586082"; // 「云音乐官方歌单」账号：官方歌单和雷达歌单都在这里
let officialCache = null;
let catalogueCache = null;

function splitTitle(raw) {
  // 雷达歌单的名字是「华语私人雷达 | 最懂你的华语推荐 每日更新35首」，标题和说明分开显示
  const s = String(raw || "").trim();
  const i = s.indexOf("|");
  return i > 0 ? [s.slice(0, i).trim(), s.slice(i + 1).trim()] : [s, ""];
}

function cover(u, size = 512) {
  const url = String(u || "").replace(/^http:\/\//, "https://").split("?")[0];
  return /\.music\.126\.net\//.test(url) ? `${url}?param=${size}y${size}` : url;
}

function featuredPlaylist(x) {
  const [name, subtitle] = splitTitle(x.name);
  return {
    id: String(x.id), name, imageUrl: cover(x.coverImgUrl || x.picUrl),
    subtitle, plays: x.playCount || 0,
    description: x.description || "", owner: x.creator?.nickname || "",
    trackCount: x.trackCount || 0,
  };
}

function officialLists() {
  if (!officialCache) {
    officialCache = api("/api/user/playlist", { uid: FEATURED_OFFICIAL, limit: 1000, offset: 0 })
      .then((r) => r.playlist || [])
      .catch((e) => {
        officialCache = null;
        throw e;
      });
  }
  return officialCache;
}

// 客户端「精选」里的官方歌单是按人挑的，接口没公开。官方账号下播放量高的几张
// 基本就是每周更新的那些（一周新歌、流行趋势…）。
async function officialPicks() {
  return (await officialLists())
    .filter((p) => !/雷达/.test(p.name) && p.playCount >= 1e6)
    .sort((a, b) => b.updateTime - a.updateTime)
    .slice(0, 18)
    .flatMap((x) => splitPlaylistCards(featuredPlaylist(x)));
}

async function newSongs() {
  const j = await api("/api/personalized/newsong", { limit: 24 });
  const songs = (j.result || []).map((x) => x.song).filter(Boolean);
  return hydrate(songs);
}

// 歌曲列表补详情（专辑封面、可播性），拿不到详情就退回原始数据。
async function hydrate(songs) {
  if (!songs || !songs.length) return [];
  let full = [];
  try {
    full = await details(songs.map((s) => String(s.id)).filter((x) => /^\d+$/.test(x)));
  } catch (_) { /* 详情失败就用原始数据 */ }
  // details 对缺失的 id 补的是占位曲，不能拿它覆盖原始数据。
  const by = new Map(full.filter((x) => x.name && x.name !== t("歌曲暂不可用")).map((x) => [x.id, x]));
  return songs.map((s) => by.get(String(s.id)) || model.track(s, s.privilege));
}

async function settledJobs(jobs) {
  const parts = await Promise.allSettled(jobs);
  const out = parts.map((p) => (p.status === "fulfilled" ? p.value : null));
  if (out.every((x) => !x || !x.length)) {
    const failed = parts.find((p) => p.status === "rejected");
    if (failed) throw failed.reason;
  }
  return out;
}

// 首页风格的榜单卡：带前三名。/api/toplist/detail 返回各榜前三名曲目。
async function chartCards(limit = 0) {
  const j = await api("/api/toplist/detail");
  const list = (j.list || []).filter((x) => x.tracks && x.tracks.length);
  return (limit ? list.slice(0, limit) : list).map((x) => ({
    ...model.playlist(x, currentId()),
    description: x.updateFrequency || "",
    tracks: x.tracks.slice(0, 3).map((song, i) => ({
      id: `${x.id}-${i}`,
      name: song.first || "",
      artists: [{ id: "", name: song.second || "" }],
    })),
  }));
}

// 精选 tab：官方歌单、最新音乐、榜单精选，和客户端「精选」一致。
async function featureTab() {
  const [lists, songs, tops] = await settledJobs([officialPicks(), newSongs(), chartCards(4)]);
  const sections = [];
  if (lists && lists.length) sections.push({ title: t("官方歌单"), style: "shelf", playlists: lists });
  if (songs && songs.length) sections.push({ title: t("最新音乐"), style: "songs", tracks: songs });
  if (tops && tops.length) sections.push({ title: t("排行榜"), style: "charts", playlists: tops });
  return { title: t("精选"), sections };
}

// 歌单广场：一排常用分类，后面「更多分类」按语种/风格/场景/情感/主题分组。
const SQUARE = ["推荐", "官方", "精品", "华语", "流行", "摇滚", "民谣", "电子", "轻音乐"];

function catalogue() {
  if (!catalogueCache) {
    catalogueCache = api("/api/playlist/catalogue").catch((e) => {
      catalogueCache = null;
      throw e;
    });
  }
  return catalogueCache;
}

async function squareTab(cat) {
  const chip = (c) => ({ title: t(c), page: `square:${c}`, selected: c === cat });
  const [lists, cats] = await Promise.all([
    cat === "推荐"
      ? api("/api/personalized/playlist", { limit: 60, total: true }).then((r) => r.result || [])
      : cat === "官方"
        ? officialLists().then((xs) => xs.filter((p) => !/雷达/.test(p.name)).sort((a, b) => b.playCount - a.playCount).slice(0, 60))
        : cat === "精品"
          ? api("/api/playlist/highquality/list", { cat: "全部", limit: 60 }).then((r) => r.playlists || [])
          : api("/api/playlist/list", { cat, order: "hot", limit: 60, offset: 0, total: true }).then((r) => r.playlists || []),
    catalogue().catch(() => null),
  ]);
  const row = SQUARE.map(chip);
  if (!SQUARE.includes(cat)) row.push(chip(cat));
  if (cats && cats.sub) {
    const groups = Object.entries(cats.categories || {}).map(([k, title]) => ({
      title: t(title),
      options: cats.sub.filter((x) => String(x.category) === k).map((x) => chip(x.name)),
    }));
    row.push({ title: t("更多分类"), page: "", groups });
  }
  return {
    title: t("歌单广场"),
    filters: [row],
    sections: [{ title: "", style: "grid", playlists: lists.flatMap((x) => splitPlaylistCards(model.playlist(x, currentId()))) }],
  };
}

// 排行榜 tab：官方榜带前三名，其余按分组只给封面。
async function chartTab() {
  const j = await api("/api/toplist/detail/v2");
  const sections = [];
  for (const g of j.data || []) {
    const list = (g.list || []).filter((x) => x.id && x.targetType === "PLAYLIST");
    if (!list.length) continue;
    if (g.displayType === "TOP_3") {
      sections.push({
        title: g.name,
        style: "charts",
        playlists: list.map((x) => ({
          id: String(x.id), name: x.name, imageUrl: cover(x.coverUrl),
          description: x.updateFrequency || "",
          tracks: (x.tracks || []).slice(0, 3).map((song, i) => ({ id: `${x.id}-${i}`, name: song.first || "", artists: [{ id: "", name: song.second || "" }] })),
        })),
      });
    } else {
      sections.push({
        title: g.name,
        style: "grid",
        playlists: list.map((x) => ({ id: String(x.id), name: x.name, imageUrl: cover(x.coverUrl || x.firstCoverUrl), subtitle: x.updateFrequency || "" })),
      });
    }
  }
  return { title: t("排行榜"), sections };
}

// 风格频道在客户端里是单独搭的页面，接口没公开，这里用同名的歌单分类代替。

async function styleTab(name) {
  const cat = (STYLES.find(([title]) => title === name) || [name, name])[1];
  const [best, hot] = await settledJobs([
    api("/api/playlist/highquality/list", { cat, limit: 18 }).then((r) => (r.playlists || []).flatMap((x) => splitPlaylistCards(model.playlist(x, currentId())))),
    api("/api/playlist/list", { cat, order: "hot", limit: 48, offset: 0, total: true }).then((r) => (r.playlists || []).flatMap((x) => splitPlaylistCards(model.playlist(x, currentId())))),
  ]);
  const sections = [];
  if (best && best.length) sections.push({ title: t("精品歌单"), style: "shelf", playlists: best });
  if (hot && hot.length) sections.push({ title: t("热门歌单"), style: "grid", playlists: hot });
  return { title: t(name), sections };
}

export async function browse({ page = "" }) {
  // 云盘（含分页）和每日推荐保留独立页面；其余按客户端发现的 tab 结构走。
  if (page === "cloud" || page.startsWith("cloud:") || page.startsWith(CLOUD_VIEW_PREFIX) || page.startsWith(CLOUD_V2_PREFIX)) return cloudPage(page);
  if (page === "daily") {
    await requireAccount();
    return { title: t("每日推荐歌曲"), sections: [{ tracks: await dailyTracks() }] };
  }
  if (page === "new-albums") {
    const j = await api("/api/discovery/newAlbum");
    return { title: t("最新专辑"), sections: [{ style: "grid", albums: (j.albums || []).map(model.album) }] };
  }
  // 旧的分类分页链接（playlists:分类:偏移）重定向进歌单广场，保持首页入口可用。
  if (page.startsWith("playlists:")) {
    const [, category = "全部"] = page.split(":");
    const body = await squareTab(category);
    return { tabs: discoverTabs("square"), ...body };
  }
  const [tab, ...rest] = String(page || "feature").split(":");
  const arg = rest.join(":");
  if (!["feature", "square", "chart", "style"].includes(tab)) fail("unsupported", "不支持这个发现页面");
  const active = tab === "style" ? `style:${arg || STYLES[0][0]}` : tab;
  const body = await (tab === "square" ? squareTab(arg || "推荐")
    : tab === "chart" ? chartTab()
    : tab === "style" ? styleTab(arg || STYLES[0][0])
    : featureTab());
  return { tabs: discoverTabs(active), ...body };
}
