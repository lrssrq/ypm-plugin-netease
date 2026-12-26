// YPM 网易云插件入口：只保留宿主导出和参数转发，业务实现位于 core/ 与 services/。
// 这里使用显式函数声明，便于官方 YPM 在不执行插件代码时识别导出能力。
import { account as accountImpl, signIn as signInImpl, signOut as signOutImpl } from "./services/account.js";
import { search as searchImpl, suggest as suggestImpl, hotSearches as hotSearchesImpl } from "./services/search.js";
import { album as albumImpl, savedAlbums as savedAlbumsImpl, saveAlbum as saveAlbumImpl, recent as recentImpl } from "./services/library.js";
import { artist as artistImpl, followedArtists as followedArtistsImpl, followArtist as followArtistImpl } from "./services/artist.js";
import { playlist as playlistImpl, removeFromPlaylist as removeFromPlaylistImpl, playlists as playlistsImpl, addToPlaylist as addToPlaylistImpl, liked as likedImpl, isLiked as isLikedImpl, like as likeImpl } from "./services/playlists.js";
import { station as stationImpl, stream as streamImpl, lyrics as lyricsImpl } from "./services/playback.js";
import { home as homeImpl, browse as browseImpl, similar as similarImpl } from "./services/discovery.js";
import { comments as commentsImpl } from "./services/comments.js";
import { trackMenu as trackMenuImpl, menuAction as menuActionImpl } from "./services/menu.js";
import { nowPlaying as nowPlayingImpl, playEnded as playEndedImpl } from "./services/reporting.js";
import { profile as profileImpl } from "./services/profile.js";
import { createPlaylist as createPlaylistImpl, deletePlaylist as deletePlaylistImpl, renamePlaylist as renamePlaylistImpl } from "./services/playlistAdmin.js";

export async function account() { return accountImpl(); }
export async function signIn() { return signInImpl(); }
export function signOut() { return signOutImpl(); }
export async function search(args = {}) { return searchImpl(args); }
export async function suggest(args = {}) { return suggestImpl(args); }
export async function hotSearches() { return hotSearchesImpl(); }
export async function similar(args = {}) { return similarImpl(args); }
export async function album(args = {}) { return albumImpl(args); }
export async function artist(args = {}) { return artistImpl(args); }
export async function followedArtists(args = {}) { return followedArtistsImpl(args); }
export async function followArtist(args = {}) { return followArtistImpl(args); }
export async function playlist(args = {}) { return playlistImpl(args); }
export async function removeFromPlaylist(args = {}) { return removeFromPlaylistImpl(args); }
export async function playlists() { return playlistsImpl(); }
export async function addToPlaylist(args = {}) { return addToPlaylistImpl(args); }
export async function liked(args = {}) { return likedImpl(args); }
export async function isLiked(args = {}) { return isLikedImpl(args); }
export async function like(args = {}) { return likeImpl(args); }
export async function station(args = {}) { return stationImpl(args); }
export async function savedAlbums(args = {}) { return savedAlbumsImpl(args); }
export async function saveAlbum(args = {}) { return saveAlbumImpl(args); }
export async function recent() { return recentImpl(); }
export async function home() { return homeImpl(); }
export async function browse(args = {}) { return browseImpl(args); }
export async function stream(args = {}) { return streamImpl(args); }
export async function lyrics(args = {}) { return lyricsImpl(args); }
export async function comments(args = {}) { return commentsImpl(args); }
export function trackMenu(args = {}) { return trackMenuImpl(args); }
export function menuAction(args = {}) { return menuActionImpl(args); }
export async function nowPlaying(args = {}) { return nowPlayingImpl(args); }
export async function playEnded(args = {}) { return playEndedImpl(args); }
export async function profile() { return profileImpl(); }
export async function createPlaylist(args = {}) { return createPlaylistImpl(args); }
export async function renamePlaylist(args = {}) { return renamePlaylistImpl(args); }
export async function deletePlaylist(args = {}) { return deletePlaylistImpl(args); }
