import { deliverReport } from "../core/http.js";
import { cookiesIfReady, getCookies } from "../core/credentials.js";

// 播放上报只记录最少字段，并先落盘再发送。states:
//   queued    明确尚未发送，可以按退避时间补报
//   sending   已落盘、即将/正在发送；重启时一律升级为 unknown
//   completed 收到 HTTP 2xx，确认完成
//   unknown   请求可能已到服务端（超时、断线、响应丢失、崩溃），永不自动重发
// 这样用少量漏计换取不重复计入听歌排行和历史记录。
export const REPORT_KEY = "reporting.outbox.v1";
export const REPORT_CAPACITY = 200;
export const REPORT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const REPORT_COMPLETED_TTL_MS = 60 * 60 * 1000;
export const REPORT_UNKNOWN_TTL_MS = 24 * 60 * 60 * 1000;
export const REPORT_BACKOFF_BASE_MS = 5000;
export const REPORT_BACKOFF_MAX_MS = 10 * 60 * 1000;

const LONG_TRACK_MS = 4 * 60 * 1000;
const MIN_LISTEN_MS = 30 * 1000;
let chain = Promise.resolve();
let sequence = 0;
const activeStarts = new Map();
const lastPlayTokens = new Map();

function serialize(task) {
  const next = chain.then(task, task);
  chain = next.catch(() => {});
  return next;
}

const reportable = (track) => {
  const songId = String(track?.id ?? "");
  if (!/^\d+$/.test(songId)) return "";
  if (track.source && track.source !== "netease") return "";
  return songId;
};

// 沿用当前起播与实际收听时长规则。网易云按 time 累加时长，所以必须在
// playEnded 时上报实际听到的秒数；不能取 scrobble 阈值那一刻的值。
const worthReporting = (durationMs, playedMs) => {
  if (!(durationMs > 0)) return playedMs >= MIN_LISTEN_MS;
  if (durationMs < MIN_LISTEN_MS) return false;
  return playedMs >= Math.min(durationMs / 2, LONG_TRACK_MS);
};

function backoff(attempts) {
  return Math.min(REPORT_BACKOFF_MAX_MS, REPORT_BACKOFF_BASE_MS * (2 ** Math.max(0, attempts - 1)));
}

function emptyOutbox() { return { version: 1, accounts: {} }; }

function readOutbox() {
  const raw = host.storage.get(REPORT_KEY);
  if (!raw || raw.version !== 1 || !raw.accounts || typeof raw.accounts !== "object") return emptyOutbox();
  try {
    const copy = JSON.parse(JSON.stringify(raw));
    if (!copy.accounts || typeof copy.accounts !== "object") return emptyOutbox();
    for (const id of Object.keys(copy.accounts)) if (!Array.isArray(copy.accounts[id])) delete copy.accounts[id];
    return copy;
  } catch (_) { return emptyOutbox(); }
}

function prune(events, now) {
  let kept = events.filter((event) => {
    const age = now - (Number(event.createdAt) || 0);
    if (event.state === "completed") return age <= REPORT_COMPLETED_TTL_MS;
    if (event.state === "unknown") return age <= REPORT_UNKNOWN_TTL_MS;
    return age <= REPORT_TTL_MS;
  });
  // If a long offline period filled the bounded queue, drop terminal records
  // first and only then the oldest queued records. We never grow storage without
  // bound just to preserve a stale scrobble.
  let excess = kept.length - REPORT_CAPACITY;
  for (const state of ["completed", "unknown", "queued"]) {
    if (excess <= 0) break;
    kept = kept.filter((event) => {
      if (excess > 0 && event.state === state) { excess--; return false; }
      return true;
    });
  }
  if (kept.length > REPORT_CAPACITY) kept = kept.slice(kept.length - REPORT_CAPACITY);
  return kept;
}

function save(outbox, accountId, now) {
  outbox.accounts[accountId] = prune(outbox.accounts[accountId] || [], now);
  host.storage.set(REPORT_KEY, outbox);
}

function recoverSending(outbox, now) {
  let changed = false;
  for (const events of Object.values(outbox.accounts)) {
    for (const event of events) {
      if (event.state === "sending") {
        // We persisted "sending" before calling fetch. A new runtime cannot
        // know whether the request reached NetEase, so accepting a tiny loss is
        // safer than double-counting a listen.
        event.state = "unknown";
        event.reason = "interrupted";
        event.updatedAt = now;
        changed = true;
      }
    }
  }
  return changed;
}

