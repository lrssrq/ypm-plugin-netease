import { api, fail, id, hasSession, requireAccount } from "../core/http.js";
import * as model from "../models.js";
import { t } from "../i18n.js";
import { HEARTBEAT, ROAM } from "../core/runtime.js";
import { details } from "../core/details.js";
import { likedIds, likedPlaylistId } from "./playlists.js";
import { recent } from "./library.js";

export async function heartbeatSeed() {
  try {
    const [played] = await recent();
    if (played?.id) return String(played.id);
  } catch (e) {
    if (e.code === "signIn") throw e;
  }
  const [liked] = await likedIds();
  if (liked) return String(liked);
  fail("unavailable", "心动模式需要先收藏或播放一些歌曲");
}

export async function station({ id: value = "", seed = "" }) {
  // 私人漫游：客户端的私人 FM，不需要 seed，翻页即换一批。
  if (String(value).split(":")[0] === ROAM) {
    await requireAccount();
    const j = await api("/api/v1/radio/get", {});
    const tracks = (j.data || []).filter((x) => x?.id).map((x) => model.track(x, x.privilege));
    if (!tracks.length) fail("unavailable", "私人漫游暂时没有可推荐的歌曲");
    return { tracks, more: true };
  }
  if (String(value).split(":")[0] !== HEARTBEAT) fail("unsupported", "不支持这个电台");
  const user = await requireAccount();
  const explicit = Boolean(seed);
  const start = seed ? id(seed) : await heartbeatSeed();
  const playlistId = await likedPlaylistId(user);
  if (!playlistId) fail("unavailable", "心动模式需要先收藏或播放一些歌曲");
  const j = await api("/api/playmode/intelligence/list", {
    songId: start, type: "fromPlayOne", playlistId, startMusicId: start, count: 100,
  });
  const seen = new Set([start]);
  const tracks = [];
  // 把 seed 放在队首：宿主换队列时看到队首就是正在播放的歌，会接着播完它（不重新加载），
  // 播完后自然进入推荐。续批时 seed 是队列最后一首，宿主追加时会按 key 去重。
  if (explicit) {
    try {
      const [lead] = await details([start]);
      if (lead && !lead.unavailable) tracks.push(lead);
    } catch (e) {
      if (e.code === "signIn") throw e;
    }
  }
  // 接口返回 { id, recommended, songInfo } 的列表；songInfo 是 v3 歌曲数据，去重并跳过 seed 本身。
  for (const item of j.data || []) {
    const song = item?.songInfo;
    if (!song?.id || seen.has(String(song.id))) continue;
    seen.add(String(song.id));
    tracks.push(model.track(song, song.privilege));
  }
  if (!tracks.length) fail("unavailable", "心动模式暂时没有可推荐的歌曲");
  return { tracks, more: true };
}

