// ============================================================
// 文件职责：词典同步/异步查询接口（src/lib/dictionary/query.js）
// 来源：拆分自 src/lib/dictionary.js（ES Modules 模块化拆分）
// 拆分日期：2026-08-28
// 原 dictionary.js 的查询类导出集中在本文件（门面 dictionary.js 仅
//   re-export，符号名不变，所有引用方零改动）：
//   ensureReady / lookup / lookupFull / isLoaded / getDiagState
// lookup 同步读内存统一词典 dictState.dictMap（投影构建见 projection.js）；
//   lookupFull 组装词条并懒直读 IDB 补全 translation/phonetic
//   （getWord/updateFields 经 word-db.js）。
// 三个一次性日志 Set（_firstLookupLogged/_oovLogged/_asmLogged）仅本模块使用。
// 第597次：词形还原功能整体移除——lookup/lookupFull 不再返回 lemma，
//   lookupWithLemmatizer 删除，标签匹配只按词面精确命中。
// ============================================================

import { dictState, DEFAULT_SOURCE_LANG } from './state.js';
import { _loadDict } from './projection.js';
// 第581次：释义语言词表懒装载（isMeaningLangWord 首次判定触发；word-loader 仅依赖
//   state.js，无环）
import { ensureMeaningWords } from './word-loader.js';
// 反思（2026-08-11 第二十七次）：统一词典存储
//   lookup() 仍同步读 Maps（高频调用，不能 async）；
//   lookupFull() 异步读 IDB 完整记录，缺失的 rank/tags 从 Maps 回填并写回 IDB。
//   translation/phonetic 字段由 translator.js/phonetics.js 各自读写。
import { getWord, getWordsBatch, updateFields, countTranslationEntries } from '../word-db.js';
// 反思（2026-08-16 第七十次）：词典层数据来源账本--lookupFull 在真实的
//   needsMaps 决策点（IDB 直读 vs Maps 组装写回）计数 rank/tags 来源，
//   由调用方把当前批次账本传进来（可选，其他调用方不传即不计数）。
import { incField } from '../dict-stats.js';
// 2026-11-04：词典外单词日志接入调试阀门（用户："都不注释表外单词，那还扫啥"）——
//   annotateOov=false 时扫描层本就跳过表外词（scan.js queryWord 不注释/不翻译/不收集），
//   该日志纯属流水，默认静默；引导页"调试日志"开关打开后才打印。
import { isDebugLog } from '../log-flag.js';

// 反思（2026-08-18 第七十四次）：打印只按用户定的三种情形：
//   ①第一次查询词典（_firstLookupLogged）②词典外单词（_oovLogged，2026-11-04 起挂 debugLog 阀门）
//   ③词典中没有的属性（_asmLogged）
const _firstLookupLogged = new Set();
const _oovLogged = new Set();
const _asmLogged = new Set();

function _ensureInit() {
  if (!dictState.loadPromise) _loadDict().catch(() => {});
}

/**
 * 释义语言词表命中判定（第581次，用户裁定"扫描生词的时候，剔除释义语言表"——
 *   取代第580次 isSameLangDef 多道判定，简单普世）。
 * 规则：学习语言文本里的词若在释义语言词表里也存在（中日同形汉字词/同源词等），
 *   用户本就认识 → 不算生词。调用方（生词认定层）据此剔除该词。
 * 前提：学习语言≠释义语言（同语言学习不判）；词表未就绪时放行并触发懒装载
 *   （fire-and-forget，与词典冷装载期不产注释的既有哲学一致——如实不遮蔽，
 *   装载就绪后从下一批扫描起生效；失败 60s 冷却，见 ensureMeaningWords）。
 * @param {string} word 小写单词
 * @returns {boolean} 释义语言词表命中返回 true
 */
export function isMeaningLangWord(word) {
  const meaning = dictState.currentMeaningLang;
  if (!meaning || meaning === dictState.currentLearnLang) return false;
  if (dictState.meaningWordsLang !== meaning) {
    ensureMeaningWords(meaning);
    return false;
  }
  return !!(dictState.meaningWords && dictState.meaningWords.has(String(word || '').toLowerCase()));
}

