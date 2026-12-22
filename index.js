import { api, fail, id, hasSession, report, requireAccount, resetSession, verify } from "./client.js";
import * as model from "./models.js";
import { t } from "./i18n.js";

const PAGE = 50;
const COMMENT_PAGE = 20;
const DAILY_PLAYLIST = /^daily-recommendations-\d{4}-\d{2}-\d{2}$/;
// 宿主按歌单 ID 缓存详情；按网易云的日期换 ID，避免刷新首页后仍打开昨天的列表。
const dailyPlaylistId = () => `daily-recommendations-${new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)}`;
const LIKED_TTL = 30000;
const LIKED_PAGE_TTL = 5 * 60 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const offsetOf = (value) => Math.max(0, Math.floor(Number(value) || 0));
const currentId = () => host.storage.get("account")?.id || "";
const sessionKey = (userId) => `${userId}:${host.storage.get("sessionEpoch") || 0}`;
const attachAdded = (track, added) => (track && added ? { ...track, added } : track);
// 「我喜欢的音乐」固定是 specialType 5；自己的歌单列表里 creator 就是本人，接口偶尔不返回 creator。
const isLikedPlaylist = (x, userId) => Number(x?.specialType) === 5 && (!userId || !x?.creator?.userId || String(x.creator.userId) === String(userId));
let loginSequence = 0;
let likedPlaylistCache = null;
let likedCache = null;

export async function account() {
  if (!hasSession()) return null;
  try { return await verify(); }
  catch (e) {
    // 网络错误保留会话，只有确实过期时才清掉。
    if (e.code !== "signIn") throw e;
    resetSession();
    return null;
  }
}

export async function signIn() {
  // 生成新二维码时保留原会话；用户取消或网络失败不会登出已有账号。
  const original = host.storage.get("cookies");
  const originalAccount = host.storage.get("account");
  const epoch = host.storage.get("sessionEpoch") || 0;
  const sequence = ++loginSequence;
  const deadline = Date.now() + 8 * 60 * 1000;
  let succeeded = false;
  function current() {
    if (sequence !== loginSequence || (host.storage.get("sessionEpoch") || 0) !== epoch) {
      fail("signIn", "扫码登录已取消，请重新点击登录");
    }
    if (Date.now() >= deadline) fail("signIn", "扫码登录超时，请重新点击登录");
  }
  // 取新码或检查状态的短暂网络失败不能直接结束整个登录流程。
  async function request(path, data, options, qr = "") {
    for (let retry = 0; ; retry++) {
      current();
      try {
        const result = await api(path, data, options);
        current();
        return result;
      } catch (e) {
        current();
        if (!e.retryable || retry >= 2) throw e;
        host.signInPrompt({ qr, text: t("网络暂时不稳定，正在重试…") });
        await sleep(1500 * (retry + 1));
      }
    }
  }
  try {
    // 不限制只能刷新三次；在宿主十分钟时限前主动结束。
    while (Date.now() < deadline) {
      current();
      host.signInPrompt({ text: t("正在获取新的登录二维码…") });
      const keyResult = await request("/api/login/qrcode/unikey", { type: 3 }, { cookies: {}, persist: false });
      const key = keyResult.unikey;
      if (!key) fail("failed", "网易云未返回登录二维码，请稍后重试");
      const qr = `https://music.163.com/login?codekey=${encodeURIComponent(key)}`;
      const created = Date.now();
      host.signInPrompt({ qr, text: t("请用网易云音乐 App 扫码，并在手机上确认登录") });
      // 即使服务端一直返回等待状态，也提前轮换，避免展示已失效的旧码。
      // 次数限制还可应对系统时间被用户向后调整的情况。
      for (let poll = 0; poll < 60 && Date.now() - created < 120000; poll++) {
        await sleep(1800);
        current();
        if (Date.now() - created >= 120000) break;
        const { result, cookies } = await request("/api/login/qrcode/client/login", { key, type: 3 }, {
          cookies: {}, raw: true, persist: false, withCookies: true,
        }, qr);
        switch (Number(result.code)) {
          case 800:
            host.signInPrompt({ text: t("二维码已过期，正在刷新…") });
            poll = 60;
            break;
          case 801:
            host.signInPrompt({ qr, text: t("请用网易云音乐 App 扫码，并在手机上确认登录") });
            break;
          case 802:
            host.signInPrompt({ qr, text: t("已扫码，请在手机上确认登录") });
            break;
          case 803: {
            const result = await verify(cookies, current);
            current();
            succeeded = true;
            return result;
          }
          default:
            fail("failed", "网易云暂时无法完成扫码登录，请先在官方客户端完成安全验证后重试");
        }
      }
    }
    fail("signIn", "扫码登录超时，请重新点击登录");
  } finally {
    // 重新点登录后，旧调用的结果不能清掉新调用的二维码或覆盖其会话。
    if (sequence === loginSequence) host.signInPrompt();
    if (!succeeded && sequence === loginSequence && (host.storage.get("sessionEpoch") || 0) === epoch) {
      host.storage.set("cookies", original ?? null);
      host.storage.set("account", originalAccount ?? null);
    }
  }
}

export function signOut() {
  // 仅退出本插件，避免使用户官方客户端的登录失效。
  loginSequence++;
  likedPlaylistCache = null;
  likedCache = null;
  resetSession();
}

