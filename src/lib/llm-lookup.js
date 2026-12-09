// =============================================================================
// 主动查询 · LLM 词典（src/lib/llm-lookup.js，2026-12-09 第613次）
// 用户裁定：用户主动查询（悬浮/点击/右键/侧栏查询）时优先用 LLM API 查释义和音标；
//   自动扫描/侧注仍用词典/数据集，不额外发请求。
// 流程：词典缓存（llmLookupVer+llmLookupLang 命中）→ 组装提示词 → SW LLM_LOOKUP
//   → 解析 JSON → 写回统一词典（translation/phonetic + LLM 标记）→ 返回。
// 提示词：lib/llm.js LLM_LOOKUP_PROMPT（三级取数：config.json ＞ storage ＞ 常量），
//   输出严格 JSON：{ phonetic, senses:[{pos, meaning}] }；多音用 " / " 全列。
// 缓存标记：d_trans 的 src='llm'/lver/llang/lat，d_phon 的 ver/src='llm'；
//   设置 LLM_LOOKUP_VER 变更即整体重查（旧标记不命中）。
// 失败语义：返回 {ok:false,error}，调用方保留本地词典/数据集结果，不遮蔽。
// =============================================================================
import { getWord, updateFields } from './word-db.js';
import { transState, withTimeout } from './translator/shared.js';
import { targetScriptOk } from './translator.js';
import { LANG_NAMES_EN } from './i18n.js';
import { LLM_LOOKUP_PROMPT } from './llm.js';
import { PHONETIC_ENGINE_V, primePhoneticCache } from './phonetics.js';

// 提示词/解析契约版本：改提示词结构或字段名时 bump，旧 LLM 缓存自动失效重查
export const LLM_LOOKUP_VER = 1;
const LOOKUP_TIMEOUT_MS = 8000;          // 卡片交互等待上限；超时保留本地结果
const BACKOFF_CONFIG_MS = 5 * 60 * 1000; // 未配置/Key 错误：5 分钟内不再逐词撞墙
const BACKOFF_ERROR_MS = 60 * 1000;      // 网络/解析失败：1 分钟退避
const MAX_CONTEXT = 200;

const _pending = new Map();   // lang|word|meaningLang -> Promise
let _failUntil = 0;
let _cfgPromise = null;

function storageGet(defaults) {
  return new Promise((resolve) => {
    try { chrome.storage.local.get(defaults, (r) => resolve(r || {})); } catch (_) { resolve({}); }
  });
}

function readConfig() {
  if (!_cfgPromise) {
    _cfgPromise = fetch(chrome.runtime.getURL('src/data/config.json'))
      .then((r) => r.json())
      .catch(() => ({}));
  }
  return _cfgPromise;
}

/** 三级取数模板（config.json ＞ storage ＞ 常量），填充占位符 */
async function buildPrompt(word, lang, meaningLang, context) {
  let tpl = LLM_LOOKUP_PROMPT;
  try {
    const res = await storageGet({ llmLookupPrompt: '' });
    const v = String((res && res.llmLookupPrompt) || '').trim();
    if (v) tpl = v;
  } catch (_) { /* 保底常量 */ }
  try {
    const v = (await readConfig()).llmLookupPrompt;
    if (typeof v === 'string' && v.trim()) tpl = v;
  } catch (_) { /* 读不到维持上一级 */ }
  const ctx = String(context || '').replace(/\s+/g, ' ').trim().slice(0, MAX_CONTEXT);
  let out = tpl
    .split('{text}').join(word)
    .split('{lang}').join(LANG_NAMES_EN[lang] || lang)
    .split('{meaning}').join(LANG_NAMES_EN[meaningLang] || meaningLang)
    .split('{context}').join(ctx);
  // 无上下文时删掉空上下文行，避免模型把空字段当成待解释内容
  if (!ctx) out = out.replace(/\nContext \(may be empty\):\s*$/i, '');
  return out;
}

/** 解析模型输出（容忍 ```json 围栏/前后废话），返回 {phonetic, translation} 或 null */
export function parseLookupContent(content) {
  let s = String(content || '').trim();
  if (!s) return null;
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) s = s.slice(a, b + 1);
  let obj = null;
  try { obj = JSON.parse(s); } catch (_) { return null; }
  if (!obj || typeof obj !== 'object') return null;
  // 音标：去外层斜杠，逗号/分号分隔的变体统一为 " / "
  let phonetic = '';
  if (typeof obj.phonetic === 'string') {
    phonetic = obj.phonetic.split(/[,;，；]/).map((x) => x.trim().replace(/^[\[\/]+|[\]\/]+$/g, ''))
      .filter(Boolean).join(' / ');
  }
  const senses = Array.isArray(obj.senses) ? obj.senses
    : (Array.isArray(obj.meanings) ? obj.meanings
      : (Array.isArray(obj.definitions) ? obj.definitions : []));
  const parts = [];
  for (const it of senses.slice(0, 3)) {
    if (typeof it === 'string') {
      const t = it.trim();
      if (t) parts.push(t);
    } else if (it && typeof it === 'object') {
      const pos = String(it.pos || it.partOfSpeech || '').trim();
      const meaning = String(it.meaning || it.definition || it.def || '').trim();
      if (meaning) parts.push((pos ? pos + ' ' : '') + meaning);
    }
  }
  if (!phonetic && parts.length === 0) return null;
  return { phonetic, translation: parts.join(' | ') };
}

