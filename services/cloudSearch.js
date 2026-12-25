import * as model from "../models.js";
import { fail } from "../core/http.js";
import { t } from "../i18n.js";
import { currentId, offsetOf, sessionKey, PAGE } from "../core/runtime.js";
import { CLOUD_SORTS, sortCloudRows, trackText } from "../core/cloudData.js";
import { getCloudIndex, cloudRows, resetCloudSearchIndexes, cloudIndexInternals, CLOUD_INDEX_TTL_MS, CLOUD_INDEX_BUDGET_MS } from "./cloudIndex.js";
export { getCloudIndex, resetCloudSearchIndexes, cloudIndexInternals, CLOUD_INDEX_TTL_MS, CLOUD_INDEX_BUDGET_MS };

const PREFIX = /^(?:云盘(?:\s*[:：]\s*|\s+)|cloud\s*:\s*)([\s\S]*)$/i;
const EN_SORT = /\s+(?:sort|order)\s*[:=]\s*(default|added-desc|added-asc|size-desc|size-asc|name-asc)\s*$/i;
const ZH_TO_SORT = { "默认顺序": "default", "上传时间新→旧": "added-desc", "上传时间旧→新": "added-asc", "文件从大到小": "size-desc", "文件从小到大": "size-asc", "歌名升序": "name-asc" };
function znSort(text) { const match = /\s+排序\s*[:：]\s*(默认顺序|上传时间新→旧|上传时间旧→新|文件从大到小|文件从小到大|歌名升序)\s*$/.exec(text); return match ? { index: match.index, sort: ZH_TO_SORT[match[1]] } : null; }
export function parseCloudSearchQuery(query) {
  const text = String(query ?? "").trimStart(); const match = PREFIX.exec(text); if (!match) return null;
  let term = match[1].trim(), sort = "default";
  const en = EN_SORT.exec(term), zh = znSort(term);
  if (en) { sort = en[1].toLowerCase(); term = term.slice(0, en.index).trim(); }
  else if (zh) { sort = zh.sort; term = term.slice(0, zh.index).trim(); }
  return { query: term, sort: CLOUD_SORTS.includes(sort) ? sort : "default" };
}
export function isCloudSearch(query) { return parseCloudSearchQuery(query) !== null; }
function notify(text) { try { if (host.ui?.toast) host.ui.toast(text); } catch (_) { /* advisory */ } }

export async function cloudSearchTracks({ query = "", sort = "default", offset = 0 } = {}) {
  if (!query.trim()) {
    notify(t("请输入云盘搜索关键词"));
    return { tracks: [], more: false, total: 0, cloudScope: { complete: true, indexed: 0, total: 0, sortApplied: false } };
  }
  const requestAccount = currentId(), requestKey = sessionKey(requestAccount);
  const state = await getCloudIndex();
  if (!requestAccount || sessionKey(currentId()) !== requestKey) fail("signIn", "登录状态已变化，请重新搜索");
  const indexedRows = cloudRows(state), totalDeclared = state.meta?.count ?? null;
  if (!state.complete) notify(t("云盘索引尚未完成：已索引 {indexed} / {total} 首，当前仅搜索已索引部分", { indexed: indexedRows.length, total: totalDeclared === null ? t("未知") : String(totalDeclared) }));
  const sortApplied = state.complete && sort !== "default";
  if (!state.complete && sort !== "default") notify(t("云盘索引尚未完整，跨页排序暂不可用"));
  if (state.stale) notify(t("当前为离线缓存索引，可能不是最新云盘内容"));
  const needle = query.toLowerCase();
  const matched = indexedRows.filter((row) => trackText(row).includes(needle));
  const ordered = sortApplied ? sortCloudRows(matched, sort) : matched;
  const start = offsetOf(offset), slice = ordered.slice(start, start + PAGE);
  if (state.complete && !matched.length) notify(indexedRows.length ? t("云盘已全部索引（{count} 首），没有找到匹配歌曲", { count: indexedRows.length }) : t("云盘为空"));
  return { tracks: slice.map((row) => model.cloudTrack(row)), more: start + PAGE < ordered.length, total: ordered.length, cloudScope: { complete: state.complete, indexed: indexedRows.length, total: totalDeclared, sortApplied } };
}
