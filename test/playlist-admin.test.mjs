import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRuntime, json, login, repoRoot, timeoutError, validateCachePathsPayload } from "./helpers/vm-runtime.mjs";
// ── Helpers ──
const WRITE_SUFFIXES = [
  "/eapi/playlist/subscribe", "/eapi/playlist/unsubscribe", "/eapi/playlist/create",
  "/eapi/playlist/update/name", "/eapi/playlist/manipulate/tracks", "/eapi/playlist/remove", "/eapi/playlist/delete",
];
const writeCount = (r) => r.env.requests.filter((q) => WRITE_SUFFIXES.some((s) => q.url.endsWith(s))).length;
const writesTo = (r, suffix) => r.env.requests.filter((q) => q.url.endsWith(suffix));
const isDetailUrl = (url) => url.endsWith("/eapi/v6/playlist/detail");
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const okResponse = (body) => ({ ok: true, status: 200, headers: { getSetCookie: () => [] }, json: async () => body });
function detailReply({ id = "123", name = "旧名", owner = "99", specialType = 0, subscribed = false, trackIds = [] } = {}, extra = {}) {
  return {
    code: 200,
    playlist: {
      id: typeof id === "number" || id === "9007199254740993" ? id : String(id),
      name, specialType, subscribed,
      creator: owner === null ? undefined : { userId: owner, nickname: `U${owner}` },
      trackCount: trackIds.length, trackIds: trackIds.map((tid) => ({ id: tid, at: 1 })),
      tracks: [],
    },
    ...extra,
  };
}
// ── Export surface & cache paths ──
test("M3 exports and omitted capabilities match verified safety gates", async () => {
  const r = await createRuntime();
  assert.equal("savePlaylist" in r.plugin, false, "savePlaylist removed: subscribe/unsubscribe triggers provider security verification");
  assert.equal(typeof r.plugin.createPlaylist, "function");
  assert.equal(typeof r.plugin.renamePlaylist, "function");
  assert.equal(typeof r.plugin.deletePlaylist, "function");
  for (const absent of ["deletePlaylist", "savePlaylist", "movePlaylistTrack", "dislike", "postComment", "likeComment"]) {
    if (absent === "deletePlaylist") continue;
    assert.equal(absent in r.plugin, false, absent);
  }
  const indexSrc = readFileSync(path.join(repoRoot, "index.js"), "utf8");
  for (const name of ["createPlaylist", "renamePlaylist"]) {
    assert.ok(new RegExp(`export async function ${name}\\(`).test(indexSrc), `explicit wrapper export for ${name}`);
  }
  assert.ok(!/export async function savePlaylist\(/.test(indexSrc), "no savePlaylist wrapper export");
});
test("M3 cache path builders emit only valid stock-host paths (checked outside try/catch)", async () => {
  const r = await createRuntime();
  const shared = r.modNs("core/playlistShared.js");
  for (const includeProfile of [false, true]) {
    const paths = json(shared.playlistMutationPaths("123456", { includeProfile }));
    assert.deepEqual(validateCachePathsPayload(paths), []);
    assert.ok(!paths.includes("playlists"));
  }
  assert.ok(validateCachePathsPayload(["playlists"]).length > 0, "self-check catches bare playlists");
  assert.ok(validateCachePathsPayload(["profile/123"]).length > 0);
  assert.ok(validateCachePathsPayload(["home/sub"]).length > 0);
  assert.ok(validateCachePathsPayload(Array.from({ length: 33 }, (_, i) => `playlist/${i + 1}`)).length > 0);
});
// ── Guards ──
test("M3 guards: strict IDs, synthetic IDs, bad names, ownership and state zero writes", async () => {
  const badIds = [
    123, 0, 9007199254740993, "0", "007", "-5", "+5", "1.5", "", " ", null, undefined,
    "cloud-drive", "cloud-drive:1", "daily-recommendations-2027-01-15", "daily-recommendations-2027-01-15-r1",
    "liked-songs:1:555", "netease-volume:123:1",
  ];
  for (const badId of badIds) {
    const r = await createRuntime();
    login(r.store);
    await assert.rejects(r.plugin.renamePlaylist({ id: badId, name: "新名" }), undefined, `rename bad id ${String(badId)}`);
    assert.equal(writeCount(r), 0, `zero writes for bad id ${String(badId)}`);
    assert.equal(r.env.requests.length, 0, "invalid boundary input rejected locally before network");
  }
  for (const name of ["", "   ", null, 123, undefined, "歌".repeat(41), "😀".repeat(41)]) {
    const r = await createRuntime();
    login(r.store);
    r.env.reply = () => detailReply({ id: "123" });
    await assert.rejects(r.plugin.createPlaylist({ name }));
    await assert.rejects(r.plugin.renamePlaylist({ id: "123", name }));
    assert.equal(writeCount(r), 0);
  }
  const guest = await createRuntime();
  guest.env.reply = () => detailReply({});
  await assert.rejects(guest.plugin.renamePlaylist({ id: "123", name: "新" }), (e) => e.code === "signIn");
  await assert.rejects(guest.plugin.createPlaylist({ name: "新" }), (e) => e.code === "signIn");
  assert.equal(writeCount(guest), 0);
  const cases = [
    ["renamePlaylist", { id: "123", name: "新名" }, detailReply({ id: "123", owner: "99" })],
    ["renamePlaylist", { id: "123", name: "新名" }, detailReply({ id: "123", owner: null })],
    ["renamePlaylist", { id: "123", name: "新名" }, detailReply({ id: "123", owner: "42", specialType: 5 })],
  ];
  for (const [index, [fn, args, body]] of cases.entries()) {
    const r = await createRuntime();
    login(r.store);
    r.env.reply = () => body;
    await assert.rejects(r.plugin[fn](args), undefined, `case ${index}: ${fn}`);
    assert.equal(writeCount(r), 0, `${fn} guard zero writes`);
    assert.equal(r.env.invalidated.length, 0, "no cache invalidation on guard failure");
  }
});
test("M3 no-op requests skip writes and cleanups", async () => {
  const r = await createRuntime();
  login(r.store);
  r.env.reply = () => detailReply({ id: "123", owner: "42", name: "原名" });
  await r.plugin.renamePlaylist({ id: "123", name: "  原名  " });
  assert.equal(writeCount(r), 0);
  assert.equal(r.env.invalidated.length, 0);
});
// ── Rename happy path & outcomes ──
test("M3 rename happy path, large ID string precision and valid cache invalidation; no subscribe writes exist", async () => {
  const r = await createRuntime();
  login(r.store);
  r.env.reply = (p, url) => {
    if (isDetailUrl(url)) return detailReply({ id: "9007199254740993", owner: "42", name: "旧名" });
    return { code: 200 };
  };
  const out = await r.plugin.renamePlaylist({ id: "9007199254740993", name: "新名一" });
  assert.equal(out, undefined);
  const w = writesTo(r, "/eapi/playlist/update/name");
  assert.equal(w.length, 1);
  assert.equal(typeof w[0].payload.id, "string");
  assert.equal(w[0].payload.id, "9007199254740993");
  for (const callPaths of r.env.invalidated) assert.deepEqual(validateCachePathsPayload(json(callPaths)), []);
  assert.deepEqual(r.env.invalidPaths, []);
  assert.ok(r.env.invalidated.some((paths) => Array.isArray(paths) && paths.includes("playlist/9007199254740993") && paths.includes("profile")));
  r.env.reply = (p, url) => isDetailUrl(url) ? detailReply({ id: "321", owner: "42", name: "旧名" }) : { code: 200 };
  await r.plugin.renamePlaylist({ id: "321", name: "新名二" });
  assert.equal(writesTo(r, "/eapi/playlist/update/name").length, 2);
  assert.equal(writesTo(r, "/eapi/playlist/subscribe").length, 0, "subscribe endpoint never requested");
  assert.equal(writesTo(r, "/eapi/playlist/unsubscribe").length, 0, "unsubscribe endpoint never requested");
  assert.deepEqual(r.env.invalidPaths, []);
});
// ── Fix-plan R1/R4 extra regressions ──
test("R1 queue: A running, B expires, C arrives — C still waits for A and B never runs", async () => {
  const r = await createRuntime();
  const shared = r.modNs("core/playlistShared.js");
  const holdA = deferred();
  const order = [];
  const pA = shared.enqueuePlaylistWrite("42:0", "77", async () => { order.push("A-start"); await holdA.promise; order.push("A-end"); });
  const pB = shared.enqueuePlaylistWrite("42:0", "77", () => { order.push("B-run"); }, { deadline: Date.now() + 30 });
  const bOutcome = pB.catch((e) => e);
  await tick(5);
  // B expires via real timer while A is still blocked.
  const bErr = await bOutcome;
  assert.equal(bErr.timedOut, true, "B caller promise expired promptly while still queued");
  assert.deepEqual(order, ["A-start"], "B never ran after expiring");
  const pC = shared.enqueuePlaylistWrite("42:0", "77", async () => { order.push("C-run"); return "C-done"; });
  await tick(20);
  assert.deepEqual(order, ["A-start"], "C still blocked behind running A even though B already expired");
  holdA.resolve();
  await pA;
  const cVal = await pC;
  assert.equal(cVal, "C-done");
  assert.deepEqual(order, ["A-start", "A-end", "C-run"], "C ran only after A truly finished and B was skipped");
});
test("R1 membership verification: partial batches, malformed IDs, truncated count and explicit zero evidence", async () => {
  // Partial add: server added 2 of [2,3] then timed out -> trackIds consistent but requested 3 missing -> uncertain, no cleanup, one write.
  const partialAdd = await createRuntime();
  login(partialAdd.store);
  partialAdd.env.reply = (p, url) => {
    if (url.endsWith("/eapi/playlist/manipulate/tracks")) return { __throw: timeoutError() };
    return detailReply({ id: "77", trackIds: ["1", "2"] });
  };
  await assert.rejects(partialAdd.plugin.addToPlaylist({ id: "77", trackIds: ["2", "3"] }), (e) => e.outcomeUnknown === true);
  assert.equal(writesTo(partialAdd, "/eapi/playlist/manipulate/tracks").length, 1);
  assert.equal(partialAdd.env.invalidated.length, 0);
  // Malformed trackIds entries (no id) or length inconsistent with trackCount -> cannot confirm removal.
  for (const badDetail of [
    detailReply({ id: "77", trackIds: ["1"] }, { playlist: { id: "77", trackIds: [{ name: "no-id" }], trackCount: 1 } }),
    detailReply({ id: "77", trackIds: ["1"] }, { playlist: { id: "77", trackIds: [{ id: 1 }], trackCount: 2 } }), // truncated vs declared count
  ]) {
    const r = await createRuntime();
    login(r.store);
    r.env.reply = (p, url) => url.endsWith("/eapi/playlist/manipulate/tracks") ? { __throw: timeoutError() } : badDetail;
    await assert.rejects(r.plugin.removeFromPlaylist({ id: "77", trackIds: ["2"] }));
    assert.equal(writesTo(r, "/eapi/playlist/manipulate/tracks").length, 1);
    assert.equal(r.env.invalidated.length, 0);
  }
  // Explicit empty trackIds AND count 0 confirms removal of last song after timeout; one write and one cleanup.
  const emptyConfirm = await createRuntime();
  login(emptyConfirm.store);
  let wrote = false;
  emptyConfirm.env.reply = (p, url) => {
    if (url.endsWith("/eapi/playlist/manipulate/tracks")) { wrote = true; return { __throw: timeoutError() }; }
    return detailReply({ id: "77", trackIds: wrote ? [] : ["2"] });
  };
  await emptyConfirm.plugin.removeFromPlaylist({ id: "77", trackIds: ["2"] });
  assert.equal(writesTo(emptyConfirm, "/eapi/playlist/manipulate/tracks").length, 1);
  assert.equal(emptyConfirm.env.invalidated.length > 0, true);
});
test("R1 diagnostics: allowlisted fields only, no IDs/cookies/URLs, and distinguishes preflight vs write challenge", async () => {
  for (const phase of ["preflight", "write"]) {
    const r = await createRuntime();
    login(r.store, "42", "机密昵称");
    r.env.reply = (p, url) => {
      if (isDetailUrl(url) && phase === "preflight") return { code: -462 };
      if (isDetailUrl(url)) return detailReply({ id: "778899", owner: "42", name: "旧名" });
      return { code: 405, message: "凭据 fixture-token-42 不得外泄" };
    };
    await assert.rejects(r.plugin.renamePlaylist({ id: "778899", name: "新名" }), (e) => e.code === "failed");
    const diagLines = r.env.logs.filter((line) => line.startsWith("[ypm-write-diag] "));
    assert.ok(diagLines.length >= 1, `diag emitted for ${phase}`);
    for (const line of diagLines) {
      assert.ok(!line.includes("778899") && !line.includes("fixture-token") && !line.includes("机密昵称") && !line.includes("://") && !line.includes("music.163"), `no IDs/secrets/URLs in ${line}`);
      const rec = JSON.parse(line.slice("[ypm-write-diag] ".length));
      assert.deepEqual(json(Object.keys(rec).sort()), ["bizCode", "elapsedMs", "httpStatus", "op", "phase"]);
      assert.equal(rec.op, "renamePlaylist");
      assert.ok(["preflight", "write", "verify"].includes(rec.phase));
      assert.ok(Number.isInteger(rec.httpStatus) && Number.isInteger(rec.elapsedMs));
    }
    const phases = diagLines.map((l) => JSON.parse(l.slice("[ypm-write-diag] ".length)));
    assert.ok(phases.some((d) => d.phase === phase && d.bizCode === (phase === "preflight" ? -462 : 405)));
    assert.equal(r.env.invalidated.length, 0);
  }
});
test("R1 same-account epoch renewal between verification passes stops with signIn and no cleanup", async () => {
  const r = await createRuntime();
  login(r.store, "42", "A");
  let detailCalls = 0;
  r.env.reply = (p, url) => {
    if (isDetailUrl(url)) {
      detailCalls++;
      if (detailCalls === 1) return detailReply({ id: "123", owner: "42", name: "旧名" }); // preflight
      r.store.set("sessionEpoch", 99); // same account ID renewed login during verification
      return detailReply({ id: "123", owner: "42", name: "新名" });
    }
    return { __throw: timeoutError() };
  };
  await assert.rejects(r.plugin.renamePlaylist({ id: "123", name: "新名" }), (e) => e.code === "signIn");
  assert.equal(writesTo(r, "/eapi/playlist/update/name").length, 1);
  assert.equal(r.env.invalidated.length, 0);
});
test("M3 outcomes: definite rejection, preflight timeout and auth failure never verify or clean up", async () => {
  for (const fn of ["renamePlaylist"]) {
    const r = await createRuntime();
    login(r.store);
    let detailReads = 0;
    r.env.reply = (p, url) => {
      if (isDetailUrl(url)) { detailReads++; return detailReply({ id: "123", owner: "42", name: "旧名" }); }
      return { code: 403, message: "无权限操作该歌单" };
    };
    const args = { id: "123", name: "新名" };
    await assert.rejects(r.plugin[fn](args), (e) => e.code === "failed" && /无权限操作该歌单/.test(e.message));
    assert.equal(writeCount(r), 1);
    assert.equal(detailReads, 1, "no verification read after definite rejection");
    assert.equal(r.env.invalidated.length, 0);
  }
  const pre = await createRuntime();
  login(pre.store);
  pre.env.reply = () => ({ __throw: timeoutError() });
  await assert.rejects(pre.plugin.renamePlaylist({ id: "123", name: "新名" }), (e) => e.code === "failed");
  assert.equal(writeCount(pre), 0);
  assert.equal(pre.env.invalidated.length, 0);
  const auth = await createRuntime();
  login(auth.store);
  let detailReads = 0;
  auth.env.reply = (p, url) => {
    if (isDetailUrl(url)) { detailReads++; return detailReply({ id: "123", owner: "42", name: "旧名" }); }
    return { code: 301 };
  };
  await assert.rejects(auth.plugin.renamePlaylist({ id: "123", name: "新名" }), (e) => e.code === "signIn");
  assert.equal(writeCount(auth), 1);
  assert.equal(detailReads, 1);
  assert.equal(auth.env.invalidated.length, 0);
});
test("M3 outcomes: lost response or unreadable JSON verified by readback, at most one write", async () => {
  const r = await createRuntime();
  login(r.store);
  let phase = "preflight";
  let detailReads = 0;
  r.env.reply = (p, url) => {
    if (isDetailUrl(url)) {
      detailReads++;
      return detailReply({ id: "123", owner: "42", name: phase !== "preflight" ? "确认名" : "旧名" });
    }
    phase = "post";
    return { __throw: timeoutError() };
  };
  await r.plugin.renamePlaylist({ id: "123", name: "确认名" });
  assert.equal(writesTo(r, "/eapi/playlist/update/name").length, 1, "write never replayed");
  assert.equal(detailReads, 2, "one preflight + one confirming verify read");
  assert.ok(r.env.invalidated.length > 0);
  assert.deepEqual(r.env.invalidPaths, []);
  const j = await createRuntime();
  login(j.store);
  j.env.fetchImpl = async (req) => {
    if (isDetailUrl(req.url)) {
      const done = writesTo(j, "/eapi/playlist/update/name").length > 0;
      return okResponse(detailReply({ id: "123", owner: "42", name: done ? "确认名" : "旧名" }));
    }
    return { ok: true, status: 200, headers: { getSetCookie: () => [] }, json: async () => { throw new SyntaxError("truncated json"); } };
  };
  await j.plugin.renamePlaylist({ id: "123", name: "  确认名  " });
  assert.equal(writesTo(j, "/eapi/playlist/update/name").length, 1);
  assert.equal(writesTo(j, "/eapi/playlist/update/name")[0].payload.name, "确认名");
  assert.deepEqual(j.env.invalidPaths, []);
});
test("M3 outcomes: inconclusive verification throws unconfirmed with preserved flags and single write", async () => {
  const verifyBodies = [
    () => detailReply({ id: "123", owner: "42", name: "旧名" }),
    () => detailReply({ id: "123", owner: "99", name: "新名" }),
    () => detailReply({ id: "123", owner: "88", name: "新名" }),
    () => detailReply({ id: "999", owner: "42", name: "新名" }),
  ];
  for (const makeBody of verifyBodies) {
    const r = await createRuntime();
    login(r.store);
    let writes = 0;
    r.env.reply = (p, url) => {
      if (!isDetailUrl(url)) { writes++; return { __throw: timeoutError() }; }
      return writes > 0 ? makeBody() : detailReply({ id: "123", owner: "42", name: "旧名" });
    };
    await assert.rejects(r.plugin.renamePlaylist({ id: "123", name: "新名" }), (e) => e.code === "failed" && e.outcomeUnknown === true && e.timedOut === true && /未确认/.test(e.message));
    assert.equal(writes, 1);
    assert.ok(r.env.requests.filter((q) => isDetailUrl(q.url)).length <= 3);
    assert.equal(r.env.invalidated.length, 0);
  }
  const rn = await createRuntime();
  login(rn.store);
  let rw = 0;
  rn.env.reply = (p, url) => {
    if (!isDetailUrl(url)) { rw++; return { __throw: timeoutError() }; }
    return rw > 0 ? detailReply({ id: "123", owner: "99", name: "旧名" }) : detailReply({ id: "123", owner: "42", name: "旧名" });
  };
  await assert.rejects(rn.plugin.renamePlaylist({ id: "123", name: "新名" }), (e) => e.outcomeUnknown === true);
  assert.equal(rw, 1);
  assert.equal(rn.env.invalidated.length, 0);
  const vt = await createRuntime();
  login(vt.store);
  let vw = 0;
  vt.env.reply = (p, url) => {
    if (!isDetailUrl(url)) { vw++; return { __throw: timeoutError() }; }
    if (vw > 0) return { __throw: timeoutError() };
    return detailReply({ id: "123", owner: "42", name: "旧名" });
  };
  await assert.rejects(vt.plugin.renamePlaylist({ id: "123", name: "新名" }), (e) => e.outcomeUnknown === true && e.timedOut === true);
  assert.equal(vw, 1);
  assert.equal(vt.env.requests.filter((q) => isDetailUrl(q.url)).length, 3, "at most 2 verification passes");
});
test("M3 timing: 8s verification budget cuts verification passes short", async () => {
  const r = await createRuntime();
  login(r.store);
  let detailCalls = 0;
  let writeCalls = 0;
  r.env.reply = (p, url) => {
    if (isDetailUrl(url)) {
      detailCalls++;
      if (detailCalls === 1) return detailReply({ id: "123", owner: "42", name: "旧名" });
      r.env.now += 7950;
      return detailReply({ id: "123", owner: "42", name: "旧名" });
    }
    writeCalls++;
    r.env.now += 100;
    return { __throw: timeoutError() };
  };
  await assert.rejects(r.plugin.renamePlaylist({ id: "123", name: "新名" }), (e) => e.outcomeUnknown === true);
  assert.equal(writeCalls, 1);
  assert.equal(detailCalls, 2, "second verification pass not scheduled once verify budget is exhausted");
});
test("M3 session safety: switch during write stops verification and cache cleanup", async () => {
  const r = await createRuntime();
  login(r.store, "42", "A");
  let wrote = false;
  r.env.reply = (p, url) => {
    if (isDetailUrl(url)) return detailReply({ id: "123", owner: "42", name: wrote ? "新名" : "旧名" });
    wrote = true;
    login(r.store, "43", "B", 1);
    return { __throw: timeoutError() };
  };
  await assert.rejects(r.plugin.renamePlaylist({ id: "123", name: "新名" }), (e) => e.code === "signIn");
  assert.equal(writeCount(r), 1);
  assert.equal(r.env.invalidated.length, 0);
  assert.equal(String(r.store.get("account").id), "43");
});
// ── Create & rename ──
test("M3 create: direct Playlist return, trusted ID lookup and exact privacy/type payload", async () => {
  const r = await createRuntime();
  login(r.store);
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/playlist/create")) {
      assert.equal(p.privacy, "0");
      assert.equal(p.type, "NORMAL");
      assert.equal(p.name, "新歌单");
      return { code: 200, id: 555, playlist: { id: 555, name: "新歌单", trackCount: 0, creator: { userId: 42, nickname: "测试用户" } } };
    }
    if (isDetailUrl(url)) return detailReply({ id: "555", name: "新歌单", owner: "42" });
    throw new Error(`unexpected url ${url}`);
  };
  const pl = await r.plugin.createPlaylist({ name: "  新歌单  " });
  assert.equal(pl.id, "555");
  assert.equal(pl.name, "新歌单");
  assert.equal(pl.mine, true);
  assert.equal(pl.fixed, false);
  assert.equal(pl.trackCount, 0);
  assert.ok(Array.isArray(pl.tracks));
  assert.equal(pl.tracks.length, 0);
  assert.equal("playlist" in pl, false);
  assert.deepEqual(r.env.invalidPaths, []);
  assert.ok(r.env.invalidated.some((paths) => Array.isArray(paths) && paths.includes("playlist/555") && paths.includes("library/playlists")));
  const r2 = await createRuntime();
  login(r2.store);
  const forty = "字".repeat(40);
  r2.env.reply = (p, url) => url.endsWith("/eapi/playlist/create") ? { code: 200, id: 556 } : detailReply({ id: "556", name: forty, owner: "42" });
  const pl2 = await r2.plugin.createPlaylist({ name: forty });
  assert.equal(pl2.id, "556");
  assert.equal(pl2.name, forty);
});
test("M3 create: no guessed ID on lost response, missing/unsafe ID or contradictory ownership", async () => {
  const r = await createRuntime();
  login(r.store);
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/playlist/create")) return { __throw: timeoutError() };
    if (url.endsWith("/eapi/user/playlist")) return { code: 200, more: false, playlist: [{ id: 999, name: "同名", creator: { userId: 42 } }] };
    return detailReply({ id: "999", name: "同名", owner: "42" });
  };
  await assert.rejects(r.plugin.createPlaylist({ name: "同名" }), (e) => e.outcomeUnknown === true && e.timedOut === true && /未确认/.test(e.message));
  assert.equal(writesTo(r, "/eapi/playlist/create").length, 1);
  assert.equal(writesTo(r, "/eapi/playlist/manipulate/tracks").length, 0, "no add call with guessed ID");
  assert.equal(r.env.invalidated.length, 0);
  for (const bad of [{ code: 200 }, { code: 200, id: 0 }, { code: 200, id: "01" }, { code: 200, id: 9007199254740992 }]) {
    const t = await createRuntime();
    login(t.store);
    t.env.reply = (p, url) => url.endsWith("/eapi/playlist/create") ? bad : detailReply({ id: "1", owner: "42" });
    await assert.rejects(t.plugin.createPlaylist({ name: "测试名" }), (e) => e.outcomeUnknown === true);
    assert.equal(writesTo(t, "/eapi/playlist/create").length, 1);
    assert.equal(writesTo(t, "/eapi/playlist/manipulate/tracks").length, 0);
  }
  const conflict = await createRuntime();
  login(conflict.store);
  conflict.env.reply = (p, url) => url.endsWith("/eapi/playlist/create") ? { code: 200, id: 777 } : detailReply({ id: "777", name: "名字", owner: "99" });
  await assert.rejects(conflict.plugin.createPlaylist({ name: "名字" }), (e) => e.outcomeUnknown === true);
  assert.equal(writesTo(conflict, "/eapi/playlist/manipulate/tracks").length, 0);
  assert.equal(conflict.env.invalidated.length, 0);
  const okResp = await createRuntime();
  login(okResp.store);
  okResp.env.reply = (p, url) => url.endsWith("/eapi/playlist/create")
    ? { code: 200, playlist: { id: "778", name: "名字", trackCount: 0, creator: { userId: 42 } } }
    : { __throw: timeoutError() };
  const pl = await okResp.plugin.createPlaylist({ name: "名字" });
  assert.equal(pl.id, "778");
  assert.equal(pl.mine, true);
});
test("M3 create: stock CreatePlaylistWith partial outcome — failed track add never recreates list or repeats add", async () => {
  const r = await createRuntime();
  login(r.store);
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/playlist/create")) return { code: 200, id: 900, playlist: { id: 900, name: "部分成功歌单", trackCount: 0, creator: { userId: 42 } } };
    if (isDetailUrl(url)) return detailReply({ id: "900", name: "部分成功歌单", owner: "42", trackIds: [] });
    if (url.endsWith("/eapi/playlist/manipulate/tracks")) return { code: 403, message: "添加歌曲被拒" };
    throw new Error(`unexpected ${url}`);
  };
  const pl = await r.plugin.createPlaylist({ name: "部分成功歌单" });
  await assert.rejects(r.plugin.addToPlaylist({ id: pl.id, trackIds: ["101"] }), (e) => e.code === "failed");
  assert.equal(writesTo(r, "/eapi/playlist/create").length, 1);
  assert.equal(writesTo(r, "/eapi/playlist/manipulate/tracks").length, 1);
  assert.equal(pl.id, "900");
});
// ── Serialization, queues, concurrency & stale protection ──
test("M3 queues: add/remove and rename share per-playlist serialization; expired waiter never dispatches", async () => {
  const r = await createRuntime();
  login(r.store);
  const holdWrite = deferred();
  let firstWriteSeen = false;
  r.env.fetchImpl = async (req) => {
    if (isDetailUrl(req.url)) return okResponse(detailReply({ id: req.payload.id, name: "原名", owner: "42", subscribed: false, trackIds: ["1"] }));
    if (req.url.endsWith("/eapi/playlist/manipulate/tracks")) {
      firstWriteSeen = true;
      await holdWrite.promise;
      return okResponse({ code: 200 });
    }
    return okResponse({ code: 200 });
  };
  const addPromise = r.plugin.addToPlaylist({ id: "7", trackIds: ["9"] });
  await tick();
  assert.equal(firstWriteSeen, true);
  const countBeforeRename = r.env.requests.length;
  const renamePromise = r.plugin.renamePlaylist({ id: "7", name: "改名" });
  await tick();
  assert.equal(r.env.requests.length, countBeforeRename, "rename queued behind membership write");
  assert.equal(writesTo(r, "/eapi/playlist/update/name").length, 0);
  holdWrite.resolve();
  await addPromise;
  await renamePromise;
  assert.equal(writesTo(r, "/eapi/playlist/update/name").length, 1, "rename proceeds after add completes");
  // Expired waiter in queue never dispatches later.
  const r2 = await createRuntime();
  login(r2.store);
  const hold2 = deferred();
  let firstWriteStarted = false;
  r2.env.fetchImpl = async (req) => {
    if (isDetailUrl(req.url)) return okResponse(detailReply({ id: req.payload.id, name: "原名", owner: "42", trackIds: ["1"] }));
    if (req.url.endsWith("/eapi/playlist/manipulate/tracks")) {
      firstWriteStarted = true;
      await hold2.promise;
      return okResponse({ code: 200 });
    }
    return okResponse({ code: 200 });
  };
  const slowAdd = r2.plugin.addToPlaylist({ id: "7", trackIds: ["9"] });
  await tick();
  assert.equal(firstWriteStarted, true);
  const queuedRename = r2.plugin.renamePlaylist({ id: "7", name: "不应发送" });
  const renameOutcome = queuedRename.catch((e) => e);
  await tick();
  r2.env.now += 6000;
  hold2.resolve();
  await slowAdd;
  const err = await renameOutcome;
  assert.ok(err && err.timedOut === true, `expected timeout error, got ${err && err.message}`);
  assert.equal(writesTo(r2, "/eapi/playlist/update/name").length, 0);
  assert.equal(writesTo(r2, "/eapi/playlist/manipulate/tracks").length, 1);
});
test("M3 queues: session change while queued stops dispatch; creation queue separate from playlist queue", async () => {
  const r = await createRuntime();
  login(r.store, "42", "A");
  const hold = deferred();
  r.env.fetchImpl = async (req) => {
    if (isDetailUrl(req.url)) return okResponse(detailReply({ id: req.payload.id, name: "原名", owner: "42", subscribed: false, trackIds: ["1"] }));
    if (req.url.endsWith("/eapi/playlist/manipulate/tracks")) {
      await hold.promise;
      return okResponse({ code: 200 });
    }
    return okResponse({ code: 200 });
  };
  const addP = r.plugin.addToPlaylist({ id: "7", trackIds: ["9"] });
  await tick();
  const renameP = r.plugin.renamePlaylist({ id: "7", name: "改名" });
  const renameOutcome = renameP.catch((e) => e);
  await tick();
  login(r.store, "43", "B", 2);
  hold.resolve();
  await addP.catch(() => {});
  const err = await renameOutcome;
  assert.equal(err.code, "signIn");
  assert.equal(writesTo(r, "/eapi/playlist/update/name").length, 0);
  // Creation queue separate from playlist queue
  const r2 = await createRuntime();
  login(r2.store);
  const createHold = deferred();
  let createStarted = false;
  r2.env.fetchImpl = async (req) => {
    if (isDetailUrl(req.url)) return okResponse(detailReply({ id: req.payload.id, name: req.payload.id === "555" ? "新单" : "旧名", owner: "42" }));
    if (req.url.endsWith("/eapi/playlist/create")) {
      createStarted = true;
      await createHold.promise;
      return okResponse({ code: 200, id: 555, playlist: { id: 555, name: "新单", creator: { userId: 42 } } });
    }
    return okResponse({ code: 200 });
  };
  const createP = r2.plugin.createPlaylist({ name: "新单" });
  await tick();
  assert.equal(createStarted, true);
  await r2.plugin.renamePlaylist({ id: "77", name: "可并行改名" });
  assert.equal(writesTo(r2, "/eapi/playlist/update/name").length, 1);
  assert.equal(writesTo(r2, "/eapi/playlist/create").length, 1);
  createHold.resolve();
  const createdPl = await createP;
  assert.equal(createdPl.id, "555");
});
test("M3 queues: concurrent same-name creations return distinct provider IDs; previous failure not poisonous", async () => {
  const r = await createRuntime();
  login(r.store);
  let nextId = 600;
  r.env.reply = (p, url) => {
    if (url.endsWith("/eapi/playlist/create")) {
      nextId++;
      return { code: 200, playlist: { id: nextId, name: p.name, creator: { userId: 42 } } };
    }
    return detailReply({ id: String(p.id), name: "同名", owner: "42" });
  };
  const [a, b] = await Promise.all([r.plugin.createPlaylist({ name: "同名" }), r.plugin.createPlaylist({ name: "同名" })]);
  assert.notEqual(a.id, b.id);
  assert.ok(["601", "602"].includes(a.id) && ["601", "602"].includes(b.id));
  const r2 = await createRuntime();
  login(r2.store);
  let attempt = 0;
  r2.env.reply = (p, url) => {
    if (url.endsWith("/eapi/playlist/create")) {
      attempt++;
      if (attempt === 1) return { __throw: timeoutError() };
      return { code: 200, playlist: { id: 902, name: p.name, creator: { userId: 42 } } };
    }
    return detailReply({ id: "902", name: "同名", owner: "42" });
  };
  const first = r2.plugin.createPlaylist({ name: "同名" });
  const second = r2.plugin.createPlaylist({ name: "同名" });
  await assert.rejects(first, (e) => e.outcomeUnknown === true);
  const secondResult = await second;
  assert.equal(secondResult.id, "902");
  assert.equal(attempt, 2);
});
test("M3 stale protection: in-flight pre-mutation detail load cannot restore old count after rename/save", async () => {
  const r = await createRuntime();
  login(r.store);
  const holdDetail = deferred();
  let blockFullDetail = false;
  r.env.fetchImpl = async (req) => {
    if (isDetailUrl(req.url) && req.payload.n === 0) {
      const serverName = writesTo(r, "/eapi/playlist/update/name").length > 0 ? "新名" : "旧名";
      return okResponse(detailReply({ id: req.payload.id, name: serverName, owner: "42" }));
    }
    if (isDetailUrl(req.url) && req.payload.n === 1000) {
      if (blockFullDetail) await holdDetail.promise;
      return okResponse({
        code: 200,
        playlist: { id: 77, name: "旧名", specialType: 0, creator: { userId: 42 }, trackCount: 2, trackIds: [{ id: 1 }, { id: 2 }], tracks: [{ id: 1, name: "a", ar: [], al: {} }, { id: 2, name: "b", ar: [], al: {} }] },
      });
    }
    return okResponse({ code: 200 });
  };
  await r.plugin.playlist({ id: "77" });
  assert.ok(r.store.get("playlistCounts.v2"));
  blockFullDetail = true;
  const slowLoad = r.plugin.playlist({ id: "77" });
  await tick();
  await r.plugin.renamePlaylist({ id: "77", name: "新名" });
  const afterMutationCounts = r.store.get("playlistCounts.v2");
  assert.ok(!afterMutationCounts?.records?.["42:0"]?.["77"]);
  holdDetail.resolve();
  await slowLoad;
  const finalCounts = r.store.get("playlistCounts.v2");
  assert.ok(!finalCounts?.records?.["42:0"]?.["77"], "stale count override was not restored by late pre-mutation load");
  assert.deepEqual(r.env.invalidPaths, []);
});