/**
 * 主动查询：优先 LLM 查释义与音标（带词典缓存/并发去重/失败退避）。
 * @param {string} word 单词（多词/空串直接拒绝，由调用方走原翻译）
 * @param {{context?: string}} [opts] 可选上下文（当前入口不传，保留扩展位）
 * @returns {Promise<{ok:boolean, phonetic?:string, translation?:string, cached?:boolean, error?:string, needConfig?:boolean}>}
 */
export function llmLookupWord(word, opts) {
  const raw = String(word || '').trim();
  if (!raw || /\s/.test(raw)) return Promise.resolve({ ok: false, error: 'not a single word' });
  const lower = raw.toLowerCase();
  const lang = transState.learnLang || 'en';
  const meaningLang = transState.meaningLang || 'zh';
  const key = lang + '|' + lower + '|' + meaningLang;
  if (_pending.has(key)) return _pending.get(key);
  const p = _doLookup(lower, lang, meaningLang, opts && opts.context)
    .finally(() => _pending.delete(key));
  _pending.set(key, p);
  return p;
}

async function _doLookup(word, lang, meaningLang, context) {
  // ① 词典缓存：LLM 标记版本/释义语言一致，且音标版本仍有效
  let rec = null;
  try { rec = await getWord(lang, word); } catch (_) { rec = null; }
  if (rec
      && rec.llmLookupVer === LLM_LOOKUP_VER
      && rec.llmLookupLang === meaningLang
      && typeof rec.translation === 'string' && rec.translation
      && typeof rec.phonetic === 'string' && rec.phonetic
      && rec.phoneticV === PHONETIC_ENGINE_V) {
    return { ok: true, cached: true, phonetic: rec.phonetic, translation: rec.translation };
  }

  // ② 退避（未配置/连续失败时不在每个悬浮词上重复撞墙）
  if (Date.now() < _failUntil) return { ok: false, error: 'LLM lookup backoff' };

  // ③ 请求
  const prompt = await buildPrompt(word, lang, meaningLang, context);
  let resp = null;
  try {
    resp = await withTimeout(
      chrome.runtime.sendMessage({ type: 'LLM_LOOKUP', prompt }),
      LOOKUP_TIMEOUT_MS, 'LLM_LOOKUP'
    );
  } catch (e) {
    _failUntil = Date.now() + BACKOFF_ERROR_MS;
    console.warn('[VocabRadar][llm-lookup] 请求失败:', (e && e.message) || e);
    return { ok: false, error: String((e && e.message) || e) };
  }
  if (!resp || !resp.ok) {
    const needConfig = !!(resp && resp.needConfig);
    _failUntil = Date.now() + (needConfig ? BACKOFF_CONFIG_MS : BACKOFF_ERROR_MS);
    console.warn('[VocabRadar][llm-lookup] LLM 查询未成功:', (resp && resp.error) || 'SW 未响应',
      needConfig ? '（需在引导页配置模型/Key）' : '');
    return { ok: false, error: String((resp && resp.error) || 'SW 未响应'), needConfig };
  }

  // ④ 解析 + 回写词典（无有效内容不落库，保持本地结果）
  const parsed = parseLookupContent(resp.content);
  if (!parsed) {
    _failUntil = Date.now() + BACKOFF_ERROR_MS;
    console.warn('[VocabRadar][llm-lookup] JSON 解析失败:', String(resp.content || '').slice(0, 200));
    return { ok: false, error: 'LLM lookup JSON parse failed', raw: String(resp.content || '').slice(0, 200) };
  }
  // 释义文字系统校验（与 translate() 缓存读侧同口径）：要求目标语言，避免 LLM
  //   用英文解释却写进中文词典；不合格即不落库，回退本地渠道。
  if (parsed.translation && meaningLang !== lang && !targetScriptOk(parsed.translation, meaningLang)) {
    _failUntil = Date.now() + BACKOFF_ERROR_MS;
    return { ok: false, error: 'LLM meaning not in target language: ' + meaningLang };
  }
  const patch = {
    translationSrc: 'llm',
    llmLookupVer: LLM_LOOKUP_VER,
    llmLookupLang: meaningLang,
    llmLookupAt: Date.now()
  };
  if (parsed.phonetic) {
    patch.phonetic = parsed.phonetic;
    patch.phoneticV = PHONETIC_ENGINE_V;
    patch.phoneticSrc = 'llm';
  }
  if (parsed.translation) {
    patch.translation = parsed.translation;
    patch.translationLang = meaningLang;
  }
  try { await updateFields(lang, word, patch); } catch (_) { /* 回写失败不阻塞本次显示 */ }
  if (parsed.phonetic) primePhoneticCache(lang, word, parsed.phonetic);
  _failUntil = 0;
  return { ok: true, cached: false, phonetic: parsed.phonetic, translation: parsed.translation };
}

// LLM 配置/语言切换后复位退避（用户改完设置即刻重试，不必等 5 分钟）
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.llmProvider || changes.llmBaseUrl || changes.llmModel || changes.llmApiKey
        || changes.learnLanguage || changes.meaningLanguage) {
      _failUntil = 0;
    }
  });
} catch (_) { /* storage 不可用（单测等）忽略 */ }
