import { requireAccount, resetSession, verify, api, fail } from "../core/http.js";
import { cachedCookies, getCookies, hasLegacyEncryptedCredentials, hasUsableCookie, persistCookies, resetCredentialStorage, sameCookies } from "../core/credentials.js";
import { t } from "../i18n.js";
import { sleep } from "../core/runtime.js";
import { resetLikedCaches } from "./playlists.js";
import { flushReporting } from "./reporting.js";

let loginSequence = 0;
export async function account() {
  const requestEpoch = Number(host.storage.get("sessionEpoch") || 0);
  const requestAccountRaw = host.storage.get("account");
  const requestAccountId = String(requestAccountRaw?.id || "");
  const requestCookies = cachedCookies();
  if (!hasUsableCookie(requestCookies)) return null;
  try {
    const result = await verify();
    // Retry only outbox records already known to be queued; this is background
    // work and must not delay or change the result of account verification.
    flushReporting().catch(() => {});
    return result;
  }
  catch (e) {
    // 网络错误保留会话，只有确实过期时才清掉。
    if (e.code !== "signIn") throw e;
    // A late verification from an old epoch/account must never log out the
    // newer QR session. Only the request's own still-current session expires.
    const sameSession = Number(host.storage.get("sessionEpoch") || 0) === requestEpoch
      && String(host.storage.get("account")?.id || "") === requestAccountId
      && JSON.stringify(host.storage.get("account") ?? null) === JSON.stringify(requestAccountRaw ?? null)
      && sameCookies(cachedCookies(), requestCookies);
    if (sameSession) resetSession();
    return null;
  }
}

export async function signIn() {
  // 生成新二维码时保留原会话；用户取消或网络失败不会登出已有账号。
  let original = null;
  try { original = await getCookies(); } catch (_) { original = null; }
  const hadCiphertextBefore = hasLegacyEncryptedCredentials();
  const originalAccount = host.storage.get("account");
  const epoch = host.storage.get("sessionEpoch") || 0;
  const sequence = ++loginSequence;
  const deadline = Date.now() + 8 * 60 * 1000;
  let succeeded = false;
  function current() {
    if (sequence !== loginSequence || (host.storage.get("sessionEpoch") || 0) !== epoch) {
      fail("signIn", "扫码登录已取消，请重新点击登录");
    }
    if (Date.now() >= deadline) fail("signIn", "扫码登录超时，请重新点击登录");
  }
  // 取新码或检查状态的短暂网络失败不能直接结束整个登录流程。
  async function request(path, data, options, qr = "") {
    for (let retry = 0; ; retry++) {
      current();
      try {
        const result = await api(path, data, options);
        current();
        return result;
      } catch (e) {
        current();
        if (!e.retryable || retry >= 2) throw e;
        host.signInPrompt({ qr, text: t("网络暂时不稳定，正在重试…") });
        await sleep(1500 * (retry + 1));
      }
    }
  }
  try {
    // 不限制只能刷新三次；在宿主十分钟时限前主动结束。
    while (Date.now() < deadline) {
      current();
      host.signInPrompt({ text: t("正在获取新的登录二维码…") });
      const keyResult = await request("/api/login/qrcode/unikey", { type: 3 }, { cookies: {}, persist: false });
      const key = keyResult.unikey;
      if (!key) fail("failed", "网易云未返回登录二维码，请稍后重试");
      const qr = `https://music.163.com/login?codekey=${encodeURIComponent(key)}`;
      const created = Date.now();
      host.signInPrompt({ qr, text: t("请用网易云音乐 App 扫码，并在手机上确认登录") });
      // 即使服务端一直返回等待状态，也提前轮换，避免展示已失效的旧码。
      // 次数限制还可应对系统时间被用户向后调整的情况。
      for (let poll = 0; poll < 60 && Date.now() - created < 120000; poll++) {
        await sleep(1800);
        current();
        if (Date.now() - created >= 120000) break;
        const { result, cookies } = await request("/api/login/qrcode/client/login", { key, type: 3 }, {
          cookies: {}, raw: true, persist: false, withCookies: true,
        }, qr);
        switch (Number(result.code)) {
          case 800:
            host.signInPrompt({ text: t("二维码已过期，正在刷新…") });
            poll = 60;
            break;
          case 801:
            host.signInPrompt({ qr, text: t("请用网易云音乐 App 扫码，并在手机上确认登录") });
            break;
          case 802:
            host.signInPrompt({ qr, text: t("已扫码，请在手机上确认登录") });
            break;
          case 803: {
            const result = await verify(cookies, current, { renewSession: true });
            // Every successful QR verification starts a fresh epoch. Do not
            // re-run the old-epoch cancellation check here: only the login
            // sequence matters after verify already rechecked before committing.
            if (sequence !== loginSequence) fail("signIn", "扫码登录已取消，请重新点击登录");
            succeeded = true;
            resetLikedCaches();
            flushReporting().catch(() => {});
            return result;
          }
          default:
            fail("failed", "网易云暂时无法完成扫码登录，请先在官方客户端完成安全验证后重试");
        }
      }
    }
    fail("signIn", "扫码登录超时，请重新点击登录");
  } finally {
    // 重新点登录后，旧调用的结果不能清掉新调用的二维码或覆盖其会话。
    if (sequence === loginSequence) host.signInPrompt();
    if (!succeeded && sequence === loginSequence && (host.storage.get("sessionEpoch") || 0) === epoch) {
      // A failed/cancelled login restores the previous plaintext jar. Unreadable
      // old encrypted records are never removed by this rollback path.
      // Never roll back over a newer cookie/account written by another request
      // in the same epoch while this QR flow was waiting for the network.
      const credentialsUnchanged = sameCookies(cachedCookies(), original ?? {});
      const accountUnchanged = JSON.stringify(host.storage.get("account") ?? null) === JSON.stringify(originalAccount ?? null);
      if (credentialsUnchanged && accountUnchanged) {
        if (hasUsableCookie(original)) await persistCookies(original, epoch);
        else if (!hadCiphertextBefore) resetCredentialStorage();
        if (originalAccount == null) host.storage.remove("account");
        else host.storage.set("account", originalAccount);
      }
    }
  }
}
export function signOut() {
  // 仅退出本插件，避免使用户官方客户端的登录失效。
  loginSequence++;
  resetLikedCaches();
  resetSession();
}