// 词典初始化（2026-08-18 第七十三次）：插件初始化时由 startHint/web-sidebar 等入口
//   await 本函数，确保扫描前词典已装载（wordfreq/wordlists 送入词典）。
//   装载函数只在初始化或数据损坏不全时启用；之后业务只查词典。
export function ensureReady() {
  if (!dictState.loadPromise) {
    // 2026-09-09 第二百四十一次竞态修复（用户："OCR failed: Cannot read properties of
    //   null (reading 'catch')"）：_loadDict 是 async，同步段在 projection.js L42
    //   await storage.get(wfUpdates 检查) 处让出，L67 dictState.loadPromise=... 尚未执行；
    //   旧实现此处直接 return dictState.loadPromise → 首个调用者拿到 null。
    //   第二百四十次删 startGuideVideoSidebar 词典预载后，引导页 OCR 场景本句注释链
    //   （asr-common L442 ensureReady().catch）成为首调用者 → null.catch 同步炸 →
    //   异常沿 appendResult 抛到 guide/ocr.js catch → toast 报错。
    //   修法：把本次装载 Promise 同步持有为 loadPromise 兜底（与 projection.js 后续
    //   自赋值共存——_loadDict 恢复后 L63 复用检查不匹配即覆盖为内部 Promise 并打
    //   _lang 标记，本 Promise resolve 值即其 return，语义不变）。对照组
    //   ensureRanksReady 同形态（有 || Promise.resolve(null) 兜底不炸但首轮空转，
    //   自愈）——第二百四十四次已同款修复，见下方。同批受益：scan.js L112 /
    //   web-sidebar-impl L229 同形态链式调用。
    dictState.loadPromise = _loadDict().catch(() => {});
  }
  return dictState.loadPromise;
}

/**
 * 等待词频先行就绪（分阶段投影 Stage 1，2026-09-04）
 * ranks 到即 resolve（rank-only dictMap 可扫出高亮），tags 随后 Stage 2 合并。
 * 承诺永不悬空：装载总失败时 resolve null，调用方按无词典继续（与 ensureReady 失败语义一致）。
 * @returns {Promise<Map|null>} rank-only 或完整词典 Map（失败 null）
 */
export function ensureRanksReady() {
  if (dictState.ranksReadyLang && dictState.dictMap) return Promise.resolve(dictState.dictMap);
  if (!dictState.ranksPromise) {
    // 第二百四十四次竞态修复（同 ensureReady 第二百四十一次形态，用户拍板"修ensureRanksReady"）：
    //   _loadDict 是 async，同步段在 projection.js L42 await storage.get(wfUpdates) 处
    //   让出，L83 dictState.ranksPromise=new Promise(...) 尚未执行；旧实现
    //   return dictState.ranksPromise || Promise.resolve(null) → 首个调用者
    //   （scan.js L103 ensureRanksReady().then）拿到立即 resolve 的 null，
    //   首轮按"无词典"空转一轮（自愈但白跑，第二次起才正常）。
    // 第二百四十五次修正（用户拍板）：上式兜底把整装载 Promise 赋给 ranksPromise 后，
    //   首调者（scan.js L103）被绑死在"完整装载完成"上，Stage 1 分阶段收益丢失
    //   （实测词频先行就绪与词典就绪仅差 0.9ms，Stage 2 整投影 116ms 被吞进等待）。
    //   projection.js _loadDict 已把 Stage 1 ranksPromise 注册上移至同步段（首个 await
    //   之前）——本函数现在只需触发装载再读回同步段注册的承诺；仅当 _loadDict 因
    //   "已装载命中"快速返回未注册（SLOW 首装完成后 ranksReadyLang 未标记的窗口）时，
    //   才用本次整装载结果兜底，承诺永不悬空（原语义保留）。
    const _p = _loadDict().catch(() => null);
    if (!dictState.ranksPromise) dictState.ranksPromise = _p;
  }
  return dictState.ranksPromise;
}

/**
 * 词频是否先行就绪（rank-only 可扫）
 * @returns {boolean}
 */
export function isRanksLoaded() {
  return !!(dictState.ranksReadyLang && dictState.dictMap);
}

