import { currentId, sessionKey } from "./runtime.js";

// 网易云的歌单列表、搜索与详情来自不同接口，trackCount 偶尔不同（真实账号
// 曾出现喜欢卡片 7,193、详情/红心 7,194）。计数记录按账号+会话隔离，并带
// 核对时间、详情来源计数、远端版本；旧响应、外端编辑或过期记录不能覆盖新
// 列表。记录很小且不含敏感内容，不保存曲目/登录信息。
export const PLAYLIST_COUNTS_KEY = "playlistCounts.v2";
export const PLAYLIST_COUNT_TTL_MS = 5 * 60 * 1000;
const LEGACY_COUNTS_KEY = "playlistCounts.v1";
const MAX_SESSIONS = 4;
const MAX_RECORDS_PER_SESSION = 800;

function now() { return Date.now(); }
function finiteCount(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : null;
}
export function playlistSourceVersion(raw) {
  if (!raw || typeof raw !== "object") return null;
  for (const key of ["updateTime", "trackUpdateTime", "trackNumberUpdateTime", "version"]) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function emptyData() { return { version: 2, records: {} }; }
function readData() {
  if (host.storage.get(LEGACY_COUNTS_KEY) != null) host.storage.remove(LEGACY_COUNTS_KEY);
  const raw = host.storage.get(PLAYLIST_COUNTS_KEY);
  if (!raw || raw.version !== 2 || !raw.records || typeof raw.records !== "object" || Array.isArray(raw.records)) return emptyData();
  const data = emptyData();
  for (const [session, entries] of Object.entries(raw.records)) {
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
    const clean = {};
    for (const [playlistId, record] of Object.entries(entries)) {
      if (!/^\d+$/.test(playlistId) || !record || typeof record !== "object") continue;
      const count = finiteCount(record.count);
      const verifiedAt = Number(record.verifiedAt);
      if (count === null || !Number.isFinite(verifiedAt)) continue;
      clean[playlistId] = {
        count, verifiedAt,
        sourceCount: finiteCount(record.sourceCount),
        version: typeof record.version === "string" && record.version ? record.version : null,
      };
    }
    if (Object.keys(clean).length) data.records[session] = clean;
  }
  return data;
}

function saveData(data) {
  const sessions = Object.keys(data.records);
  for (const oldSession of sessions.slice(0, Math.max(0, sessions.length - MAX_SESSIONS))) delete data.records[oldSession];
  host.storage.set(PLAYLIST_COUNTS_KEY, data);
}

function currentRecordMap(data, create = false) {
  const account = currentId();
  if (!account) return null;
  const key = sessionKey(account);
  if (!data.records[key] && create) data.records[key] = {};
  return data.records[key] ? { key, entries: data.records[key] } : null;
}

function invalidatePlaylistListCache() {
  try {
    if (host.cache && typeof host.cache.invalidate === "function") host.cache.invalidate("library/playlists");
  } catch (_) { /* advisory; corrected/removed counts remain authoritative in storage */ }
}

export function recordPlaylistCount(playlistId, count, meta = {}) {
  const id = String(playlistId ?? "");
  const actual = finiteCount(count);
  if (!/^\d+$/.test(id) || actual === null) return false;
  const data = readData();
  const current = currentRecordMap(data, true);
  if (!current) return false;
  const sourceCount = finiteCount(meta.sourceCount);
  const version = typeof meta.version === "string" && meta.version ? meta.version : null;
  const previous = current.entries[id];
  const changed = !previous || previous.count !== actual || previous.sourceCount !== sourceCount || previous.version !== version;
  current.entries[id] = { count: actual, sourceCount, version, verifiedAt: now() };
  const ids = Object.keys(current.entries);
  for (let i = 0; i < ids.length - MAX_RECORDS_PER_SESSION; i++) delete current.entries[ids[i]];
  saveData(data);
  if (changed) invalidatePlaylistListCache();
  return changed;
}

// Mutation of an ordinary playlist invalidates every local derivation immediately.
export function invalidatePlaylistCount(playlistId) {
  const id = String(playlistId ?? "");
  const data = readData();
  const current = currentRecordMap(data, false);
  if (!current || !(id in current.entries)) return false;
  delete current.entries[id];
  saveData(data);
  invalidatePlaylistListCache();
  return true;
}

export function resetPlaylistCountsForSession(session) {
  const data = readData();
  if (!session || !data.records[session]) return false;
  delete data.records[session];
  saveData(data);
  return true;
}

export function knownPlaylistCount(playlist) {
  const playlistId = String(playlist?.id ?? "");
  if (!/^\d+$/.test(playlistId) || !currentId()) return null;
  // Liked Songs are account-private. The short likedIds cache is written from
  // the authoritative red-heart snapshot and cleared on switch/logout, so it
  // stays the priority rule for fixed playlists.
  if (playlist.fixed) {
    const ids = host.storage.get("likedIds");
    if (Array.isArray(ids) && host.storage.get("likedSessionKey") === sessionKey(currentId())) return ids.length;
  }
  const data = readData();
  const current = currentRecordMap(data, false);
  const record = current?.entries[playlistId];
  if (!record) return null;
  const remoteVersion = playlist.remoteVersion ?? null;
  const versionChanged = Boolean(record.version && remoteVersion && String(record.version) !== String(remoteVersion));
  const expired = !Number.isFinite(record.verifiedAt) || now() - record.verifiedAt > PLAYLIST_COUNT_TTL_MS;
  const rawCount = finiteCount(playlist.trackCount);
  // The raw list count differing from the count observed alongside the detail
  // means the list has moved on (external add/remove), so the old override is
  // unsafe. When it still equals sourceCount (e.g. raw 5 vs actual 6 due to
  // the server's different endpoints), the verified detail correction wins.
  const rawChanged = record.sourceCount !== null && rawCount !== null && rawCount !== record.sourceCount;
  if (versionChanged || expired || rawChanged) {
    delete current.entries[playlistId];
    saveData(data);
    return null;
  }
  return record.count;
}

export function applyKnownPlaylistCount(playlist) {
  if (!playlist) return playlist;
  const count = knownPlaylistCount(playlist);
  if (count === null || playlist.trackCount === count) return playlist;
  return { ...playlist, trackCount: count };
}

// Like/unlike succeeded: adjust the short count before the server's playlist
// list necessarily catches up. Exact set semantics are used when likedIds is
// present; otherwise the previous authoritative override is the base count.
export function reconcileLikedCountAfterMutation(trackId, on) {
  const listId = host.storage.get("likedListId");
  if (!listId) return;
  const key = sessionKey(currentId());
  const likedBelongsToSession = host.storage.get("likedSessionKey") === key;
  if (!likedBelongsToSession) return;
  let count = null;
  let previousCount = null;
  if (Array.isArray(host.storage.get("likedIds"))) {
    const set = new Set(host.storage.get("likedIds").map(String));
    previousCount = set.size;
    if (on) set.add(String(trackId));
    else set.delete(String(trackId));
    count = set.size;
  } else {
    const current = currentRecordMap(readData(), false);
    const previous = current?.entries[String(listId)]?.count;
    if (Number.isSafeInteger(previous)) {
      previousCount = previous;
      count = Math.max(0, previous + (on ? 1 : -1));
    }
  }
  if (count === null) return;
  // The list endpoint will lag one mutation behind; sourceCount is the value
  // its stale card is expected to report, while count is the verified truth.
  recordPlaylistCount(listId, count, { sourceCount: previousCount, version: null });
}
