import { t } from "../i18n.js";

// Plain local session storage, compatible with upstream YPM. This module keeps
// session epochs and Cookie writes in one place; it never logs credentials or
// calls external programs. Cookie data is sensitive local plugin state and must
// not be shared or committed.
export const LEGACY_KEY = "cookies";
const OBSOLETE_KEYS = ["credentials.v1", "credentials.v1.next", "credentialState.v1"];
const memory = { epoch: null, cookies: {}, mode: "none", warnedEpoch: null };

function currentEpoch() { return Number(host.storage.get("sessionEpoch") || 0); }
function plainObject(value) { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function cookieMap(value) {
  if (!plainObject(value)) return {};
  const result = {};
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") result[name] = String(entry);
  }
  return result;
}
export function sameCookies(left, right) {
  const a = cookieMap(left), b = cookieMap(right);
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}
export function hasUsableCookie(jar) {
  return plainObject(jar) && typeof jar.MUSIC_U === "string" && jar.MUSIC_U.length > 0;
}
function legacyCiphertext() {
  return host.storage.get("credentials.v1") != null || host.storage.get("credentials.v1.next") != null;
}
export function hasLegacyEncryptedCredentials() { return legacyCiphertext(); }
function removeObsoleteEncryptionKeys() {
  for (const key of OBSOLETE_KEYS) host.storage.remove(key);
}
function warnLegacyEncrypted() {
  const epoch = currentEpoch();
  if (memory.warnedEpoch === epoch) return;
  memory.warnedEpoch = epoch;
  try {
    if (host.ui && typeof host.ui.toast === "function") {
      host.ui.toast(t("检测到旧版加密登录凭据。当前版本不再解密；原密文已保留。请先用 1.4.3 关闭加密，或重新扫码登录。"));
    }
  } catch (_) { /* A notification failure must not change stored credentials. */ }
}

// Refresh from the single plaintext source. Old encrypted records are never
// deleted here: they are unreadable to 1.4.5+ but may be the user's only copy
// for rollback/recovery.
function refresh() {
  const epoch = currentEpoch();
  const raw = host.storage.get(LEGACY_KEY);
  const cookies = cookieMap(raw);
  const unreadable = !hasUsableCookie(cookies) && legacyCiphertext();
  memory.epoch = epoch;
  memory.cookies = cookies;
  memory.mode = unreadable ? "encrypted-legacy" : (Object.keys(cookies).length ? "plain" : "none");
  if (unreadable) warnLegacyEncrypted();
  return memory;
}

export async function ensureCredentials() { return { ...refresh(), cookies: { ...memory.cookies } }; }
export async function getCookies() { return { ...refresh().cookies }; }
export function cookiesIfReady() { return { ...refresh().cookies }; }
export function cachedCookies() { return { ...refresh().cookies }; }
export function credentialMode() { const current = refresh(); return { mode: current.mode, fallback: false }; }
// Only a verified account response may supersede legacy ciphertext. Ordinary
// API responses can also set guest cookies (for example NMTID) while there is
// no usable MUSIC_U session; those must never make old credentials eligible for
// cleanup. Call this only after a valid session has been stored and read back.
export function clearLegacyEncryptionRecords() { removeObsoleteEncryptionKeys(); }

function sameAccount(actual, expected) {
  return plainObject(actual) && plainObject(expected)
    && String(actual.id ?? "") === String(expected.id ?? "")
    && String(actual.name ?? "") === String(expected.name ?? "")
    && String(actual.imageUrl ?? "") === String(expected.imageUrl ?? "");
}

function storageFailure() {
  const error = new Error(t("无法保存登录凭据，请稍后重试"));
  error.code = "failed";
  error.retryable = true;
  return error;
}

