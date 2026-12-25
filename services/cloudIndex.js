import { api, fail } from "../core/http.js";
import { currentId, sessionKey, PAGE as API_PAGE } from "../core/runtime.js";
export { trackText, sortCloudRows, CLOUD_SORTS } from "../core/cloudData.js";
export const CLOUD_INDEX_TTL_MS = 5 * 60 * 1000;
export const CLOUD_INDEX_BUDGET_MS = 18000;
export const CLOUD_BROWSE_BUDGET_MS = 5000;
export const CLOUD_GROUP_SIZE = 600;
export const CLOUD_INDEX_PAGE_SIZE = 50;
export const CLOUD_MAX_REUSE_MS = 30 * 60 * 1000;
const CONCURRENCY = 3;
const UNKNOWN_TOTAL_CAP = 6000;
const indexes = new Map();
const building = new Map();
let revisionCounter = 0;

function finiteNonNegative(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}
function signatureOf(j) { return [j.count ?? "", j.size ?? "", j.maxSize ?? "", j.updateTime ?? ""].join("|"); }
function metaOf(j) { return { count: finiteNonNegative(j.count), size: finiteNonNegative(j.size), maxSize: finiteNonNegative(j.maxSize), updateTime: finiteNonNegative(j.updateTime) }; }
function rawMore(j, length, offset) {
  if (j.hasMore === true || j.hasMore === 1) return true;
  if (j.hasMore === false || j.hasMore === 0) return false;
  return j.count != null && Number(j.count) > offset + length;
}
export function cloudRows(state) {
  const rows = [...state.pages.entries()].sort((a, b) => a[0] - b[0]).flatMap((entry) => entry[1]);
  return state.meta?.count === null || state.meta?.count === undefined || state.complete === false
    ? rows
    : rows.slice(0, state.meta.count);
}
function rawRowCount(state) { return [...state.pages.values()].reduce((sum, rows) => sum + rows.length, 0); }
function rowIdentities(rows) { return rows.map((row) => String(row?.songId ?? row?.id ?? row?.fileName ?? "")); }
function stateToken() { return String(++revisionCounter); }
function notifyInvalidation() { try { host.cache?.invalidate?.("cloud-v2:"); } catch (_) { /* advisory */ } }
function assertBuildAccount(key) { const account = currentId(); if (!account || sessionKey(account) !== key) fail("signIn", "登录状态已变化，请重新扫码"); }

async function fetchPage(offset, deadline) {
  const remaining = Math.max(800, Math.min(5000, deadline - Date.now()));
  const j = await api("/api/v1/cloud/get", { limit: API_PAGE, offset }, { timeoutMs: remaining });
  if (!Array.isArray(j.data)) fail("failed", "网易云返回了无法识别的响应，请稍后重试");
  return j;
}
function sameFirstRows(previous, ids) {
  return previous && Array.isArray(previous.firstIds) && previous.firstIds.length === ids.length
    && previous.firstIds.every((value, index) => value === ids[index]);
}

