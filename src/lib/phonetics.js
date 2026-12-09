// VocabRadar 注音模块（phonetics）
//
// 数据源（2026-12-09 第613次，用户令「改用 VocabPhoneticMap」）：
//   HF dataset `vocabradar/VocabPhoneticMap` —— 43 语词频表注音映射，按语
//   `data/<code>.tsv.gz`（word<TAB>value[,variant2,variant3]<TAB>src）。
//   体系与产品口径一致：英/俄/西/法/葡/瑞典等 → IPA；汉语 → 拼音；
//   日语 → 片假名；韩语 → 罗马字。查表，不在运行时做推理。
//   多读音全部列出（数据集已按"长在前"排好，最多 3 条，用 ' / ' 连接）。
//
// 设计要点：
//   - 只管目标语言（2026-09-04 裁定）：注音语种一律取用户设定的 learnLanguage，
//     调用方 getPhonetic(word) 不再按字形自动检测；数据集未收录的语种返回空串。
//   - 下载/校验/解压/查表全部由 SW 侧引擎完成（word-db/phonetic-map.js）：
//     源链 hf-mirror → huggingface.co，files.json bytes+SHA-256 校验，原件落
//     rawfiles 30 天过期对账；CS 经 phoneticLookup（WORD_DB_PHONETIC）取结果。
//   - 缓存（两层）：
//     1. 内存缓存 _cache Map（同页面会话内 O(1)，键=lang:word）
//     2. 持久化缓存统一词典 IDB phonetic 字段（跨页面刷新，key=lang|word）
//     3. 引擎/数据版本 phoneticV：数据源切换后旧注音必须失效重查。
//   - 空结果永不缓存（未收录/失败允许后续重试）；SW 对"未收录语言"有会话级
//     标记，CS 侧同步一次后不再逐词发消息。
//
// 沿革：
//   2026-08-05/08-09：phonemize 单包 → 持久化缓存。
//   2026-09-04 第232次：按语言拆包（9 语），脚本建包 + 懒加载。
//   2026-09-04 第一、二梯队：只管目标语言＋9 语，zh 拼音 / ko 罗马字 / ja 片假名。
//   2026-12-09 第613次：整体改用 VocabPhoneticMap 数据集——删除随包 phonemize
//     引擎（含 kuromoji CDN 中继），覆盖从 9 语扩展到数据集收录的 43 语；
//     ja 不再有句子上下文形态分析（数据集为词级查表），context 参数保留兼容但忽略。

// === 模块状态 ===
const _cache = new Map();      // cacheKey = lang:word(lower) → phonetic string（内存缓存）
const _loadFailed = {};        // lang → 失败时间戳（5 秒内不重试同一语言）
const _unavailable = new Set();// lang → 数据集未收录（本会话不再询问 SW）

// 注音数据版本（2026-12-09 数据源切换 + 全列读音后 bump 为 5）：
// IDB 记录的 phoneticV 与此不一致即判 miss 重查并覆写。
export const PHONETIC_ENGINE_V = 5;

// 目标语言缓存（只管目标语言）：模块加载即读一次 storage，之后靠监听跟随。
let _learnLang = 'en';
try {
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get({ learnLanguage: 'en' }, (res) => {
      if (res && typeof res.learnLanguage === 'string' && res.learnLanguage) {
        _learnLang = res.learnLanguage;
      }
    });
    if (chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.learnLanguage && typeof changes.learnLanguage.newValue === 'string') {
          _learnLang = changes.learnLanguage.newValue || 'en';
          console.log('[VocabRadar][phonetics] 目标语言切换:', _learnLang);
        }
      });
    }
  }
} catch (_) { /* storage 不可用时保持默认 en */ }

import { getWord, phoneticLookup } from './word-db.js';

/**
 * 从统一词典读取音标（命中条件：phonetic 非空且引擎版本一致）
 * @param {string} lang 语言码
 * @param {string} word 小写单词
 * @returns {Promise<string|null>} 音标或 null（未注音/版本过期/读取失败）
 */
async function getCachedPhonetic(lang, word) {
  try {
    const record = await getWord(lang, word);
    if (!record || record.phonetic === undefined || record.phonetic === null) return null;
    if (record.phoneticV !== PHONETIC_ENGINE_V) return null;
    return record.phonetic;
  } catch (e) {
    return null;
  }
}