// Commit the two records that together define an authenticated session:
// cookies and the public account identity. Both are written and read back before
// callers may remove old ciphertext or caches. On throw OR a silent storage
// no-op/mismatch, restore both old records and the previous session epoch.
export function commitVerifiedSession(jar, account, expectedEpoch, previousEpoch = currentEpoch()) {
  if (currentEpoch() !== expectedEpoch) return Promise.resolve(false);
  const incoming = cookieMap(jar);
  const previous = {
    cookies: host.storage.get(LEGACY_KEY),
    hasCookies: host.storage.get(LEGACY_KEY) !== undefined,
    account: host.storage.get("account"),
    hasAccount: host.storage.get("account") !== undefined,
    epoch: previousEpoch,
  };
  const restore = (key, present, value) => {
    try {
      if (present) host.storage.set(key, value);
      else if (host.storage.get(key) !== undefined) host.storage.remove(key);
    } catch (_) { /* keep best-effort rollback; untouched old encrypted records remain */ }
  };
  try {
    host.storage.set(LEGACY_KEY, incoming);
    if (!sameCookies(host.storage.get(LEGACY_KEY), incoming)) throw new Error("cookie readback failed");
    host.storage.set("account", account);
    if (!sameAccount(host.storage.get("account"), account)) throw new Error("account readback failed");
  } catch (_) {
    restore(LEGACY_KEY, previous.hasCookies, previous.cookies);
    restore("account", previous.hasAccount, previous.account);
    try { host.storage.set("sessionEpoch", previous.epoch); } catch (_) { /* epoch rollback is best effort */ }
    refresh();
    return Promise.reject(storageFailure());
  }
  memory.epoch = expectedEpoch;
  memory.cookies = incoming;
  memory.mode = Object.keys(incoming).length ? "plain" : "none";
  return Promise.resolve(true);
}

// Cookie updates are synchronous storage commits. Callers merge their response
// changes onto the latest stored jar, so concurrent responses cannot erase one
// another, and a stale epoch cannot write an old account's cookie back.
export function persistCookies(jar, expectedEpoch) {
  const epoch = expectedEpoch ?? currentEpoch();
  if (currentEpoch() !== epoch) return Promise.resolve(false);
  const incoming = cookieMap(jar);
  const previousRaw = host.storage.get(LEGACY_KEY);
  const hadPrevious = previousRaw !== undefined;
  try {
    host.storage.set(LEGACY_KEY, incoming);
    if (!sameCookies(host.storage.get(LEGACY_KEY), incoming)) throw new Error("storage write failed");
  } catch (_) {
    // A failed replacement must leave the previous plaintext session as it was.
    // Legacy encrypted records live under different keys and were never removed.
    try {
      if (hadPrevious) host.storage.set(LEGACY_KEY, previousRaw);
      else if (host.storage.get(LEGACY_KEY) !== undefined) host.storage.remove(LEGACY_KEY);
    } catch (_) { /* best-effort rollback; old encrypted records remain untouched */ }
    const error = new Error(t("无法保存登录凭据，请稍后重试"));
    error.code = "failed";
    error.retryable = true;
    return Promise.reject(error);
  }
  memory.epoch = epoch;
  memory.cookies = incoming;
  memory.mode = Object.keys(incoming).length ? "plain" : "none";
  return Promise.resolve(true);
}

export function resetCredentialStorage() {
  const nextEpoch = currentEpoch() + 1;
  host.storage.set("sessionEpoch", nextEpoch);
  host.storage.remove(LEGACY_KEY);
  removeObsoleteEncryptionKeys();
  memory.epoch = nextEpoch;
  memory.cookies = {};
  memory.mode = "none";
  return nextEpoch;
}

// A verified sign-in for a different account starts a new epoch before the new
// jar is committed, making old in-flight writers stale. It deliberately does
// NOT delete either plaintext or encrypted old credentials: the caller clears
// them only after the new authenticated jar has been written and read back.
export function rotateSessionEpoch() {
  const nextEpoch = currentEpoch() + 1;
  host.storage.set("sessionEpoch", nextEpoch);
  memory.epoch = nextEpoch;
  return nextEpoch;
}

export const credentialInternals = { sameCookies };
