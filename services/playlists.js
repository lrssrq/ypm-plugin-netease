import { api, fail, id, hasSession, requireAccount } from "../core/http.js";
import * as model from "../models.js";
import { t } from "../i18n.js";
import { DAILY_PLAYLIST, HEARTBEAT, LIKED_PAGE_TTL, LIKED_TTL, PAGE, attachAdded, currentId, isLikedPlaylist, offsetOf, sessionKey } from "../core/runtime.js";
import { details } from "../core/details.js";
import {
  MAX_FULL_PLAYLIST_TRACKS, partitionTracks, parseVolumeId, splitPlaylistCards, volumeDescription, volumeId, volumeName, volumeSubtitle,
} from "../core/playlistVolumes.js";
import { invalidatePlaylistCount, knownPlaylistCount, playlistSourceVersion, reconcileLikedCountAfterMutation, recordPlaylistCount, resetPlaylistCountsForSession } from "../core/playlistCounts.js";
import { resetCloudSearchIndexes } from "./cloudSearch.js";
import { getCloudIndex, cloudRows, CLOUD_GROUP_SIZE } from "./cloudIndex.js";

let likedPlaylistCache = null;
let likedCache = null;
const playlistLoads = new Map();
// Only guards late/in-flight loads after a confirmed mutation. Whole playlist
// results are never retained after a call returns; YPM owns reopen caching.
const playlistGenerations = new Map();
function playlistGeneration(accountKey, rootId) { return playlistGenerations.get(`${accountKey}|${rootId}`) || 0; }
function bumpPlaylistGeneration(accountKey, rootId) {
  const key = `${accountKey}|${rootId}`;
  const next = (playlistGenerations.get(key) || 0) + 1;
  playlistGenerations.set(key, next);
  return next;
}
function resetPlaylistGenerationsForSession(accountKey) {
  for (const key of [...playlistGenerations.keys()]) if (key.startsWith(`${accountKey}|`)) playlistGenerations.delete(key);
}
const CLOUD_PLAYLIST = /^cloud-drive(?::([1-9]\d*))?$/;
const LIKED_SESSION_KEY = "likedSessionKey";
const LIKED_PLAYLIST_ROUTE = /^liked-songs:([1-9]\d*):([1-9]\d*)$/;
const LIKED_ROUTE_REVISION_KEY = "likedPlaylistRevision";
const LIKED_STORAGE_KEYS = ["likedIds", "likedAt", "likedListId", "likedCover", "likedCoverAt", LIKED_SESSION_KEY];

function assertCurrentSession(key, accountId) {
  if (String(currentId()) !== String(accountId) || sessionKey(accountId) !== key) {
    fail("signIn", "登录状态已变化，请重新扫码");
  }
}
function ensureLikedNamespace(key, accountId) {
  assertCurrentSession(key, accountId);
  if (host.storage.get(LIKED_SESSION_KEY) !== key) {
    for (const name of LIKED_STORAGE_KEYS) host.storage.remove(name);
    host.storage.set(LIKED_SESSION_KEY, key);
  }
}
function writeLikedField(key, accountId, name, value) {
  ensureLikedNamespace(key, accountId);
  host.storage.set(name, value);
}
function cacheBelongsTo(key) { return host.storage.get(LIKED_SESSION_KEY) === key; }
function dropLikedCover() {
  host.storage.set("likedCoverEpoch", Number(host.storage.get("likedCoverEpoch") || 0) + 1);
  host.storage.remove("likedCover");
  host.storage.remove("likedCoverAt");
}
function bumpLikedRouteRevision() {
  const next = Number(host.storage.get(LIKED_ROUTE_REVISION_KEY) || 0) + 1;
  host.storage.set(LIKED_ROUTE_REVISION_KEY, next);
  return next;
}
function likedRouteId(playlistId) {
  const revision = Number(host.storage.get(LIKED_ROUTE_REVISION_KEY) || 0);
  return revision > 0 && /^[1-9]\d*$/.test(String(playlistId))
    ? `liked-songs:${revision}:${playlistId}`
    : String(playlistId);
}