export async function search({ query = "", kind = "tracks", offset = 0 }) {
  if (!query.trim()) return { [kind]: [], more: false };
  const types = { tracks: 1, albums: 10, artists: 100, playlists: 1000 };
  const names = { tracks: "songs", albums: "albums", artists: "artists", playlists: "playlists" };
  const counts = { tracks: "songCount", albums: "albumCount", artists: "artistCount", playlists: "playlistCount" };
  const mappers = { tracks: model.track, albums: model.album, artists: model.artist, playlists: (x) => model.playlist(x, currentId()) };
  if (!types[kind]) fail("unsupported", "不支持这种搜索类型");
  const start = offsetOf(offset);
  const j = await api("/api/cloudsearch/pc", { s: query.trim(), type: types[kind], limit: PAGE, offset: start, total: true });
  const r = j.result || {};
  const items = r[names[kind]] || [];
  // 不把 Array.map 的序号误传成 track 的 privilege 参数。
  const mapped = items.map((x) => mappers[kind](x));
  const total = r[counts[kind]];
  return { [kind]: mapped, more: typeof total === "number" ? start + items.length < total : Boolean(r.hasMore), ...(typeof total === "number" ? { total } : {}) };
}

export async function suggest({ query = "" }) {
  if (!query.trim()) return [];
  const j = await api("/api/search/suggest/web", { s: query.trim() });
  return [...new Set([
    ...(j.result?.songs || []).map((x) => x.name),
    ...(j.result?.artists || []).map((x) => x.name),
    ...(j.result?.albums || []).map((x) => x.name),
  ].filter(Boolean))].slice(0, 10);
}

async function details(ids) {
  if (!ids.length) return [];
  const result = [];
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500).map(id);
    const j = await api("/api/v3/song/detail", { c: JSON.stringify(batch.map((value) => ({ id: value }))) });
    const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
    const songs = new Map((j.songs || []).map((x) => [String(x.id), model.track(x, privileges.get(String(x.id)))]));
    for (const value of batch) {
      result.push(songs.get(value) || { id: value, name: t("歌曲暂不可用"), unavailable: true });
    }
  }
  return result;
}

export async function album({ id: value }) {
  const albumId = id(value);
  const key = sessionKey(currentId());
  const catalog = api(`/api/v1/album/${albumId}`);
  // 收藏状态是账号数据，不在曲库详情中。旁路读取失败不能挡住曲目加载。
  const status = hasSession()
    ? api("/api/album/detail/dynamic", { id: albumId }, { timeoutMs: 2500, persist: false }).catch(() => null)
    : null;
  const [j, dynamic] = await Promise.all([catalog, status]);
  const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
  const album = model.album(j.album);
  if (hasSession() && sessionKey(currentId()) === key && typeof dynamic?.isSub === "boolean") {
    album.saved = dynamic.isSub;
  }
  return {
    album,
    tracks: (j.songs || []).map((x) => ({ ...model.track(x, privileges.get(String(x.id))), album })),
  };
}

export async function artist({ id: value }) {
  const artistId = id(value);
  const [j, albums] = await Promise.all([
    api(`/api/v1/artist/${artistId}`),
    api(`/api/artist/albums/${artistId}`, { limit: 100, offset: 0, total: true }),
  ]);
  return { artist: withImages(model.artist(j.artist)), tracks: (j.hotSongs || []).map((x) => model.track(x)), albums: (albums.hotAlbums || []).map(model.album), related: [] };
}

async function dailyTracks() {
  const j = await api("/api/v3/discovery/recommend/songs", {});
  return (j.data?.dailySongs || []).map((x) => model.track(x));
}

export async function playlist({ id: value }) {
  // 日推是插件内的只读列表，不是网易云歌单，不能传给普通歌单接口。
  if (typeof value === "string" && DAILY_PLAYLIST.test(value)) {
    requireAccount();
    const tracks = await dailyTracks();
    return {
      id: value, name: t("每日推荐"), subtitle: t("根据你的听歌喜好更新"),
      imageUrl: tracks.find((track) => track.album?.imageUrl)?.album.imageUrl || "",
      fixed: true, mine: false, trackCount: tracks.length, tracks,
    };
  }
  const j = await api("/api/v6/playlist/detail", { id: id(value), n: 1000, s: 0 });
  if (!j.playlist) fail("unavailable", "歌单不存在，或没有访问权限");
  const p = j.playlist;
  const entries = (p.trackIds || []).map((x) => ({ id: String(x.id), added: model.timestamp(x.at) }));
  if (entries.length > 10000) fail("unsupported", "该歌单超过一万首，暂不支持一次载入，请拆分后再打开");
  const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
  const known = new Map((p.tracks || []).map((x) => [String(x.id), model.track(x, privileges.get(String(x.id)))]));
  const missing = [...new Set(entries.map((x) => x.id).filter((x) => !known.has(x)))];
  for (const track of await details(missing)) known.set(track.id, track);
  const tracks = entries.length
    ? entries.map(({ id: trackId, added }) => attachAdded(known.get(trackId), added))
    : [...known.values()];
  return { ...model.playlist(p, currentId()), station: HEARTBEAT, tracks, trackCount: p.trackCount ?? tracks.length };
}

export async function removeFromPlaylist({ id: value, trackIds = [] }) {
  requireAccount();
  const playlistId = id(value);
  const tracks = [...new Set(trackIds.map(id))];
  if (!tracks.length) return;
  await api("/api/playlist/manipulate/tracks", {
    op: "del",
    pid: playlistId,
    trackIds: JSON.stringify(tracks),
    imme: "true",
  });
}