test("Only a confirmed last removal hides matching song artwork on fresh editable views", async () => {
  for (const mode of ["automatic", "custom", "failure", "renewal"]) {
    const r = await createRuntime();
    login(r.store);
    let count = 2;
    const cover = "https://p1.music.126.net/" + (mode === "custom" ? "custom" : "song") + ".jpg";
    r.env.reply = (_, url) => {
      const tracks = Array.from({ length: count }, (_, i) => ({ id: i + 1, al: { picUrl: "http://p1.music.126.net/song.jpg" } }));
      const playlist = { id: 77, userId: 42, specialType: 0, trackCount: count, tracks, trackIds: tracks, coverImgUrl: cover };
      if (url.endsWith("/playlist/detail")) return { code: 200, playlist };
      if (url.endsWith("/user/playlist")) return { code: 200, playlist: [playlist], more: false };
      if (url.endsWith("/user/detail/42")) return { code: 200, profile: { userId: 42, nickname: "User" } };
      if (url.endsWith("/manipulate/tracks") && count === 1 && mode === "failure") return { code: 403 };
      return { code: 200 };
    };
    const detail = () => r.plugin.playlist({ id: "77" });
    assert.equal((await detail()).imageUrl, cover);
    await r.plugin.removeFromPlaylist({ id: "77", trackIds: ["2"] });
    count = 1;
    assert.equal((await detail()).imageUrl, cover);
    const removal = r.plugin.removeFromPlaylist({ id: "77", trackIds: ["1"] });
    if (mode === "failure") await assert.rejects(removal);
    else await removal;
    if (mode === "renewal") login(r.store, "42", "User", 1);
    count = 0;
    for (const card of [await detail(), (await r.plugin.playlists())[0], (await r.plugin.profile()).playlists[0]]) {
      assert.equal(card.imageUrl, mode === "automatic" ? undefined : cover, mode);
      assert.equal(card.images, undefined);
    }
    await r.plugin.addToPlaylist({ id: "77", trackIds: ["1"] });
    count = 1;
    assert.equal((await detail()).imageUrl, cover);
    assert.equal(r.env.requests.filter(q => q.url.endsWith("/manipulate/tracks")).length, 3);
  }
});