/**
 * 等待词表标签字段就绪（2026-10-06 用户裁定"各个字段独立……可以当作多个不同词典"）
 * tags 在 FAST 路由后台 Stage 2 合并、SLOW/rebuild 路随合并/重建完成落定（projection.js）。
 * 消费方：my-words 词表选择器（getWordsByTag 前置等待）——唯一真需要 tags 的调用方；
 *   其余消费方一律词频级（ensureReady/ensureRanksReady），不得陪等 tags。
 * 承诺永不悬空：合并异常/重建失败/装载异常均按当前 dictMap 实况落定（projection.js
 *   各落定点 + 此处兜底，与 ensureRanksReady 第二百四十四/四十五次同款防竞态）。
 * @returns {Promise<Map|null>} 当前词典 Map（tags 已尽力合并，实况可查）
 */
export function ensureTagsReady() {
  if (dictState.tagsPromise) return dictState.tagsPromise;
  // 未注册（_loadDict 未启动）：触发装载读回同步段注册的承诺；兜底永不悬空
  const _p = _loadDict().catch(() => null);
  if (!dictState.tagsPromise) dictState.tagsPromise = _p;
  return dictState.tagsPromise;
}

/**
 * 查询单词，返回 { rank, tags }
 *
 * 查询逻辑：
 *   1. 词典命中：rank 为词频排名（1-N）
 *   2. 词典未命中：rank 为 null（表外词，由 translator 在线查询释义）
 *   3. tags 从词典 tags 字段查询（词面精确匹配）
 *
 * 反思（2026-08-02）：
 *   - 旧版返回 { word, translations, rank, tags }（含静态释义）
 *   - 新版移除 translations 字段，释义改为 translator.js 异步获取并缓存
 *   - annotator.js / text-hint-impl.js 调用方需适配：lookup 不再返回 translations
 *
 * @param {string} word 单词（不区分大小写）
 * @returns {{rank: number, tags: string[]}|null} 词条或 null
 *   - 词典命中（rank 有记录）：{rank, tags}
 *   - 表外词（词典无记录）：null（由调用方判定是否在线翻译）
 */
export function lookup(word) {
  // 反思（2026-08-17 第七十二次补充）：词典自初始化--词典未就绪时触发异步加载，
  //   本次返回 null（调用方按表外词处理），下次命中。
  if (!dictState.dictMap) {
    _ensureInit();
    return null;
  }
  const lower = (word || '').toLowerCase();
  if (!lower) return null;

  const entry = dictState.dictMap.get(lower);
  // 1. 词典查询：rank（rank/tags 在同一词条内；rank 仅数值有效）
  const rank = (entry && typeof entry.rank === 'number') ? entry.rank : undefined;

  if (rank === undefined) {
    // ② 词典外单词（词典无记录）
    // 2026-11-04：挂 debugLog 阀门（用户："都不注释表外单词，那还扫啥"）——
    //   annotateOov=false 时扫描层直接跳过表外词（scan.js queryWord L946），
    //   本日志默认不打，引导页"调试日志"开关打开后可见。
    if (!dictState.quietBatch && isDebugLog() && !_oovLogged.has(lower)) { _oovLogged.add(lower); console.log(`[VocabRadar][dictionary] 词典外单词 "${lower}"`); }
    return null;
  }

  const result = { rank, tags: getTags(lower) };
  // ① 第一次查询词典
  if (!dictState.quietBatch && !_firstLookupLogged.has(lower)) { _firstLookupLogged.add(lower); console.log(`[VocabRadar][dictionary] 词典条目 "${lower}" ->`, result); }
  return result;
}

/**
 * 查询单词完整记录（异步，含 translation/phonetic）
 *
 * 反思（2026-08-11 第二十七次）：用户要求"所有跟随单词的属性只存一个词典"。
 * 反思（2026-08-21 第八十九次）：词典只有一个且含全部属性--本函数直接读写统一词典
 *   _dictMap 词条（rank/tags/translation/translationLang/phonetic）：
 *   - 词条未组装（无记录或 rank 未定义）：从词频表组装并写回词典（内存 + IDB）；
 *   - translation/translationLang/phonetic 未直读过（undefined）：按需读一次 IDB 补全，
 *     之后同词查询直接走内存词典（不再每次查 IDB）；字段为 null 时调用方（tooltip）
 *     自行调 translate()/getPhonetic() 获取并写回。
 *
 * 返回字段说明：
 *   - rank：number|null；tags：string[]
 *   - translation：string|null（null=未翻译或 translationLang 不匹配）
 *   - translationLang：string|null（用于调用方判断译文是否过期）
 *   - phonetic：string|null（null=未注音）
 *
 * @param {string} word 单词
 * @param {object} [stats] 当前批次数据来源账本（可选；第七十次起由文本提示路径传入，
 *   在组装决策点真实计数 rank/tags 来自统一词典直读还是组装）
 * @returns {Promise<{rank: number|null, tags: string[], translation: string|null, translationLang: string|null, phonetic: string|null}|null>}
 *   词典命中（rank 有记录或表外词已登记）：完整记录
 *   表外词：返回 null（与 lookup 行为一致）
 */