export async function playlists() {
  const user = requireAccount();
  const key = sessionKey(user.id);
  const result = [];
  // API 最多 1000 条一页；按 more 取完，不能静默丢失后面的歌单。
  for (let offset = 0; offset < 10000; offset += 1000) {
    const j = await api("/api/user/playlist", { uid: user.id, limit: 1000, offset, includeVideo: false });
    const items = j.playlist || [];
    for (const x of items) {
      const mapped = model.playlist(x, user.id);
      if (mapped.fixed && mapped.id && sessionKey(currentId()) === key) {
        likedPlaylistCache = { key, id: mapped.id };
      }
      result.push(mapped);
    }
    if (!j.more || !items.length) return result;
  }
  fail("unsupported", "账号歌单数量超过插件当前支持范围");
}

export async function addToPlaylist({ id: value, trackIds = [] }) {
  requireAccount();
  const playlistId = id(value);
  const tracks = [...new Set(trackIds.map(id))];
  if (!tracks.length) return;
  await api("/api/playlist/manipulate/tracks", {
    op: "add",
    pid: playlistId,
    trackIds: JSON.stringify(tracks),
    imme: "true",
  });
}

// 「我喜欢的音乐」歌单封面；只在第一次需要时取一次。
async function likedCover(listId) {
  const cached = host.storage.get("likedCover");
  if (typeof cached === "string") return cached;
  const j = await api("/api/v6/playlist/detail", { id: listId, n: 0, s: 0 });
  const cover = String(j.playlist?.coverImgUrl || "");
  host.storage.set("likedCover", cover);
  return cover;
}

// 收藏时间由「我喜欢的音乐」歌单的 trackIds[].at 提供；like/get 只返回 id，顺序不是收藏时间。
async function likedOrder(user) {
  const listId = await likedPlaylistId(user);
  if (!listId) return null;
  let j;
  try {
    // n=0 只要 trackIds，不把整张歌单的歌曲详情一起拉下来。
    j = await api("/api/v6/playlist/detail", { id: listId, n: 0, s: 0 });
  } catch (e) {
    // 缓存的歌单编号失效时清掉，下次重新查找；登录问题仍然原样上报。
    if (e.code === "signIn") throw e;
    host.storage.remove("likedListId");
    return null;
  }
  const items = (j.playlist?.trackIds || []).map((x) => [String(x.id), Number(x.at) || 0]);
  if (!items.length) return null;
  // 最新收藏在前；没有时间戳的条目排在最后，并保持接口原有顺序。
  items.sort((a, b) => b[1] - a[1]);
  return items.map(([value]) => value);
}

async function likedIds() {
  const user = requireAccount();
  const cached = host.storage.get("likedIds");
  if (Array.isArray(cached) && Date.now() - (host.storage.get("likedAt") || 0) < LIKED_TTL) return cached;
  const j = await api("/api/song/like/get", { uid: user.id });
  const ids = (j.ids || []).map(String);
  host.storage.set("likedIds", ids);
  host.storage.set("likedAt", Date.now());
  return ids;
}

async function likedPlaylistId(user) {
  const key = sessionKey(user.id);
  if (likedPlaylistCache?.key === key) return likedPlaylistCache.id;
  const stored = host.storage.get("likedListId");
  if (stored) {
    if (sessionKey(currentId()) === key) likedPlaylistCache = { key, id: String(stored) };
    return String(stored);
  }
  for (let offset = 0; offset < 10000; offset += 1000) {
    const j = await api("/api/user/playlist", { uid: user.id, limit: 1000, offset, includeVideo: false });
    const items = j.playlist || [];
    const found = items.find((x) => isLikedPlaylist(x, user.id));
    if (found?.id != null) {
      const value = String(found.id);
      if (sessionKey(currentId()) === key) {
        likedPlaylistCache = { key, id: value };
        host.storage.set("likedListId", value);
        // 列表里顺手就有封面，省一次详情请求。
        if (found.coverImgUrl && !host.storage.get("likedCover")) host.storage.set("likedCover", String(found.coverImgUrl));
      }
      return value;
    }
    if (!j.more || !items.length) return "";
  }
  return "";
}

async function likedSnapshot(refresh) {
  const user = requireAccount();
  const key = sessionKey(user.id);
  const ttl = refresh ? LIKED_TTL : LIKED_PAGE_TTL;
  if (likedCache?.key === key && Date.now() - likedCache.fetchedAt < ttl) return likedCache;
  let entries = null;
  let known = new Map();
  const playlistId = await likedPlaylistId(user);
  if (playlistId) {
    // n=0 只要 trackIds 和收藏时间，详情按页再补；接口不保证顺序，按收藏时间倒序排。
    const j = await api("/api/v6/playlist/detail", { id: id(playlistId), n: 0, s: 0 });
    const p = j.playlist;
    if (p && Array.isArray(p.trackIds) && p.trackIds.length) {
      entries = p.trackIds
        .map((x) => ({ id: String(x.id), at: Number(x.at) || 0, added: model.timestamp(x.at) }))
        .sort((a, b) => b.at - a.at)
        .map(({ id: trackId, added }) => ({ id: trackId, added }));
      const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
      known = new Map((p.tracks || []).map((x) => [String(x.id), model.track(x, privileges.get(String(x.id)))]));
    } else if (p && !Number(p.trackCount) && Array.isArray(p.trackIds)) {
      entries = [];
    }
  }
  // 找不到红心歌单或详情缺少曲目编号时，回退到喜欢编号列表接口。
  if (!entries) {
    entries = (await likedIds()).map((trackId) => ({ id: trackId, added: "" }));
    known = new Map();
  }
  const snapshot = { key, fetchedAt: Date.now(), entries, known };
  if (sessionKey(currentId()) === key) {
    likedCache = snapshot;
    // likedIds 的短缓存跟着排序结果走，isLiked 这类查询不用重新打接口。
    host.storage.set("likedIds", entries.map((x) => x.id));
    host.storage.set("likedAt", Date.now());
  }
  return snapshot;
}

