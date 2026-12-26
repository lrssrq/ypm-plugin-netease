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

function cleanHotTerm(wordValue, hintValue) {
  const word = String(wordValue ?? "").trim();
  if (!word) return null;
  const hint = String(hintValue ?? "").trim();
  if (!hint) return { word };
  return { word, hint: [...hint].slice(0, 80).join("") };
}

function dedupeHotTerms(items, limit = 20) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || seen.has(item.word)) continue;
    seen.add(item.word);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

export async function hotSearches() {
  const deadline = Date.now() + 25000; // 25s absolute budget shared with fallback
  // 区分「确认空数组」「含有效行的非空列表」「非空但无可用词或格式错误的数据」。
  const classify = (list, mapRow) => {
    if (!Array.isArray(list)) return { kind: "invalid", terms: [] };
    if (list.length === 0) return { kind: "empty", terms: [] };
    const terms = dedupeHotTerms(list.map(mapRow));
    return terms.length ? { kind: "terms", terms } : { kind: "unusable", terms: [] };
  };
  let sawConfirmedEmpty = false;
  try {
    const left = deadline - Date.now();
    if (left <= 0) fail("failed", "操作超时，请稍后重试");
    const j = await api("/api/hotsearchlist/get", {}, { timeoutMs: Math.max(1, Math.floor(Math.min(20000, left))) });
    const c = classify(j?.data, (x) => cleanHotTerm(x?.searchWord || x?.word, x?.content));
    if (c.kind === "terms") return c.terms;
    if (c.kind === "empty") sawConfirmedEmpty = true;
  } catch (error) {
    if (error?.code === "signIn") throw error;
  }

  // 预算未尽时只回退读一次简略热搜；鉴权失败透传；超时耗尽后不再调度新请求。
  const leftForFallback = deadline - Date.now();
  if (leftForFallback > 0) {
    try {
      const fallback = await api("/api/search/hot", { type: 1111 }, { timeoutMs: Math.max(1, Math.floor(Math.min(20000, leftForFallback))) });
      const c = classify(fallback?.result?.hots, (x) => typeof x === "string" ? cleanHotTerm(x, "") : cleanHotTerm(x?.first || x?.word, ""));
      if (c.kind === "terms") return c.terms;
      if (c.kind === "empty") sawConfirmedEmpty = true;
    } catch (error) {
      if (error?.code === "signIn") throw error;
    }
  }
  if (sawConfirmedEmpty) return [];
  // 非空但不可用的列表或未成功的请求不能伪装成确认空数据。
  fail("failed", "网易云返回了无法识别的响应，请稍后重试");
}
