// 仅请求网易云自己的接口。Cookie 不会交给音频 CDN，也不会打印到日志。
import { t } from "../i18n.js";
import { cachedCookies, clearLegacyEncryptionRecords, commitVerifiedSession, cookiesIfReady, getCookies, persistCookies, resetCredentialStorage, rotateSessionEpoch, sameCookies } from "./credentials.js";

const ORIGIN = "https://interfacepc.music.163.com";
const KEY = "e82ckenh8dichen8";
const SEPARATOR = "-36cd479b6b5-";

export function fail(code, message, retryable = false) {
  throw Object.assign(new Error(t(message)), { code, retryable });
}

// Server-provided business errors are untrusted display text. Remove cookie
// values actually sent with this request as well as common credential-shaped
// fields before the message can reach the host UI, logs or an error object.
export function redactSensitiveText(message, jar = {}) {
  let safe = String(message ?? "");
  for (const value of Object.values(jar || {})) {
    if (typeof value !== "string" || value.length < 4) continue;
    safe = safe.split(value).join("[redacted]");
    const encoded = encodeURIComponent(value);
    if (encoded !== value) safe = safe.split(encoded).join("[redacted]");
  }
  safe = safe.replace(/\b(MUSIC_U|MUSIC_A|MUSIC_D|__csrf|NMTID|Cookie|Set-Cookie)\b\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]");
  safe = safe.replace(/\bAuthorization\b\s*[:=]\s*(?:Bearer\s+)?[^\s,;]+/gi, "Authorization=[redacted]");
  return safe;
}

// Merge only fields that the verification response actually changed relative
// to the cookies it was sent with. Concurrent updates to other fields survive;
// if the same field was already changed by a newer request, keep the newer
// value instead of letting the late verification overwrite it.
function mergeVerificationCookies(current, requested, response) {
  const merged = { ...cookieMapForMerge(current) };
  for (const [name, value] of Object.entries(cookieMapForMerge(response))) {
    if (value === cookieMapForMerge(requested)[name]) continue;
    const hasCurrent = Object.prototype.hasOwnProperty.call(merged, name);
    if (hasCurrent && merged[name] !== requested[name] && merged[name] !== value) continue;
    merged[name] = value;
  }
  return merged;
}
function cookieMapForMerge(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result = {};
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") result[name] = String(entry);
  }
  return result;
}

export function id(value) {
  const s = String(value ?? "");
  if (!/^\d+$/.test(s)) fail("unavailable", "无效的网易云资源编号");
  return s;
}