export async function liked({ offset = 0 }) {
  const start = offsetOf(offset);
  const snapshot = await likedSnapshot(start === 0);
  const slice = snapshot.entries.slice(start, start + PAGE);
  const missing = [...new Set(slice.map((x) => x.id).filter((x) => !snapshot.known.has(x)))];
  for (const track of await details(missing)) snapshot.known.set(track.id, track);
  return {
    tracks: slice.map(({ id: trackId, added }) => attachAdded(snapshot.known.get(trackId), added)),
    more: start + PAGE < snapshot.entries.length,
  };
}

export async function isLiked({ ids = [] }) {
  if (!hasSession()) return Object.fromEntries(ids.map((x) => [x, false]));
  const set = new Set(await likedIds());
  return Object.fromEntries(ids.map((x) => [x, set.has(String(x))]));
}

// 3.2.0 按 images 选尺寸（画 ≤256 用 small、≤512 用 medium，更大用 large），imageUrl 只当键：
// 只给 imageUrl 时 App 会去下原图——又慢又拿不到方形缩略。
const AVATAR_TIERS = { small: 256, medium: 512, large: 1024 };

function sizedImages(url) {
  if (!url) return undefined;
  const at = (px) => `${url}${url.includes("?") ? "&" : "?"}param=${px}y${px}`;
  return { small: at(AVATAR_TIERS.small), medium: at(AVATAR_TIERS.medium), large: at(AVATAR_TIERS.large) };
}

function withImages(artist) {
  const images = sizedImages(artist.imageUrl);
  return images ? { ...artist, images } : artist;
}

// 3.2.0 起 App 的艺人标签只展示关注艺人，不再请求 library({ kind: "artists" })。
export async function followedArtists({ offset = 0, limit = 50 } = {}) {
  requireAccount();
  const j = await api("/api/artist/sublist", { offset, limit, total: true });
  const artists = (Array.isArray(j.data) ? j.data : []).map((x) => withImages(model.artist(x)));
  return { artists, more: Boolean(j.more) && artists.length > 0 };
}

// 导出 library 后，App 音乐库的三个标签都改走这里：tracks/albums 复用喜欢与收藏专辑的数据，
// artists 聚合出带真实头像的艺人列表，替代 App 侧拿歌曲专辑封面凑数的兜底。
export async function library({ kind = "tracks", offset = 0 }) {
  if (kind === "tracks") return liked({ offset });
  if (kind === "albums") {
    // 收藏专辑本是非分页数组约定；库接口需要 { albums, more } 对象。
    const albums = await savedAlbums({ offset });
    return { albums, more: albums.length === PAGE };
  }
  if (kind !== "artists") return { [kind]: [], more: false };
  const start = offsetOf(offset);
  const artists = await libraryArtists(start === 0);
  return { artists: artists.slice(start, start + PAGE), more: start + PAGE < artists.length };
}

// 聚合出的艺人头像来自官方客户端的轻量详情接口：只取名字和头像，
// 不像 /api/v1/artist/{id} 会连带拉热门歌曲和上百张专辑。
const AVATAR_ORIGIN = "https://interface3.music.163.com";
const AVATAR_CONCURRENCY = 10;
// 一次刷新（从 offset 0 起、App 连续翻完所有页的一串调用）要把整张艺人表的头像补齐：
// 填不完的艺人会被 App 退化成「第一首提到它的歌的封面」，同一张专辑的艺人就撞图。
// 所以不设请求数预算（持久缓存装不下的部分本来就该重取），只用时间兜底。
// 宿主的调用超时是 30 秒，超时插件会被停用：整次调用从进入 libraryArtists 起算，
// 头像补全最多再花这么久（外加一批在飞请求的时间），剩下的留给下一次刷新。
const AVATAR_TIME_BUDGET_MS = 12 * 1000;
// 单个头像请求的超时：轻量接口，5 秒足够；卡住的请求不能把整次调用拖过宿主超时。
const AVATAR_REQUEST_TIMEOUT_MS = 5000;
// 网易云给没有头像的艺人返回同一张默认图（真机上 30 个艺人共用它）：当真实头像缓存会让
// 几十个艺人撞成同一张图，按「确认无头像」处理，交给 App 用自己的封面兜底。
const AVATAR_PLACEHOLDER = "/18686200114669622.jpg";
const isAvatarPlaceholder = (url) => url.includes(AVATAR_PLACEHOLDER);
// 头像缓存按写入时间过期：官方客户端的磁盘缓存同样带最长保留时间，避免永久留着旧头像。
const AVATAR_TTL = 7 * 24 * 60 * 60 * 1000;
// 持久缓存条目上限，超出按写入时间淘汰最旧的（对齐官方缓存的容量上限）。
const AVATAR_CACHE_LIMIT = 2000;
// 内存缓存条目上限，超出按 LRU 淘汰已落盘的条目（在飞与已落定未落盘的不动）。
const AVATAR_MEMORY_LIMIT = 500;
// 聚合条目最多保留的会话数，超出淘汰最久未用的。
const ARTIST_LIST_SESSIONS = 3;

// 全局内存缓存：artistId → { promise, url, at, written }。在飞时 promise 有值、url 为 null；
// 落定后 url/at 有值；失败不入表。头像是公开数据，跨账号共享，所以切号不丢在飞请求。
const avatarCache = new Map();

function avatarMemoryGet(artistId) {
  const entry = avatarCache.get(artistId);
  if (!entry) return undefined;
  if (entry.url !== null && Date.now() - entry.at >= AVATAR_TTL) {
    avatarCache.delete(artistId);
    return undefined;
  }
  avatarCache.delete(artistId);
  avatarCache.set(artistId, entry);
  return entry;
}

