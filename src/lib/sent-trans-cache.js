// ============================================================
// 句翻译持久缓存门面（src/lib/sent-trans-cache.js，第570次）
// ------------------------------------------------------------
// 职责：非单词翻译（字幕整句 bilingual-trans / 右键多词选区 translateSentence）
//   的持久缓存读写——经 SW 消息落 beaver-dict 新 store s_sent（键 `src|tgt|原文`，
//   值 {v, ts}），单条 30 天过期（判废/惰性删/会话清扫都在 SW 端
//   sw/translate.js handleSentTrans*）。单词翻译不走此处（词典 d_trans 权威）。
// 失败语义：本层任何异常一律 resolve null / 静默（缓存层永不阻断翻译主流程）；
//   只存成功译文——失败落 30 天缓存会把渠道抖动钉死，属明确不要的行为。
// ============================================================
import { sendMessage } from './translator/online-channels.js';

/** 读缓存：命中且未过期返回译文串；未命中/过期/异常返回 null */
export async function sentGetCached(src, tgt, text) {
  const key = String(text || '');
  if (!key || !src || !tgt) return null;
  try {
    const resp = await sendMessage({ type: 'SENT_TRANS_GET', src, tgt, texts: [key] });
    if (resp && resp.ok && resp.hits) return resp.hits[key] || null;
  } catch (_) { /* 缓存读失败不阻断，调用方走渠道 */ }
  return null;
}

/**
 * 批量读缓存：一次消息取多句，返回命中映射（未命中/过期不出现该键）。
 * 双语字幕首屏一次布防近百行，逐句发消息会把冷启动首屏拖成串行——本接口让
 * 整批一次到位；SW 侧 handleSentTransGet 本就按 texts 数组批量查（单事务）。
 * @param {string} src
 * @param {string} tgt
 * @param {string[]} texts
 * @returns {Promise<Object<string,string>>}
 */
export async function sentGetCachedMany(src, tgt, texts) {
  const list = (Array.isArray(texts) ? texts : []).map((t) => String(t || '')).filter(Boolean);
  const out = {};
  if (!list.length || !src || !tgt) return out;
  try {
    const resp = await sendMessage({ type: 'SENT_TRANS_GET', src, tgt, texts: list });
    if (resp && resp.ok && resp.hits) return resp.hits;
  } catch (_) { /* 缓存读失败不阻断，调用方走渠道 */ }
  return out;
}

/** 写缓存（仅成功译文；fire-and-forget，内部吞错，不阻塞调用方） */
export function sentPutCached(src, tgt, text, v) {
  const key = String(text || '');
  const val = String(v || '');
  if (!key || !val || !src || !tgt) return;
  try {
    sendMessage({ type: 'SENT_TRANS_PUT', src, tgt, entries: [{ text: key, v: val }] });
  } catch (_) { /* ignore */ }
}