function isOffline() {
  if (host.network && typeof host.network.isOnline === "function") {
    try { if (host.network.isOnline() === false) return true; } catch (_) { /* unknown, assume online */ }
  }
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

async function reportingContext() {
  const epoch = Number(host.storage.get("sessionEpoch") || 0);
  const account = host.storage.get("account");
  if (!account?.id) return null;
  const accountId = String(account.id);
  let cookies;
  try { cookies = cookiesIfReady() ?? await getCookies(); }
  catch (_) {
    // Locked ciphertext or unavailable storage: keep the outbox untouched.
    return null;
  }
  // Snapshot cookie jar, account and session epoch coherently. If unlock was
  // asynchronous and the session changed meanwhile, this callback is stale.
  if (!cookies.MUSIC_U || !sameContext({ accountId, epoch })) return null;
  return { accountId, epoch, cookies: { ...cookies } };
}

function sameContext(context) {
  if (!context) return false;
  const account = host.storage.get("account");
  return Boolean(account?.id) && String(account.id) === context.accountId
    && Number(host.storage.get("sessionEpoch") || 0) === context.epoch;
}

function reportEntry(event) {
  const songId = Number(event.songId);
  if (event.type === "play") {
    return {
      action: "play",
      json: {
        download: 0, end: "playend", id: songId, sourceId: "", time: Number(event.seconds),
        type: "song", wifi: 0, source: "list", mainsite: "1", mainsiteWeb: "1", content: "id=",
      },
    };
  }
  return { action: "startplay", json: { id: songId, type: "song", mainsite: "1", mainsiteWeb: "1", content: "id=" } };
}

async function flush(outbox, context, now) {
  if (recoverSending(outbox, now)) host.storage.set(REPORT_KEY, outbox);
  const initialIds = (outbox.accounts[context.accountId] || []).map((event) => event.id);
  for (const id of initialIds) {
    if (!sameContext(context)) break;
    let latest = readOutbox();
    let event = (latest.accounts[context.accountId] || []).find((entry) => entry.id === id);
    const current = Date.now();
    if (!event) continue;
    // Events are bound at creation to one account and one session epoch. An
    // event from another account or an older login is never eligible for send;
    // keep it as a terminal unknown record (no automatic retry).
    const boundToContext = event.accountId === context.accountId
      && Number(event.sessionEpoch) === context.epoch;
    if (!boundToContext) {
      if (event.state === "queued" || event.state === "sending") {
        event.state = "unknown";
        event.reason = "session-changed";
        event.updatedAt = current;
        delete event.nextAttemptAt;
        save(latest, context.accountId, current);
      }
      continue;
    }
    if (event.state !== "queued" || Number(event.nextAttemptAt || 0) > current) continue;
    if (isOffline()) {
      // Offline was proven locally, so no bytes were dispatched. Back off every
      // currently due queued event in this account and let a later call retry.
      let due = (latest.accounts[context.accountId] || []).filter((entry) => entry.state === "queued" && Number(entry.nextAttemptAt || 0) <= current);
      for (const item of due) {
        item.attempts = (Number(item.attempts) || 0) + 1;
        item.nextAttemptAt = current + backoff(item.attempts);
        item.updatedAt = current;
      }
      save(latest, context.accountId, current);
      break;
    }
    // Write-ahead: the request may leave the device only after this sync write
    // has persisted the sending state.
    event.state = "sending";
    event.attempts = (Number(event.attempts) || 0) + 1;
    event.attemptedAt = current;
    event.updatedAt = current;
    host.storage.set(REPORT_KEY, latest);
    // Deliver with the exact cookie snapshot and session version captured
    // above. deliverReport rechecks this binding synchronously before fetch;
    // it never looks up a newer account's cookie for an older event.
    const outcome = await deliverReport([reportEntry(event)], {
      cookies: context.cookies, accountId: context.accountId, epoch: context.epoch,
    });
    latest = readOutbox();
    event = (latest.accounts[context.accountId] || []).find((entry) => entry.id === id);
    if (!event) continue; // pruned while in flight; nothing useful to update
    const finished = Date.now();
    if (outcome.status === "completed") {
      event.state = "completed";
      event.completedAt = finished;
      delete event.nextAttemptAt;
    } else if (outcome.status === "unknown" || outcome.reason === "session-changed") {
      event.state = "unknown";
      event.reason = outcome.reason || "unknown";
      event.updatedAt = finished;
      delete event.nextAttemptAt;
    } else {
      // deliverReport only returns notSent when no session/key is available
      // before dispatch. It is still safe to retry later, with backoff.
      event.state = "queued";
      event.reason = outcome.reason || "not-sent";
      event.nextAttemptAt = finished + backoff(Number(event.attempts) || 1);
      event.updatedAt = finished;
    }
    save(latest, context.accountId, finished);
    if (outcome.status === "unknown") break;
  }
}

async function enqueueAndFlush(context, build) {
  return serialize(async () => {
    // A callback that became stale while waiting behind another serialized
    // operation must not enqueue into the new account's queue.
    if (!sameContext(context)) return;
    const now = Date.now();
    const outbox = readOutbox();
    recoverSending(outbox, now);
    const events = outbox.accounts[context.accountId] || (outbox.accounts[context.accountId] = []);
    build(events, context, now);
    save(outbox, context.accountId, now);
    await flush(outbox, context, now);
  });
}

// Host retries after startup must see the previous account's queue isolated.
// This is called from account()/sign-in and is safe when the queue is empty.
export async function flushReporting() {
  return serialize(async () => {
    const now = Date.now();
    const outbox = readOutbox();
    const changed = recoverSending(outbox, now);
    const context = await reportingContext();
    if (!context) {
      if (changed) host.storage.set(REPORT_KEY, outbox);
      return;
    }
    if (changed) host.storage.set(REPORT_KEY, outbox);
    await flush(outbox, context, now);
  });
}

export async function nowPlaying({ track, startedAt } = {}) {
  const songId = reportable(track);
  if (!songId) return;
  // Determine a stable key for one active play. Replayed nowPlaying callbacks
  // while the same play is active reuse the event; a new play after playEnded
  // (or after the host clears it) gets a fresh sequence key.
  let pendingKey;
  const context = await reportingContext();
  if (!context) return;
  const activeKey = `${context.epoch}:${context.accountId}:${songId}`;
  if (startedAt) pendingKey = `start:${context.accountId}:${context.epoch}:${songId}:${startedAt}`;
  else {
    pendingKey = activeStarts.get(activeKey);
    if (!pendingKey) {
      pendingKey = `start:${context.accountId}:${context.epoch}:${songId}:${Date.now()}:${++sequence}`;
      activeStarts.set(activeKey, pendingKey);
    }
  }
  await enqueueAndFlush(context, (events, ctx, now) => {
    if (events.some((event) => event.id === pendingKey)) return;
    events.push({
      id: pendingKey, type: "start", songId, state: "queued",
      accountId: ctx.accountId, sessionEpoch: ctx.epoch,
      createdAt: now, nextAttemptAt: now, attempts: 0, updatedAt: now,
    });
  });
}

export async function playEnded({ track, played, startedAt } = {}) {
  const songId = reportable(track);
  if (!songId) return;
  const duration = Number(track?.duration) || 0;
  const listened = Number(played) || 0;
  if (!worthReporting(duration, listened)) return;
  // 宿主给的是这一遍实际播过的媒体时间：拖回去重听会超过曲长，照实上报。
  const seconds = Math.max(1, Math.round(listened / 1000));
  const context = await reportingContext();
  if (!context) return;
  const activeKey = `${context.epoch}:${context.accountId}:${songId}`;
  let token;
  if (startedAt) {
    token = String(startedAt);
    activeStarts.delete(activeKey);
    // Remember the token so a duplicate callback that arrives without
    // startedAt cannot fall through to a different synthetic event ID.
    lastPlayTokens.set(activeKey, token);
  } else {
    const active = activeStarts.get(activeKey);
    if (active) {
      token = active;
      activeStarts.delete(activeKey);
      lastPlayTokens.set(activeKey, token);
    } else {
      // If nowPlaying supplied an active token, repeated playEnded callbacks
      // must keep that same token after the active entry is consumed. Falling
      // back directly to "legacy" would create a second counted play.
      token = lastPlayTokens.get(activeKey) || "legacy";
      lastPlayTokens.set(activeKey, token);
    }
  }
  const eventId = `play:${context.accountId}:${context.epoch}:${songId}:${token}`;
  await enqueueAndFlush(context, (events, ctx, now) => {
    if (events.some((event) => event.id === eventId)) return;
    events.push({
      id: eventId, type: "play", songId, seconds, state: "queued",
      accountId: ctx.accountId, sessionEpoch: ctx.epoch,
      createdAt: now, nextAttemptAt: now, attempts: 0, updatedAt: now,
    });
  });
}