export async function lookupFull(word, stats) {
  if (!word) return null;
  const lower = (word || '').toLowerCase();
  if (!lower) return null;
  const lang = dictState.loadedLang || dictState.currentLearnLang || DEFAULT_SOURCE_LANG;

  // 反思（2026-08-16 第七十二次）：词典只加载一次--startHint / web-sidebar 启动时
  //   已 await loadDictionary()，此处不再重复加载；若词典未就绪（极端竞态），
  //   直接返回 null，调用方降级到 lookupWord（同步内存词典组装）。
  if (!dictState.dictMap) return null;

  let entry = dictState.dictMap.get(lower);

  // 1) 词条未组装（无记录或 rank 未定义）：从词频表组装并写回
  if (!entry || entry.rank === undefined) {
    if (stats) { incField(stats, 'rank', 'asm'); incField(stats, 'tags', 'asm'); }
    const mapResult = lookup(lower);
    // lookup 返回 null 表示表外词（词典未命中）；表外词也写入词典（rank=null），避免反复组装
    const rank = mapResult ? mapResult.rank : null;
    const tags = mapResult ? mapResult.tags : [];
    if (!entry) {
      entry = { rank, tags, translation: undefined, translationLang: undefined, phonetic: undefined };
      dictState.dictMap.set(lower, entry);
    } else {
      entry.rank = rank;
      if (mapResult) entry.tags = tags;
    }
    // 写回 IDB 词典：之后刷新/换站直接读词典字段，不再逐词组装。
    // 第一百八十七次·性能修复：这里原本是 await —— 但写回的目的只是"下次更快"，
    //   本次查询结果（rank/tags）已在上面写进内存词条，不依赖写回完成。
    //   而首屏扫描是 for + await 串行，每个首见词多等一次 SW 写往返（本次实测
    //   1069 次串行查词），高亮就被硬生生推后数秒。改为 fire-and-forget，
    //   失败仍静默（原 catch 语义不变），不吞异常到控制台以外的地方。
    try {
      updateFields(lang, lower, { rank, tags }).catch(() => {});
    } catch (e) { /* 写回失败不阻塞 */ }
  } else {
    // 数据源账本：统一词典词条直读命中
    if (stats) { incField(stats, 'rank', 'dict'); incField(stats, 'tags', 'dict'); }
  }

  // 2) 完整属性（translation/translationLang/phonetic）未直读过（undefined）-> 读一次 IDB 补全；
  //    已补全过的词条直接走内存词典（自愈：IDB 有更强值时回填词条）
  if (entry.translation === undefined || entry.phonetic === undefined) {
    let record = null;
    try {
      record = await getWord(lang, lower);
    } catch (e) { /* IDB 失败不阻塞 */ }
    if (record) {
      if (!(typeof entry.rank === 'number') && typeof record.rank === 'number') entry.rank = record.rank;
      if ((!Array.isArray(entry.tags) || entry.tags.length === 0) && Array.isArray(record.tags) && record.tags.length > 0) entry.tags = record.tags;
    }
    entry.translation = (record && record.translation !== undefined) ? record.translation : null;
    entry.translationLang = (record && record.translationLang) ? record.translationLang : null;
    entry.phonetic = (record && record.phonetic !== undefined) ? record.phonetic : null;
  }

  const result = {
    rank: entry.rank,
    tags: Array.isArray(entry.tags) ? entry.tags : [],
    translation: entry.translation,
    translationLang: entry.translationLang,
    phonetic: entry.phonetic
  };
  if (!dictState.quietBatch && !_firstLookupLogged.has(lower)) { _firstLookupLogged.add(lower); console.log(`[VocabRadar][dictionary] 词典条目 "${lower}" ->`, result); }
  return result;
}