// YPM 3.2.0 keeps playlist details in a process-memory map. Its public
// host.cache.invalidate only drops the online data cache, so an already-read
// liked playlist would remain stale until restart. Expose a new opaque route
// after a mutation; the old detail can stay in the host map, while the new
// route necessarily enters the plugin and receives fresh tracks.
export function likedPlaylistRouteId(playlistId) { return likedRouteId(playlistId); }

function invalidateHostAfterLikeMutation(listId) {
  const paths = ["home", "library/tracks", "library/playlists", listId ? `playlist/${listId}` : "playlist"];
  try {
    if (host.cache && typeof host.cache.invalidate === "function") host.cache.invalidate(paths);
  } catch (_) { /* local caches are already cleared; host refresh is best-effort */ }
}

export async function dailyTracks() {
  const j = await api("/api/v3/discovery/recommend/songs", {});
  return (j.data?.dailySongs || []).map((x) => model.track(x));
}

export async function playlist({ id: value } = {}) {
  if (typeof value === "string" && CLOUD_PLAYLIST.test(value)) return cloudPlaylist(value);
  // 日推是插件内的只读列表，不是网易云歌单，不能传给普通歌单接口。
  if (typeof value === "string" && DAILY_PLAYLIST.test(value)) {
    await requireAccount();
    const tracks = await dailyTracks();
    return {
      id: value, name: t("每日推荐"), subtitle: t("根据你的听歌喜好更新"),
      imageUrl: tracks.find((track) => track.album?.imageUrl)?.album.imageUrl || "",
      fixed: true, mine: false, trackCount: tracks.length, tracks,
    };
  }
  const accountKey = sessionKey(currentId());
  const normalized = String(value ?? "");
  const likedRoute = LIKED_PLAYLIST_ROUTE.exec(normalized);
  const routedLikedId = likedRoute ? likedRoute[2] : null;
  const rootId = routedLikedId || parseVolumeId(normalized)?.playlistId || normalized;
  const generation = playlistGeneration(accountKey, rootId);
  // Merge concurrent opens for the same account and playlist. The map is
  // account/epoch scoped so a newly signed-in account never joins an old load.
  // The generation suffix keeps a pre-mutation load from being reused after an
  // invalidation; its stale response also cannot write cache/count records.
  const loadKey = `${accountKey}|${normalized}|${generation}`;
  if (playlistLoads.has(loadKey)) return playlistLoads.get(loadKey);
  const load = loadPlaylist(routedLikedId || value, accountKey).then((result) => routedLikedId ? { ...result, id: normalized } : result).finally(() => {
    if (playlistLoads.get(loadKey) === load) playlistLoads.delete(loadKey);
  });
  playlistLoads.set(loadKey, load);
  return load;
}