export async function stream({ id: value, quality = "high" }) {
  const levels = { hires: "hires", lossless: "lossless", high: "exhigh", standard: "standard" };
  const order = Object.keys(levels);
  const setting = typeof host.setting === "function" ? host.setting("quality") : "";
  // 插件设置优先于宿主的默认档位；空设置保留原来的跟随行为。
  const selected = order.includes(setting) ? setting : order.includes(quality) ? quality : "high";
  const songId = id(value);
  for (const candidate of order.slice(order.indexOf(selected))) {
    const level = levels[candidate];
    const j = await api("/api/song/enhance/player/url/v1", { ids: JSON.stringify([songId]), level, encodeType: "flac" });
    const s = j.data?.[0];
    // 无完整音频时只向下尝试；登录失效、网络和验证错误由 api 原样报告。
    if (!s?.url || (s.freeTrialInfo && s.freeTrialInfo !== "null")) continue;
    if (!/^https?:\/\//i.test(s.url)) fail("unavailable", "网易云未返回有效的音频地址");
    return { url: s.url.replace(/^http:\/\//i, "https://"), type: s.type || "mp3", quality: s.level || level, bitRate: s.br || 0, size: s.size || 0 };
  }
  fail("unavailable", (await hasSession()) ? "此歌曲需要会员、单独购买，或当前地区无版权；不会以试听片段代替完整歌曲" : "此歌曲需要登录或相应会员权限，请先扫码登录网易云音乐");
}

const lyricText = (value) => typeof value === "string" ? value : value?.lyric || "";
// 网易云会用「暂无歌词」「纯音乐」等占位行代替空歌词，不能只判断字符串是否为空。
const LYRIC_PLACEHOLDER = /^(暂无歌词|无歌词|纯音乐|纯音乐，?请欣赏)$/;
function missingOnlineLyrics(lrc, response) {
  if (response?.nolyric || response?.uncollected) return true;
  const text = lrc.replace(/\[[^\]]*\]/g, "").trim();
  return !text || LYRIC_PLACEHOLDER.test(text);
}

// 逐字歌词（yrc）的行头是 [行起点ms,行时长ms]，字级时间标签是 (字起点,字时长,未知)。
// 第三位恒为 0，网易云未使用，忽略即可。
const LYRIC_LINE = /^\[(\d+),(\d+)\](.*)$/;
const LYRIC_WORD_TAG = /\((\d+),(\d+),\d+\)/g;
const LYRIC_TAG = /^\[[a-z]+:.*\]$/i;
// 行内/行首的残留时间标签，只用于没有逐字标签时的正文清理。
const LEADING_TAGS = /^(?:\[[^\]]*\]|\(\d+,\d+,\d+\))+/;
const TRANSLATION_TOLERANCE = 800;
function parseLrcLines(text) {
  const map = new Map();
  for (const raw of String(text || "").split("\n")) {
    const line = raw.trim();
    const match = /^\[(\d+):(\d+)(?:[.:](\d+))?\](.*)$/.exec(line);
    if (!match) continue;
    const [, m, s, ms = "0", body] = match;
    if (!body.trim()) continue;
    const start = Number(m) * 60000 + Number(s) * 1000 + Number(ms.padEnd(3, "0").slice(0, 3));
    if (!map.has(start)) map.set(start, { at: start, text: body });
  }
  return [...map.values()].sort((a, b) => a.at - b.at);
}

// 找起点最接近的译文行；退一步也接受落在本行区间内的译文。
function matchTranslation(list, start, end) {
  let best = null;
  let distance = TRANSLATION_TOLERANCE;
  for (const item of list) {
    const gap = Math.abs(item.at - start);
    if (gap <= distance) {
      distance = gap;
      best = item;
    }
  }
  if (best) return best.text;
  const inside = list.find((item) => item.at > start && item.at < end);
  return inside ? inside.text : "";
}

// 把 yrc 转成宿主优先读取的 lines[].words 结构；同一行被拆成多段时可重复 [起点,时长] 头。
function parseYrc(yrc, translationLrc = "") {
  const translation = parseLrcLines(translationLrc);
  const lines = [];
  const byStart = new Map();
  for (const raw of String(yrc || "").split("\n")) {
    const text = raw.trim();
    if (!text || LYRIC_TAG.test(text)) continue;
    const match = LYRIC_LINE.exec(text);
    if (!match) continue;
    const start = Number(match[1]);
    const end = start + Number(match[2]);
    const content = match[3];
    const words = [];
    // 只按合法时间标签切分，相邻标签之间的正文（包括括号）原样保留。
    const tags = [...content.matchAll(LYRIC_WORD_TAG)];
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      const [, ws, wd] = tag;
      const body = content.slice(tag.index + tag[0].length, tags[i + 1]?.index ?? content.length);
      if (!body) continue;
      const wordStart = Number(ws);
      words.push({ start: wordStart, end: wordStart + Number(wd), text: body });
    }
    // 没有逐字标签的行走 lrc 降级，保留整行时间，不伪造字级切分。
    // 有逐字标签时正文一律由 words 拼回，避免残留 (起点,时长,0) 时间标签。
    const body = words.length
      ? words.map((w) => w.text).join("")
      : content.replace(LEADING_TAGS, "");
    if (!body.trim()) continue;
    const line = { start, end, text: body };
    const translated = matchTranslation(translation, start, end);
    if (translated) line.translation = translated;
    if (words.length) line.words = words;
    // 同一起点的多段合并成一行，否则宿主会在同一时刻反复跳行。
    const existing = byStart.get(start);
    if (existing) {
      existing.text += body;
      if (words.length) existing.words = [...(existing.words || []), ...words];
      existing.end = Math.max(existing.end, end);
      continue;
    }
    byStart.set(start, line);
    lines.push(line);
  }
  lines.sort((a, b) => a.start - b.start);
  return lines.length ? lines : undefined;
}

export async function lyrics({ id: value }) {
  const songId = id(value);
  const j = await api("/api/song/lyric", { id: songId, tv: -1, lv: -1, rv: -1, kv: -1, _nmclfl: 1 });
  let lrc = j.lrc?.lyric || "";
  let translation = j.tlyric?.lyric || "";
  // yrc 才是带逐字时间的版本；取不到就只交行级 lrc，由宿主退回逐行滚动。
  let lines = parseYrc(lyricText(j.yrc), translation);
  // 云盘歌曲没有在线歌词时，取上传文件内嵌的 LYRICS 标签；普通曲库文件不带歌词。
  const account = (await hasSession()) ? host.storage.get("account") : null;
  if (missingOnlineLyrics(lrc, j) && account?.id) {
    try {
      const cloud = await api("/api/cloud/lyric/get", { userId: account.id, songId, lv: -1, kv: -1 });
      const embedded = lyricText(cloud.lrc);
      if (embedded.trim()) {
        lrc = embedded;
        translation = lyricText(cloud.tlyric);
        // 内嵌歌词一般没有逐字信息，换源后必须丢掉上一首的 lines。
        lines = undefined;
      }
    } catch (_) { /* 内嵌歌词是可选的，取不到时保持无歌词 */ }
  }
  const hideTranslation = typeof host.setting === "function" && host.setting("hideLyricTranslation") === "true";
  const result = { lrc, translation: hideTranslation ? "" : translation };
  if (lines) {
    result.lines = hideTranslation ? lines.map(({ translation: _, ...rest }) => rest) : lines;
  }
  return result;
}
