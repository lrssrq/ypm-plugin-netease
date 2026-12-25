import { fail, requireAccount } from "../core/http.js";
import { currentId, sessionKey } from "../core/runtime.js";
import * as model from "../models.js";
import { t } from "../i18n.js";
import { discoverTabs } from "../core/navigation.js";
import { CLOUD_SORTS, sortCloudRows, trackText } from "../core/cloudData.js";
import { CLOUD_GROUP_SIZE, CLOUD_BROWSE_BUDGET_MS, getCloudIndex, cloudRows, currentCloudState } from "./cloudIndex.js";
export { CLOUD_SORTS, sortCloudRows, trackText };
export const CLOUD_VIEW_PREFIX = "cloud-view:";
export const CLOUD_V2_PREFIX = "cloud-v2:";
const SORT_KEYS = { "default": "默认顺序", "added-desc": "上传时间新→旧", "added-asc": "上传时间旧→新", "size-desc": "文件从大到小", "size-asc": "文件从小到大", "name-asc": "歌名升序" };
function finiteNonNegative(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const number = Number(value); return Number.isFinite(number) && number >= 0 ? number : null;
}
export function formatBytes(bytes) {
  const value = finiteNonNegative(bytes); if (value === null) return "";
  const units = ["B", "KB", "MB", "GB", "TB"]; let amount = value, index = 0;
  while (amount >= 1024 && index < units.length - 1) { amount /= 1024; index++; }
  const digits = index === 0 ? 0 : amount >= 100 ? 0 : amount >= 10 ? 1 : 2;
  return `${amount.toFixed(digits).replace(/\.0+$|(?<=\.\d*?)0+$/g, "")} ${units[index]}`;
}
function capacitySummary(j) {
  const used = finiteNonNegative(j.size), max = finiteNonNegative(j.maxSize);
  if (used === null && max === null) return t("容量信息暂不可用");
  return t("已用 {used} / 总容量 {total}", { used: used === null ? t("未知") : formatBytes(used), total: max === null ? t("未知") : formatBytes(max) });
}
function parseOffset(raw) { if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) fail("unsupported", "不支持这个发现页面"); return Number(raw); }
function parseSort(raw) { const sort = raw || "default"; if (!CLOUD_SORTS.includes(sort)) fail("unsupported", "不支持这个发现页面"); return sort; }
export function parseCloudPage(page) {
  if (page === "cloud" || page.startsWith("cloud:")) {
    const offset = parseOffset(page === "cloud" ? "0" : page.slice(6));
    return { group: Math.floor(offset / CLOUD_GROUP_SIZE), sort: "default", query: "", retry: false, legacyOffset: offset };
  }
  if (page.startsWith(CLOUD_V2_PREFIX)) {
    const params = new URLSearchParams(page.slice(CLOUD_V2_PREFIX.length));
    const rawGroup = params.get("g") ?? "0", group = parseOffset(rawGroup);
    return { group, sort: parseSort(params.get("sort") || "default"), query: "", retry: params.get("retry") === "1", legacyOffset: null };
  }
  if (!page.startsWith(CLOUD_VIEW_PREFIX)) return null;
  const params = new URLSearchParams(page.slice(CLOUD_VIEW_PREFIX.length));
  const offset = parseOffset(params.get("offset") ?? "0"), sort = parseSort(params.get("sort") || "default");
  return { group: Math.floor(offset / CLOUD_GROUP_SIZE), sort, query: (params.get("q") ?? "").trim().slice(0, 120), retry: false, legacyOffset: offset };
}
export function cloudV2Page(group, sort, token, { legacyQuery = "", retry = false } = {}) {
  const params = new URLSearchParams({ g: String(group) }); if (sort !== "default") params.set("sort", sort);
  if (token) params.set("v", String(token)); if (legacyQuery) params.set("q", legacyQuery); if (retry) params.set("retry", "1");
  return `${CLOUD_V2_PREFIX}${params.toString()}`;
}
function sortChoices(group, sort, token, legacyQuery, grouped) {
  return CLOUD_SORTS.map((key) => ({ title: t(grouped ? "本组排序：{sort}" : "排序：{sort}", { sort: t(SORT_KEYS[key]) }), page: cloudV2Page(group, key, token, { legacyQuery }), selected: key === sort }));
}