// Read-only virtual playlist used by the Home card. YPM treats the returned
// tracks as a normal playlist, so its native in-playlist search, title/album
// sorting and Play All work without plugin-side search UI.
async function cloudPlaylist(value) {
  await requireAccount();
  const key = sessionKey(currentId());
  const match = CLOUD_PLAYLIST.exec(value);
  const requested = match?.[1] ? Number(match[1]) : 1;
  const state = await getCloudIndex({ budgetMs: 18000 });
  if (sessionKey(currentId()) !== key) fail("signIn", "登录状态已变化，请重新扫码");
  const rows = cloudRows(state);
  if (!rows.length && !state.complete) fail("unavailable", "云盘内容尚未加载完成，请先在「我的云盘」重试加载");
  const count = state.meta?.count ?? null;
  const total = count ?? (state.complete ? rows.length : null);
  const parts = total !== null ? Math.max(1, Math.ceil(total / CLOUD_GROUP_SIZE)) : Math.max(1, Math.ceil(rows.length / CLOUD_GROUP_SIZE));
  if (requested > parts) fail("unavailable", "歌单不存在，或没有访问权限");
  const start = (requested - 1) * CLOUD_GROUP_SIZE;
  const groupRows = rows.slice(start, start + CLOUD_GROUP_SIZE);
  if (!groupRows.length && rows.length) fail("unavailable", "云盘内容尚未加载完成，请先在「我的云盘」重试加载");
  const tracks = groupRows.map((row) => model.cloudTrack(row));
  const grouped = total === null ? rows.length > CLOUD_GROUP_SIZE || !state.complete : total > CLOUD_GROUP_SIZE;
  const name = grouped ? t("我的云盘 · 第 {part}/{parts} 组", { part: requested, parts }) : t("我的云盘");
  const expectedGroup = total !== null ? Math.min(CLOUD_GROUP_SIZE, Math.max(0, total - start)) : null;
  const scopeComplete = state.complete || (expectedGroup !== null ? groupRows.length >= expectedGroup : groupRows.length >= CLOUD_GROUP_SIZE);
  const scopeTotal = grouped ? expectedGroup : total;
  const countLine = scopeComplete
    ? t("共 {count} 首", { count: displayCount(tracks.length) })
    : scopeTotal !== null
      ? t("已加载 {loaded} / {total} 首 · 仅播放已加载歌曲", { loaded: tracks.length, total: scopeTotal })
      : t("已加载 {loaded} 首 · 总数未知 · 仅播放已加载歌曲", { loaded: tracks.length });
  const description = `${countLine}\n${grouped ? `${t("仅本组搜索、排序和播放")}\n` : ""}${t("来自个人云盘的只读歌单，按上传记录原顺序显示；可使用歌单内搜索、标题/专辑排序和播放全部，不支持编辑歌曲。")}`;
  return {
    id: value, name, subtitle: !scopeComplete ? countLine : grouped ? t("仅本组搜索、排序和播放") : t("个人云盘 · 只读歌单"),
    description, imageUrl: tracks[0]?.album?.imageUrl || "",
    owner: host.storage.get("account")?.name || t("网易云用户"), station: HEARTBEAT,
    mine: false, saved: false, fixed: true, trackCount: tracks.length, tracks,
  };
}