function pairs(text) {
  const jar = {};
  for (const part of String(text || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) jar[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return jar;
}

// Synchronous views are kept for compatibility with older internal imports and
// for configuration code (account IDs are not secrets). New code awaits the
// asynchronous credential APIs so an encrypted session is unlocked first.
export function session() { return cachedCookies(); }
export async function hasSession() {
  const ready = cookiesIfReady();
  return Boolean((ready ?? await getCookies()).MUSIC_U);
}

export function resetSession() {
  resetCredentialStorage();
  for (const key of ["account", "likedIds", "likedAt", "likedListId", "likedCover", "likedSessionKey"]) host.storage.remove(key);
}

export async function requireAccount() {
  const cookies = cookiesIfReady() ?? await getCookies();
  const account = host.storage.get("account");
  if (!cookies.MUSIC_U || !account) fail("signIn", "请先登录网易云音乐");
  return account;
}

function makeDeviceId() {
  let deviceId = host.storage.get("deviceId");
  if (!deviceId) {
    deviceId = host.crypto.md5(`${Date.now()}:${Math.random()}`);
    host.storage.set("deviceId", deviceId);
  }
  return deviceId;
}

function transportError(error) {
  const timedOut = Boolean(error) && (error.name === "TimeoutError" || error.name === "AbortError" || error.timedOut === true);
  return Object.assign(new Error(t("无法连接网易云音乐，请检查网络或稍后重试")), {
    code: "failed", retryable: true, timedOut, outcomeUnknown: true,
  });
}

// Scoped opt-in write diagnostics: allowlisted fields only. Never logs IDs, names, URLs,
// cookies, headers, request bodies or account data. Preserves existing error messages.
const DIAG_OPS = new Set(["renamePlaylist", "deletePlaylist", "createPlaylist", "addToPlaylist", "removeFromPlaylist"]);
const DIAG_PHASES = new Set(["preflight", "write", "verify"]);
function writeDiag(options, fields) {
  const d = options?.diag;
  if (!d || typeof d !== "object" || !DIAG_OPS.has(d.op) || !DIAG_PHASES.has(d.phase)) return;
  const record = {
    op: d.op,
    phase: d.phase,
    httpStatus: Number.isFinite(fields.httpStatus) ? Math.trunc(fields.httpStatus) : 0,
    bizCode: fields.bizCode === null || fields.bizCode === undefined ? null : (Number.isFinite(Number(fields.bizCode)) ? Number(fields.bizCode) : null),
    elapsedMs: Number.isFinite(fields.elapsedMs) && fields.elapsedMs >= 0 ? Math.round(fields.elapsedMs) : 0,
  };
  console.info(`[ypm-write-diag] ${JSON.stringify(record)}`);
}

export async function api(path, data = {}, options = {}) {
  if (!/^\/api\/[A-Za-z0-9/_-]+$/.test(path)) fail("failed", "无效的接口路径");
  const diagStart = Date.now();
  const epoch = Number(host.storage.get("sessionEpoch") || 0);
  const requestAccountId = String(host.storage.get("account")?.id || "");
  const jar = options.cookies !== undefined ? { ...options.cookies } : (cookiesIfReady() ?? await getCookies());
  // Bind cookie writes to the session identity this request actually used, not
  // merely to the logout epoch. A host-initiated account switch can replace
  // storage without calling our signOut first.
  const requestSession = `${String(jar.MUSIC_U ?? "")}\u0000${String(jar.__csrf ?? "")}`;
  const deviceId = makeDeviceId();
  const header = {
    os: "pc", appver: "3.1.11", deviceId, versioncode: "140",
    osver: "Microsoft-Windows-10-Professional-build-19045-64bit",
    channel: "netease", resolution: "1920x1080", __csrf: jar.__csrf || "",
    requestId: `${Date.now()}_${Math.floor(Math.random() * 10000)}`,
    ...jar,
  };
  const text = JSON.stringify({ ...data, header });
  const digest = host.crypto.md5(`nobody${path}use${text}md5forencrypt`);
  const params = host.crypto.aesEcbEncrypt(KEY, `${path}${SEPARATOR}${text}${SEPARATOR}${digest}`);
  let response;
  try {
    response = await fetch(ORIGIN + path.replace(/^\/api\//, "/eapi/"), {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Referer": "https://music.163.com/",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
        "Cookie": Object.entries(header).map(([k, v]) => `${k}=${v}`).join("; "),
      },
      body: new URLSearchParams({ params }).toString(),
      signal: AbortSignal.timeout(options.timeoutMs ?? 20000),
    });
  } catch (error) {
    writeDiag(options, { httpStatus: 0, bizCode: null, elapsedMs: Date.now() - diagStart });
    throw transportError(error);
  }
  if (!response.ok) {
    writeDiag(options, { httpStatus: response.status, bizCode: null, elapsedMs: Date.now() - diagStart });
    if (options.allowMissing && [404, 410].includes(response.status)) return null;
    if (response.status === 401) fail("signIn", "网易云登录已失效，请重新登录");
    fail("failed", t("网易云服务暂时不可用（HTTP {status}），请稍后重试", { status: response.status }), response.status === 429 || response.status >= 500);
  }
  let result;
  try { result = await response.json(); }
  catch (_) {
    throw Object.assign(new Error(t("网易云返回了无法识别的响应，请稍后重试")), {
      code: "failed", retryable: true, outcomeUnknown: true,
    });
  }
  const code = Number(result.code ?? 200);
  // 扫码的等待、已扫码、过期状态不是通用接口错误。
  if (!options.raw && code !== 200) {
    writeDiag(options, { httpStatus: response.status, bizCode: code, elapsedMs: Date.now() - diagStart });
    if (options.allowMissing && [404, 410].includes(code)) return null;
    if ([301, 302, 401].includes(code)) fail("signIn", "网易云登录已失效，请重新登录");
    if (code === -462 || code === 405) fail("failed", "网易云要求安全验证，请先在网易云官方客户端完成验证，再稍后扫码重试");
    fail("failed", t("网易云请求失败（{code}）：{message}", { code, message: redactSensitiveText(result.message || result.msg || t("请稍后重试"), jar).slice(0, 180) }));
  }
  const setCookies = response.headers.getSetCookie();
  const cookies = { ...jar };
  for (const line of setCookies) Object.assign(cookies, pairs(line.split(";", 1)[0]));
  const stillSameSession = () => Number(host.storage.get("sessionEpoch") || 0) === epoch
    && String(host.storage.get("account")?.id || "") === requestAccountId;
  // 退出登录或切换账号后，旧的在途请求不能把已清除/新账号的会话写回来。
  // Also merge onto the current jar only if its login identity has not changed
  // since dispatch, so an older response cannot replace a refreshed token.
  if (options.persist !== false && stillSameSession() && setCookies.length) {
    const base = cookiesIfReady() ?? await getCookies();
    const baseSession = `${String(base.MUSIC_U ?? "")}\u0000${String(base.__csrf ?? "")}`;
    if (stillSameSession() && baseSession === requestSession) {
      const merged = { ...base };
      let changed = false;
      for (const line of setCookies) {
        for (const [name, value] of Object.entries(pairs(line.split(";", 1)[0]))) {
          if (!Object.prototype.hasOwnProperty.call(merged, name) || merged[name] !== value) {
            merged[name] = value;
            changed = true;
          }
        }
      }
      // Most successful eapi responses do not change any cookie; only commit
      // an actual change to plaintext storage.
      if (changed) await persistCookies(merged, epoch);
    }
  }
  return options.withCookies ? { result, cookies } : result;
}

// 播放上报走 osx 身份的 clientlog eapi：只有这台「Mac 客户端」的请求会被计进播放记录和听歌排行。
// 上报失败不抛错，播放不该因为上报挂掉。
const CLIENT_LOG_ORIGIN = "https://clientlog.music.163.com";
const CLIENT_LOG_PATH = "/api/feedback/weblog";

// Sends one already-persisted clientlog batch and classifies the outcome for
// the reporting outbox. Only a locally proven offline condition may be retried;
// any transport failure after dispatch is reported as "unknown".
export async function deliverReport(logs, options = {}) {
  const bound = options.epoch !== undefined;
  const boundStillCurrent = () => !bound || (
    Number(host.storage.get("sessionEpoch") || 0) === Number(options.epoch)
    && String(host.storage.get("account")?.id || "") === String(options.accountId || "")
  );
  let jar;
  if (options.cookies !== undefined) jar = { ...options.cookies };
  else {
    try { jar = cookiesIfReady() ?? await getCookies(); } catch (_) { return { status: "notSent", reason: "credentials-locked" }; }
  }
  if (!jar.MUSIC_U || !Array.isArray(logs) || !logs.length) return { status: "notSent", reason: "no-session" };
  if (!boundStillCurrent()) return { status: "notSent", reason: "session-changed" };
  const deviceId = makeDeviceId();
  const header = {
    osver: "15.5",
    deviceId,
    os: "osx",
    appver: "3.1.10.5100",
    versioncode: "140",
    mobilename: "",
    buildver: String(Math.floor(Date.now() / 1000)),
    resolution: "1920x1080",
    __csrf: jar.__csrf || "",
    channel: "netease",
    requestId: `${Date.now()}_${Math.floor(Math.random() * 10000)}`,
    ...jar,
  };
  const text = JSON.stringify({ logs: JSON.stringify(logs), e_r: false, header });
  const digest = host.crypto.md5(`nobody${CLIENT_LOG_PATH}use${text}md5forencrypt`);
  const params = host.crypto.aesEcbEncrypt(KEY, `${CLIENT_LOG_PATH}${SEPARATOR}${text}${SEPARATOR}${digest}`);
  try {
    // Final guard immediately before dispatch. With an explicit cookie snapshot
    // there is no await between it and fetch(), so a switch cannot interleave.
    if (!boundStillCurrent()) return { status: "notSent", reason: "session-changed" };
    const response = await fetch(CLIENT_LOG_ORIGIN + CLIENT_LOG_PATH.replace(/^\/api\//, "/eapi/"), {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Cookie": Object.entries(header).map(([k, v]) => `${k}=${v}`).join("; "),
      },
      body: new URLSearchParams({ params }).toString(),
      signal: AbortSignal.timeout(15000),
    });
    return response.ok ? { status: "completed" } : { status: "unknown", reason: `http-${response.status}` };
  } catch (error) {
    const timedOut = Boolean(error) && (error.name === "TimeoutError" || error.name === "AbortError" || error.timedOut === true);
    return { status: "unknown", reason: timedOut ? "timeout" : "network" };
  }
}

