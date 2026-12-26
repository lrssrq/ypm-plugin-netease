// 歌单读/写服务共享的会话校验、在途代次、串行写队列、预算上下文与完成后清理。
// 状态集中在此处，services/playlists.js 与 services/playlistAdmin.js 均从这里引用，避免互相导入。
import { t } from "../i18n.js";
import { fail } from "./http.js";
import { currentId, sessionKey, sleep } from "./runtime.js";
import { invalidatePlaylistCount } from "./playlistCounts.js";

export const WRITE_BUDGETS = Object.freeze({ totalMs: 25000, preflightMs: 5000, writeMs: 12000, verifyMs: 8000 });
const playlistGenerations = new Map();
const playlistWriteQueues = new Map();
const sessionWriteQueues = new Map();
const deletedTombstones = new Map(); // accountKey -> Set<real playlist ID>

export function playlistGeneration(accountKey, rootId) {
  return playlistGenerations.get(`${accountKey}|${rootId}`) || 0;
}

export function bumpPlaylistGeneration(accountKey, rootId) {
  const key = `${accountKey}|${rootId}`;
  const next = (playlistGenerations.get(key) || 0) + 1;
  playlistGenerations.set(key, next);
  return next;
}

export function resetPlaylistGenerationsForSession(accountKey) {
  for (const key of [...playlistGenerations.keys()]) if (key.startsWith(`${accountKey}|`)) playlistGenerations.delete(key);
}

export function markPlaylistDeletedInSession(accountKey, playlistId) {
  let set = deletedTombstones.get(accountKey);
  if (!set) { set = new Set(); deletedTombstones.set(accountKey, set); }
  if (set.size < 500) set.add(String(playlistId));
}

export function isPlaylistDeletedInSession(accountKey, playlistId) {
  return Boolean(deletedTombstones.get(accountKey)?.has(String(playlistId)));
}

export function assertCurrentSession(key, accountId) {
  if (String(currentId()) !== String(accountId) || sessionKey(accountId) !== key) {
    fail("signIn", "登录状态已变化，请重新扫码");
  }
}

// outcomeUnknown must reflect whether a provider write may already have
// been dispatched: queue-wait/preflight expiry is safely retryable (false),
// expiry after the write phase started is not (true).
export function expiredWaitError(outcomeUnknown = false) {
  return Object.assign(new Error(t("操作超时，请稍后重试")), {
    code: "failed", timedOut: true, outcomeUnknown: Boolean(outcomeUnknown), retryable: true,
  });
}

