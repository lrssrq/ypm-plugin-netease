import { api, fail, id, requireAccount } from "../core/http.js";
import { t } from "../i18n.js";
import * as model from "../models.js";
import { PAGE, currentId, sessionKey } from "../core/runtime.js";
import { readRawUserPlaylists, mapLibraryCards } from "./playlists.js";
import { isPlaylistDeletedInSession } from "../core/playlistShared.js";

const PROFILE_BUDGET_MS = 25000;
const MAX_GROUP_CONCURRENCY = 3;

function httpsImage(value) {
  const s = String(value || "").trim();
  return s.replace(/^http:\/\//i, "https://");
}

function imageVariants(url) {
  if (!url) return null;
  const base = url.split("?")[0];
  if (!/^https:\/\//i.test(base)) return null;
  return { small: `${base}?param=256y256`, medium: `${base}?param=512y512`, large: `${base}?param=1024y1024` };
}

function nonNegSafeInt(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function canonicalIdString(value) {
  if (typeof value === "string") return /^[1-9]\d*$/.test(value) ? value : null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return null;
}

export async function profile() {
  const period = host.setting("profileRankingPeriod");
  const types = period === "all" ? [0] : period === "week" ? [1] : [1, 0];
  const startedAt = Date.now();
  const totalDeadline = startedAt + PROFILE_BUDGET_MS;
  const user = await requireAccount();
  const accountId = String(user.id);
  const key = sessionKey(accountId);

  const assertSession = () => {
    if (String(currentId()) !== accountId || sessionKey(accountId) !== key) {
      fail("signIn", "登录状态已变化，请重新扫码");
    }
  };
  const remainingMs = () => Math.max(0, totalDeadline - Date.now());
  const requestOpts = () => {
    const left = remainingMs();
    if (left < 1) {
      throw Object.assign(new Error(t("操作超时，请稍后重试")), { code: "failed", timedOut: true, retryable: false });
    }
    return { timeoutMs: Math.min(20000, left), persist: false };
  };

  assertSession();
  // Identity first; required data. Never accept another user's profile.
  const detail = await api("/api/v1/user/detail/" + id(accountId), {}, requestOpts());
  assertSession();
  if (!detail || typeof detail !== "object" || !detail.profile || typeof detail.profile !== "object" || Array.isArray(detail.profile)) {
    fail("failed", "网易云返回了无法识别的响应，请稍后重试");
  }
  const profileData = detail.profile;
  if ((profileData.userId !== undefined && profileData.userId !== null && profileData.userId !== "" && String(profileData.userId) !== accountId)
    || (detail.account?.id !== undefined && detail.account.id !== null && String(detail.account.id) !== accountId)) {
    fail("failed", "个人资料与当前账号不匹配");
  }
  const stored = host.storage.get("account");
  const sameSessionStored = stored && String(stored.id) === accountId ? stored : null;
  const name = String(profileData.nickname || "").trim() || String(sameSessionStored?.name || "").trim();
  if (!name) fail("failed", "个人资料信息不完整，请稍后重试");
  const imageUrl = httpsImage(profileData.avatarUrl) || httpsImage(sameSessionStored?.imageUrl);
  const variants = imageVariants(imageUrl);

  const mainLevel = nonNegSafeInt(detail.level);

  // Optional groups: sequential requests inside each group, so 3 workers imply at most 3 in-flight HTTP requests.
  const tasks = [
    async () => {
      if (mainLevel !== null) return mainLevel;
      try {
        const j = await api("/api/user/level", {}, requestOpts());
        assertSession();
        return nonNegSafeInt(j?.data?.level);
      } catch (error) {
        if (error?.code === "signIn") throw error;
        assertSession();
        return null;
      }
    },
    async () => {
      try {
        let albumCount = null;
        try {
          const j = await api("/api/subcount", {}, requestOpts());
          assertSession();
          albumCount = j && typeof j === "object" ? nonNegSafeInt(j.albumCount) : null;
        } catch (error) {
          if (error?.code === "signIn") throw error;
          assertSession();
        }
        if (albumCount !== null) return { albumCount };
        // Fallback only when subcount omits/fails the count: prove it by paging
        // the saved-albums list itself (the same source Library uses). Any
        // malformed page, duplicate-heavy read or cap overrun stays unproven.
        // Pagination must be self-consistent: never stop while more=true, and
        // a supplied total must equal the number of distinct albums read.
        let total = 0;
        let expectedTotal = null;
        let finished = false;
        const seen = new Set();
        for (let page = 0; page < 20; page++) {
          assertSession();
          const list = await api("/api/album/sublist", { limit: PAGE, offset: page * PAGE, total: true }, requestOpts());
          assertSession();
          if (!list || typeof list !== "object" || !Array.isArray(list.data)) return null;
          if (list.more !== undefined && typeof list.more !== "boolean") return null;
          if (list.total !== undefined && list.total !== null) {
            const pageTotal = nonNegSafeInt(list.total);
            if (pageTotal === null) return null;
            if (expectedTotal === null) expectedTotal = pageTotal;
            else if (pageTotal !== expectedTotal) return null;
          }
          for (const item of list.data) {
            const albumId = canonicalIdString(item?.id);
            if (!albumId || seen.has(albumId)) return null;
            seen.add(albumId);
          }
          total += list.data.length;
          if (list.more === false) { finished = true; break; }
          if (list.more === true) {
            if (list.data.length === 0) return null;
            continue;
          }
          if (list.data.length < PAGE) { finished = true; break; }
        }
        if (!finished) return null;
        if (expectedTotal !== null && total !== expectedTotal) return null;
        return { albumCount: total };
      } catch (error) {
        if (error?.code === "signIn") throw error;
        assertSession();
        return null;
      }
    },
    async () => {
      const buildTracks = (rows) => {
        const tracks = [];
        for (const row of rows) {
          if (!row || typeof row !== "object") continue;
          const rawPlays = row.playCount;
          if (typeof rawPlays !== "number" || !Number.isSafeInteger(rawPlays) || rawPlays < 0) continue;
          const song = row.song;
          if (!song || typeof song !== "object" || !canonicalIdString(song.id)) continue;
          const track = model.track(song);
          if (!track.id) continue;
          tracks.push({ ...track, plays: rawPlays });
          if (tracks.length >= 20) break;
        }
        return tracks;
      };
      for (const type of types) {
        if (remainingMs() < 1) return null;
        try {
          const result = await api("/api/v1/play/record", { uid: accountId, type }, requestOpts());
          assertSession();
          const rows = type === 1 ? result.weekData : result.allData;
          const tracks = buildTracks(Array.isArray(rows) ? rows : []);
          if (tracks.length) return { title: type === 1 ? t("每周听歌排行") : t("累计听歌排行"), tracks };
        } catch (error) {
          if (error?.code === "signIn") throw error;
          assertSession();
          return null;
        }
      }
      return null;
    },
    async () => {
      try {
        const raw = await readRawUserPlaylists(accountId, {
          strict: true, deadline: totalDeadline, maxTimeoutMs: Math.min(20000, Math.max(1, remainingMs())),
          accountKey: key, persist: false,
        });
        assertSession();
        return { rawItems: raw.items, complete: raw.complete === true };
      } catch (error) {
        if (error?.code === "signIn") throw error;
        assertSession();
        return null;
      }
    },
  ];

  const results = new Array(tasks.length).fill(null);
  let nextIndex = 0;
  let stopped = false;
  let fatal = null;
  async function worker() {
    for (;;) {
      if (stopped) return;
      try { assertSession(); } catch (error) { fatal = error; stopped = true; return; }
      if (remainingMs() <= 0) { stopped = true; return; }
      const index = nextIndex++;
      if (index >= tasks.length) return;
      try {
        results[index] = await tasks[index]();
        assertSession();
      } catch (error) {
        if (error?.code === "signIn") { fatal = error; stopped = true; return; }
        try { assertSession(); } catch (sessionError) { fatal = sessionError; stopped = true; return; }
        results[index] = null;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_GROUP_CONCURRENCY, tasks.length) }, () => worker()));
  if (fatal) throw fatal;
  assertSession();

  const [levelValue, subcount, history, lists] = results;
  // A profile opened before a preference change must not publish the old ranking.
  const record = host.setting("profileRankingPeriod") === period ? history : null;
  const badges = levelValue !== null ? [`Lv.${levelValue}`] : [];
  const followings = nonNegSafeInt(profileData.follows ?? detail.follows);
  const followers = nonNegSafeInt(profileData.followeds ?? detail.followeds);
  const listenSongs = nonNegSafeInt(detail.listenSongs);
  const facts = [];
  if (followings !== null) facts.push({ label: t("关注"), value: String(followings) });
  if (followers !== null) facts.push({ label: t("粉丝"), value: String(followers) });
  if (listenSongs !== null) facts.push({ label: t("累计听歌"), value: String(listenSongs) });

  const stats = [];
  if (subcount && subcount.albumCount !== null) {
    stats.push({ label: t("收藏专辑"), value: subcount.albumCount, unit: t("张"), link: "albums" });
  }
  // 数值磁贴与 Library「我创建的」（最终映射卡片中 mine === true）严格同源：
  // 只用共享映射后的 mine 过滤，不二次过滤 fixed/specialType；完整读全才显示，确认空列表显示真实 0。
  if (lists?.complete) {
    const libraryCards = mapLibraryCards(lists.rawItems, accountId);
    const mineCount = libraryCards.filter((card) => card.mine === true).length;
    stats.push({ label: t("自建歌单"), value: mineCount, unit: t("个"), link: "playlists" });
  }

  const result = {
    name,
    ...(imageUrl ? { imageUrl } : {}),
    ...(variants ? { images: variants } : {}),
    signature: String(profileData.signature ?? ""),
    badges,
    facts,
    ...(stats.length ? { stats: stats.slice(0, 3) } : {}),
    ...(record && record.tracks.length ? { topTracks: { title: record.title, tracks: record.tracks } } : {}),
  };
  // 右侧预览独立：只收有明确可靠属主证据的本人非系统歌单，正常分卷展开后最多给 24 张（宿主自绘最多 8 张）。
  // 预览绝不参与上面的数值磁贴计算。
  if (lists) {
    const previewCards = lists.rawItems
      .filter((p) => {
        if (!p || typeof p !== "object") return false;
        const st = p.specialType == null || p.specialType === "" ? 0 : Number(p.specialType);
        if (!Number.isFinite(st) || st !== 0) return false;
        const c = p.creator?.userId, u = p.userId;
        const okVal = (v) => v !== undefined && v !== null && v !== "" && !(typeof v === "number" && !Number.isSafeInteger(v));
        if (okVal(c) && okVal(u) && String(c) !== String(u)) return false; // conflicting owner fields
        const owner = okVal(c) ? c : (okVal(u) ? u : null);
        const pid = canonicalIdString(p.id);
        // Session tombstones win over a lagging server list: a playlist whose
        // deletion this session confirmed never reappears in the preview.
        return owner !== null && String(owner) === accountId && pid !== null && !isPlaylistDeletedInSession(key, pid);
      })
      .flatMap((p) => mapLibraryCards([p], accountId))
      .slice(0, 24);
    if (previewCards.length) result.playlists = previewCards;
  }
  assertSession();
  return result;
}
