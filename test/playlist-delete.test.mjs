import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRuntime, json, login, repoRoot, timeoutError, validateCachePathsPayload } from "./helpers/vm-runtime.mjs";
// ── Helpers ──
const okResponse = (body) => ({ ok: true, status: 200, headers: { getSetCookie: () => [] }, json: async () => body });
const isDetail = (url) => url.endsWith("/eapi/v6/playlist/detail");
const isRemove = (url) => url.endsWith("/eapi/playlist/remove");
const isUserList = (url) => url.endsWith("/eapi/user/playlist");
const removes = (r) => r.env.requests.filter((q) => isRemove(q.url));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
function ownedDetail(id = "77", extra = {}) {
  return { code: 200, playlist: { id, name: "废弃歌单", specialType: 0, subscribed: false, trackCount: 1, trackIds: [{ id: 1 }], tracks: [{ id: 1, name: "s", ar: [], al: {} }], creator: { userId: 42, nickname: "A" }, ...extra } };
}
// ── Surface & native confirmation policy ──
test("deletePlaylist exported explicitly; drag/dislike/comment writes remain absent; no second plugin prompt", async () => {
  const r = await createRuntime();
  assert.equal(typeof r.plugin.deletePlaylist, "function");
  for (const absent of ["movePlaylistTrack", "dislike", "postComment", "likeComment"]) assert.equal(absent in r.plugin, false);
  const indexSrc = readFileSync(path.join(repoRoot, "index.js"), "utf8");
  assert.ok(/export async function deletePlaylist\(args = \{\}\)/.test(indexSrc));
  const adminSrc = readFileSync(path.join(repoRoot, "services", "playlistAdmin.js"), "utf8");
  // Fix plan 3.1: one stock YPM confirmation only — plugin must not call host.ui.dialog or do AI/MCP handshakes.
  assert.equal(adminSrc.includes("host.ui.dialog"), false);
  // User cancelling native confirmation never invokes plugin -> zero writes (no background writes on import/callless state).
  assert.equal(removes(r).length, 0);
});
// ── Happy path & wire format ──
test("confirmed owned deletion sends one numeric-literal ids payload, cleans once and blocks late resurrection", async () => {
  const r = await createRuntime();
  login(r.store);
  r.store.set("deviceId", "dev-fixed");
  let serverLists = [{ id: "77", name: "废弃歌单", specialType: 0, creator: { userId: 42 } }, { id: "88", name: "保留歌单", specialType: 0, creator: { userId: 42 } }];
  r.env.fetchImpl = async (req) => {
    if (isRemove(req.url)) {
      // Simulate server delete, but allow detail endpoint to lag to test tombstone protection.
      serverLists = serverLists.filter((p) => p.id !== "77");
      return okResponse({ code: 200 });
    }
    if (isUserList(req.url)) return okResponse({ code: 200, more: false, total: serverLists.length, playlist: serverLists });
    if (isDetail(req.url)) {
      // Return full detail including tracks for playlist({id}) path.
      const body = ownedDetail(String(req.payload.id));
      return okResponse(body);
    }
    if (req.url.endsWith("/eapi/v3/song/detail")) return okResponse({ code: 200, songs: [{ id: 1, name: "s", ar: [], al: {} }], privileges: [] });
    if (req.url.endsWith("/eapi/subcount")) return okResponse({ code: 200, albumCount: 0 });
    if (req.url.endsWith("/eapi/user/detail/42") || /\/eapi\/v1\/user\/detail\/42$/.test(req.url)) return okResponse({ code: 200, profile: { userId: 42, nickname: "A" }, level: 3 });
    if (req.url.endsWith("/eapi/v1/play/record")) return okResponse({ code: 200, weekData: [] });
    throw new Error(`unexpected ${req.url}`);
  };
  // Hold a slow in-flight full detail load that started BEFORE delete completed.
  let slowStarted = false;
  const holdSlow = deferred();
  const baseFetch = r.env.fetchImpl;
  r.env.fetchImpl = async (req) => {
    if (isDetail(req.url) && req.payload.n === 1000 && req.payload.id === "77" && !slowStarted) {
      slowStarted = true;
      await holdSlow.promise;
      // Server replica lags and still returns the playlist payload.
      return okResponse(ownedDetail("77"));
    }
    return baseFetch(req);
  };
  const libraryBefore = await r.plugin.playlists();
  assert.ok(libraryBefore.some((p) => p.id === "77"));
  const staleLoadPromise = r.plugin.playlist({ id: "77" });
  await tick();
  assert.equal(slowStarted, true);
  const out = await r.plugin.deletePlaylist({ id: "77" });
  assert.equal(out, undefined);
  assert.equal(removes(r).length, 1, "exactly one provider write");
  assert.equal(removes(r)[0].payload.ids, "[77]", 'ids wire format is "[77]" numeric array text, not quoted string');
  assert.deepEqual(json(Object.keys(removes(r)[0].payload).sort()), ["header", "ids"]);
  // Direct verified normal response needs no full-library verification scan (only pre-delete reads used /user/playlist).
  assert.ok(r.env.invalidPaths.length === 0);
  for (const paths of r.env.invalidated) assert.deepEqual(validateCachePathsPayload(json(paths)), []);
  const lastInv = json(r.env.invalidated.at(-1));
  assert.ok(lastInv.includes("playlist/77") && lastInv.includes("library/playlists") && lastInv.includes("home") && lastInv.includes("profile"));
  // Late pre-delete load resolves AFTER deletion -> tombstone prevents returning deleted detail.
  holdSlow.resolve();
  await assert.rejects(staleLoadPromise, (e) => e.code === "unavailable");
  // Reopening deleted ID is rejected locally by session tombstone even if server replica lags.
  await assert.rejects(r.plugin.playlist({ id: "77" }), (e) => e.code === "unavailable");
  const libraryAfter = await r.plugin.playlists();
  assert.deepEqual(json(libraryAfter.map((p) => p.id)), ["88"]);
  // Lagging server list still returns the deleted playlist: the session
  // tombstone keeps it out of Library, the profile tile and the preview,
  // while the raw complete-read flag (used for the tile) stays intact.
  serverLists = [{ id: "77", name: "废弃歌单", specialType: 0, creator: { userId: 42 } }, { id: "88", name: "保留歌单", specialType: 0, creator: { userId: 42 } }];
  const libraryLag = await r.plugin.playlists();
  assert.deepEqual(json(libraryLag.map((p) => p.id)), ["88"], "lagging list cannot resurrect the deleted playlist in Library");
  const profAfterLag = await r.plugin.profile();
  assert.equal(profAfterLag.stats.find((s) => s.link === "playlists").value, 1, "profile tile excludes the tombstoned playlist");
  assert.deepEqual(json((profAfterLag.playlists || []).map((p) => p.id)), ["88"], "profile preview excludes the tombstoned playlist");
});
test("large ID 9007199254740993 string preserved byte for byte in ids wire text; rounded number rejected", async () => {
  const r = await createRuntime();
  login(r.store);
  r.env.reply = (p, url) => isDetail(url) ? ownedDetail("9007199254740993") : { code: 200 };
  await r.plugin.deletePlaylist({ id: "9007199254740993" });
  assert.equal(removes(r)[0].payload.ids, "[9007199254740993]");
  const n = await createRuntime();
  login(n.store);
  n.env.reply = () => ownedDetail();
  await assert.rejects(n.plugin.deletePlaylist({ id: 9007199254740993 }));
  await assert.rejects(n.plugin.deletePlaylist({ id: 77 }));
  assert.equal(removes(n).length, 0);
});
// ── Zero-write guards ──
test("guest, invalid/synthetic IDs, liked, foreign owner, missing/conflicting owner or fixed lists produce zero writes", async () => {
  const guest = await createRuntime();
  await assert.rejects(guest.plugin.deletePlaylist({ id: "77" }), (e) => e.code === "signIn");
  assert.equal(guest.env.requests.length, 0);
  const badIds = [77, 0, "0", "077", "-1", "+1", "1.2", "", "cloud-drive", "cloud-drive:2", "daily-recommendations-2027-01-15", "daily-recommendations-2027-01-15-r2", "liked-songs:3:555", "netease-volume:77:1"];
  for (const id of badIds) {
    const r = await createRuntime();
    login(r.store);
    await assert.rejects(r.plugin.deletePlaylist({ id }));
    assert.equal(r.env.requests.length, 0, `local rejection before network for ${String(id)}`);
  }
  const ownerConflict = ownedDetail("77");
  ownerConflict.playlist.userId = "43";
  const badMeta = [
    ownedDetail("77", { specialType: 5 }), // real liked list (even owned by self)
    ownedDetail("77", { creator: { userId: 99 } }), // foreign owner (unsave is separate)
    { code: 200, playlist: { id: "77", name: "无属主", specialType: 0 } }, // unknown permission evidence
    ownerConflict, // conflicting owner fields
    ownedDetail("77", { fixed: true }), // fixed flag
    ownedDetail("77", { specialType: 10 }), // other system special type
    ownedDetail("99"), // wrong returned ID for requested "77"
    { code: 200 }, // missing playlist object
  ];
  for (const body of badMeta) {
    const r = await createRuntime();
    login(r.store);
    r.env.reply = (p, url) => isDetail(url) ? body : { code: 200 };
    await assert.rejects(r.plugin.deletePlaylist({ id: "77" }));
    assert.equal(removes(r).length, 0);
    assert.equal(r.env.invalidated.length, 0);
  }
});
// ── Refusals & challenges ──
test("definite refusal and -462/405 verification challenge stop after one write with no cleanup and list preserved", async () => {
  for (const code of [-462, 405, 403]) {
    const r = await createRuntime();
    login(r.store);
    r.env.reply = (p, url) => isDetail(url) ? ownedDetail("77") : { code, message: code === 403 ? "无权删除" : "需要验证" };
    await assert.rejects(r.plugin.deletePlaylist({ id: "77" }), (e) => e.code === "failed" && !e.retryable && (code === -462 || code === 405 ? /安全验证/.test(e.message) : /无权删除/.test(e.message)));
    assert.equal(removes(r).length, 1);
    assert.equal(r.env.requests.filter((q) => isUserList(q.url)).length, 0, "no verification scan on definite refusal");
    assert.equal(r.env.requests.filter((q) => isDetail(q.url)).length, 1, "only preflight detail read");
    assert.equal(r.env.invalidated.length, 0);
    // List is preserved (not tombstoned): subsequent normal detail read still works.
    const detailStill = await r.plugin.playlist({ id: "77" });
    assert.equal(detailStill.id, "77");
  }
  // HTTP 403 access denied also single write and no cleanup.
  const httpDeny = await createRuntime();
  login(httpDeny.store);
  httpDeny.env.reply = (p, url) => isDetail(url) ? ownedDetail("77") : { __http: { body: { code: 403, message: "denied" }, status: 403 } };
  await assert.rejects(httpDeny.plugin.deletePlaylist({ id: "77" }), (e) => e.code === "failed");
  assert.equal(removes(httpDeny).length, 1);
  assert.equal(httpDeny.env.invalidated.length, 0);
});
// ── Uncertain deletion reconciliation ──
test("uncertain delete confirmed only when BOTH complete list absence and verified missing-resource lookup hold", async () => {
  const r = await createRuntime();
  login(r.store);
  let detailCalls = 0;
  r.env.reply = (p, url) => {
    if (isRemove(url)) return { __throw: timeoutError() };
    if (isDetail(url)) {
      detailCalls++;
      if (detailCalls === 1) return ownedDetail("77"); // preflight
      return { code: 400, message: "歌单不存在" }; // verified missing signal (raw: true)
    }
    if (isUserList(url)) return { code: 200, more: false, total: 1, playlist: [{ id: "88", name: "B", creator: { userId: 42 } }] };
    return { code: 200 };
  };
  const out = await r.plugin.deletePlaylist({ id: "77" });
  assert.equal(out, undefined);
  assert.equal(removes(r).length, 1);
  assert.equal(r.env.invalidated.length, 1, "one successful cleanup after uncertain delete confirmation");
  assert.deepEqual(r.env.invalidPaths, []);
});
test("uncertain delete rejects unconfirmed on page-2 target, partial read, denied access, unknown code or inconsistent total", async () => {
  const p1Full = { code: 200, more: true, total: 1001, playlist: Array.from({ length: 1000 }, (_, i) => ({ id: String(10000 + i), creator: { userId: 42 } })) };
  const scenarios = [
    { name: "target on page 2", pages: [p1Full, { code: 200, more: false, total: 1001, playlist: [{ id: "77", creator: { userId: 42 } }] }], lookup: { code: 400, message: "歌单不存在" } },
    { name: "partial read inconsistent more/short page", pages: [{ code: 200, more: true, total: 5, playlist: [{ id: "88", creator: { userId: 42 } }] }], lookup: { code: 400, message: "歌单不存在" } },
    { name: "final size differs from total", pages: [{ code: 200, more: false, total: 3, playlist: [{ id: "88", creator: { userId: 42 } }] }], lookup: { code: 400, message: "歌单不存在" } },
    { name: "malformed list page", pages: [{ code: 200, more: false, playlist: null }], lookup: { code: 400, message: "歌单不存在" } },
    { name: "access denied lookup (403 business)", pages: [{ code: 200, more: false, total: 0, playlist: [] }], lookup: { code: 403, message: "没有权限" } },
    { name: "access denied message on 400", pages: [{ code: 200, more: false, total: 0, playlist: [] }], lookup: { code: 400, message: "无权限操作该歌单" } },
    { name: "unknown missing/error code", pages: [{ code: 200, more: false, total: 0, playlist: [] }], lookup: { code: 500, message: "服务器繁忙" } },
    { name: "unknown parameter error is not missing", pages: [{ code: 200, more: false, total: 0, playlist: [] }], lookup: { code: 400, message: "参数错误" } },
    { name: "empty object is not missing", pages: [{ code: 200, more: false, total: 0, playlist: [] }], lookup: {} },
  ];
  for (const sc of scenarios) {
    const r = await createRuntime();
    login(r.store);
    let detailCalls = 0;
    r.env.reply = (p, url) => {
      if (isRemove(url)) return { __throw: timeoutError() };
      if (isDetail(url)) { detailCalls++; return detailCalls === 1 ? ownedDetail("77") : sc.lookup; }
      if (isUserList(url)) { assert.ok(sc.pages.length > 0, `${sc.name}: extra page requested`); return sc.pages.shift(); }
      return { code: 200 };
    };
    await assert.rejects(r.plugin.deletePlaylist({ id: "77" }), (e) => e.outcomeUnknown === true && /未确认/.test(e.message), sc.name);
    assert.equal(removes(r).length, 1, `${sc.name}: write never repeated`);
    assert.equal(r.env.invalidated.length, 0, `${sc.name}: no success cleanup`);
  }
});
test("uncertain delete propagates lookup auth failure immediately and never reads through switched session", async () => {
  const r = await createRuntime();
  login(r.store);
  let detailCalls = 0;
  r.env.reply = (p, url) => {
    if (isRemove(url)) return { __throw: timeoutError() };
    if (isDetail(url)) { detailCalls++; return detailCalls === 1 ? ownedDetail("77") : { code: 301 }; }
    return { code: 200, more: false, playlist: [] };
  };
  await assert.rejects(r.plugin.deletePlaylist({ id: "77" }), (e) => e.code === "signIn");
  assert.equal(removes(r).length, 1);
  assert.equal(r.env.invalidated.length, 0);
  const sw = await createRuntime();
  login(sw.store, "42", "A");
  let switched = false;
  sw.env.reply = (p, url) => {
    if (isRemove(url)) { switched = true; login(sw.store, "99", "B", 1); return { __throw: timeoutError() }; }
    return ownedDetail("77", { creator: { userId: switched ? 99 : 42 } });
  };
  await assert.rejects(sw.plugin.deletePlaylist({ id: "77" }), (e) => e.code === "signIn");
  assert.equal(sw.env.requests.length, 2, "preflight + write only; zero cross-session verification reads");
  assert.equal(removes(sw).length, 1);
  assert.equal(sw.env.invalidated.length, 0);
});
// ── Serialization & concurrency ──
test("concurrent rename/add serialize with delete; after confirmed delete queued duplicate/mutations do zero extra writes", async () => {
  const r = await createRuntime();
  login(r.store);
  const holdRename = deferred();
  r.env.fetchImpl = async (req) => {
    if (isDetail(req.url)) return okResponse(ownedDetail("77", { name: req.url.includes("none") ? "x" : "原名" }));
    if (req.url.endsWith("/eapi/playlist/update/name")) { await holdRename.promise; return okResponse({ code: 200 }); }
    if (isRemove(req.url)) return okResponse({ code: 200 });
    if (req.url.endsWith("/eapi/playlist/manipulate/tracks")) return okResponse({ code: 200 });
    return okResponse({ code: 200 });
  };
  const renameP = r.plugin.renamePlaylist({ id: "77", name: "改名" });
  await tick();
  const delP1 = r.plugin.deletePlaylist({ id: "77" });
  const delP2 = r.plugin.deletePlaylist({ id: "77" }).catch((e) => e); // duplicate delete queued
  const addAfter = r.plugin.addToPlaylist({ id: "77", trackIds: ["5"] }).catch((e) => e); // queued after delete
  await tick();
  assert.equal(removes(r).length, 0, "delete waits behind in-flight rename");
  holdRename.resolve();
  await renameP;
  await delP1;
  const dupErr = await delP2;
  const addErr = await addAfter;
  assert.equal(removes(r).length, 1, "duplicate delete did not send a second write after tombstone");
  assert.equal(r.env.requests.filter((q) => q.url.endsWith("/eapi/playlist/manipulate/tracks")).length, 0, "queued add after confirmed delete rejected without write");
  assert.equal(r.env.requests.filter((q) => q.url.endsWith("/eapi/playlist/update/name")).length, 1);
  assert.ok(dupErr && dupErr.code === "unavailable");
  assert.ok(addErr && addErr.code === "unavailable");
});
// ── Regression: write phase must outlive the preflight deadline ──
test("queue: caller is not rejected at the preflight deadline once the write phase started", async () => {
  const r = await createRuntime();
  const shared = r.modNs("core/playlistShared.js");
  const now = r.env.now;
  let writeStarted = false;
  // Preflight/wait deadline fires at ~200ms (real timer); the write starts at
  // ~30ms and finishes at ~480ms, past that deadline but within the active one.
  const slowWrite = shared.enqueuePlaylistWrite("acct", "77", async () => {
    await tick(30);
    writeStarted = true;
    await tick(450);
    return "written";
  }, { deadline: now + 200, activeDeadline: now + 60000, isWriteStarted: () => writeStarted });
  assert.equal(await slowWrite, "written", "slow successful write resolves past the preflight deadline");
  // Control: a queued task that never starts still expires at the wait deadline.
  const holdBlocker = deferred();
  const blocker = shared.enqueuePlaylistWrite("acct", "78", async () => { await holdBlocker.promise; return "blocker"; }, { deadline: now + 60000, activeDeadline: now + 60000, isWriteStarted: () => true });
  await tick();
  let neverStarted = false;
  await assert.rejects(
    shared.enqueuePlaylistWrite("acct", "78", async () => { neverStarted = true; return "x"; }, { deadline: now + 200, activeDeadline: now + 60000, isWriteStarted: () => false }),
    (e) => e.timedOut === true && e.outcomeUnknown === false,
  );
  assert.equal(neverStarted, false, "expired waiter never dispatched");
  holdBlocker.resolve();
  assert.equal(await blocker, "blocker");
  // Expiry after the write phase started (total deadline reached) is
  // outcomeUnknown: the write may already have been executed server-side.
  let dispatched = false;
  await assert.rejects(
    shared.enqueuePlaylistWrite("acct", "79", async () => {
      dispatched = true;
      r.env.now += 500; // jump the fake clock past the total deadline
      await tick(400);
      return "late";
    }, { deadline: now + 150, activeDeadline: now + 150, isWriteStarted: () => dispatched }),
    (e) => e.timedOut === true && e.outcomeUnknown === true && e.retryable === true,
  );
  assert.equal(dispatched, true, "write had been dispatched before the total deadline expired");
  await tick(300); // let the background task settle inside its own runtime
});
// ── Regression: read-only volume roots & missing type/size evidence refuse deletion ──
test("delete refuses oversized volume root (12001), missing specialType and missing trackCount with zero writes; 12000 boundary allowed", async () => {
  const noSpecial = ownedDetail("77"); delete noSpecial.playlist.specialType;
  const noCount = ownedDetail("77"); delete noCount.playlist.trackCount;
  const badBodies = [
    ownedDetail("77", { trackCount: 12001 }), // real root of read-only split volumes
    ownedDetail("77", { trackCount: 99999 }),
    ownedDetail("77", { trackCount: "12001" }),
    ownedDetail("77", { trackCount: 1.5 }),
    ownedDetail("77", { trackCount: -1 }),
    noSpecial, // missing playlist type evidence
    ownedDetail("77", { specialType: "5" }),
    noCount, // missing size evidence: cannot prove it is not a volume root
    ownedDetail("77", { volume: { playlistId: "77", part: 1, parts: 4, offset: 0, count: 4000, total: 12001 } }),
  ];
  for (const body of badBodies) {
    const r = await createRuntime();
    login(r.store);
    r.env.reply = (p, url) => isDetail(url) ? body : { code: 200 };
    await assert.rejects(r.plugin.deletePlaylist({ id: "77" }));
    assert.equal(removes(r).length, 0, "no remove request for unproven/oversized root");
    assert.equal(r.env.invalidated.length, 0);
  }
  const atLimit = await createRuntime();
  login(atLimit.store);
  atLimit.env.reply = (p, url) => isDetail(url) ? ownedDetail("77", { trackCount: 12000 }) : { code: 200 };
  await atLimit.plugin.deletePlaylist({ id: "77" });
  assert.equal(removes(atLimit).length, 1, "exactly at the full-load limit is still deletable");
});
// ── Regression: generic upstream "not found" and negated/mixed wordings never confirm deletion ──
test("uncertain delete stays unconfirmed on upstream/service not-found signals even when list excludes target", async () => {
  const lookups = [
    { code: 500, message: "upstream service not found" },
    { code: 500, message: "歌单不存在" }, // right words, unverified business code
    { code: 400, message: "upstream service not found" }, // verified code, wrong semantics
    { code: 404, message: "歌单不存在" },
    { code: 400, message: "服务器繁忙，歌单不存在" },
    { code: 400, message: "歌单未被删除" }, // negation: substring match must not confirm
    { code: 400, message: "歌单不存在或无权访问" }, // mixed outcome: not a proven missing-resource signal
    { code: 400, message: "歌单不存在，但无权访问" },
  ];
  for (const lookup of lookups) {
    const r = await createRuntime();
    login(r.store);
    let detailCalls = 0;
    r.env.reply = (p, url) => {
      if (isRemove(url)) return { __throw: timeoutError() };
      if (isDetail(url)) { detailCalls++; return detailCalls === 1 ? ownedDetail("77") : lookup; }
      if (isUserList(url)) return { code: 200, more: false, total: 1, playlist: [{ id: "88", name: "B", creator: { userId: 42 } }] };
      return { code: 200 };
    };
    await assert.rejects(r.plugin.deletePlaylist({ id: "77" }), (e) => e.outcomeUnknown === true && /未确认/.test(e.message), JSON.stringify(lookup));
    assert.equal(removes(r).length, 1);
    assert.equal(r.env.invalidated.length, 0, `no success cleanup for ${JSON.stringify(lookup)}`);
  }
});
