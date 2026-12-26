// Port of the 19 independent acceptance checks (QA01–QA17, with two QA06 codes and two QA15 ops).
// Original independent file is retained unmodified as baseline evidence outside the repo.
// QA01, QA05 and QA07 are revised per the final repair plan to assert intended display behavior.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRuntime, json, login, timeoutError } from "./helpers/vm-runtime.mjs";
// ── Shared fixtures ──
const pl = (id = "77", uid = 42, extra = {}) => ({ id, creator: { userId: uid }, name: "A", specialType: 0, trackCount: 0, subscribed: false, ...extra });
const detail = (playlist) => ({ code: 200, playlist });
async function setup(reply) {
  const r = await createRuntime();
  login(r.store);
  r.env.reply = (body, url) => reply(new URL(url).pathname.slice(5), body, r);
  return r;
}
function profileSetup(page, counts = {}) {
  return setup((path, b, r) => {
    if (path === "/v1/user/detail/42") return { code: 200, profile: { userId: 42, nickname: "A" }, level: 7 };
    if (path === "/subcount") return { code: 200, ...counts };
    if (path === "/user/playlist") return { code: 200, ...page };
    return { code: 200 };
  });
}
const writeCount = (r) => r.env.requests.filter((x) => /\/playlist\/(subscribe|unsubscribe|create|update|manipulate|remove)/.test(x.url)).length;
// ── QA01–QA05 (R3 revised expectations) ──
test("QA01 (revised): profile tile equals Library mine card identities and counts (incl. fixed liked, excl. volumes)", async () => {
  const rows = [pl(), pl("78", 42, { specialType: 5 }), pl("79", 42, { trackCount: 12001 }), pl("80", 43)];
  const r = await profileSetup({ playlist: rows, more: false });
  const p = await r.plugin.profile();
  const library = await r.plugin.playlists();
  const tile = p.stats.find((x) => x.link === "playlists");
  assert.equal(tile.label, "自建歌单");
  assert.equal(tile.value, library.filter((x) => x.mine).length);
  assert.equal(tile.value, 2);
  assert.equal(library.filter((x) => x.mine).length, 2);
  assert.ok(library.find((x) => x.id === "78").fixed);
  // Non-system preview excludes fixed liked card; statistic is independent of preview slice.
  assert.ok(!p.playlists.find((x) => x.id === "78"));
});
test("QA02: missing owner evidence must not produce a profile-owned card or mine:true count", async () => {
  const r = await profileSetup({ playlist: [{ id: "77", specialType: 0, subscribed: true }], more: false });
  const p = await r.plugin.profile();
  assert.equal((p.playlists || []).length, 0);
  assert.equal(p.stats.find((s) => s.link === "playlists").value, 0);
  const library = await r.plugin.playlists();
  assert.equal(library.filter((x) => x.mine).length, 0);
});
test("QA03: a contradictory total must suppress the numeric playlist tile", async () => {
  const r = await profileSetup({ playlist: [pl()], more: false, total: 3 });
  const p = await r.plugin.profile();
  assert.ok(!p.stats?.some((x) => x.link === "playlists"));
});
test("QA04: profile supplies up to 24 preview cards independently of tile total and host 8-card limit", async () => {
  const r = await profileSetup({ playlist: Array.from({ length: 26 }, (_, i) => pl(String(i + 1))), more: false });
  const p = await r.plugin.profile();
  assert.equal(p.playlists.length, 24);
  assert.equal(p.stats.find((s) => s.link === "playlists").value, 26);
  const library = await r.plugin.playlists();
  assert.equal(library.filter((x) => x.mine).length, 26);
});
test("QA05 (revised): unknown tag counts never become native zero badges; verified counts incl. zero survive", async () => {
  const r = await setup(() => detail(pl("77", 42, { description: "原文", tags: ["Rock", { name: "Live", count: 3 }, { name: "Zero", count: 0 }] })));
  const p = await r.plugin.playlist({ id: "77" });
  assert.deepEqual(json(p.tags), [{ name: "Live", count: 3 }, { name: "Zero", count: 0 }]);
  assert.ok(!p.tags.some((t) => t.name === "Rock"), "uncounted name not emitted as native tag badge");
  assert.ok(p.description.includes("Rock") && p.description.startsWith("原文"), "uncounted name preserved in plain text description line");
});
// ── QA06 + preflight extension (R4) ──
for (const code of [-462, 405]) {
  test(`QA06: provider verification ${code} on write stops after one rename write with no replay/cleanup`, async () => {
    const r = await setup((path) => path === "/v6/playlist/detail" ? detail(pl("77", 42, { name: "旧" })) : { code });
    await assert.rejects(r.plugin.renamePlaylist({ id: "77", name: "新名" }), (e) => e.code === "failed" && !e.retryable);
    assert.equal(writeCount(r), 1);
    assert.equal(r.env.requests.length, 2);
    assert.equal(r.env.invalidated.length, 0);
  });
  test(`QA06 (preflight): provider verification ${code} on preflight produces zero writes`, async () => {
    const r = await setup(() => ({ code }));
    await assert.rejects(r.plugin.renamePlaylist({ id: "77", name: "新名" }), (e) => e.code === "failed" && !e.retryable);
    assert.equal(writeCount(r), 0);
    assert.equal(r.env.requests.length, 1);
    assert.equal(r.env.invalidated.length, 0);
  });
}
// ── QA07–QA17 ──
test("QA07 (revised): removal never injects stale generated count into editable description; provider text kept", async () => {
  let ids = [1, 2];
  const r = await setup((path) => {
    if (path === "/playlist/manipulate/tracks") { ids = [1]; return { code: 200 }; }
    return detail(pl("77", 42, { description: "作者原文", trackCount: ids.length, trackIds: ids.map((id) => ({ id })), tracks: ids.map((id) => ({ id, name: "Test", ar: [], al: {} })) }));
  });
  const cached = await r.plugin.playlist({ id: "77" });
  await r.plugin.removeFromPlaylist({ id: "77", trackIds: ["2"] });
  const fresh = await r.plugin.playlist({ id: "77" });
  assert.equal(cached.description, "作者原文");
  assert.equal(fresh.description, "作者原文", "no generated 共 X 首 text injected into editable description");
  assert.equal(cached.tracks.length, 2);
  assert.equal(fresh.tracks.length, 1);
  assert.equal(fresh.trackCount, 1);
});
test("QA08: missing detail after a removal timeout cannot confirm removal", async () => {
  const r = await setup((path) => path === "/playlist/manipulate/tracks" ? { __throw: timeoutError() } : { code: 200 });
  await assert.rejects(r.plugin.removeFromPlaylist({ id: "77", trackIds: ["2"] }));
  assert.equal(r.env.invalidated.length, 0);
});
test("QA09: conflicting create response and detail owners block host auto-add", async () => {
  const r = await setup((path) => path === "/playlist/create" ? detail(pl()) : detail(pl("77", 99)));
  await assert.rejects(r.plugin.createPlaylist({ name: "A" }));
  assert.equal(r.env.invalidated.length, 0);
});
test("QA10: a fixed liked playlist ID must not be returned from create as editable", async () => {
  const r = await setup(() => detail(pl("77", 42, { specialType: 5 })));
  await assert.rejects(r.plugin.createPlaylist({ name: "A" }));
  assert.equal(r.env.invalidated.length, 0);
});
test("QA11: an empty JSON object cannot by itself confirm a rename", async () => {
  const rn = await setup((path) => path === "/v6/playlist/detail" ? detail(pl("77", 42, { name: "旧" })) : {});
  await assert.rejects(rn.plugin.renamePlaylist({ id: "77", name: "新名" }));
  assert.equal(rn.env.invalidated.length, 0);
});
test("QA12: a preflight completing after its 5 s deadline cannot dispatch rename", async () => {
  const r = await setup((path, b, ctx) => {
    if (path === "/v6/playlist/detail") { ctx.env.now += 5100; return detail(pl()); }
    return { code: 200 };
  });
  await r.plugin.renamePlaylist({ id: "77", name: "B" }).catch(() => {});
  assert.equal(writeCount(r), 0);
});
test("QA13: a queued add must not fire after a long blocked predecessor", async () => {
  const r = await setup(() => ({ code: 200 }));
  let release;
  const wait = new Promise((done) => { release = done; });
  const locked = r.modNs("core/playlistShared.js").enqueuePlaylistWrite("42:0", "77", () => wait);
  const add = r.plugin.addToPlaylist({ id: "77", trackIds: ["2"] }).catch(() => {});
  await new Promise((done) => setImmediate(done));
  r.env.now += 31000;
  release();
  await Promise.all([locked, add]);
  assert.equal(writeCount(r), 0);
});
test("QA14: a session switch after a membership timeout must prevent cross-session reads", async () => {
  const r = await setup((path, b, ctx) => {
    if (path === "/playlist/manipulate/tracks") { login(ctx.store, "99", "B", 1); return { __throw: timeoutError() }; }
    return detail(pl("77", 99, { trackIds: [{ id: 2 }], trackCount: 1 }));
  });
  await r.plugin.addToPlaylist({ id: "77", trackIds: ["2"] }).catch(() => {});
  assert.equal(r.env.requests.length, 1);
});
for (const kind of ["similar", "hotSearches"]) {
  test(`QA15: ${kind} must limit the second request to the remaining 6 s`, async () => {
    const timeouts = [];
    const r = await setup((path, b, ctx) => {
      if (ctx.env.requests.length === 1) { ctx.env.now += 19000; return { code: 200, songs: [{ id: "88" }], data: [] }; }
      return { code: 200, songs: [], result: { hots: [] } };
    });
    r.context.AbortSignal = { timeout(ms) { timeouts.push(ms); return AbortSignal.timeout(ms); } };
    await r.plugin[kind]({ id: "77" }).catch(() => {});
    assert.ok(r.env.requests.length === 1 || timeouts[1] <= 6000, `Second timeout in ms: ${timeouts[1]}`);
  });
}
test("QA16: two malformed hot-search lists must not masquerade as confirmed empty data", async () => {
  const r = await setup(() => ({ code: 200, data: [{}], result: { hots: [{}] } }));
  await assert.rejects(r.plugin.hotSearches());
});
test("QA17: direct regular membership mutation invalidates the affected profile metadata", async () => {
  const r = await setup(() => ({ code: 200 }));
  await r.plugin.addToPlaylist({ id: "77", trackIds: ["2"] });
  assert.ok(r.env.invalidated.flat().includes("profile"));
});
