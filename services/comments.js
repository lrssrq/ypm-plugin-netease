import { api, id } from "../core/http.js";
import * as model from "../models.js";
import { COMMENT_PAGE, offsetOf } from "../core/runtime.js";

// Read-only song comments: hot picks from hotComments, latest via offset paging.
// Writing comments/replies/likes is intentionally not exported by 1.4.5.
export async function comments({ id: value, sort = "new", offset = 0 }) {
  const songId = id(value);
  const start = offsetOf(offset);
  const hot = sort === "hot";
  const j = await api(`/api/v1/resource/comments/R_SO_4_${songId}`, { rid: songId, limit: COMMENT_PAGE, offset: start });
  const list = hot ? j.hotComments : j.comments;
  return {
    comments: (Array.isArray(list) ? list : []).map(model.comment),
    total: Number(j.total) || 0,
    more: hot ? false : Boolean(j.more),
  };
}