function avatarMemoryTrim() {
  for (const [artistId, entry] of avatarCache) {
    if (avatarCache.size <= AVATAR_MEMORY_LIMIT) break;
    // 只淘汰已落盘的：在飞与已落定未落盘的留着，否则别的轮次会重发。
    if (entry.url !== null && entry.written) avatarCache.delete(artistId);
  }
}

async function fetchArtistAvatar(artistId) {
  const j = await api("/api/artist/head/info/get", { id: artistId }, { origin: AVATAR_ORIGIN, timeoutMs: AVATAR_REQUEST_TIMEOUT_MS });
  const artist = j?.data?.artist;
  // 结构缺失按失败处理（null，不缓存重试），只有确认存在但确实无图才缓存空串。
  if (!artist) return null;
  const url = model.image(artist.avatar || artist.cover || "");
  return isAvatarPlaceholder(url) ? "" : url;
}

// 旧版把头像直接存成字符串。升级后第一次刷新时迁成 { url, at }：不迁的话 readAvatarCache
// 会把它们当无效，writeAvatarCache 整键覆盖时就把用户已经攒下的头像全抹了。
function migrateAvatarCache(storeKey) {
  const raw = host.storage.get(storeKey) || {};
  const legacy = Object.entries(raw).filter(([, value]) => typeof value === "string");
  if (!legacy.length) return;
  const now = Date.now();
  const next = { ...raw };
  for (const [artistId, url] of legacy) next[artistId] = { url, at: now };
  host.storage.set(storeKey, next);
}

// 持久缓存：{ id: { url, at } }。过期条目当作没有，下次刷新重新取。
function readAvatarCache(storeKey) {
  const raw = host.storage.get(storeKey) || {};
  const now = Date.now();
  const cache = {};
  for (const [artistId, value] of Object.entries(raw)) {
    const at = Number(value?.at) || 0;
    if (value && typeof value === "object" && typeof value.url === "string" && now - at < AVATAR_TTL
      && !isAvatarPlaceholder(value.url)) {
      cache[artistId] = { url: value.url, at };
    }
  }
  return cache;
}

function writeAvatarCache(storeKey, cache) {
  const kept = Object.entries(cache).sort((x, y) => y[1].at - x[1].at).slice(0, AVATAR_CACHE_LIMIT);
  host.storage.set(storeKey, Object.fromEntries(kept));
}

// 返回 { url, at } 或 null（失败，不写缓存、下次刷新重试）。
async function resolveAvatar(artistId, round, persisted) {
  const entry = avatarMemoryGet(artistId);
  if (entry && entry.url !== null) return { url: entry.url, at: entry.at };
  if (entry) {
    // 在飞：join 同一个请求，不重复发。先记「本轮已试」，失败后同轮不会再发。
    round.attempted.add(artistId);
    const result = await entry.promise;
    return result;
  }
  const hit = persisted[artistId];
  if (hit) {
    // 表里没有但持久缓存里有：别的轮次已落盘，回填内存后直接用。
    avatarCache.set(artistId, { promise: null, url: hit.url, at: hit.at, written: true });
    return { url: hit.url, at: hit.at };
  }
  const created = { promise: null, url: null, at: 0, written: false };
  created.promise = fetchArtistAvatar(artistId).catch(() => null).then((url) => {
    if (url === null) { avatarCache.delete(artistId); return null; }
    created.url = url;
    created.at = Date.now();
    return { url, at: created.at };
  });
  avatarCache.set(artistId, created);
  round.attempted.add(artistId);
  const result = await created.promise;
  return result;
}

// 头像持久缓存按账号隔离；空串表示已确认无头像。请求失败不写缓存，下次刷新资料库时重试。
// state 是本会话的聚合条目：已试、失败记录、我们填过的艺人都在它上面。
async function fillAvatars(userId, artists, state, deadline) {
  // 本次调用钉住开始时的轮次：期间 offset 0 或红心重建重置了轮次，也不会把记账写到新轮次上。
  const round = state.round;
  const storeKey = `libraryAvatars:${userId}`;
  migrateAvatarCache(storeKey);
  const persisted = readAvatarCache(storeKey);
  // 没有头像的照常补；我们填过、但持久条目已过期的也要重取（imageUrl 留着旧的，失败时显示不变）。
  const candidates = artists.filter((a) => a.id && !(a.id in persisted) && !round.attempted.has(a.id)
    && (!a.imageUrl || state.filled.has(a.id)));
  // 失败过的排到最后：头部艺人持续失败时，超时前先给还没试过的，不让它们挡住尾部。
  const ordered = [
    ...candidates.filter((a) => !state.failed.has(a.id)),
    ...candidates.filter((a) => state.failed.has(a.id)),
  ];
  const results = new Map();
  for (let i = 0; i < ordered.length; i += AVATAR_CONCURRENCY) {
    // 超时就停：剩下的留给下一次刷新。重叠轮次里本轮可能少显示几个别的轮次已取回的头像，下一次补上。
    if (Date.now() >= deadline) break;
    const batch = ordered.slice(i, i + AVATAR_CONCURRENCY);
    // 每批重读持久缓存：别的轮次可能刚落盘，命中就不再发请求。
    const view = readAvatarCache(storeKey);
    const values = await Promise.all(batch.map((a) => resolveAvatar(a.id, round, view)));
    for (let k = 0; k < batch.length; k++) {
      const value = values[k];
      if (value === null) { state.failed.add(batch[k].id); continue; }
      state.failed.delete(batch[k].id);
      results.set(batch[k].id, { url: value.url, at: value.at });
    }
  }
  if (results.size) {
    // 写盘前重读一次：重叠轮次可能刚写进别的条目，不能拿旧视图整表覆盖。
    const latest = readAvatarCache(storeKey);
    for (const [artistId, value] of results) if (!(artistId in latest)) latest[artistId] = value;
    writeAvatarCache(storeKey, latest);
    for (const artistId of results.keys()) {
      const entry = avatarCache.get(artistId);
      if (entry && entry.url !== null) entry.written = true;
    }
  }
  const view = readAvatarCache(storeKey);
  for (const a of artists) {
    const url = view[a.id]?.url ?? results.get(a.id)?.url;
    if (url) {
      a.imageUrl = `${url}${url.includes("?") ? "&" : "?"}param=176y176`;
      state.filled.add(a.id);
    }
  }
  avatarMemoryTrim();
}

