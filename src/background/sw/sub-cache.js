// =============================================================================
// sw/sub-cache.js —— 字幕缓存管理方（sub_cache store，第584次）
// -----------------------------------------------------------------------------
// 职责：ASR/OCR 字幕轨道按 videoKey 的持久缓存读写（beaver-dict 新 store
//   sub_cache，键 `asr|<videoKey>`/`ocr|<videoKey>`，记录 {k,kind,vid,v,ts}）。
//   原 chrome.storage.local 键 asr_cache_*/ocr_cache_* 迁入（第584次用户日志诊断：
//   无淘汰的 per-video 缓存塞满 storage.local 10MB 配额——quota 写失败 + 单键
//   读取 44s 病态化；IDB 大容量且不走配额，根治两类症状）。
// 过期与淘汰：单条 30 天过期（读侧判废+惰性删+延后分批清扫，同 s_sent 口径）；
//   条数上限 SUB_MAX_ENTRIES（PUT 后 count 判超，by-ts 索引游标删最旧，
//   只碰键不读值——单条可达 MB 级，整表 getAll 会把每次 PUT 拖成全值扫描）。
// 失败语义：写失败如实返回 {ok:false,error}（调用方显性打 warn，不遮蔽）；
//   读失败返回 {ok:false}，调用方按无缓存处理（缓存层永不阻断主流程）。
// =============================================================================
import { _ts } from './log.js';
import {
  idbSubGet, idbSubPutMany, idbSubDelMany, idbSubCount, idbSubEvictOldest, idbSubSweepChunk
} from '../../lib/word-db.js';

const SUB_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SUB_MAX_ENTRIES = 60;          // 条数上限（按 ts 最旧淘汰）
const SUB_SWEEP_DELAY_MS = 2000;     // 清扫让位：先到的读事务走完再扫（s_sent 同款）
const SUB_KINDS = ['asr', 'ocr'];

const subKey = (kind, vid) => kind + '|' + String(vid || '');

/** kind 白名单校验（防任意键写入 sub_cache） */
function validKind(kind) {
  return SUB_KINDS.indexOf(kind) >= 0;
}

// SW 会话内清扫只跑一次（SW 常被唤醒重启，标志随会话重置即够密；分批让位同 s_sent）
let _subSwept = false;
function _subSweepOnce() {
  if (_subSwept) return;
  _subSwept = true;
  setTimeout(() => { _subSweepLoop(Date.now() - SUB_TTL_MS); }, SUB_SWEEP_DELAY_MS);
}
async function _subSweepLoop(cutoff) {
  let total = 0;
  try {
    for (let i = 0; i < 50; i++) {
      const r = await idbSubSweepChunk(cutoff, 100);
      total += r.deleted;
      if (!r.hasMore) break;
      await new Promise((resolve) => setTimeout(resolve, 60));   // 批间让位
    }
    if (total > 0) console.log('[VocabRadar][sw][' + _ts() + '] 字幕缓存清扫: 删除过期 ' + total + ' 条');
  } catch (e) {
    console.warn('[VocabRadar][sw][' + _ts() + '] 字幕缓存清扫失败:', String((e && e.message) || e));
  }
}

/** 条数上限淘汰（PUT 后判超触发；失败不影响写入应答，下次 PUT 再试） */
async function _subEvictIfOver() {
  try {
    const n = await idbSubCount();
    if (n > SUB_MAX_ENTRIES) {
      const deleted = await idbSubEvictOldest(n - SUB_MAX_ENTRIES);
      if (deleted > 0) console.log('[VocabRadar][sw][' + _ts() + '] 字幕缓存条数淘汰: 删最旧 ' + deleted + ' 条（上限 ' + SUB_MAX_ENTRIES + '）');
    }
  } catch (e) {
    console.warn('[VocabRadar][sw][' + _ts() + '] 字幕缓存条数淘汰失败:', String((e && e.message) || e));
  }
}

/** 读缓存（SUB_CACHE_GET）：命中且未过期返回 v；过期判废+惰性删；未命中/异常 v=null */
export async function handleSubCacheGet(kind, vid) {
  _subSweepOnce();
  if (!validKind(kind) || !vid) return { ok: true, v: null };
  let rec = null;
  try {
    rec = await idbSubGet(subKey(kind, vid));
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), v: null };
  }
  if (!rec) return { ok: true, v: null };
  if (!(rec.ts > Date.now() - SUB_TTL_MS)) {
    try { await idbSubDelMany([rec.k]); } catch (_) { /* 惰性删除失败不影响应答，清扫兜底 */ }
    return { ok: true, v: null };   // 过期=未命中
  }
  return { ok: true, v: rec.v };
}

/** 写缓存（SUB_CACHE_PUT）：整键覆盖写，ts=写入时刻；随后判条数上限 */
export async function handleSubCachePut(kind, vid, v) {
  _subSweepOnce();
  if (!validKind(kind) || !vid || v == null) return { ok: false, error: 'invalid sub cache put' };
  const rec = { k: subKey(kind, vid), kind, vid: String(vid), v, ts: Date.now() };
  try {
    await idbSubPutMany([rec]);
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  _subEvictIfOver();
  let bytes = 0;
  try { bytes = JSON.stringify(v).length; } catch (_) { /* 极端循环引用等不影响应答 */ }
  return { ok: true, bytes };
}

/** 删缓存（SUB_CACHE_DEL：模型不符失效/手动清理） */
export async function handleSubCacheDel(kind, vid) {
  if (!validKind(kind) || !vid) return { ok: true };
  try {
    await idbSubDelMany([subKey(kind, vid)]);
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  return { ok: true };
}