export async function cloudPage(page) {
  await requireAccount();
  const view = parseCloudPage(page); if (!view) fail("unsupported", "不支持这个发现页面");
  const { group, sort, query, retry } = view, start = group * CLOUD_GROUP_SIZE;
  const requestAccount = currentId(), requestKey = sessionKey(requestAccount);
  let state;
  try { state = await getCloudIndex({ force: retry, budgetMs: CLOUD_BROWSE_BUDGET_MS, needRows: start + CLOUD_GROUP_SIZE }); }
  catch (error) { if (error.code === "signIn") throw error; const cached = currentCloudState(); if (!cached || !cloudRows(cached).length) throw error; state = cached; state.lastError = "request-failed"; }
  if (currentId() !== requestAccount || sessionKey(requestAccount) !== requestKey) fail("signIn", "登录状态已变化，请重新扫码");
  if (!state) fail("failed", "网易云返回了无法识别的响应，请稍后重试");
  const all = cloudRows(state), count = state.meta?.count ?? null, complete = Boolean(state.complete), stale = Boolean(state.stale);
  const groupRows = all.slice(start, start + CLOUD_GROUP_SIZE);
  const hasFullGroup = complete || groupRows.length >= CLOUD_GROUP_SIZE || (count !== null && groupRows.length >= Math.max(0, count - start));
  const sortable = groupRows.length > 0 && hasFullGroup;
  const grouped = count !== null ? count > CLOUD_GROUP_SIZE : all.length > CLOUD_GROUP_SIZE;
  const needle = query.toLowerCase();
  const filtered = needle ? groupRows.filter((row) => trackText(row).includes(needle)) : groupRows;
  const rows = sortable ? sortCloudRows(filtered, sort) : filtered;
  const mapped = rows.map((row) => model.cloudTrack(row));
  const capacity = capacitySummary(state.meta || {});
  let subtitle, empty;
  if (count === null) {
    subtitle = complete && grouped
      ? `${t("第 {from}–{to} 首 / 共 {total} 首", { from: start + 1, to: start + groupRows.length, total: String(all.length) })} · ${t("仅本组搜索、排序和播放")} · ${capacity}`
      : `${t("已加载 {loaded} 首 · 总数未知 · 仅播放已加载歌曲", { loaded: all.length })} · ${capacity}`;
  }
  else if (count === 0 && complete) subtitle = `共 0 首 · ${capacity}`;
  else if (complete) {
    const from = start + 1, to = start + groupRows.length;
    subtitle = groupRows.length > CLOUD_GROUP_SIZE || count > CLOUD_GROUP_SIZE
      ? `${t("第 {from}–{to} 首 / 共 {total} 首", { from, to, total: String(count) })} · ${t("仅本组搜索、排序和播放")} · ${capacity}`
      : `${t("共 {count} 首", { count: String(count) })} · ${capacity}`;
    if (needle || !groupRows.length) subtitle = `${t("已加载 {loaded} / {total} 首 · 仅播放已加载歌曲", { loaded: filtered.length, total: String(count) })} · ${capacity}`;
    if (stale) subtitle = `${t("当前为离线缓存索引，可能不是最新云盘内容")} · ${subtitle}`;
  } else if (count !== null) {
    subtitle = `${t("已加载 {loaded} / {total} 首 · 仅播放已加载歌曲", { loaded: all.length, total: count })} · ${capacity}`;
    if (stale) subtitle = `${t("当前为离线缓存索引，可能不是最新云盘内容")} · ${subtitle}`;
  } else {
    subtitle = `${t("已加载 {loaded} 首 · 总数未知 · 仅播放已加载歌曲", { loaded: all.length })} · ${capacity}`;
  }
  empty = needle ? t("当前页没有符合条件的歌曲") : groupRows.length ? "" : complete ? t("云盘中还没有歌曲") : "";
  const sections = [{ title: t("我的云盘"), subtitle, tracks: mapped, empty }];
  const filters = [];
  const token = state.token || "";
  if (sortable) filters.push(sortChoices(group, sort, token, query, grouped));
  const nav = [];
  const groups = count !== null ? Math.max(1, Math.ceil(count / CLOUD_GROUP_SIZE)) : Math.max(1, Math.ceil(all.length / CLOUD_GROUP_SIZE));
  if (group > 0) nav.push({ title: t("上一组"), page: cloudV2Page(group - 1, sort, token, { legacyQuery: query }) });
  if ((group + 1 < groups && (hasFullGroup || complete)) || (count === null && hasFullGroup && !complete && state.lastError !== "unknown-total-limit")) nav.push({ title: t("下一组"), page: cloudV2Page(group + 1, sort, token, { legacyQuery: query }) });
  if (nav.length) filters.push(nav);
  if (!complete && (groupRows.length > 0 || stale || state.lastError)) {
    filters.push([{ title: t("重试加载"), page: cloudV2Page(group, sort, token, { legacyQuery: query, retry: true }) }]);
  }
  return { title: t("我的云盘"), sections, tabs: discoverTabs(CLOUD_V2_PREFIX), filters };
}
export const cloudInternals = { parseCloudPage, cloudViewPage: cloudV2Page, sortCloudRows, capacitySummary };
