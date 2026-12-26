import { t } from "../i18n.js";

// 风格频道在客户端里是单独搭的页面，接口没公开，这里用同名的歌单分类代替。
export const STYLES = [
  ["欧美", "欧美"], ["情歌", "浪漫"], ["出行", "旅行"], ["R&B", "R&B/Soul"], ["放松", "放松"],
  ["驾车", "驾车"], ["摇滚", "摇滚"], ["跑步", "运动"], ["说唱", "说唱"], ["电音", "电子"],
  ["OST", "影视原声"], ["舞蹈", "舞曲"], ["乡村乐", "乡村"], ["经典", "经典"], ["粤语", "粤语"],
  ["K-Pop", "韩语"], ["日语", "日语"], ["游戏", "游戏"], ["轻音乐", "轻音乐"], ["二次元", "ACG"],
  ["古典", "古典"], ["儿歌", "儿童"], ["爵士", "爵士"], ["民谣", "民谣"], ["拉丁", "拉丁"],
  ["国风", "古风"], ["蓝调", "蓝调"], ["乐器", "器乐"], ["华语", "华语"], ["专注", "学习"],
];

// 顶部分类卡：精选、歌单广场、排行榜、我的云盘、最新专辑，后面是风格频道。
export const TABS = [
  ["精选", "feature"], ["歌单广场", "square"], ["排行榜", "chart"], ["我的云盘", "cloud-v2:?g=0"], ["最新专辑", "new-albums"],
  ...STYLES.map(([title]) => [title, `style:${title}`]),
];

export function discoverTabs(active) {
  return TABS.map(([title, page]) => ({ title: t(title), page, selected: page === active || (page.startsWith("cloud-v2:") && String(active).startsWith("cloud")) }));
}
