import { t } from "../i18n.js";
import { applyKnownPlaylistCount } from "./playlistCounts.js";

// Provisional resource budget for a single YPM call (30 s function deadline,
// 128 MB QuickJS heap). 12,000 modelled tracks stay below the measured heap
// budget; 20,000 is split into independent read-only volumes. The benchmark in
// docs/verification reports the measurements and the remaining on-device check.
export const MAX_FULL_PLAYLIST_TRACKS = 12000;
export const VOLUME_MAX_TRACKS = 4000;
const VOLUME_PREFIX = "netease-volume:";

export function volumeId(playlistId, part) {
  return `${VOLUME_PREFIX}${playlistId}:${part}`;
}

export function parseVolumeId(value) {
  if (typeof value !== "string") return null;
  const match = /^netease-volume:(\d+):(\d+)$/.exec(value);
  if (!match) return null;
  const part = Number(match[2]);
  if (!Number.isSafeInteger(part) || part < 1) return null;
  return { playlistId: match[1], part };
}

export function isVolumeId(value) {
  return Boolean(parseVolumeId(value));
}

// Balanced slices keep the last volume from being a one-song stub. Every
// index preserves ascending original positions and starts at zero in its slice.
export function partitionTracks(total, max = VOLUME_MAX_TRACKS) {
  const count = Math.max(0, Math.floor(Number(total) || 0));
  if (!count) return [];
  const parts = Math.ceil(count / max);
  const base = Math.floor(count / parts);
  let extra = count % parts;
  let offset = 0;
  return Array.from({ length: parts }, (_, index) => {
    const size = base + (extra > 0 ? 1 : 0);
    if (extra > 0) extra--;
    const part = { part: index + 1, parts, offset, count: size };
    offset += size;
    return part;
  });
}

export function volumeName(playlist, part, parts) {
  return t("{name}（第 {part}/{total} 卷）", { name: playlist.name, part, total: parts });
}

export function volumeSubtitle(part) {
  return t("只读分卷 · {from}–{to} / 共 {count} 首", { from: part.offset + 1, to: part.offset + part.count, count: part.count });
}

export function volumeDescription(part) {
  return t("原歌单超过完整加载上限，按原歌单顺序只读分卷，不改动云端歌单。第 {part}/{total} 卷", { part: part.part, total: part.parts });
}

// Card expansion is the read-only volume entry that works with the official
// YPM 3.2.0 Playlist[] / playlist({id}) contracts: each volume is an ordinary
// card whose synthetic ID is resolved locally by playlist() without touching
// the cloud playlist. Fixed playlists (Liked Songs) use their dedicated paged
// implementation and are never expanded here.
export function splitPlaylistCards(playlist) {
  playlist = applyKnownPlaylistCount(playlist);
  if (!playlist || playlist.fixed || !/^\d+$/.test(String(playlist.id || ""))) return playlist ? [playlist] : [];
  const total = Number(playlist.trackCount) || 0;
  if (total <= MAX_FULL_PLAYLIST_TRACKS) return [playlist];
  const layout = partitionTracks(total);
  return layout.map((part) => ({
    ...playlist,
    id: volumeId(playlist.id, part.part),
    name: volumeName(playlist, part.part, part.parts),
    subtitle: volumeSubtitle(part),
    description: volumeDescription(part),
    trackCount: part.count,
    mine: false,
    saved: false,
    fixed: true,
    volume: { playlistId: String(playlist.id), part: part.part, parts: part.parts, offset: part.offset, count: part.count, total },
  }));
}