// 按会话的聚合条目：聚合结果、我们填过的艺人、失败记录、本轮已试。
const artistListCache = new Map();

function artistListEntry(sessionKey) {
  let state = artistListCache.get(sessionKey);
  if (!state) {
    state = { sig: "", artists: [], filled: new Set(), failed: new Set(), round: { attempted: new Set() }, usedAt: 0 };
    artistListCache.set(sessionKey, state);
  }
  state.usedAt = Date.now();
  if (artistListCache.size > ARTIST_LIST_SESSIONS) {
    const oldest = [...artistListCache.entries()].filter(([key]) => key !== sessionKey).sort((x, y) => x[1].usedAt - y[1].usedAt)[0];
    if (oldest) artistListCache.delete(oldest[0]);
  }
  return state;
}

async function libraryArtists(isRoundStart) {
  const user = requireAccount();
  // 整次调用的时间上限从这儿起算：红心快照和补歌曲详情也要花时间。
  const deadline = Date.now() + AVATAR_TIME_BUDGET_MS;
  const snapshot = await likedSnapshot(false);
  const entries = snapshot.entries;
  // 完整有序 id 串：只看长度和首尾会漏掉中间换歌，艺人页就停在旧聚合上。
  const sig = entries.map((x) => x.id).join(",");
  const state = artistListEntry(snapshot.key);
  let rebuilt = false;
  if (state.sig !== sig) {
    const missing = [...new Set(entries.map((x) => x.id).filter((trackId) => !snapshot.known.has(trackId)))];
    for (const track of await details(missing)) snapshot.known.set(track.id, track);
    // 有编号的按编号聚合（先出现的名字代表艺人），无编号的按名字；频次降序让常用艺人先拿到头像。
    const merged = new Map();
    for (const { id: trackId } of entries) {
      for (const a of snapshot.known.get(trackId)?.artists || []) {
        const key = a.id || a.name.toLowerCase();
        if (!key) continue;
        let entry = merged.get(key);
        if (!entry) {
          entry = { id: a.id, name: a.name, imageUrl: a.imageUrl, count: 0 };
          merged.set(key, entry);
        }
        if (!entry.imageUrl && a.imageUrl) entry.imageUrl = a.imageUrl;
        entry.count++;
      }
    }
    state.artists = [...merged.values()].sort((x, y) => y.count - x.count).map(({ id, name, imageUrl }) => ({ id, name, imageUrl }));
    state.sig = sig;
    state.filled = new Set();
    rebuilt = true;
  }
  // offset 0 或红心快照变了就是新一轮：「本轮已试」重置，失败记录跨轮保留。
  if (isRoundStart || rebuilt) state.round = { attempted: new Set() };
  // 钉住本次调用的聚合数组：期间同会话重建换了数组，也填自己这份、返回自己这份。
  const artists = state.artists;
  await fillAvatars(user.id, artists, state, deadline);
  return artists;
}

export async function like({ id: value, on }) {
  requireAccount();
  await api("/api/radio/like", { alg: "itembased", trackId: id(value), like: Boolean(on), time: "3" });
  likedCache = null;
  host.storage.remove("likedIds");
  host.storage.remove("likedAt");
}

// 心动模式：接着当前歌曲继续推荐。接口只认「我喜欢的音乐」歌单作为上下文，seed 是接着哪首放。
const HEARTBEAT = "heartbeat";
const ROAM = "roam";
const PERSONAL_RADAR = "3136952023"; // 私人雷达歌单：官方的个性化雷达入口

async function heartbeatSeed() {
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
    requireAccount();
    const j = await api("/api/v1/radio/get", {});
    const tracks = (j.data || []).filter((x) => x?.id).map((x) => model.track(x, x.privilege));
    if (!tracks.length) fail("unavailable", "私人漫游暂时没有可推荐的歌曲");
    return { tracks, more: true };
  }
  if (String(value).split(":")[0] !== HEARTBEAT) fail("unsupported", "不支持这个电台");
  const user = requireAccount();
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

export async function savedAlbums({ offset = 0 }) {
  requireAccount();
  const j = await api("/api/album/sublist", { limit: PAGE, offset: offsetOf(offset), total: true });
  // 音乐库的原始数据读取路径要求数组；返回空数组时结束分页。
  return (j.data || []).map((x) => ({ ...model.album(x), saved: true }));
}

export async function saveAlbum({ id: value, on }) {
  requireAccount();
  await api(`/api/album/${on ? "sub" : "unsub"}`, { id: id(value) });
}

