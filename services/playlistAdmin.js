import { api, fail, requireAccount } from "../core/http.js";
import { t } from "../i18n.js";
import * as model from "../models.js";
import { makeWriteDeadlineContext, enqueuePlaylistWrite, enqueueSessionWrite, executeWriteWithReconcile, invalidateAfterPlaylistMutation, isPlaylistDeletedInSession, markPlaylistDeletedInSession } from "../core/playlistShared.js";
import { MAX_FULL_PLAYLIST_TRACKS } from "../core/playlistVolumes.js";
import { readRawUserPlaylists } from "./playlists.js";
// ── Budgets & strict boundary helpers ──
const MAX_NAME_CODEPOINTS = 40;
// Canonical positive decimal string at public boundaries: no numbers, signs, decimals,
// leading zeros or synthetic suffixes. Never strip suffixes to authorize a root write.
function strictInputId(value) {
  if (typeof value !== "string" || value.length > 20 || !/^[1-9]\d*$/.test(value)) {
    fail("unavailable", "无效的网易云资源编号");
  }
  return value;
}
// Provider IDs from JSON: strings kept verbatim; numbers accepted only when safe integers.
function canonicalServerId(value) {
  if (typeof value === "string") return /^[1-9]\d*$/.test(value) && value.length <= 20 ? value : null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return null;
}
function validateName(value) {
  if (typeof value !== "string") fail("failed", "歌单名不能为空或超过 40 字");
  const trimmed = value.trim();
  if (!trimmed || [...trimmed].length > MAX_NAME_CODEPOINTS) fail("failed", "歌单名不能为空或超过 40 字");
  return trimmed;
}
function ownerOf(p) {
  const ownerId = p?.creator?.userId;
  return ownerId === undefined || ownerId === null || ownerId === "" ? null : String(ownerId);
}
// Conflicting creator.userId vs userId fields on raw metadata also disqualify ownership evidence.
function hasConflictingOwnerFields(p) {
  const c = p?.creator?.userId, u = p?.userId;
  if (c !== undefined && c !== null && c !== "" && u !== undefined && u !== null && u !== "") return String(c) !== String(u);
  return false;
}
function isSystemOrFixed(p) {
  const st = p?.specialType == null || p.specialType === "" ? 0 : Number(p.specialType);
  return !Number.isFinite(st) || st !== 0 || p?.fixed === true;
}
function assertNotDeletedInSession(ctx, playlistId) {
  if (isPlaylistDeletedInSession(ctx.key, playlistId)) fail("unavailable", "歌单不存在，或没有访问权限");
}
async function readPreflightDetail(ctx, playlistId, op) {
  ctx.assertPreflightActive();
  const j = await api("/api/v6/playlist/detail", { id: playlistId, n: 0, s: 0 }, {
    persist: false, timeoutMs: ctx.preflightTimeout(), diag: { op, phase: "preflight" },
  });
  ctx.assertPreflightActive();
  if (!j || typeof j !== "object" || !j.playlist || typeof j.playlist !== "object" || Array.isArray(j.playlist)) {
    fail("unavailable", "歌单不存在，或没有访问权限");
  }
  const p = j.playlist;
  if (canonicalServerId(p.id) !== playlistId) fail("unavailable", "歌单信息不匹配，未执行修改");
  return p;
}
// ── renamePlaylist ──
// Playlist subscribe/unsubscribe (savePlaylist) is intentionally not provided:
// the provider answers those writes with a -462/405 security-verification
// challenge for this account/device, which a plugin call cannot complete.
// Saving a playlist remains available in the official NetEase client.
export async function renamePlaylist({ id: value, name } = {}) {
  const startedAt = Date.now();
  const playlistId = strictInputId(value);
  const trimmedName = validateName(name);
  const user = await requireAccount();
  const ctx = makeWriteDeadlineContext(startedAt, user);
  await enqueuePlaylistWrite(ctx.key, playlistId, async () => {
    ctx.assertPreflightActive();
    assertNotDeletedInSession(ctx, playlistId);
    const p = await readPreflightDetail(ctx, playlistId, "renamePlaylist");
    const ownerId = ownerOf(p);
    if (!ownerId || hasConflictingOwnerFields(p) || ownerId !== ctx.accountId || isSystemOrFixed(p)) {
      fail("unavailable", "歌单信息不匹配，未执行修改");
    }
    if (typeof p.name === "string" && p.name === trimmedName) return; // unchanged trimmed name
    await executeWriteWithReconcile(ctx, {
      run: (timeoutMs) => api("/api/playlist/update/name", { id: playlistId, name: trimmedName }, {
        timeoutMs, diag: { op: "renamePlaylist", phase: "write" },
      }),
      buildResult: async () => undefined,
      verify: async ({ nextTimeout, assertSession }) => {
        const timeoutMs = nextTimeout();
        if (timeoutMs <= 0) return false;
        assertSession();
        const fresh = await api("/api/v6/playlist/detail", { id: playlistId, n: 0, s: 0 }, {
          persist: false, timeoutMs, diag: { op: "renamePlaylist", phase: "verify" },
        });
        assertSession();
        const fp = fresh?.playlist;
        if (!fp || typeof fp !== "object") return false;
        if (canonicalServerId(fp.id) !== playlistId) return false;
        if (ownerOf(fp) !== ctx.accountId || hasConflictingOwnerFields(fp)) return false;
        return fp.name === trimmedName;
      },
      cleanup: () => invalidateAfterPlaylistMutation(ctx.key, playlistId, { includeProfile: true }),
    });
  }, ctx.queueOptions());
}
// ── createPlaylist ──
function createUnconfirmedError() {
  return Object.assign(new Error(t("新建歌单结果未确认，请先在歌单列表检查是否已创建，避免重复建单")), {
    code: "failed", outcomeUnknown: true, timedOut: false, retryable: false,
  });
}
function mapCreatedList(raw, candidateId, trimmedName, accountId) {
  const rawCount = Number(raw.trackCount);
  const trackCount = Number.isSafeInteger(rawCount) && rawCount >= 0 ? rawCount : 0;
  return {
    ...model.playlist({ ...raw, id: candidateId }, accountId),
    id: candidateId,
    name: typeof raw.name === "string" && raw.name ? raw.name : trimmedName,
    mine: true,
    fixed: false,
    trackCount,
    tracks: [],
  };
}
export async function createPlaylist({ name } = {}) {
  const startedAt = Date.now();
  const trimmedName = validateName(name);
  const user = await requireAccount();
  const ctx = makeWriteDeadlineContext(startedAt, user);
  let confirmedId = null;
  return enqueueSessionWrite(ctx.key, async () => {
    ctx.assertSession();
    return executeWriteWithReconcile(ctx, {
      run: (timeoutMs) => api("/api/playlist/create", { name: trimmedName, privacy: "0", type: "NORMAL" }, {
        timeoutMs, diag: { op: "createPlaylist", phase: "write" },
      }),
      // Lost create response has no trustworthy correlation mechanism: stop without guessing.
      verify: null,
      unconfirmedHint: "新建歌单结果未确认，请先在歌单列表检查是否已创建，避免重复建单",
      buildResult: async (j) => {
        const hasObj = j && typeof j === "object";
        const hasTopId = hasObj && Object.prototype.hasOwnProperty.call(j, "id");
        const topId = hasTopId ? canonicalServerId(j.id) : undefined;
        if (hasTopId && !topId) throw createUnconfirmedError();
        const hasNested = hasObj && j.playlist !== undefined && j.playlist !== null;
        if (hasNested && (typeof j.playlist !== "object" || Array.isArray(j.playlist))) throw createUnconfirmedError();
        const rp = hasNested ? j.playlist : null;
        const nestedId = rp ? canonicalServerId(rp.id) : undefined;
        if (rp && !nestedId) throw createUnconfirmedError();
        // Reject conflicting top-level vs nested IDs explicitly.
        if (topId && nestedId && topId !== nestedId) throw createUnconfirmedError();
        const candidateId = nestedId || topId;
        if (!candidateId) throw createUnconfirmedError();
        // Contradictions inside the create response itself are never overridden.
        if (rp) {
          const respOwner = ownerOf(rp);
          if ((respOwner !== null && respOwner !== ctx.accountId) || hasConflictingOwnerFields(rp)) throw createUnconfirmedError();
          if (rp.name !== undefined && rp.name !== trimmedName) throw createUnconfirmedError();
          if (isSystemOrFixed(rp)) throw createUnconfirmedError();
        }
        // Fresh authoritative lookup of the trusted ID: distinguish unavailable lookup from contradiction.
        let lookupReturned = false;
        let fp = null;
        if (ctx.remainingTotal() >= 200) {
          try {
            ctx.assertSession();
            const res = await api("/api/v6/playlist/detail", { id: candidateId, n: 0, s: 0 }, {
              persist: false, timeoutMs: Math.max(1, Math.floor(Math.min(6000, ctx.remainingTotal()))),
              diag: { op: "createPlaylist", phase: "verify" },
            });
            ctx.assertSession();
            if (res && typeof res === "object" && res.playlist && typeof res.playlist === "object" && !Array.isArray(res.playlist)) {
              lookupReturned = true;
              fp = res.playlist;
            }
          } catch (lookupError) {
            if (lookupError?.code === "signIn") throw lookupError;
            ctx.assertSession();
            lookupReturned = false;
            fp = null;
          }
        }
        if (lookupReturned) {
          // Explicit contradictory fresh evidence overrides a superficially successful response.
          if (canonicalServerId(fp.id) !== candidateId || ownerOf(fp) !== ctx.accountId || hasConflictingOwnerFields(fp)) throw createUnconfirmedError();
          if (fp.name !== undefined && fp.name !== trimmedName) throw createUnconfirmedError();
          if (isSystemOrFixed(fp)) throw createUnconfirmedError();
          confirmedId = candidateId;
          return mapCreatedList(fp, candidateId, trimmedName, ctx.accountId);
        }
        // Lookup unavailable: only a complete, trustworthy create response may stand alone.
        const completeResponse = Boolean(rp && nestedId === candidateId && ownerOf(rp) === ctx.accountId
          && rp.name === trimmedName && !isSystemOrFixed(rp));
        if (!completeResponse) throw createUnconfirmedError();
        confirmedId = candidateId;
        return mapCreatedList(rp, candidateId, trimmedName, ctx.accountId);
      },
      cleanup: () => {
        if (confirmedId) invalidateAfterPlaylistMutation(ctx.key, confirmedId, { includeProfile: true });
      },
    });
  }, ctx.queueOptions());
}
// ── deletePlaylist (R2) ──
// Deletion is irreversible, so the preflight detail must explicitly prove the
// target is a deletable root playlist: an explicit non-system specialType and
// a valid trackCount at or below the full-load limit. A real root ID whose
// playlist is presented as read-only volume cards (trackCount > limit), or
// whose type/size evidence is missing or malformed, is refused with zero writes.
function assertDeletableRootPlaylist(p) {
  const refusal = () => fail("unavailable", "歌单信息不匹配，未执行修改");
  if (p?.volume && typeof p.volume === "object") refusal();
  if (!(p.specialType === 0 || p.specialType === "0")) refusal();
  let count = null;
  if (typeof p.trackCount === "number" && Number.isSafeInteger(p.trackCount) && p.trackCount >= 0) count = p.trackCount;
  else if (typeof p.trackCount === "string" && /^\d+$/.test(p.trackCount)) {
    const n = Number(p.trackCount);
    if (Number.isSafeInteger(n)) count = n;
  }
  if (count === null || count > MAX_FULL_PLAYLIST_TRACKS) refusal();
}
// Verified missing-resource signal, distinguishable from loss of access, auth failure and general service errors.
// Only the verified business code (400) paired with an exact whitelisted
// missing-playlist message counts. Substring/regex matching is unsafe here:
// negations (e.g. the 未被删除 wording) and mixed outcomes (不存在或无权访问)
// would otherwise be misread as a confirmed deletion, and generic upstream
// "not found" text (e.g. code 500) must stay unconfirmed.
const VERIFIED_MISSING_MESSAGES = new Set([
  "歌单不存在", "该歌单不存在", "歌单已不存在", "歌单不存在或已被删除", "歌单已被删除", "歌单被删除",
  "playlist not found", "playlist does not exist", "playlist not exist", "the playlist does not exist",
]);
function isVerifiedMissingPlaylistResponse(res) {
  if (!res || typeof res !== "object") return false;
  if (Number(res.code) !== 400) return false;
  if (res.playlist && typeof res.playlist === "object") return false;
  const normalized = String(res.message ?? res.msg ?? "").trim().replace(/\s+/g, " ").replace(/[\s。.!！]+$/u, "").toLowerCase();
  return VERIFIED_MISSING_MESSAGES.has(normalized);
}
export async function deletePlaylist({ id: value } = {}) {
  const startedAt = Date.now();
  const playlistId = strictInputId(value);
  const user = await requireAccount();
  const ctx = makeWriteDeadlineContext(startedAt, user);
  await enqueuePlaylistWrite(ctx.key, playlistId, async () => {
    ctx.assertPreflightActive();
    assertNotDeletedInSession(ctx, playlistId);
    const p = await readPreflightDetail(ctx, playlistId, "deletePlaylist");
    const ownerId = ownerOf(p);
    if (!ownerId || hasConflictingOwnerFields(p) || ownerId !== ctx.accountId || isSystemOrFixed(p)) {
      fail("unavailable", "歌单信息不匹配，未执行修改");
    }
    assertDeletableRootPlaylist(p);
    // Wire format: numeric-literal array text "[123456]", built from validated digits without Number().
    const idsWire = "[" + playlistId + "]";
    await executeWriteWithReconcile(ctx, {
      run: (timeoutMs) => api("/api/playlist/remove", { ids: idsWire }, {
        timeoutMs, diag: { op: "deletePlaylist", phase: "write" },
      }),
      buildResult: async () => undefined,
      verify: async ({ nextTimeout, assertSession, verifyDeadline }) => {
        // Condition B: exact fresh lookup returns a verified missing-resource response (skip full scan otherwise).
        const lookupTimeout = nextTimeout();
        if (lookupTimeout <= 0) return false;
        assertSession();
        const res = await api("/api/v6/playlist/detail", { id: playlistId, n: 0, s: 0 }, {
          persist: false, raw: true, timeoutMs: lookupTimeout, diag: { op: "deletePlaylist", phase: "verify" },
        });
        assertSession();
        if (res && typeof res === "object" && [301, 302, 401].includes(Number(res.code))) {
          fail("signIn", "网易云登录已失效，请重新登录");
        }
        if (!isVerifiedMissingPlaylistResponse(res)) return false;
        // Condition A: complete, consistent raw account playlist read excludes the exact real ID.
        const listTimeout = nextTimeout();
        if (listTimeout <= 0) return false;
        assertSession();
        const read = await readRawUserPlaylists(ctx.accountId, {
          strict: true,
          deadline: verifyDeadline,
          maxTimeoutMs: listTimeout,
          accountKey: ctx.key,
          persist: false,
        });
        assertSession();
        if (!read.complete) return false;
        return !read.items.some((item) => canonicalServerId(item?.id) === playlistId);
      },
      cleanup: () => {
        markPlaylistDeletedInSession(ctx.key, playlistId);
        invalidateAfterPlaylistMutation(ctx.key, playlistId, { includeProfile: true });
      },
    });
  }, ctx.queueOptions());
}
