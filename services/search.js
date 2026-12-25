import { api, fail } from "../core/http.js";
import * as model from "../models.js";
import { PAGE, currentId, offsetOf } from "../core/runtime.js";
import { splitPlaylistCards } from "../core/playlistVolumes.js";
import { cloudSearchTracks, parseCloudSearchQuery } from "./cloudSearch.js";

export async function search({ query = "", kind = "tracks", offset = 0 }) {
  if (!query.trim()) return { [kind]: [], more: false };
  const types = { tracks: 1, albums: 10, artists: 100, playlists: 1000 };
  if (!types[kind]) fail("unsupported", "不支持这种搜索类型");
  const cloudQuery = parseCloudSearchQuery(query);
  if (cloudQuery) {
    // Other tabs are explicitly empty; no cloud term is ever forwarded to the
    // public search endpoint.
    if (kind !== "tracks") return { [kind]: [], more: false, total: 0, cloudScope: { complete: true, indexed: 0, total: 0, sortApplied: false } };
    return cloudSearchTracks({ ...cloudQuery, offset });
  }
  const names = { tracks: "songs", albums: "albums", artists: "artists", playlists: "playlists" };
  const counts = { tracks: "songCount", albums: "albumCount", artists: "artistCount", playlists: "playlistCount" };
  const mappers = { tracks: model.track, albums: model.album, artists: model.artist };
  const start = offsetOf(offset);
  const j = await api("/api/cloudsearch/pc", { s: query.trim(), type: types[kind], limit: PAGE, offset: start, total: true });
  const r = j.result || {};
  const items = r[names[kind]] || [];
  // 不把 Array.map 的序号误传成 track 的 privilege 参数。
  const mapped = kind === "playlists"
    ? items.flatMap((x) => splitPlaylistCards(model.playlist(x, currentId())))
    : items.map((x) => mappers[kind](x));
  const total = r[counts[kind]];
  return { [kind]: mapped, more: typeof total === "number" ? start + items.length < total : Boolean(r.hasMore), ...(typeof total === "number" ? { total } : {}) };
}

export async function suggest({ query = "" }) {
  if (!query.trim()) return [];
  if (parseCloudSearchQuery(query)) return [];
  const j = await api("/api/search/suggest/web", { s: query.trim() });
  return [...new Set([
    ...(j.result?.songs || []).map((x) => x.name),
    ...(j.result?.artists || []).map((x) => x.name),
    ...(j.result?.albums || []).map((x) => x.name),
  ].filter(Boolean))].slice(0, 10);
}