export async function recent() {
  requireAccount();
  const j = await api("/api/play-record/song/list", { limit: 50 });
  return (j.data?.list || []).filter((x) => x.data?.id).map((x) => model.track(x.data));
}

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
  if (hasSession()) {
    // 宿主把前两个 Mode 画成大卡、第三个起画成小行。小行一行放 3 个，所以这里排成
    // 「心动模式 / 我喜欢的音乐 / 最近播放」正好填满一行；前两张大卡用每日推荐和推荐歌单填。
    const extra = [];
    const account = host.storage.get("account");
    if (account?.id) {
      try {
        const listId = await likedPlaylistId(account);
        if (listId) {
          let cover = "";
          try { cover = await likedCover(listId); } catch (_) { /* 封面拿不到就留空 */ }
          extra.push({ title: t("我喜欢的音乐"), subtitle: t("从你收藏的歌曲继续"), playlist: listId, imageUrl: cover });
        }
      } catch (_) { /* 取不到就不放这一行 */ }
    }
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
    const playlists = (j.result || []).map((x) => model.playlist(x, currentId()));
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
    sections.push({ title: t("推荐歌单"), style: "shelf", playlists: (j.result || []).map((x) => model.playlist(x, currentId())) });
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
    .map(featuredPlaylist);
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
    sections: [{ title: "", style: "grid", playlists: lists.map((x) => model.playlist(x, currentId())) }],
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
const STYLES = [
  ["欧美", "欧美"], ["情歌", "浪漫"], ["出行", "旅行"], ["R&B", "R&B/Soul"], ["放松", "放松"],
  ["驾车", "驾车"], ["摇滚", "摇滚"], ["跑步", "运动"], ["说唱", "说唱"], ["电音", "电子"],
  ["OST", "影视原声"], ["舞蹈", "舞曲"], ["乡村乐", "乡村"], ["经典", "经典"], ["粤语", "粤语"],
  ["K-Pop", "韩语"], ["日语", "日语"], ["游戏", "游戏"], ["轻音乐", "轻音乐"], ["二次元", "ACG"],
  ["古典", "古典"], ["儿歌", "儿童"], ["爵士", "爵士"], ["民谣", "民谣"], ["拉丁", "拉丁"],
  ["国风", "古风"], ["蓝调", "蓝调"], ["乐器", "器乐"], ["华语", "华语"], ["专注", "学习"],
];

// 顶部分类卡：精选、歌单广场、排行榜、我的云盘，后面是风格频道。
const TABS = [
  ["精选", "feature"], ["歌单广场", "square"], ["排行榜", "chart"], ["我的云盘", "cloud"],
  ...STYLES.map(([title]) => [title, `style:${title}`]),
];

function discoverTabs(active) {
  return TABS.map(([title, page]) => ({ title: t(title), page, selected: page === active }));
}

async function styleTab(name) {
  const cat = (STYLES.find(([title]) => title === name) || [name, name])[1];
  const [best, hot] = await settledJobs([
    api("/api/playlist/highquality/list", { cat, limit: 18 }).then((r) => (r.playlists || []).map((x) => model.playlist(x, currentId()))),
    api("/api/playlist/list", { cat, order: "hot", limit: 48, offset: 0, total: true }).then((r) => (r.playlists || []).map((x) => model.playlist(x, currentId()))),
  ]);
  const sections = [];
  if (best && best.length) sections.push({ title: t("精品歌单"), style: "shelf", playlists: best });
  if (hot && hot.length) sections.push({ title: t("热门歌单"), style: "grid", playlists: hot });
  return { title: t(name), sections };
}

async function cloudPage(page) {
  requireAccount();
  const rawOffset = page === "cloud" ? "0" : page.slice(6);
  if (!/^\d+$/.test(rawOffset) || !Number.isSafeInteger(Number(rawOffset))) fail("unsupported", "不支持这个发现页面");
  const offset = Number(rawOffset);
  const j = await api("/api/v1/cloud/get", { limit: PAGE, offset });
  if (!Array.isArray(j.data)) fail("failed", "网易云返回了无法识别的响应，请稍后重试");
  const next = offset + j.data.length;
  const more = j.data.length > 0 && (j.hasMore == null ? Number(j.count) > next : j.hasMore === true || j.hasMore === 1);
  const sections = [{ title: t("我的云盘"), tracks: j.data.map((x) => model.cloudTrack(x)), empty: t("云盘中还没有歌曲") }];
  const links = [];
  if (offset > 0) links.push({ title: t("上一页"), page: `cloud:${Math.max(0, offset - PAGE)}` });
  if (more) links.push({ title: t("下一页"), page: `cloud:${next}` });
  if (links.length) sections.push({ links });
  return {
    title: t("我的云盘"), sections,
    tabs: discoverTabs("cloud"),
    // 新版宿主的发现页通过 filters 翻页，保留 links 兼容旧版页面。
    filters: links.length ? [links] : [],
  };
}

export async function browse({ page = "" }) {
  // 云盘（含分页）和每日推荐保留独立页面；其余按客户端发现的 tab 结构走。
  if (page === "cloud" || page.startsWith("cloud:")) return cloudPage(page);
  if (page === "daily") {
    requireAccount();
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
  fail("unavailable", hasSession() ? "此歌曲需要会员、单独购买，或当前地区无版权；不会以试听片段代替完整歌曲" : "此歌曲需要登录或相应会员权限，请先扫码登录网易云音乐");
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
  const account = hasSession() ? host.storage.get("account") : null;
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

// 歌曲评论：热门评论取接口返回的 hotComments 精选列表，最新评论按 offset 分页。
export async function comments({ id: value, sort = "new", offset = 0 }) {
  const songId = id(value);
  const start = offsetOf(offset);
  const hot = sort === "hot";
  const j = await api(`/api/v1/resource/comments/R_SO_4_${songId}`, { rid: songId, limit: COMMENT_PAGE, offset: start });
  const list = hot ? j.hotComments : j.comments;
  return {
    comments: (Array.isArray(list) ? list : []).map(model.comment),
    total: Number(j.total) || 0,
    more: hot ? false : Boolean(j.more),
  };
}

const songPageURL = (songId) => `https://music.163.com/song?id=${id(songId)}`;
const canCopySongLink = (track) =>
  (!track?.source || track.source === "netease") && /^0*[1-9]\d*$/.test(String(track?.id ?? ""));

export function trackMenu({ track } = {}) {
  const items = [
    { id: "heartbeat", title: t("从这里开始心动模式") },
    { id: "open-netease", title: t("在网易云音乐网页打开") },
  ];
  if (canCopySongLink(track)) items.push({ id: "copy-song-link", title: t("复制歌曲链接") });
  return items;
}

export function menuAction({ id: action, track }) {
  if (action === "heartbeat") return { station: { id: HEARTBEAT, seed: id(track?.id) } };
  if (action === "copy-song-link") {
    if (!canCopySongLink(track)) fail("unavailable", "无效的网易云资源编号");
    return { copy: songPageURL(track.id) };
  }
  if (action !== "open-netease") fail("unsupported", "未知菜单操作");
  host.openURL(songPageURL(track.id));
  return {};
}

// 播放上报：网易云只统计官方客户端的播放，这里把第三方客户端的收听补报上去，
// 让「最近播放」「听歌排行」和年底的年度总结也能覆盖这些歌。
// 只报本音源自己的歌；本地歌、别的音源的歌不归这里管。
const reportable = (track) => {
  const songId = String(track?.id ?? "");
  if (!/^\d+$/.test(songId)) return "";
  if (track.source && track.source !== "netease") return "";
  return songId;
};

export async function nowPlaying({ track } = {}) {
  const songId = reportable(track);
  if (!songId) return;
  await report([{ action: "startplay", json: { id: Number(songId), type: "song", mainsite: "1", mainsiteWeb: "1", content: "id=" } }]);
}

// 网易云按每次上报的 time 累加收听时长，所以时长要在一遍播放结束时按实际听到的
// 秒数上报（playEnded），不能取 scrobble 阈值那一刻的值——那时往往只放了一半。
const LONG_TRACK_MS = 4 * 60 * 1000;
const MIN_LISTEN_MS = 30 * 1000;

// 计不计这一次沿用宿主原来的判定：曲长短于 30 秒的歌不计，其余听满半首（长曲最多
// 按 4 分钟）；宿主没给时长时退回 30 秒下限。这样排行榜口径不变，只有时长变准。
const worthReporting = (durationMs, playedMs) => {
  if (!(durationMs > 0)) return playedMs >= MIN_LISTEN_MS;
  if (durationMs < MIN_LISTEN_MS) return false;
  return playedMs >= Math.min(durationMs / 2, LONG_TRACK_MS);
};

// 播放上报要同时兼容两个宿主：3.1.1 只调 scrobble（宿主在计数门槛时调用），3.2.0 还会调
// playEnded（整遍实际听过的秒数）。两个都导出；一旦见过 playEnded 就说明宿主支持它，之后
// 只走 playEnded，让时长按整遍算。状态只在内存里，不落盘——降级到 3.1.1 时新进程从零
// 开始，scrobble 照常上报。
//
// 3.2.0 给每个 op 各起一个 goroutine，谁先到、谁还在上报途中都不确定，所以同一遍只能报
// 一次这件事不能靠到达顺序：宿主给同一遍的 scrobble 和 playEnded 传同一个 startedAt
// （重播会换新值），按「歌曲 + startedAt」记住这一遍的上报，另一个 op 等它的结果——
// 成功就不重复报，失败就由它补报。
const PLAY_RECORDS = 8;
const plays = new Map();
const playKey = (songId, startedAt) => `${songId}@${startedAt}`;
// 只留最近几遍：晚到的另一个 op 仍认得出自己这一遍，内存也不涨。
const remember = (key, flight) => {
  plays.set(key, flight);
  while (plays.size > PLAY_RECORDS) plays.delete(plays.keys().next().value);
};
let playEndedSeen = false;

export async function scrobble({ track, startedAt, played } = {}) {
  if (playEndedSeen) return;
  const songId = reportable(track);
  if (!songId) return;
  const seconds = Math.max(1, Math.round((Number(played) || 0) / 1000));
  const flight = report([{
    action: "play",
    json: {
      download: 0, end: "playend", id: Number(songId), sourceId: "", time: seconds,
      type: "song", wifi: 0, source: "list", mainsite: "1", mainsiteWeb: "1", content: "id=",
    },
  }]).catch(() => false);
  remember(playKey(songId, startedAt), flight);
  await flight;
}

export async function playEnded({ track, startedAt, played } = {}) {
  playEndedSeen = true;
  const songId = reportable(track);
  if (!songId) return;
  // 这一遍的 scrobble 还在上报或已经报过：等它的结果，成功就不再报，失败由这里补报。
  const flight = plays.get(playKey(songId, startedAt));
  if (flight && await flight) return;
  const duration = Number(track?.duration) || 0;
  const listened = Number(played) || 0;
  if (!worthReporting(duration, listened)) return;
  // 宿主给的是这一遍实际播过的媒体时间：拖回去重听会超过曲长，照实上报。
  const seconds = Math.max(1, Math.round(listened / 1000));
  await report([{
    action: "play",
    json: {
      download: 0, end: "playend", id: Number(songId), sourceId: "", time: seconds,
      type: "song", wifi: 0, source: "list", mainsite: "1", mainsiteWeb: "1", content: "id=",
    },
  }]);
}
