import { api, fail, id, hasSession, requireAccount } from "../core/http.js";
import * as model from "../models.js";
import { t } from "../i18n.js";
import { currentId, offsetOf, sessionKey } from "../core/runtime.js";

// Account-local known follow states. Values are only booleans/artist metadata,
// keyed by account + session epoch, so an old in-flight response or a different
// account can never update the new account's visible state.
const followingOverrides = new Map();
const additions = new Map();
const artistCache = new Map();
const pendingFollows = new Map();

function mapFor(store, key) {
  if (!store.has(key)) store.set(key, new Map());
  return store.get(key);
}

function extractFollowing(j) {
  const value = j?.followed ?? j?.data?.followed ?? j?.isSub ?? j?.data?.isSub;
  return typeof value === "boolean" ? value : undefined;
}

async function readFollowing(artistId) {
  const j = await api("/api/artist/detail/dynamic", { id: artistId }, { persist: false, timeoutMs: 5000 });
  return extractFollowing(j);
}

function currentSession(key, epoch) {
  return Number(host.storage.get("sessionEpoch") || 0) === Number(epoch) && sessionKey(currentId()) === key;
}

function assertCurrent(key, epoch) {
  if (!currentSession(key, epoch)) fail("signIn", "登录状态已变化，请重新打开歌手页");
}

function applyFollowState(key, artistId, on) {
  mapFor(followingOverrides, key).set(String(artistId), Boolean(on));
  const added = additions.get(key);
  if (on) {
    const cached = artistCache.get(String(artistId));
    if (cached) mapFor(additions, key).set(String(artistId), { ...cached });
  } else if (added) {
    added.delete(String(artistId));
  }
  try {
    if (host.cache && typeof host.cache.invalidate === "function") {
      host.cache.invalidate(["library/artists", `artist/${artistId}`]);
    }
  } catch (_) { /* cache invalidation is an optimization */ }
}

export async function artist({ id: value } = {}) {
  const artistId = id(value);
  const accountId = currentId();
  const key = sessionKey(accountId);
  const epoch = Number(host.storage.get("sessionEpoch") || 0);
  const signedIn = await hasSession();
  const [j, albums, dynamic] = await Promise.all([
    api(`/api/v1/artist/${artistId}`),
    api(`/api/artist/albums/${artistId}`, { limit: 100, offset: 0, total: true }),
    signedIn ? api("/api/artist/detail/dynamic", { id: artistId }, { timeoutMs: 2500, persist: false }).catch(() => null) : null,
  ]);
  const baseArtist = model.withArtistImages(model.artist(j.artist));
  artistCache.set(artistId, baseArtist);
  const result = { artist: { ...baseArtist }, tracks: (j.hotSongs || []).map((x) => model.track(x)), albums: (albums.hotAlbums || []).map(model.album), related: [] };
  if (!signedIn) return result;
  if (!currentSession(key, epoch)) fail("signIn", "登录状态已变化，请重新打开歌手页");
  const overrides = mapFor(followingOverrides, key);
  const dynamicState = extractFollowing(dynamic);
  if (dynamicState !== undefined) overrides.set(artistId, dynamicState);
  if (overrides.has(artistId)) result.artist.following = overrides.get(artistId);
  return result;
}

export async function followedArtists({ offset = 0, limit = 50 } = {}) {
  const observedId = currentId();
  const observedKey = sessionKey(observedId);
  const observedEpoch = Number(host.storage.get("sessionEpoch") || 0);
  const user = await requireAccount();
  if (String(user.id) !== String(observedId) || !currentSession(observedKey, observedEpoch)) fail("signIn", "登录状态已变化，请重新打开歌手页");
  const key = observedKey;
  const epoch = observedEpoch;
  const start = offsetOf(offset);
  const count = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)));
  const j = await api("/api/artist/sublist", { limit: count, offset: start, total: true });
  assertCurrent(key, epoch);
  if (!Array.isArray(j.data)) fail("failed", "网易云返回了无法识别的响应，请稍后重试");
  const overrides = mapFor(followingOverrides, key);
  const artists = [];
  const seen = new Set();
  for (const raw of j.data) {
    const base = model.withArtistImages(model.artist(raw.info && !raw.id ? raw.info : raw));
    artistCache.set(base.id, base);
    seen.add(base.id);
    if (overrides.get(base.id) === false) continue;
    artists.push({ ...base, following: true });
  }
  // A just-followed artist may not be present in the server's eventually
  // consistent first page yet. Add the cached public metadata right away; a
  // stale server result cannot remove an artist the user just unfollowed above.
  if (start === 0) {
    const pendingAdditions = additions.get(key);
    if (pendingAdditions) {
      for (const [artistId, cached] of pendingAdditions) {
        if (seen.has(artistId) || overrides.get(artistId) === false) continue;
        artists.push({ ...cached, following: true });
        seen.add(artistId);
      }
    }
  }
  const total = Number(j.count);
  const more = Boolean(j.hasMore === true || j.hasMore === 1 || (j.hasMore == null && Number.isFinite(total) && start + j.data.length < total));
  return { artists, more, ...(Number.isFinite(total) ? { total: total + (start === 0 && additions.get(key) ? [...additions.get(key).keys()].filter((artistId) => overrides.get(artistId) === true && !j.data.some((raw) => String(raw?.id ?? raw?.info?.id) === artistId)).length : 0) } : {}) };
}

export async function followArtist({ id: value, on } = {}) {
  const artistId = id(value);
  const desired = Boolean(on);
  const observedId = currentId();
  const observedKey = sessionKey(observedId);
  const observedEpoch = Number(host.storage.get("sessionEpoch") || 0);
  const account = await requireAccount();
  if (String(account.id) !== String(observedId) || !currentSession(observedKey, observedEpoch)) fail("signIn", "登录状态已变化，请重新打开歌手页");
  const epoch = observedEpoch;
  const key = observedKey;
  const pendingKey = `${key}|${artistId}`;
  const existing = pendingFollows.get(pendingKey);
  if (existing) {
    if (existing.desired === desired) return existing.promise;
    fail("failed", "该歌手的收藏操作正在处理中，请稍候再试");
  }
  const entry = { desired, promise: null };
  entry.promise = Promise.resolve().then(async () => {
    assertCurrent(key, epoch);
    try {
      await api(`/api/artist/${desired ? "sub" : "unsub"}`, { artistId, artistIds: `[${artistId}]` });
      assertCurrent(key, epoch);
      applyFollowState(key, artistId, desired);
    } catch (error) {
      if (error.code === "signIn" || !currentSession(key, epoch)) throw error;
      if (error.timedOut || error.outcomeUnknown || error.retryable) {
        let observed;
        try { observed = await readFollowing(artistId); } catch (refreshError) { if (refreshError.code === "signIn") throw refreshError; }
        assertCurrent(key, epoch);
        if (observed === desired) {
          applyFollowState(key, artistId, desired);
          return;
        }
        const unknown = new Error(t("歌手收藏状态尚未确认，请刷新歌手页查看"));
        unknown.code = "failed"; unknown.retryable = false; unknown.outcomeUnknown = true;
        throw unknown;
      }
      // Explicit rejection: local state was never changed, so YPM's optimistic
      // control restores its original value. Never auto-submit again.
      throw error;
    }
  }).finally(() => { if (pendingFollows.get(pendingKey) === entry) pendingFollows.delete(pendingKey); });
  entry.promise.catch(() => {});
  pendingFollows.set(pendingKey, entry);
  return entry.promise;
}