/**
 * 第一百八十七次·批量预取（症状⑥性能修复）
 *
 * 用户实测（learn.microsoft.com）：一次首屏扫描"串行查词 1069 次"，而 lookupFull 对
 *   每个首见词要走 1~2 次 SW 消息往返（updateFields 写 + getWord 读），
 *   processBatch 又是 for + await 串行 —— 往返次数 × 单次往返延迟直接叠成秒级，
 *   这就是"扫描早已走完（4105ms）却迟迟不见提示"的另一半原因。
 *
 * 本函数在每批扫描开始前，用**一次** getWordsBatch（WORD_DB_GET_BATCH，SW 侧单事务
 *   并发 get）把该批词的完整记录取回，写进内存词条的 translation/translationLang/
 *   phonetic 字段。随后 lookupFull 的第 2 段（entry.translation===undefined）即全部
 *   命中内存，不再逐词 getWord。
 *
 * 语义保持：写入的字段值与 lookupFull 第 2 段完全一致（缺失置 null，并做同样的
 *   rank/tags 自愈回填）；词典未就绪（dictMap 为 null）时直接返回，不建表、
 *   不写"假值"，与第一百六十九次"假 null 绝不入缓存"的约束一致。
 *
 * @param {string[]} words 本批出现的小写单词（可含重复，内部去重）
 * @returns {Promise<void>} 失败静默（预取只是加速，失败退回逐词路径）
 */
export async function prefetchFull(words) {
  if (!dictState.dictMap || !words || words.length === 0) return;
  const lang = dictState.loadedLang || dictState.currentLearnLang || DEFAULT_SOURCE_LANG;
  // 只预取"尚未直读过完整属性"的词：已补全过的词条本就走内存，无需再读。
  const need = [];
  const seen = new Set();
  for (const w of words) {
    const lower = (w || '').toLowerCase();
    if (!lower || seen.has(lower)) continue;
    seen.add(lower);
    const e = dictState.dictMap.get(lower);
    if (e && e.translation !== undefined && e.phonetic !== undefined) continue;
    need.push(lower);
  }
  if (need.length === 0) return;
  let records = [];
  try {
    records = await getWordsBatch(lang, need);
  } catch (e) { return; /* 预取失败：退回 lookupFull 逐词路径，行为不变 */ }
  if (!Array.isArray(records)) return;
  for (let i = 0; i < need.length; i++) {
    const lower = need[i];
    const record = records[i] || null;
    let entry = dictState.dictMap.get(lower);
    // 词典里还没有该词条时不新建（新建会让 lookupFull 第 1 段误判"已组装"而跳过
    //   rank/tags 的组装与写回）；仅当 IDB 已有记录时才建，且字段照抄记录。
    if (!entry) {
      if (!record) continue;
      entry = {
        rank: (typeof record.rank === 'number') ? record.rank : null,
        tags: Array.isArray(record.tags) ? record.tags : [],
        translation: undefined, translationLang: undefined, phonetic: undefined
      };
      dictState.dictMap.set(lower, entry);
    } else if (record) {
      if (!(typeof entry.rank === 'number') && typeof record.rank === 'number') entry.rank = record.rank;
      if ((!Array.isArray(entry.tags) || entry.tags.length === 0) && Array.isArray(record.tags) && record.tags.length > 0) entry.tags = record.tags;
    }
    entry.translation = (record && record.translation !== undefined) ? record.translation : null;
    entry.translationLang = (record && record.translationLang) ? record.translationLang : null;
    entry.phonetic = (record && record.phonetic !== undefined) ? record.phonetic : null;
  }
}

/**
 * 查询单词的词表标签（词面精确匹配）
 * @param {string} word 已小写的单词
 * @returns {string[]} 标签数组（无标签返回空数组）
 */
function getTags(word) {
  if (!dictState.dictMap) return [];
  const entry = dictState.dictMap.get(word);
  return (entry && Array.isArray(entry.tags) && entry.tags.length > 0) ? entry.tags.slice() : [];
}

/**
 * 词典是否已加载（兼容旧接口，但新接口返回词典加载状态）
 * @returns {boolean}
 */
export function isLoaded() {
  return dictState.dictMap !== null;
}

