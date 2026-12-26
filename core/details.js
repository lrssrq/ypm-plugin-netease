import { api, fail, id } from "./http.js";
import * as model from "../models.js";
import { t } from "../i18n.js";

export const DETAIL_BATCH_SIZE = 500;
export const DETAIL_CONCURRENCY = 4;

// 歌曲详情按 ID 分批补全，最多同时请求 4 批。每个批次只保留自己的结果槽，
// 最后按输入顺序 flatten；调用方再按原始条目重建，因此重复项不会丢失。
export async function details(ids, options = {}) {
  if (!ids.length) return [];
  const batchSize = Math.max(1, Math.min(DETAIL_BATCH_SIZE, Number(options.batchSize) || DETAIL_BATCH_SIZE));
  const concurrency = Math.max(1, Math.min(8, Number(options.concurrency) || DETAIL_CONCURRENCY));
  const batches = [];
  for (let i = 0; i < ids.length; i += batchSize) batches.push(ids.slice(i, i + batchSize).map(id));
  const results = new Array(batches.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= batches.length) return;
      let requestOptions;
      if (Number.isFinite(options.deadline)) {
        const left = options.deadline - Date.now();
        if (left <= 0) fail("failed", "操作超时，请稍后重试");
        requestOptions = { timeoutMs: Math.max(1, Math.floor(Math.min(20000, left))) };
      }
      const batch = batches[index];
      const j = await api("/api/v3/song/detail", { c: JSON.stringify(batch.map((value) => ({ id: value }))) }, requestOptions);
      const privileges = new Map((j.privileges || []).map((x) => [String(x.id), x]));
      const songs = new Map((j.songs || []).map((x) => [String(x.id), model.track(x, privileges.get(String(x.id)))]));
      results[index] = batch.map((value) => songs.get(value) || { id: value, name: t("歌曲暂不可用"), unavailable: true });
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, () => worker()));
  return results.flat();
}