async function buildIndex(key, previous, deadline) {
  assertBuildAccount(key);
  let first;
  try { first = await fetchPage(0, deadline); }
  catch (error) {
    if (error?.code === "signIn") throw error;
    if (previous?.complete) { previous.stale = true; previous.lastError = "request-failed"; return previous; }
    throw error;
  }
  assertBuildAccount(key);
  const signature = signatureOf(first), firstIds = rowIdentities(first.data), firstMeta = metaOf(first);
  const sameFirst = sameFirstRows(previous, firstIds);
  const freshEnough = previous && Date.now() - previous.createdAt <= CLOUD_MAX_REUSE_MS;
  if (previous?.complete && previous.signature === signature && sameFirst && freshEnough) {
    previous.indexedAt = Date.now(); previous.stale = false; previous.lastError = null; return previous;
  }
  let state;
  const resumed = Boolean(previous && !previous.complete && previous.signature === signature && sameFirst && freshEnough);
  if (resumed) {
    state = previous;
    // Keep pages already confirmed. Replacing offset 0 is safe; resume at the
    // first unresolved offset (short/empty gaps are re-requested, not skipped).
    state.pages.set(0, first.data);
  } else {
    state = { key, signature, meta: firstMeta, pages: new Map([[0, first.data]]), nextOffset: first.data.length,
      complete: false, indexedAt: Date.now(), createdAt: Date.now(), lastError: null, stale: false,
      token: stateToken(), firstIds, countDistrusted: false };
  }
  state.lastError = null;
  state.complete = false;
  if (!resumed) state.nextOffset = first.data.length;
  let more = rawMore(first, first.data.length, 0);
  if (state.meta.count !== null && (first.data.length > state.meta.count || (first.data.length === state.meta.count && more))) {
    // Contradictory declared total: distrust it and use the bounded unknown-total paging path.
    state.meta.count = null;
    state.countDistrusted = true;
  }
  let cap = state.meta.count === null ? UNKNOWN_TOTAL_CAP : Math.max(API_PAGE, state.meta.count);
  if (state.meta.count !== null) state.complete = first.data.length === state.meta.count && !more;
  else state.complete = !more;
  while (!state.complete && state.nextOffset < cap && Date.now() < deadline) {
    assertBuildAccount(key);
    const offsets = [];
    for (let i = 0; i < CONCURRENCY; i++) { const candidate = state.nextOffset + i * API_PAGE; if (candidate < cap) offsets.push(candidate); }
    if (!offsets.length) break;
    const settled = await Promise.allSettled(offsets.map((offset) => fetchPage(offset, deadline)));
    assertBuildAccount(key);
    let stop = false;
    for (let i = 0; i < settled.length; i++) {
      const offset = offsets[i], result = settled[i];
      if (result.status === "rejected") {
        if (result.reason?.code === "signIn") throw result.reason;
        state.lastError = result.reason?.timedOut ? "timeout" : "request-failed"; stop = true; break;
      }
      const j = result.value, ids = rowIdentities(j.data);
      if (state.pages.has(offset) && offset !== 0) { stop = true; break; }
      if (ids.length && [...state.pages.entries()].some(([otherOffset, rowsAt]) => otherOffset !== offset && rowIdentities(rowsAt).join("|") === ids.join("|"))) {
        state.lastError = "duplicate-page"; stop = true; break;
      }
      const newMeta = metaOf(j);
      if (state.meta.count === null && newMeta.count !== null && !state.countDistrusted) state.meta.count = newMeta.count;
      if (state.meta.count !== null && newMeta.count !== null && newMeta.count !== state.meta.count) {
        state.meta.count = null; state.countDistrusted = true; cap = UNKNOWN_TOTAL_CAP;
      }
      const length = j.data.length, hasMore = rawMore(j, length, offset);
      if (length === 0) {
        if (hasMore) { state.lastError = "empty-page"; stop = true; break; }
        if (state.meta.count !== null && !state.countDistrusted && rawRowCount(state) < state.meta.count) {
          // A declared total still has unloaded rows: an empty "end" is missing
          // data, not permission to silently truncate to the loaded prefix.
          state.lastError = "empty-page"; stop = true; break;
        }
        if (state.meta.count !== null) { state.meta.count = null; state.countDistrusted = true; }
        state.complete = true; stop = true; break;
      }
      state.pages.set(offset, j.data);
      state.nextOffset = offset + length;
      let total = rawRowCount(state);
      if (state.meta.count !== null && (total > state.meta.count || (total === state.meta.count && hasMore))) {
        state.meta.count = null; state.countDistrusted = true; cap = UNKNOWN_TOTAL_CAP;
      }
      if (state.meta.count !== null) {
        if (total === state.meta.count) { state.complete = true; stop = true; break; }
      } else if (!hasMore) { state.complete = true; stop = true; break; }
      if (!hasMore && state.meta.count !== null) { state.meta.count = null; state.countDistrusted = true; state.complete = true; stop = true; break; }
      if (length < API_PAGE) { state.lastError = "short-page"; stop = true; break; }
      if (!hasMore) { state.complete = true; stop = true; break; }
    }
    if (stop) break;
  }
  if (Date.now() >= deadline && !state.complete && !state.lastError) state.lastError = "deadline";
  const total = rawRowCount(state);
  if (state.meta.count !== null) {
    if (total === state.meta.count && state.lastError !== "inconsistent-total") state.complete = true;
    else { state.complete = false; if (total > state.meta.count) state.lastError = "inconsistent-total"; }
  } else if (state.nextOffset >= UNKNOWN_TOTAL_CAP && !state.complete) state.lastError = state.lastError || "unknown-total-limit";
  if (resumed) state.token = stateToken();
  state.indexedAt = Date.now();
  indexes.set(key, state);
  assertBuildAccount(key);
  return state;
}

export function currentCloudState() { const account = currentId(); return account ? indexes.get(sessionKey(account)) || null : null; }
export async function getCloudIndex({ force = false, rebuild = false, budgetMs = CLOUD_INDEX_BUDGET_MS, needRows = Infinity } = {}) {
  const account = currentId();
  if (!account) fail("signIn", "请先登录网易云音乐");
  const key = sessionKey(account);
  for (let guard = 0; guard < 4; guard++) {
    let state = indexes.get(key) || null;
    const fresh = state && Date.now() - state.indexedAt <= CLOUD_INDEX_TTL_MS && Date.now() - state.createdAt <= CLOUD_MAX_REUSE_MS;
    if (!force && state?.complete && !state.stale && fresh) return state;
    if (!force && state && state.lastError === null && cloudRows(state).length >= needRows && fresh) return state;
    if (building.has(key)) { await building.get(key); assertBuildAccount(key); force = false; continue; }
    const deadline = Date.now() + Math.max(500, Math.min(CLOUD_INDEX_BUDGET_MS, budgetMs));
    const task = buildIndex(key, rebuild ? null : state, deadline).finally(() => { if (building.get(key) === task) building.delete(key); });
    building.set(key, task);
    await task;
    assertBuildAccount(key);
    return indexes.get(key);
  }
  return indexes.get(key);
}
export function invalidateCloudIndexes({ all = false } = {}) {
  if (all) { indexes.clear(); building.clear(); notifyInvalidation(); return; }
  const account = currentId();
  if (account) { indexes.delete(sessionKey(account)); building.delete(sessionKey(account)); notifyInvalidation(); }
}
export function resetCloudSearchIndexes() { indexes.clear(); building.clear(); }
export function cloudIndexInternals() { return { indexes, building, get tokenCounter() { return revisionCounter; } }; }