// map[key] 保存「实际任务结束后才释放」的屏障 Promise（永远 resolve）。
// 调用方 Promise 超时即拒绝并永久取消 job.cancelled，但屏障仍等前置实际任务结束：
// A 运行中、B 超时、随后到达的 C 仍然排在 A 后面，不会插队或漏等。
// Two-phase caller deadline: waiting + preflight expire at options.deadline,
// but once the task reports it entered the write phase (options.isWriteStarted),
// the caller deadline extends to options.activeDeadline. The preflight timer
// must never reject a caller whose write has already started: the write and
// its reconciliation are bounded by the write/verify budgets instead.
function runKeyedSerial(map, key, task, options = {}) {
  const now = Date.now();
  const waitDeadline = Number.isFinite(options.deadline) ? options.deadline
    : (Number.isFinite(options.waitDeadline) ? options.waitDeadline : (now + WRITE_BUDGETS.totalMs));
  const activeDeadline = Number.isFinite(options.activeDeadline) ? options.activeDeadline
    : (Number.isFinite(options.totalDeadline) ? options.totalDeadline : waitDeadline);
  const isWriteStarted = typeof options.isWriteStarted === "function" ? options.isWriteStarted : () => false;
  const previousBarrier = map.get(key) || Promise.resolve();
  let releaseBarrier;
  const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
  map.set(key, barrier);
  const job = { cancelled: false };
  let resolveCaller, rejectCaller, callerSettled = false;
  const callerPromise = new Promise((resolve, reject) => {
    resolveCaller = (v) => { if (!callerSettled) { callerSettled = true; resolve(v); } };
    rejectCaller = (e) => { if (!callerSettled) { callerSettled = true; reject(e); } };
  });
  let timer = null;
  const scheduleTimer = () => {
    if (typeof setTimeout !== "function" || callerSettled) return;
    const target = isWriteStarted() ? activeDeadline : waitDeadline;
    timer = setTimeout(() => {
      timer = null;
      if (callerSettled || job.cancelled) return;
      // The write phase started before this timer fired: the preflight
      // deadline no longer applies. Re-arm for the active (total) deadline.
      if (isWriteStarted() && Date.now() < activeDeadline) { scheduleTimer(); return; }
      job.cancelled = true;
      // Reaching here with the write phase started means the total deadline
      // expired after dispatch: the outcome is genuinely unknown.
      rejectCaller(expiredWaitError(isWriteStarted()));
    }, Math.max(1, target - Date.now()));
    if (timer && typeof timer.unref === "function") timer.unref();
  };
  scheduleTimer();
  (async () => {
    try { await previousBarrier; } catch (_) { /* barriers resolve */ }
    try {
      if (job.cancelled || Date.now() >= waitDeadline) {
        job.cancelled = true;
        rejectCaller(expiredWaitError());
        return;
      }
      const value = await task(() => job.cancelled);
      resolveCaller(value);
    } catch (error) {
      rejectCaller(error);
    } finally {
      try { if (timer && typeof clearTimeout === "function") clearTimeout(timer); } catch (_) { /* cleanup never blocks barrier */ }
      releaseBarrier();
      if (map.get(key) === barrier) map.delete(key);
    }
  })();
  return callerPromise;
}

export function enqueuePlaylistWrite(accountKey, playlistId, task, options = {}) {
  return runKeyedSerial(playlistWriteQueues, `${accountKey}|${playlistId}`, task, options);
}

export function enqueueSessionWrite(accountKey, task, options = {}) {
  return runKeyedSerial(sessionWriteQueues, accountKey, task, options);
}

export function makeWriteDeadlineContext(startedAt, user) {
  const accountId = String(user.id);
  const key = sessionKey(accountId);
  const totalDeadline = startedAt + WRITE_BUDGETS.totalMs;
  const preflightDeadline = startedAt + WRITE_BUDGETS.preflightMs;
  let writeStarted = false;
  const assertSession = () => assertCurrentSession(key, accountId);
  const assertPreflightActive = () => {
    assertSession();
    if (Date.now() >= preflightDeadline || Date.now() >= totalDeadline) throw expiredWaitError();
  };
  return {
    accountId, key, totalDeadline, preflightDeadline, assertSession, assertPreflightActive,
    // Set by executeWriteWithReconcile immediately before the provider write
    // is dispatched; the serial queue uses it to switch from the preflight
    // deadline to the total deadline instead of reporting a false timeout.
    markWriteStarted: () => { writeStarted = true; },
    isWriteStarted: () => writeStarted,
    queueOptions: () => ({ deadline: preflightDeadline, activeDeadline: totalDeadline, isWriteStarted: () => writeStarted }),
    remainingTotal: () => Math.max(0, totalDeadline - Date.now()),
    preflightTimeout: () => {
      const left = Math.min(preflightDeadline, totalDeadline) - Date.now();
      if (left <= 0) throw expiredWaitError();
      return Math.max(1, Math.floor(left));
    },
    writeTimeout: () => {
      assertPreflightActive();
      const w = Math.floor(Math.min(WRITE_BUDGETS.writeMs, totalDeadline - Date.now() - WRITE_BUDGETS.verifyMs));
      if (w < 500) throw expiredWaitError();
      return w;
    },
  };
}

// 业务成功码必须由响应显式给出；api() 对缺省 code 默认按 200 处理，空对象 {} 不能据此判成功。
export function hasExplicitSuccessCode(value) {
  return Boolean(value && typeof value === "object" && (value.code === 200 || value.code === "200"));
}

