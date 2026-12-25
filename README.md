# NetEase Cloud Music · enhanced YPM maintenance fork

English · [简体中文](README.zh-CN.md)

A community NetEase Cloud Music source plugin for [YesPlayMusic](https://github.com/qier222/YesPlayMusic) (YPM) **3.2.0 or later**. It is not an official NetEase plugin. This is an independently maintained fork of [lymzzyh/ypm-plugin-netease](https://github.com/lymzzyh/ypm-plugin-netease), keeping plugin ID `netease`, official YPM and lightweight login/storage. The fork and upstream cannot be enabled side by side as separate sources.

Baseline: upstream **1.4.1** plus the enhanced fork changes. The manifest stays on the upstream version during development; the first standalone fork release will use **1.5.0**. The signed-in Home includes a read-only “My Cloud Music” playlist card, with whole-drive/grouped Cloud browsing, native in-playlist search and sorting, playlist caching, play reporting and 17 UI languages. The plugin remains lightweight with no external helper, Cookie encryption, process permission or comment writes.

## Installation

1. Use `ypm-plugin-netease-<version>.zip` (Windows/universal) or `.tar.gz` (macOS/Linux) from GitHub Releases, or build from source. Release archives contain runtime files and license/readme notices only—no tests, benchmark scripts or maintenance docs.
2. Back up any plugin data/session you need. In YPM **Settings → Plugins**, disable automatic updates, check the configured origin and use **Install from Local Folder…** on the `ypm-plugin-netease` directory containing `plugin.json`.
3. No system Node.js, Go or local-program permission is required by the plugin. **My Cloud Music** remains in plugin navigation; other pages use official YPM. Do not delete `plugin-data` during update/uninstall unless you intend to lose settings/session.
4. This fork does not declare an upstream repository in its manifest. If a host preference still points to `lymzzyh/ypm-plugin-netease`, remove that automatic-update origin so upstream cannot overwrite this fork.

**Live cookies are stored in plaintext in YPM's plugin-data directory.** Other processes able to read that directory can use the login. Do not commit, upload or share that directory/storage file. The plugin does not log cookies; requests go only to the listed NetEase hosts. Sign-out clears this plugin's cookies and increments `sessionEpoch` so old responses cannot restore them. Account switching, stale-write protection and concurrent Set-Cookie merging remain.

Ordinary NetEase business error text is redacted before display: values of cookies sent with the request (including URL-encoded forms), common cookie fields and Authorization values become `[redacted]`, so server echoes cannot leak credentials into UI text or error objects.

Every successful QR login, including same-account renewal, creates a new `sessionEpoch`. A late old-account verification returning either success or sign-in-expired cannot log out the newer session, and its late cookies cannot overwrite the renewed cookie. Liked IDs/timestamps/playlist/cover caches are bound to account+epoch and cleared on session renewal; stale responses cannot write them and the new account reads only its own likes. Playlist counts and in-flight load generations, artist-follow overrides and reporting outboxes are likewise isolated by account/epoch or per-account queue.

Within one session epoch, ordinary account verification merges only the cookie fields that its own response actually changed onto the latest stored jar: fields just refreshed by a concurrent search survive, and a field already holding a newer value is not overwritten by the late verification. Before an expired verification or failed QR flow rolls back/clears a session, it checks that current cookies and account are still the ones the flow started with. Newer refreshed cookies are preserved. Only a genuinely expired, unchanged session is signed out.

## Enhanced features

### Playlists, volumes and counts

- Normal playlists up to **12,000 tracks** load in full: details in ID batches of 500, at most four concurrent batches, original order and duplicates preserved. Above 12,000, card lists expand into **read-only volumes** of at most 4,000 tracks, balanced evenly. Volumes use local synthetic IDs and support full-volume/shuffle playback without sending cloud edits.
- Every size validates declared count, `trackIds` and first-page details; incomplete coverage fails explicitly. Successful ordinary playlist add/remove clears that playlist's count override, advances its in-flight load generation, clears volume state and refreshes relevant host caches. Definite failure preserves state; timeout reconciles read-only without repeating a write.
- Count records are account/session isolated with source count, remote version and a five-minute verification time. External edits, same-count replacements, expiry and late responses cannot overwrite newer results. Liked Songs prefers the current account's authoritative red-heart IDs. Its cover refreshes on a five-minute cadence, invalidates immediately after like/unlike, is cleared on sign-out/account switch/same-account renewal, and late cover responses cannot write back across sessions or invalidations. Successful like/unlike also asks YPM to invalidate host caches for `home`, `library/tracks`, `library/playlists` and the current liked playlist `playlist/<id>`, so re-entering pages reloads the updated liked list; failed writes do not invalidate caches. Because YPM 3.2.0 also retains playlist details in an in-process map that `host.cache.invalidate` does not evict, a successful like/unlike also advances an opaque liked-playlist route revision and in-flight load generation: reopening the liked playlist from refreshed Home/Library cards reaches the plugin under a new route and loads fresh tracks instead of the startup list.
- Concurrent loads for the same account+playlist coalesce only while requests genuinely overlap. A general playlist read retains no whole-playlist or track snapshot after the call completes; YPM's own detail cache handles ordinary reopen. Whenever YPM calls the plugin again it reads fresh playlist metadata and order and fills missing track details, so external appends, removals or same-count replacements cannot be hidden by a plugin old result.
- Detail descriptions show a first line `共 11,007 首` while retaining the original introduction; volume details show `本卷 4,000 首 · 全单 20,000 首 · 第 2/5 卷` and a read-only note. Official YPM renders trusted playlist author/count in search results; unknown counts are not fabricated as zero and search does not fetch per-item details.
- The volume threshold is a resource fallback, not a statement of NetEase's real playlist limit. Extreme sizes still require on-device resource acceptance.

### Cloud Drive and global search

- Cloud browsing and global search share `services/cloudIndex.js`: 50 rows per request, at most 3 concurrent requests, memory caching, same-account/session deduplication and expiry rebuild. Up to 600 tracks fully loaded are delivered as one native `songs` section (332 tracks = 7 requests); only YPM's native 12-row screen paging remains. Sorting covers the entire loaded drive and Play All uses the complete current ordering. Above 600 tracks, pages are grouped in blocks of 600 with Previous/Next Group; sorting/playback apply to that group only. Unknown totals/timeouts show only a confirmed contiguous range, label partial scope and offer Retry loading instead of claiming completeness. Legacy `cloud:`/`cloud-view:` routes map to the group containing their offset; new navigation uses versioned `cloud-v2:` routes to bypass old 50-row host caches.
- A signed-in Home mode card now opens a read-only “My Cloud Music” playlist (`cloud-drive`). It enters official YPM's normal playlist detail page, using the host's native Search in playlist, title/album sorting and Play All; the plugin adds no separate search box. For a complete drive of at most 600 tracks this is one read-only playlist over the whole drive. Larger drives split into read-only groups named “我的云盘 · 第 1/N 组”; native search/sort/Play All cover only the current group and the card and description state “Search, sorting and playback apply to this group only”, while cross-group search remains the global `cloud:` query. The Home card opens group 1 by default; remaining groups are entered through the grouped Discover → My Cloud page (the official playlist page has no custom group-navigation hook). Adding/removing/renaming is rejected with a clear read-only message; the Discover → My Cloud browse page remains available.
- Type `云盘 周杰伦`, `云盘:周杰伦` or `cloud:周杰伦` into global search to get personal Cloud Drive tracks. Both `search` and `suggest` intercept prefixes; other tabs are empty and private terms never reach public endpoints.
- Indexes are account/session isolated, 50 rows per page with at most three concurrent requests (332 rows = seven requests). Changing terms/pages/sort on one index does not refetch. A complete index matches title, artist, album and file name case-insensitively across all pages, then applies offset paging and sorting. Incomplete indexes search only indexed rows, report scope, temporarily disable cross-page sorting and resume later. Expiry/capacity changes rebuild; stale offline cache is labelled.
- Sort suffix examples: `云盘 周杰伦 sort:size-desc` (`default`, `added-desc`, `added-asc`, `size-desc`, `size-asc`, `name-asc`) or `云盘 周杰伦 排序:文件从大到小`. The old cloud keyword setting was removed and old values are ignored.
- No cloud upload, deletion or rematching is implemented.

### Play reporting

- Keeps start/end reporting nodes and counted-listen rules. Events are persisted before dispatch with explicit offline-queued, completed and unknown-result states.
- Only a proved-offline condition (request not dispatched) is retried with backoff. Timeouts, disconnected/lost responses, non-2xx or crash-interrupted sends never auto-resend: accept a few missed plays rather than double count.
- Outboxes are isolated per account and session epoch, bounded per account with state-based retention and only reporting metadata—not song names.

### Comment reads and followed artists

- Exports `library({ kind, offset })` for the official YPM 3.2.0 Library: `tracks` reuses liked-song paging, `albums` wraps saved albums as `{ albums, more }`, and unsupported kinds return empty pages without requests.

- Hot/latest comment reads, red hearts and embedded cloud lyrics remain. `postComment` and `likeComment` are **not exported**; no comment/reply/like write endpoint is requested. NetEase's device restriction on comment writes is outside a plugin's control.
- `followedArtists`/`followArtist` remain for paged followed artists and follow/unfollow, with detail/list sync, read-only timeout reconciliation, no state change on definite failure, stale-account response rejection and cache invalidation. Artist details and followed lists include `images.small/medium/large` (256/512/1024) square thumbnails while preserving original `imageUrl`; placeholder artist ID `0` normalizes to an empty ID.
- Real follow/unfollow still needs validation when the server permits writes; mocked acceptance is not reported as online write success.

### Retained compatibility

Home, daily recommendations, Heartbeat, search/suggestions, album/artist/playlist details, saved albums, quality fallback, word-level lyrics, translation hiding, **17 UI languages**, QR login/refresh/cancel and stale-request isolation.

## Limitations and acceptance

- Automated tests use isolated VM/mocked networks. Actual YPM global Cloud Drive search input/history/zoom, oversized volume rendering and real artist follow/unfollow still need manual acceptance.
- Synthetic benchmark figures are not exact QuickJS timings/memory. When official YPM hits its own `Playlists.Detail` cache it does not call the plugin.
- Locale dictionaries are checked against active source copy. Private machine details and development acceptance logs are not published here.
- Several language translations are machine-translated drafts and have not received native-speaker review; font, truncation and button layout need spot checks before release. The 600-track cloud grouping/full mode and real host cache paths still need on-device performance acceptance.

## Development and tests

YPM runs the plugin in QuickJS. Development tests only require Node.js; no Go toolchain or local helper is needed.

```sh
node --experimental-vm-modules --test --test-timeout=120000 test/*.test.mjs
node --expose-gc --experimental-vm-modules scripts/benchmark-playlists.mjs 10001 80
node --expose-gc --experimental-vm-modules scripts/benchmark-playlists.mjs 20000 80
node scripts/package-release.mjs
```

Packages are generated into local `dist/` (ignored by Git); `SHA256SUMS.txt` contains SHA-256 values for that build's two archives. Upload both archives and the checksum file to GitHub Releases when publishing.

Plugin API: [YesPlayMusic plugin guide](https://github.com/qier222/YesPlayMusic/blob/main/docs/plugins.md). Protocol reference: [NeteaseCloudMusicApiEnhanced](https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced). Attribution: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

[MIT](LICENSE).