/**
 * 给单词注音（异步，数据按语言懒加载，由 SW 侧查表）
 *
 * 语种规则（2026-09-04「只管目标语言」）：lang 参数不传时取 learnLanguage；
 * 目标语之外不管；数据集未收录语种直接返回空串（不回退英语，避免误导性错读）。
 *
 * 缓存策略（两层存储＋版本校验）：
 *   1. 内存缓存 _cache Map（同会话内 O(1)）
 *   2. 持久化缓存统一词典 IDB phonetic 字段（跨页面刷新，phoneticV 必须一致）
 *   都未命中时经 SW 查 VocabPhoneticMap 映射表（结果由 SW 回写词典），
 *   本次结果同时写入内存缓存。
 *
 * @param {string} word 单词
 * @param {string} [lang] 语言码（可选，不传则用 learnLanguage）
 * @param {string} [context] 已废弃（旧 ja 句级形态分析用；数据集为词级查表，
 *   保留参数仅为调用方兼容，本函数忽略）
 * @returns {Promise<string>} 注音字符串，失败/未收录返回空串（调用方隐藏显示）
 */
export async function getPhonetic(word, lang, context) {
  if (!word) return '';
  const text = String(word).trim();
  if (!text) return '';
  const language = lang || _learnLang || 'en';
  const wordLower = text.toLowerCase();
  const cacheKey = language + ':' + wordLower;

  // 1. 内存缓存命中
  if (_cache.has(cacheKey)) return _cache.get(cacheKey);

  // 2. 本会话已知该语未被数据集收录：直接空串，不再发消息/读库
  if (_unavailable.has(language)) return '';

  // 3. 持久化缓存命中（无需触网；版本不对视为未命中）
  const persisted = await getCachedPhonetic(language, wordLower);
  if (persisted) {
    _cache.set(cacheKey, persisted);
    return persisted;
  }

  // 4. 近期失败退避中
  if (_loadFailed[language] && Date.now() - _loadFailed[language] < 5000) return '';

  // 5. 经 SW 查注音映射表（未命中返回空串；SW 命中时已回写词典 phonetic 字段）
  let result = '';
  try {
    const resp = await phoneticLookup(language, wordLower, PHONETIC_ENGINE_V);
    if (!resp || !resp.ok) {
      console.warn('[VocabRadar][phonetics] 注音查询失败:', text, resp && resp.error);
      _loadFailed[language] = Date.now();
      return '';
    }
    if (resp.unavailable) {
      _unavailable.add(language);
      console.log('[VocabRadar][phonetics] 数据集未收录该语言，本会话不再注音:', language);
      return '';
    }
    result = String(resp.phonetic || '').trim();
  } catch (e) {
    console.warn('[VocabRadar][phonetics] 注音失败:', text, e);
    _loadFailed[language] = Date.now();
    return '';
  }

  // 仅缓存非空结果（空结果可能是临时缺失，允许后续重试）
  if (result) _cache.set(cacheKey, result);
  return result;
}

/**
 * 批量注音（并行，结果按原顺序返回）
 * @param {string[]} words 单词数组
 * @param {string} [lang] 语言码（不传则用 learnLanguage）
 * @returns {Promise<string[]>} 注音数组
 */
export async function getPhoneticsBatch(words, lang) {
  if (!words || words.length === 0) return [];
  return Promise.all(words.map((w) => getPhonetic(w, lang)));
}

/** 清空音标内存缓存（语言切换时调用；SW 侧映射表缓存不受影响） */
export function clearPhoneticsCache() {
  _cache.clear();
}

/**
 * 主动查询 LLM 回写后同步本会话音标内存缓存（第613次）：
 *   否则同页先由数据集写入的旧值会一直命中 _cache，LLM 音标要刷新页面才生效。
 * @param {string} lang 语言码
 * @param {string} word 单词
 * @param {string} phonetic 音标（非空才写）
 */
export function primePhoneticCache(lang, word, phonetic) {
  if (!lang || !word || !phonetic) return;
  _cache.set(String(lang) + ':' + String(word).trim().toLowerCase(), String(phonetic));
}