/**
 * 词频表上界（当前语言 wordfreq 最大 rank = 词数，装载/投影构建时维护）
 * 供词频范围上界默认值：词典未就绪返回 0，引导页据此回退到词频表上界。
 * @returns {number}
 */
export function getMaxRank() {
  return dictState.maxRank || 0;
}

/**
 * 诊断信息（2026-08-14 第五十四次）：供诊断悬浮窗展示词典加载状态
 * 反思（2026-08-14 第五十五次修正）：旧版含 learnLangs: LANGUAGES 字段，但本模块
 *   未定义/未导入 LANGUAGES，getDiagState() 抛 ReferenceError -> 诊断窗显示
 *   "LANGUAGES is not defined"。移除该字段。
 * 反思（2026-08-21 第八十八次）：词典只有一个--诊断只报一个词条数（dictSize），
 *   不再分 wordfreq/wordlists 两个数字。
 * 第三百四十六次（用户裁定方案 A"有啥就出啥"）：新增 rebuildPending 字段——库残缺时
 *   源重建改后台跑（projection.js 不再 await 阻塞就绪），引导页轮询此字段：非空 =
 *   后台构建中（就绪行 ◑◒◐◓ 轮播提示），清空 = 重建结束（停轮播 + 重取分项数字）。
 * @returns {{loadedLang:string|null, dictSize:number, loadPending:boolean, currentLearnLang:string|null, rebuildPending:string|null}}
 */
export function getDiagState() {
  return {
    loadedLang: dictState.loadedLang,
    dictSize: dictState.dictMap ? dictState.dictMap.size : 0,
    loadPending: !!(dictState.loadPromise && !dictState.loadedLang),
    currentLearnLang: dictState.currentLearnLang || null,
    rebuildPending: dictState.rebuildPending || null
  };
}

// 第三百三十九次（用户："各个字段分别统计"）：词典各字段分项规模统计——引导页就绪行
//   分项显示的取数接口。三个字段各自的计数口径（不是并集一个数）：
//   ① 词频 rankCount：内存 dictMap 中 rank 为 number 的词条数；
//   ② 词表 tagCount：内存 dictMap 中 tags 数组非空的词条数；
//   ③ 翻译 transCount：d_trans 分表 by-lang 索引计数（内置翻译包 40261 词设计上不进
//      内存投影、直接写 d_trans 懒读，dictMap 数不出，必须经 SW 查 IDB；另含运行时
//      在线翻译缓存写入的词条，属真实状态如实显示）。
//   ①② 同步遍历 dictMap（3.8 万条目毫秒级）；③ 异步经 SW 消息。失败一律按 0 兜底
//   （计数函数内部已 try/catch），不允许统计失败影响页面。
// @returns {Promise<{lang, total, rankCount, tagCount, transCount}>}
export async function getDictFieldStats() {
  let rankCount = 0, tagCount = 0;
  const dm = dictState.dictMap;
  if (dm) {
    for (const e of dm.values()) {
      if (typeof e.rank === 'number') rankCount++;
      if (Array.isArray(e.tags) && e.tags.length > 0) tagCount++;
    }
  }
  const lang = dictState.loadedLang || dictState.currentLearnLang || DEFAULT_SOURCE_LANG;
  let transCount = 0;
  try {
    transCount = await countTranslationEntries(lang);
  } catch (_) { /* 兜底：保持 0 */ }
  return { lang, total: dm ? dm.size : 0, rankCount, tagCount, transCount };
}

// 330次：按词表标签取整表单词（My Words 词表快捷选择器并入文本框用）——
//   同步遍历内存 dictMap（3.8 万条目毫秒级，与 getDictFieldStats 同口径）；
//   词典未就绪时返回空数组（调用方先 await ensureReady 保证就绪）。
//   tags 是 string[]（wordlists.jsonl 装载时反转组装 Map<word_lower, [tags]>），
//   匹配为精确元素匹配；返回词表原词（即原形），按字母排序便于阅读。
export function getWordsByTag(tag) {
  const dm = dictState.dictMap;
  const out = [];
  if (!dm || !tag) return out;
  for (const [word, e] of dm) {
    if (Array.isArray(e.tags) && e.tags.indexOf(tag) !== -1) out.push(word);
  }
  out.sort();
  return out;
}