export function unconfirmedError(original, hintKey = "操作结果未确认，请刷新确认后再试，避免重复提交") {
  const base = t(hintKey);
  const suffix = original && typeof original.message === "string" && original.message ? `（${original.message.slice(0, 80)}）` : "";
  const out = new Error(`${base}${suffix}`);
  out.code = original && original.code && original.code !== "signIn" ? original.code : "failed";
  for (const flag of ["timedOut", "outcomeUnknown", "retryable"]) {
    if (original && flag in original) out[flag] = Boolean(original[flag]);
  }
  if (!("outcomeUnknown" in out)) out.outcomeUnknown = true;
  return out;
}

function isUncertainWriteError(error) {
  return Boolean(error && (error.retryable || error.outcomeUnknown || error.timedOut));
}

async function runReconcilePasses(ctx, verify, buildResult, writeResult, cleanup, cause, unconfirmedHint) {
  if (typeof verify !== "function") throw unconfirmedError(cause, unconfirmedHint);
  const verifyDeadline = Math.min(ctx.totalDeadline, Date.now() + WRITE_BUDGETS.verifyMs);
  const nextTimeout = (cap = 6000) => Math.max(0, Math.floor(Math.min(cap, verifyDeadline - Date.now())));
  for (let pass = 0; pass < 2; pass++) {
    ctx.assertSession();
    if (verifyDeadline - Date.now() <= 150) break;
    try {
      const ok = await verify({ nextTimeout, assertSession: ctx.assertSession, verifyDeadline });
      ctx.assertSession();
      if (ok === true) {
        const out = await buildResult(writeResult, true);
        ctx.assertSession();
        cleanup();
        return out;
      }
    } catch (verifyError) {
      if (verifyError?.code === "signIn") throw verifyError;
      ctx.assertSession();
    }
    if (pass === 0 && verifyDeadline - Date.now() > 500) {
      await sleep(Math.min(60, verifyDeadline - Date.now() - 250));
      ctx.assertSession();
    }
  }
  ctx.assertSession();
  throw unconfirmedError(cause, unconfirmedHint);
}

export async function executeWriteWithReconcile(ctx, { run, verify, buildResult, cleanup, unconfirmedHint }) {
  ctx.assertPreflightActive();
  const writeTimeout = ctx.writeTimeout();
  ctx.assertPreflightActive();
  // From here on the preflight deadline must not reject the caller: the
  // write itself is bounded by writeTimeout and reconciliation by verifyMs.
  if (typeof ctx.markWriteStarted === "function") ctx.markWriteStarted();
  let writeResult;
  let cause = null;
  try {
    writeResult = await run(writeTimeout);
  } catch (error) {
    if (error?.code === "signIn") throw error;
    ctx.assertSession();
    if (!isUncertainWriteError(error)) throw error;
    cause = error;
  }
  ctx.assertSession();
  if (!cause) {
    if (hasExplicitSuccessCode(writeResult)) {
      const out = await buildResult(writeResult, false);
      ctx.assertSession();
      cleanup();
      return out;
    }
    cause = Object.assign(new Error(t("操作结果未确认，请刷新确认后再试，避免重复提交")), {
      code: "failed", outcomeUnknown: true, timedOut: false, retryable: false,
    });
  }
  return runReconcilePasses(ctx, verify, buildResult, writeResult, cleanup, cause, unconfirmedHint);
}

// Pure builder kept separate from try/catch so tests can validate submitted paths strictly.
export function playlistMutationPaths(playlistId, { includeProfile = true } = {}) {
  const paths = [`playlist/${playlistId}`, "library/playlists", "home"];
  if (includeProfile) paths.push("profile");
  return paths;
}

export function safeInvalidateHost(paths) {
  try {
    if (host.cache && typeof host.cache.invalidate === "function") host.cache.invalidate(paths);
  } catch (_) { /* advisory only; local generations/counts already cleared */ }
}

export function invalidateAfterPlaylistMutation(accountKey, playlistId, { includeProfile = true, dropCount = true } = {}) {
  bumpPlaylistGeneration(accountKey, playlistId);
  if (dropCount) invalidatePlaylistCount(playlistId);
  safeInvalidateHost(playlistMutationPaths(playlistId, { includeProfile }));
}
