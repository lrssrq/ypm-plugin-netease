import { assertCurrentSession, hasExplicitSuccessCode, unconfirmedError } from "../core/playlistShared.js";
import { api, fail, id, hasSession, requireAccount } from "../core/http.js";
import * as model from "../models.js";
import { PAGE, currentId, offsetOf, sessionKey } from "../core/runtime.js";
import { liked } from "./playlists.js";

export async function album({ id: value }) {
  const albumId = id(value);
  const key = sessionKey(currentId());
  const catalog = api(`/api/v1/album/${albumId}`);
  const signedIn = await hasSession();
  // 收藏状态是账号数据，不在曲库详情中。旁路读取失败不能挡住曲目加载。
  const status = signedIn
    ? api("/api/album/detail/dynamic", { id: albumId }, { timeoutMs: 2500, persist: false }).catch(() => null)
    : null;
  const [j, dynamic] = await Promise.all([catalog, status]);
  const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
  const album = model.album(j.album);
  if (await hasSession() && sessionKey(currentId()) === key && typeof dynamic?.isSub === "boolean") {
    album.saved = dynamic.isSub;
  }
  return {
    album,
    tracks: (j.songs || []).map((x) => ({ ...model.track(x, privileges.get(String(x.id))), album })),
  };
}

// The host advances array pages by the number returned. Reject a provider
// replay before it can append the same page repeatedly.
let lastAlbumPage = null;

export async function savedAlbums({ offset = 0 }) {
  const accountId = currentId();
  const key = sessionKey(accountId);
  await requireAccount();
  assertCurrentSession(key, accountId);
  const start = offsetOf(offset);
  const j = await api("/api/album/sublist", { limit: PAGE, offset: start, total: true });
  assertCurrentSession(key, accountId);
  const albums = (j.data || []).map((x) => ({ ...model.album(x), saved: true }));
  const ids = albums.map(album => album.id).join(",");
  if (lastAlbumPage?.key === key && lastAlbumPage.next === start && ids && lastAlbumPage.ids === ids) {
    fail("failed", "网易云返回了无法识别的响应，请稍后重试");
  }
  lastAlbumPage = albums.length ? { key, next: start + albums.length, ids } : null;
  return albums;
}

// YPM 3.2.0's unified Library source contract. Tracks reuse the liked-song
// paging snapshot, albums wrap the existing saved-album array with a `more`
// flag; unsupported kinds are explicit empty pages without extra requests.
export async function library({ kind = "tracks", offset = 0 } = {}) {
  if (kind === "tracks") return liked({ offset });
  if (kind === "albums") {
    const albums = await savedAlbums({ offset });
    return { albums, more: albums.length === PAGE };
  }
  return { [kind]: [], more: false };
}

export async function saveAlbum({ id: value, on }) {
  const accountId = currentId();
  const key = sessionKey(accountId);
  await requireAccount();
  assertCurrentSession(key, accountId);
  const result = await api(`/api/album/${on ? "sub" : "unsub"}`, { id: id(value) });
  assertCurrentSession(key, accountId);
  if (!hasExplicitSuccessCode(result)) throw unconfirmedError();
}

export async function recent() {
  await requireAccount();
  const j = await api("/api/play-record/song/list", { limit: 50 });
  return (j.data?.list || []).filter((x) => x.data?.id).map((x) => model.track(x.data));
}
