import { fail, id } from "../core/http.js";
import { t } from "../i18n.js";
import { HEARTBEAT } from "../core/runtime.js";

const songPageURL = (songId) => `https://music.163.com/song?id=${id(songId)}`;
const canCopySongLink = (track) =>
  (!track?.source || track.source === "netease") && /^0*[1-9]\d*$/.test(String(track?.id ?? ""));

export function trackMenu({ track } = {}) {
  const items = [
    { id: "heartbeat", title: t("从这里开始心动模式") },
    { id: "open-netease", title: t("在网易云音乐网页打开") },
  ];
  if (canCopySongLink(track)) items.push({ id: "copy-song-link", title: t("复制歌曲链接") });
  return items;
}

export function menuAction({ id: action, track }) {
  if (action === "heartbeat") return { station: { id: HEARTBEAT, seed: id(track?.id) } };
  if (action === "copy-song-link") {
    if (!canCopySongLink(track)) fail("unavailable", "无效的网易云资源编号");
    return { copy: songPageURL(track.id) };
  }
  if (action !== "open-netease") fail("unsupported", "未知菜单操作");
  host.openURL(songPageURL(track.id));
  return {};
}
