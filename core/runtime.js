import { t } from "../i18n.js";

export const PAGE = 50;
export const COMMENT_PAGE = 20;
export const DAILY_PLAYLIST = /^daily-recommendations-\d{4}-\d{2}-\d{2}$/;
export const DAILY_RETRY_PLAYLIST = /^daily-recommendations-\d{4}-\d{2}-\d{2}-r[1-9]\d*$/;
// 宿主按歌单 ID 缓存详情；按网易云的日期换 ID，避免刷新首页后仍打开昨天的列表。
export const dailyPlaylistId = () => `daily-recommendations-${new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)}`;
// 重试卡每次生成新的不透明路由后缀，避开宿主可能已缓存的空/旧日推详情；仍保留日期根标识。
export const dailyPlaylistRetryId = (nonce) => `${dailyPlaylistId()}-r${Math.max(1, Math.floor(Number(nonce) || 1))}`;
export const isDailyPlaylistId = (value) => typeof value === "string" && (DAILY_PLAYLIST.test(value) || DAILY_RETRY_PLAYLIST.test(value));
export const LIKED_TTL = 30000;
export const LIKED_PAGE_TTL = 5 * 60 * 1000;
export const HEARTBEAT = "heartbeat";
export const ROAM = "roam";
export const PERSONAL_RADAR = "3136952023"; // 私人雷达歌单：官方的个性化雷达入口
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const offsetOf = (value) => Math.max(0, Math.floor(Number(value) || 0));
export const currentId = () => host.storage.get("account")?.id || "";
export const sessionKey = (userId) => `${userId}:${host.storage.get("sessionEpoch") || 0}`;
export const attachAdded = (track, added) => (track && added ? { ...track, added } : track);
// 「我喜欢的音乐」固定是 specialType 5；自己的歌单列表里 creator 就是本人，接口偶尔不返回 creator。
export const isLikedPlaylist = (x, userId) => Number(x?.specialType) === 5 && (!userId || !x?.creator?.userId || String(x.creator.userId) === String(userId));
