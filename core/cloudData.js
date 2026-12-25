// Pure cloud row helpers shared by browsing and private global search.
export const CLOUD_SORTS = ["default", "added-desc", "added-asc", "size-desc", "size-asc", "name-asc"];
export function trackText(x) {
  const song = x.simpleSong && typeof x.simpleSong === "object" ? x.simpleSong : {};
  return [x.songName, x.fileName, x.artist, x.album, song.name, song.album?.name,
    ...(Array.isArray(song.ar) ? song.ar.map((a) => a?.name) : []),
    ...(Array.isArray(song.artists) ? song.artists.map((a) => a?.name) : []),
  ].filter((value) => value !== null && value !== undefined && value !== "").join("\n").toLowerCase();
}
function cloudNumber(value) { const number = Number(value); return Number.isFinite(number) ? number : 0; }
export function sortCloudRows(rows, sort) {
  if (sort === "default") return rows;
  const indexed = rows.map((row, index) => ({ row, index }));
  indexed.sort((left, right) => {
    const a = left.row, b = right.row; let gap = 0;
    if (sort === "added-desc") gap = cloudNumber(b.addTime) - cloudNumber(a.addTime);
    else if (sort === "added-asc") gap = cloudNumber(a.addTime) - cloudNumber(b.addTime);
    else if (sort === "size-desc") gap = cloudNumber(b.fileSize) - cloudNumber(a.fileSize);
    else if (sort === "size-asc") gap = cloudNumber(a.fileSize) - cloudNumber(b.fileSize);
    else if (sort === "name-asc") {
      const aName = String(a.songName || a.fileName || a.simpleSong?.name || "").toLowerCase();
      const bName = String(b.songName || b.fileName || b.simpleSong?.name || "").toLowerCase();
      gap = aName < bName ? -1 : aName > bName ? 1 : 0;
    }
    return gap || left.index - right.index;
  });
  return indexed.map((entry) => entry.row);
}