// Backwards-compatible boolean wrapper used by older callers. New scrobble
// code uses deliverReport so it can distinguish proved-unsent from unknown.
export async function report(logs) {
  try { return (await deliverReport(logs)).status === "completed"; } catch (_) { return false; }
}

export async function verify(cookies = null, checkCurrent = () => {}, options = {}) {
  const epoch = Number(host.storage.get("sessionEpoch") || 0);
  const initialAccount = host.storage.get("account");
  const inputCookies = cookies ?? cookiesIfReady() ?? await getCookies();
  const { result, cookies: updated } = await api("/api/w/nuser/account/get", {}, {
    cookies: inputCookies, persist: false, withCookies: true,
  });
  const p = result.profile;
  if (Number(host.storage.get("sessionEpoch") || 0) !== epoch) fail("signIn", "登录状态已变化，请重新扫码");
  checkCurrent();
  if (!p?.userId || !updated.MUSIC_U) fail("signIn", "无法确认网易云账号，请重新登录");
  const account = { id: String(p.userId), name: p.nickname || t("网易云用户"), imageUrl: p.avatarUrl || "" };
  const old = host.storage.get("account");
  const changedAccount = Boolean(
    (initialAccount?.id && String(initialAccount.id) !== account.id)
    || (old?.id && String(old.id) !== account.id),
  );
  // A scanned QR login always starts a fresh session epoch, including same-
  // account renewal. That invalidates older verifications and account-private
  // responses before the new cookie/account transaction commits. Ordinary
  // periodic account() verification reuses its epoch unless identity changed.
  const renewSession = options.renewSession === true || changedAccount;
  const commitEpoch = renewSession ? rotateSessionEpoch() : epoch;
  // Ordinary account validation shares its epoch with other requests. Apply
  // only the verification response's own cookie delta onto the latest stored
  // jar, so concurrent search/token updates are not rolled back. A scanned QR
  // login (renewSession) intentionally replaces the whole session jar.
  let committedCookies = updated;
  if (!renewSession) {
    const requested = cookieMapForMerge(inputCookies);
    const current = cachedCookies();
    committedCookies = mergeVerificationCookies(current, requested, updated);
    if (sameCookies(committedCookies, requested)) committedCookies = updated; // no concurrent difference; response jar is authoritative
  }
  // Cookies and account identity form one session transaction. The helper
  // restores both (and the previous epoch) on a thrown or silently ignored
  // write/readback mismatch. Only after both records succeed may cleanup start.
  if (!(await commitVerifiedSession(committedCookies, account, commitEpoch, epoch))) fail("signIn", "登录状态已变化，请重新扫码");
  // Both records are now durable. Supersede old ciphertext and account caches.
  clearLegacyEncryptionRecords();
  if (renewSession) {
    for (const key of ["likedIds", "likedAt", "likedListId", "likedCover", "likedSessionKey"]) host.storage.remove(key);
  }
  return account;
}