function withCountLine(description, line) {
  const original = typeof description === "string" ? description : "";
  if (!original) return line;
  if (original === line || original.startsWith(`${line}\n`)) return original;
  return `${line}\n${original}`;
}
const displayCount = (value) => String(Math.max(0, Math.floor(Number(value) || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

async function loadPlaylist(value, accountKey) {
  const requestedVolume = parseVolumeId(value);
  const playlistId = requestedVolume ? requestedVolume.playlistId : id(value);
  const generation = playlistGeneration(accountKey, playlistId);
  // Fetch fresh on every completed call; co-loading still collapses only
  // requests that overlap while this load is actually in flight.
  const j = await api("/api/v6/playlist/detail", { id: playlistId, n: requestedVolume ? 0 : 1000, s: 0 });
  if (!j.playlist) fail("unavailable", "歌单不存在，或没有访问权限");
  const p = j.playlist;
  const remoteVersion = playlistSourceVersion(p);
  let entries = (Array.isArray(p.trackIds) ? p.trackIds : []).map((x) => ({ id: String(x.id), added: model.timestamp(x.at) }));
  const rawTracks = Array.isArray(p.tracks) ? p.tracks : [];
  const declaredNumber = Number(p.trackCount);
  const declared = Number.isFinite(declaredNumber) && declaredNumber >= 0 ? Math.floor(declaredNumber) : null;
  // 所有规模的歌单都必须能证明曲目完整。trackIds 是顺序与重复项的依据；
  // 若它缺失/不足但首批 tracks 已覆盖服务端声明数量，则用完整 tracks 作为
  // 后备顺序。绝不把“声明 N 首、实际只拿到 M 首”的列表静默当成 N 首。
  if (entries.length === 0 && rawTracks.length > 0 && (declared === null || declared === 0 || rawTracks.length >= declared)) {
    entries = rawTracks.map((x) => ({ id: String(x.id), added: "" }));
  } else if (declared !== null && declared > 0 && entries.length < declared && rawTracks.length >= declared) {
    entries = rawTracks.slice(0, declared).map((x) => ({ id: String(x.id), added: "" }));
  }
  if (declared !== null && declared > 0 && entries.length < declared) {
    fail("unavailable", "该歌单缺少完整曲目编号，无法完整载入或分卷");
  }
  const total = Math.max(declared || 0, entries.length);
  let layout = null;
  let selected = null;
  let selectedEntries = entries;
  if (requestedVolume || total > MAX_FULL_PLAYLIST_TRACKS) {
    if (total <= MAX_FULL_PLAYLIST_TRACKS) fail("unavailable", "歌单分卷已变化，请重新打开歌单");
    layout = partitionTracks(total);
    if (requestedVolume && requestedVolume.part > layout.length) fail("unavailable", "歌单分卷已变化，请重新打开歌单");
    selected = layout[(requestedVolume ? requestedVolume.part : 1) - 1];
    selectedEntries = entries.slice(selected.offset, selected.offset + selected.count);
  }
  const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
  const known = new Map((p.tracks || []).map((x) => [String(x.id), model.track(x, privileges.get(String(x.id)))]));
  const missing = [...new Set(selectedEntries.map((x) => x.id).filter((x) => !known.has(x)))];
  for (const track of await details(missing)) known.set(track.id, track);
  const tracks = selectedEntries.length
    ? selectedEntries.map(({ id: trackId, added }) => attachAdded(known.get(trackId), added))
    : [...known.values()];
  const sessionCurrent = sessionKey(currentId()) === accountKey;
  const generationCurrent = playlistGeneration(accountKey, playlistId) === generation;
  const modeled = model.playlist(p, currentId());
  let description;
  if (selected) {
    const volumeLine = t("本卷 {current} 首 · 全单 {total} 首 · 第 {part}/{parts} 卷", {
      current: displayCount(tracks.length), total: displayCount(total), part: selected.part, parts: selected.parts,
    });
    const readOnlyLine = volumeDescription(selected);
    const original = typeof p.description === "string" ? p.description : "";
    description = original ? `${volumeLine}\n${readOnlyLine}\n${original}` : `${volumeLine}\n${readOnlyLine}`;
  } else {
    description = withCountLine(p.description, t("共 {count} 首", { count: displayCount(tracks.length) }));
  }
  const base = { ...modeled, description, station: HEARTBEAT, tracks, trackCount: tracks.length };
  if (!selected) {
    // Detail is authoritative for songs actually present. Persist a tiny
    // non-sensitive override so later playlist cards (liked/regular) agree.
    if (sessionCurrent && generationCurrent) {
      recordPlaylistCount(playlistId, tracks.length, { sourceCount: declared, version: remoteVersion });
    }
    return base;
  }
  // 每个分卷是独立的只读曲目页：原始顺序不变，可在宿主内整卷播放、随机播放，
  // 合成 ID 不会被提交到任何云端编辑接口。
  return {
    ...base,
    id: volumeId(playlistId, selected.part),
    name: volumeName(base, selected.part, selected.parts),
    subtitle: volumeSubtitle(selected),
    description,
    mine: false, saved: false, fixed: true, trackCount: tracks.length,
    volume: { playlistId, part: selected.part, parts: selected.parts, offset: selected.offset, count: selected.count, total },
  };
}

export async function removeFromPlaylist({ id: value, trackIds = [] }) {
  if (typeof value === "string" && CLOUD_PLAYLIST.test(value)) fail("unavailable", "“我的云盘”是只读歌单，不能添加、删除或修改歌曲。");
  const user = await requireAccount();
  const playlistId = id(value);
  const tracks = [...new Set(trackIds.map(id))];
  if (!tracks.length) return;
  await mutateMembership(user, playlistId, tracks, "del");
}

export async function playlists() {
  const user = await requireAccount();
  const key = sessionKey(user.id);
  const result = [];
  // API 最多 1000 条一页；按 more 取完，不能静默丢失后面的歌单。
  for (let offset = 0; offset < 10000; offset += 1000) {
    const j = await api("/api/user/playlist", { uid: user.id, limit: 1000, offset, includeVideo: false });
    const items = j.playlist || [];
    for (const x of items) {
      let mapped = model.playlist(x, user.id);
      if (mapped.fixed && mapped.id && sessionKey(currentId()) === key) {
        likedPlaylistCache = { key, id: mapped.id };
        const knownCount = knownPlaylistCount(mapped);
        if (knownCount !== null) mapped = { ...mapped, trackCount: knownCount };
        // Keep the real ID inside counts/API calls; only the host-facing
        // route changes when the in-memory detail needs to be bypassed.
        mapped = { ...mapped, id: likedRouteId(mapped.id) };
      }
      result.push(...splitPlaylistCards(mapped));
    }
    if (!j.more || !items.length) return result;
  }
  fail("unsupported", "账号歌单数量超过插件当前支持范围");
}

export async function addToPlaylist({ id: value, trackIds = [] }) {
  if (typeof value === "string" && CLOUD_PLAYLIST.test(value)) fail("unavailable", "“我的云盘”是只读歌单，不能添加、删除或修改歌曲。");
  const user = await requireAccount();
  const playlistId = id(value);
  const tracks = [...new Set(trackIds.map(id))];
  if (!tracks.length) return;
  await mutateMembership(user, playlistId, tracks, "add");
}

function invalidateAfterPlaylistMutation(accountKey, playlistId) {
  bumpPlaylistGeneration(accountKey, playlistId);
  invalidatePlaylistCount(playlistId);
  try {
    if (host.cache && typeof host.cache.invalidate === "function") {
      host.cache.invalidate([`playlist/${playlistId}`, "library/playlists", "home"]);
    }
  } catch (_) { /* host refresh is advisory; local caches were already cleared */ }
}

async function membershipReflected(playlistId, tracks, op) {
  try {
    const j = await api("/api/v6/playlist/detail", { id: id(playlistId), n: 0, s: 0 }, { persist: false });
    const ids = new Set((Array.isArray(j.playlist?.trackIds) ? j.playlist.trackIds : []).map((x) => String(x.id)));
    return op === "add" ? tracks.every((trackId) => ids.has(trackId)) : tracks.every((trackId) => !ids.has(trackId));
  } catch (_) {
    return false;
  }
}

async function mutateMembership(user, playlistId, tracks, op) {
  const accountKey = sessionKey(user.id);
  try {
    await api("/api/playlist/manipulate/tracks", {
      op, pid: playlistId, trackIds: JSON.stringify(tracks), imme: "true",
    });
  } catch (error) {
    const uncertain = Boolean(error && (error.retryable || error.outcomeUnknown || error.timedOut));
    if (!uncertain || error.code === "signIn") throw error; // definite failure: keep all local state
    // Timeout/lost response: do not repeat the write. Refresh read-only and only
    // clear local derivations when the server confirms the desired membership.
    if (!(await membershipReflected(playlistId, tracks, op))) throw error;
  }
  if (sessionKey(currentId()) === accountKey) invalidateAfterPlaylistMutation(accountKey, playlistId);
}

// 「我喜欢的音乐」封面跟最新收藏更新，按收藏列表的 5 分钟节奏过期。
export async function likedCover(listId) {
  const accountId = currentId();
  const key = sessionKey(accountId);
  const cached = host.storage.get("likedCover");
  if (typeof cached === "string" && cacheBelongsTo(key) && Date.now() - (host.storage.get("likedCoverAt") || 0) < LIKED_PAGE_TTL) return cached;
  const coverEpoch = host.storage.get("likedCoverEpoch") || 0;
  const j = await api("/api/v6/playlist/detail", { id: listId, n: 0, s: 0 });
  const cover = String(j.playlist?.coverImgUrl || "");
  if (accountId && String(currentId()) === String(accountId) && sessionKey(accountId) === key && (host.storage.get("likedCoverEpoch") || 0) === coverEpoch) {
    writeLikedField(key, accountId, "likedCover", cover);
    writeLikedField(key, accountId, "likedCoverAt", Date.now());
  }
  return cover;
}

// 收藏时间由「我喜欢的音乐」歌单的 trackIds[].at 提供；like/get 只返回 id，顺序不是收藏时间。
async function likedOrder(user) {
  const accountId = String(user?.id ?? "");
  const key = sessionKey(accountId);
  assertCurrentSession(key, accountId);
  const listId = await likedPlaylistId(user, key);
  if (!listId) return null;
  let j;
  try {
    // n=0 只要 trackIds，不把整张歌单的歌曲详情一起拉下来。
    j = await api("/api/v6/playlist/detail", { id: listId, n: 0, s: 0 });
    assertCurrentSession(key, accountId);
  } catch (e) {
    // 缓存的歌单编号失效时清掉，下次重新查找；登录问题仍然原样上报。
    if (e.code === "signIn") throw e;
    if (cacheBelongsTo(key)) host.storage.remove("likedListId");
    return null;
  }
  const items = (j.playlist?.trackIds || []).map((x) => [String(x.id), Number(x.at) || 0]);
  if (!items.length) return null;
  // 最新收藏在前；没有时间戳的条目排在最后，并保持接口原有顺序。
  items.sort((a, b) => b[1] - a[1]);
  return items.map(([value]) => value);
}

export async function likedIds() {
  const accountId = currentId();
  const key = sessionKey(accountId);
  const user = await requireAccount();
  assertCurrentSession(key, accountId);
  const cached = host.storage.get("likedIds");
  if (Array.isArray(cached) && cacheBelongsTo(key) && Date.now() - (host.storage.get("likedAt") || 0) < LIKED_TTL) return cached;
  const j = await api("/api/song/like/get", { uid: user.id });
  assertCurrentSession(key, accountId);
  const ids = (j.ids || []).map(String);
  writeLikedField(key, accountId, "likedIds", ids);
  writeLikedField(key, accountId, "likedAt", Date.now());
  return ids;
}

export async function likedPlaylistId(user, expectedKey = null) {
  const accountId = String(user?.id ?? "");
  const key = expectedKey || sessionKey(accountId);
  assertCurrentSession(key, accountId);
  if (likedPlaylistCache?.key === key) return likedPlaylistCache.id;
  const stored = host.storage.get("likedListId");
  if (stored && cacheBelongsTo(key)) {
    likedPlaylistCache = { key, id: String(stored) };
    return String(stored);
  }
  const coverEpoch = host.storage.get("likedCoverEpoch") || 0;
  for (let offset = 0; offset < 10000; offset += 1000) {
    const j = await api("/api/user/playlist", { uid: user.id, limit: 1000, offset, includeVideo: false });
    assertCurrentSession(key, accountId);
    const items = j.playlist || [];
    const found = items.find((x) => isLikedPlaylist(x, user.id));
    if (found?.id != null) {
      const value = String(found.id);
      likedPlaylistCache = { key, id: value };
      writeLikedField(key, accountId, "likedListId", value);
      // 列表里顺手就有封面，省一次详情请求；同样记录时间与在途代次。
      if (found.coverImgUrl && (host.storage.get("likedCoverEpoch") || 0) === coverEpoch) {
        writeLikedField(key, accountId, "likedCover", String(found.coverImgUrl));
        writeLikedField(key, accountId, "likedCoverAt", Date.now());
      }
      return value;
    }
    if (!j.more || !items.length) return "";
  }
  return "";
}

async function likedSnapshot(refresh) {
  const accountId = currentId();
  const key = sessionKey(accountId);
  const user = await requireAccount();
  assertCurrentSession(key, accountId);
  const ttl = refresh ? LIKED_TTL : LIKED_PAGE_TTL;
  if (likedCache?.key === key && Date.now() - likedCache.fetchedAt < ttl) return likedCache;
  let entries = null;
  let known = new Map();
  const playlistId = await likedPlaylistId(user, key);
  let detailSourceCount = null;
  let detailVersion = null;
  if (playlistId) {
    // n=0 只要 trackIds 和收藏时间，详情按页再补；接口不保证顺序，按收藏时间倒序排。
    const j = await api("/api/v6/playlist/detail", { id: id(playlistId), n: 0, s: 0 });
    assertCurrentSession(key, accountId);
    const p = j.playlist;
    detailVersion = playlistSourceVersion(p);
    detailSourceCount = Number.isFinite(Number(p?.trackCount)) ? Number(p.trackCount) : null;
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
    assertCurrentSession(key, accountId);
    known = new Map();
  }
  const snapshot = { key, fetchedAt: Date.now(), entries, known };
  assertCurrentSession(key, accountId);
  likedCache = snapshot;
  // likedIds 的短缓存跟着排序结果走，isLiked 这类查询不用重新打接口。
  writeLikedField(key, accountId, "likedIds", entries.map((x) => x.id));
  writeLikedField(key, accountId, "likedAt", Date.now());
  if (playlistId) recordPlaylistCount(playlistId, entries.length, { sourceCount: detailSourceCount, version: detailVersion });
  return snapshot;
}

export async function liked({ offset = 0 }) {
  const start = offsetOf(offset);
  const snapshot = await likedSnapshot(start === 0);
  const slice = snapshot.entries.slice(start, start + PAGE);
  const missing = [...new Set(slice.map((x) => x.id).filter((x) => !snapshot.known.has(x)))];
  for (const track of await details(missing)) snapshot.known.set(track.id, track);
  assertCurrentSession(snapshot.key, currentId());
  return {
    tracks: slice.map(({ id: trackId, added }) => attachAdded(snapshot.known.get(trackId), added)),
    more: start + PAGE < snapshot.entries.length,
  };
}

export async function isLiked({ ids = [] }) {
  if (!(await hasSession())) return Object.fromEntries(ids.map((x) => [x, false]));
  const set = new Set(await likedIds());
  return Object.fromEntries(ids.map((x) => [x, set.has(String(x))]));
}

export async function like({ id: value, on }) {
  const accountId = currentId();
  const key = sessionKey(accountId);
  await requireAccount();
  assertCurrentSession(key, accountId);
  const trackId = id(value);
  await api("/api/radio/like", { alg: "itembased", trackId, like: Boolean(on), time: "3" });
  assertCurrentSession(key, accountId);
  reconcileLikedCountAfterMutation(trackId, Boolean(on));
  const listId = likedPlaylistCache?.id || host.storage.get("likedListId");
  // Advance the in-flight generation for the real liked ID so a pre-mutation
  // load cannot count as current after it returns.
  if (listId) bumpPlaylistGeneration(key, String(listId));
  likedCache = null;
  host.storage.remove("likedIds");
  host.storage.remove("likedAt");
  dropLikedCover();
  bumpLikedRouteRevision();
  // A successful like/unlike changes both the liked playlist detail shown by
  // YPM and its Home/Library cards. Clear host caches only after the server
  // write succeeded; the fire-and-forget invalidation applies when next shown.
  invalidateHostAfterLikeMutation(listId);
}
export function resetLikedCaches() {
  dropLikedCover();
  bumpLikedRouteRevision();
  const oldSession = sessionKey(currentId());
  resetPlaylistGenerationsForSession(oldSession);
  resetPlaylistCountsForSession(oldSession);
  likedPlaylistCache = null;
  likedCache = null;
  resetCloudSearchIndexes();
  for (const key of LIKED_STORAGE_KEYS) host.storage.remove(key);
}
