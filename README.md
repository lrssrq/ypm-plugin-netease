# NetEase Cloud Music for YesPlayMusic

English · [简体中文](README.zh-CN.md)

A community plugin for [YesPlayMusic](https://github.com/qier222/YesPlayMusic) **3.2.0 or later**. Search NetEase Cloud Music, play tracks with lyrics, read comments and manage your library. Playback depends on your account, region and music licenses.

## Install

1. Download the plugin ZIP or tar.gz from [Releases](https://github.com/lrssrq/ypm-plugin-netease/releases) and extract it.
2. In **Settings → Plugins → Install from Local Folder**, select the `ypm-plugin-netease` folder containing `plugin.json`.
3. Select NetEase Cloud Music as your music source. Scan the QR code with the NetEase Cloud Music app to access your library.

## Enhanced features

| Where | What you can do |
| --- | --- |
| Library | Like songs, save albums and follow artists. Browse each collection in its own tab. |
| Playlists | Choose **Create and add** from a song’s menu. Rename or delete your own playlists and add or remove songs. |
| Home and Discover | Open daily recommendations on Home and browse charts in Discover. **New albums** offers five filters including All, with up to 30 releases per page. |
| Search and playback | Explore trending searches and similar songs. Use the track menu to start Heartbeat or copy a song link. Read hot and recent comments or follow word-by-word lyrics. |
| Profile | Click your avatar for listening stats, top tracks and playlist previews. The plugin reports playback to NetEase for your listening history. |

**Cloud music.** Open **My cloud music** on Home to search, sort and play your tracks. Above 600 tracks, switch groups in Discover. In-playlist search, sorting and Play All apply to the current group. Use global search across groups by title, artist, album or filename. Try `cloud:Jay Chou sort:size-desc` to show larger files first.

**Settings.** In **Settings → Plugins → NetEase Cloud Music**, choose audio quality, hide lyric translations or select weekly or all-time rankings. Automatic tries weekly first and falls back to all-time only when the weekly request succeeds without usable tracks. Save and reopen your profile. Private rankings may be hidden. The plugin supports 17 interface languages.

## Limits and unavailable APIs

| Action | Availability |
| --- | --- |
| Save or unsave someone else’s playlist (`savePlaylist`) | Use the official NetEase app or website. NetEase can require security verification the plugin cannot complete. |
| Post, reply to or like comments (`postComment`, `likeComment`) | Read-only in the plugin because of verification requirements. Use NetEase for these actions. |
| Drag tracks to reorder a playlist (`movePlaylistTrack`) | Disabled because the API replaces the entire order and could overwrite changes from another device. |
| Mark a radio track as disliked (`dislike`) | Disabled because Private FM and Heartbeat handle this action differently. You can still unlike songs. |
| Edit cloud tracks or large playlist volumes | Cloud browsing is read-only. Playlists over 12,000 tracks open in read-only volumes of up to 4,000 tracks each. |

If a playlist edit returns `-462` or `405`, complete verification in the official app. **Deleting a playlist also deletes it from your NetEase account.** Check the account before retrying an uncertain operation.

### Display issues in YPM 3.2.0

- If hearts are missing after a restart, open **Liked Songs** once. Newly liked songs may take a moment to appear in Library.
- After removing a track, the open playlist may retain its old cover even after the Library card updates. Try reopening the playlist. For empty playlists, the plugin keeps the image if it cannot confirm that it came from the removed track.

**Keep `plugin-data` private.** It contains sign-in cookies in plain text. Write-enabled AI or MCP clients can change or delete playlists without a confirmation dialog.

## Build from source

With Node.js 26 and Windows tar (bsdtar), run these commands from the repository root.

```sh
node --experimental-vm-modules --test --test-timeout=120000 "test/*.test.mjs"
node scripts/package-release.mjs
```

The build writes both archives and SHA-256 checksums to `dist/`. Pushing a new numeric tag such as `1.4.0` triggers GitHub Actions to test, package and publish a release with automatically generated notes.

[MIT](LICENSE) · [Upstream project](https://github.com/lymzzyh/ypm-plugin-netease) · [Third-party notices](THIRD_PARTY_NOTICES.md)
