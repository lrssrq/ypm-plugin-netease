import { t } from "./i18n.js";

const sid = (x) => x == null ? "" : String(x);
const image = (x) => String(x || "").replace(/^http:\/\//, "https://");
const date = (x) => x > 0 ? new Date(x).toISOString().slice(0, 10) : "";

export function timestamp(x) {
  const n = Number(x);
  if (!Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

export function artist(x = {}) {
  const artistId = sid(x.id);
  // 网易云用编号 0 占位无效艺人（如「群星」），归一为空串让上层按名字聚合。
  return { id: artistId === "0" ? "" : artistId, name: x.name || t("未知歌手"), imageUrl: image(x.picUrl || x.img1v1Url) };
}

// YPM 3.2.0 picks square thumbnail tiers from images when present; imageUrl
// remains the original source and is also used as the host's cache key.
const ARTIST_IMAGE_SIZES = { small: 256, medium: 512, large: 1024 };
export function withArtistImages(artist) {
  if (!artist || !artist.imageUrl) return artist;
  const at = (px) => `${artist.imageUrl}${artist.imageUrl.includes("?") ? "&" : "?"}param=${px}y${px}`;
  return { ...artist, images: Object.fromEntries(Object.entries(ARTIST_IMAGE_SIZES).map(([tier, px]) => [tier, at(px)])) };
}

export function album(x = {}) {
  const artists = x.artists || (x.artist ? [x.artist] : []);
  const type = String(x.type || "").toLowerCase();
  return {
    id: sid(x.id), name: x.name || t("未知专辑"), imageUrl: image(x.picUrl || x.blurPicUrl),
    artists: artists.map(artist), trackCount: x.size ?? x.songCount ?? 0,
    released: date(x.publishTime), copyright: x.copyright || "",
    kind: type.includes("single") ? "single" : type === "ep" ? "ep" : "album",
  };
}

export function track(x = {}, privilege = {}) {
  return {
    id: sid(x.id), name: x.name || t("未知歌曲"), artists: (x.ar || x.artists || []).map(artist),
    album: album(x.al || x.album || {}), duration: x.dt ?? x.duration ?? 0,
    url: `https://music.163.com/song?id=${sid(x.id)}`,
    unavailable: Number(privilege.st ?? x.privilege?.st ?? 0) < 0 || Boolean(x.noCopyrightRcmd),
  };
}

// 原生胶囊只放有可靠非负整数计数的标签（含显式 0），未知计数的名称由详情页纯文本行展示，
// 避免宿主把缺失 count 转成 0 而显示“0 首”角标与点击提示。后出现的同名可靠计数可提升该名称。
export function playlistTagGroups(value) {
  const entries = new Map(); // name -> { count: number | null }，保持首次出现顺序
  if (Array.isArray(value)) {
    for (const item of value) {
      let name = "";
      let count = null;
      if (typeof item === "string") {
        name = item.trim();
      } else if (item && typeof item === "object") {
        name = String(item.name ?? "").trim();
        const rawCount = item.count;
        if (rawCount !== null && rawCount !== undefined && rawCount !== "" && typeof rawCount !== "boolean") {
          const n = Number(rawCount);
          if (Number.isSafeInteger(n) && n >= 0) count = n;
        }
      } else {
        continue;
      }
      if (!name) continue;
      if (!entries.has(name)) entries.set(name, { count });
      else if (count !== null && entries.get(name).count === null) entries.get(name).count = count; // promote first reliable count
    }
  }
  const counted = [];
  const uncounted = [];
  for (const [name, meta] of entries) {
    if (meta.count !== null) counted.push({ name, count: meta.count });
    else uncounted.push(name);
  }
  return { counted, uncounted };
}

export function playlistTags(value) {
  return playlistTagGroups(value).counted;
}

// Only suppress the exact artwork observed on the removed song. Empty
// embedded arrays alone do not establish that a playlist is empty.
export function playlistArtwork(card, raw, removedImage) {
  if (!removedImage || !card.mine || card.fixed || card.volume || raw.subscribed || raw.specialType !== 0 ||
      raw.trackCount !== 0 || card.trackCount !== 0 || raw.tracks?.length || raw.trackIds?.length ||
      card.imageUrl !== removedImage) return card;
  const { imageUrl, images, ...empty } = card;
  return empty;
}

export function playlist(x = {}, userId = "") {
  // 属主证据缺失、不安全数值编号或 creator/userId 字段冲突时，绝不提升为 mine: true。
  const validOwnerVal = (v) => v !== undefined && v !== null && v !== "" && !(typeof v === "number" && !Number.isSafeInteger(v));
  const c = x.creator?.userId, u = x.userId;
  const ownerId = validOwnerVal(c) && validOwnerVal(u) && String(c) !== String(u)
    ? null
    : (validOwnerVal(c) ? String(c) : (validOwnerVal(u) ? String(u) : null));
  const mine = Boolean(userId) && ownerId !== null && ownerId === String(userId);
  const tags = playlistTagGroups(x.tags).counted;
  const subtitle = typeof x.subtitle === "string" ? x.subtitle.trim() : "";
  const rawCount = x.trackCount ?? x.tracks?.length ?? (Array.isArray(x.trackIds) ? x.trackIds.length : null);
  const count = rawCount == null || rawCount === "" || typeof rawCount === "boolean" ? undefined : Number(rawCount);
  let remoteVersion = null;
  for (const key of ["updateTime", "trackUpdateTime", "trackNumberUpdateTime", "version"]) {
    if (typeof x[key] === "number" && Number.isFinite(x[key])) { remoteVersion = String(x[key]); break; }
    if (typeof x[key] === "string" && x[key].trim()) { remoteVersion = x[key].trim(); break; }
  }
  return {
    id: sid(x.id), name: x.name || t("未命名歌单"), imageUrl: image(x.coverImgUrl || x.picUrl),
    description: x.description || "", owner: x.creator?.nickname || "",
    ...(subtitle ? { subtitle } : {}),
    ...(tags.length ? { tags } : {}),
    ...(count !== undefined && Number.isFinite(count) ? { trackCount: count } : {}),
    ...(remoteVersion ? { remoteVersion } : {}),
    plays: x.playCount || 0, mine, saved: Boolean(x.subscribed),
    fixed: mine && x.specialType === 5,
  };
}

// 云盘 cover 也可能是编号或占位值，不能让它覆盖后面的有效图片链接。
function cloudCoverURL(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const value = candidate.trim();
    if (!/^https?:\/\//i.test(value)) continue;
    try {
      if (new URL(value).hostname) return value.replace(/^http:\/\//i, "https://");
    } catch (_) { /* 尝试下一个候选链接 */ }
  }
  return "";
}

export function cloudTrack(x = {}) {
  const song = x.simpleSong && typeof x.simpleSong === "object" ? x.simpleSong : {};
  // 云盘编号可能不同于匹配到的公共曲库编号，播放必须保留上传记录的 songId。
  const songId = [x.songId, song.id].map(sid).find((value) => /^\d+$/.test(value) && !/^0+$/.test(value)) || "";
  const mapped = track({
    ...song, id: songId, name: x.songName || song.name || x.fileName,
    ar: song.ar?.length ? song.ar : song.artists?.length ? song.artists : [{ name: x.artist || t("未知歌手") }],
    al: {
      ...(song.al || song.album || {}),
      name: x.album || song.al?.name || song.album?.name || t("未知专辑"),
      picUrl: cloudCoverURL(x.cover, song.al?.picUrl, song.album?.picUrl, song.al?.blurPicUrl, song.album?.blurPicUrl),
      blurPicUrl: "",
    },
  });
  // 公共曲库下架不代表用户自己的云盘文件不可播，授权由取播放地址的接口确认。
  return { ...mapped, unavailable: !songId };
}

export function comment(x = {}) {
  const user = x.user || {};
  const replied = Array.isArray(x.beReplied) ? x.beReplied[0] : null;
  const result = {
    id: sid(x.commentId),
    text: x.content || "",
    user: { id: sid(user.userId), name: user.nickname || "", imageUrl: image(user.avatarUrl) },
    time: x.time || 0,
    likes: x.likedCount || 0,
    liked: Boolean(x.liked),
  };
  if (replied) {
    result.replyTo = {
      id: sid(replied.beRepliedCommentId),
      user: { name: replied.user?.nickname || "" },
      text: replied.content || "",
    };
  }
  return result;
}
