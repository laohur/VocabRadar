// ============================================================
// 双语字幕整句译文（src/lib/bilingual-trans.js，第514次）
// ------------------------------------------------------------
// 职责：视频叠加字幕（subtitle-overlay.js）与视频侧栏字幕面板
//   （vs/subtitle-renderer.js）共用的整句译文获取与会话缓存。
//   用户裁定："视频叠加字幕的按钮后面增加双语标签按钮，目标语言在上，
//   释义语言在下""应当影响视频侧栏的字幕、视频叠加字幕、取消侧栏字幕注释"。
// 链路：直发 SW TRANSLATE_TEXT（Backend/Reverso/Bing/Google/... 同一渠道表
//   与熔断；渠道勾选经 getTransChannels 同口径传入），不走单词口径
//   translate()（小写化+词典缓存按 word|lang 主键，整句必污染缓存）。
// 并发闸：懒注释布防一次 fire 近百行（NEAR 60 + HEAD 40），直发渠道无队列
//   会瞬间并发打满外部端点（429/封禁风险）——3 路并发 + FIFO 队列串出。
// 缓存：两层（第570次用户裁定"非单词翻译也应当缓存，30天过期"）——
//   L1 会话 Map<原文, 译文|null>（null=失败/超时/同文回显——本会话同句不重试；
//   上限 500 超出整表清空）；L2 持久缓存 s_sent（sent-trans-cache.js 经 SW 落
//   beaver-dict，键 `src|tgt|原文`，单条 30 天过期，只存成功译文）——L1 未命中先查
//   L2（命中回填 L1），渠道成功后异步回写 L2，重启浏览器/换页后同句秒回。
//   查询节奏：L1 未命中不逐句发消息，先入待查批（BATCH_WINDOW_MS 窗口聚合），
//   一次 SENT_TRANS_GET 批量取回（同步引擎重启后首屏近百行只一条消息），命中即
//   resolve、未命中才进渠道并发闸；同批同句只查/只译一次。
//   语言对（learnLanguage→meaningLanguage）变化 L1 整表作废（storage 监听本模块
//   自持，调用方只管各自的重渲染）；L2 键自带语言对，旧对条目自然过期无需清。
// ============================================================
import { sendMessage } from './translator/online-channels.js';
import { getTransChannels } from './translator.js';
import { sentGetCachedMany, sentPutCached } from './sent-trans-cache.js';
// 第573次：L2 句缓存命中仍过失控检测（历史脏缓存读侧判废，渠道成功后回写自愈）
import { isRunawayText } from './runaway.js';

const TRANS_CACHE_MAX = 500;      // 缓存上限（超出整表清空——字幕语料单集远小于此）
const MAX_CONCURRENT = 3;         // 并发闸：在途整句翻译上限
const BATCH_WINDOW_MS = 40;       // L2 待查批聚合窗口（首屏一轮布防的行同批查）
const _cache = new Map();
let _learn = 'en';                // 译文源语言 = 目标语言（storage.learnLanguage）
let _meaning = 'zh';              // 译文目标语言 = 释义语言（storage.meaningLanguage）
let _active = 0;
const _queue = [];                // FIFO：[{text}]（当前行先 fire 先出队）
let _pending = [];                // L2 待批量查：[{key, resolve}]（整批复用后换数组）
const _waiters = new Map();       // 在途/在队 key → resolve 数组（同句多行共用一次取数）
let _flushTimer = null;

// 语言对初始化 + 热更新（模块级一次注册；变化即清缓存）
try {
  chrome.storage.local.get({ learnLanguage: 'en', meaningLanguage: 'zh' }, (r) => {
    _learn = r.learnLanguage || 'en';
    _meaning = r.meaningLanguage || 'zh';
  });
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    if (ch.learnLanguage) _learn = ch.learnLanguage.newValue || 'en';
    if (ch.meaningLanguage) _meaning = ch.meaningLanguage.newValue || 'zh';
    if (ch.learnLanguage || ch.meaningLanguage) _cache.clear();
  });
} catch (e) { /* 非扩展上下文容错（模块被复用时） */ }

/** 缓存命中直返；未命中入待查批，窗口期满批量查 L2 */
export function fetchBilingualTrans(text) {
  const key = String(text || '');
  if (!key.trim()) return Promise.resolve(null);
  if (_cache.has(key)) return Promise.resolve(_cache.get(key));
  return new Promise((resolve) => {
    _pending.push({ key, resolve });
    if (_flushTimer === null) _flushTimer = setTimeout(_flushPending, BATCH_WINDOW_MS);
  });
}

/** 写 L1（上限整表清空的语义不变） */
function _cacheSet(key, val) {
  if (_cache.size >= TRANS_CACHE_MAX) _cache.clear();
  _cache.set(key, val);
}

/** 批量查 L2 → 命中回填并解挂；未命中才进渠道并发闸（同句只查/只译一次） */
async function _flushPending() {
  _flushTimer = null;
  const batch = _pending;
  _pending = [];
  if (!batch.length) return;
  const src = _learn || 'en';
  const tgt = _meaning || 'zh';
  const groups = new Map();   // key → resolve 数组（同批同句合并）
  for (const it of batch) {
    const g = groups.get(it.key);
    if (g) g.push(it.resolve); else groups.set(it.key, [it.resolve]);
  }
  let hits = {};
  try { hits = await sentGetCachedMany(src, tgt, Array.from(groups.keys())); } catch (_) { hits = {}; }
  for (const [key, resolvers] of groups) {
    // 查库期间已被别的批回填：直接可用
    if (_cache.has(key)) {
      const v = _cache.get(key);
      resolvers.forEach((r) => r(v));
      continue;
    }
    const hit = hits[key];
    // 第573次：失控缓存按未命中处理，不阻断走渠道
    if (hit && !isRunawayText(hit, key)) {
      _cacheSet(key, hit);
      resolvers.forEach((r) => r(hit));
      continue;
    }
    const waiters = _waiters.get(key);
    if (waiters) {
      waiters.push(...resolvers);     // 同句已在队/在途，共享一次取数
    } else {
      _waiters.set(key, resolvers);
      _queue.push({ text: key });
    }
  }
  _pump();
}

/** 渠道取数（L2 已在 _flushPending 查过，此处只走渠道 + 回写两层缓存） */
async function _doFetch(src, tgt, key) {
  let out = null;
  try {
    const resp = await sendMessage({
      type: 'TRANSLATE_TEXT',
      word: key,
      source: src,
      target: tgt,
      channels: getTransChannels()
    });
    const t = (resp && resp.ok) ? String(resp.text || '').trim() : '';
    // 同文回显（渠道偷懒/目标语言=释义语言）不算译文
    out = (t && t.toLowerCase() !== key.trim().toLowerCase()) ? t : null;
  } catch (e) {
    console.warn('[VocabRadar][bilingual-trans] 译文获取失败:', e);
  }
  _cacheSet(key, out);
  // 渠道成功异步回写 L2（仅成功译文；失败不落持久缓存）
  if (out) sentPutCached(src, tgt, key, out);
  return out;
}

/** 解挂某句的全部等待者（成功译文/失败 null 同口径） */
function _settle(key, val) {
  const resolvers = _waiters.get(key);
  _waiters.delete(key);
  if (resolvers) resolvers.forEach((r) => r(val));
}

function _pump() {
  while (_active < MAX_CONCURRENT && _queue.length) {
    const { text } = _queue.shift();
    _active++;
    _doFetch(_learn || 'en', _meaning || 'zh', text)
      .then((v) => _settle(text, v), () => _settle(text, null))
      .finally(() => { _active--; _pump(); });
  }
}
