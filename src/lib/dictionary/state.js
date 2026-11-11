// ============================================================
// 文件职责：词典共享状态与源语言监听（src/lib/dictionary/state.js）
// 跨模块共享状态唯一属主（绝不复制两份）：
//   dictState = { loadedLang, dictMap, loadPromise, currentLearnLang, quietBatch,
//     ranksReadyLang, ranksPromise, _settleRanks }
//   分阶段投影：ranks 先行——ranksReadyLang 记录 rank-only 就绪的语言，
//   ranksPromise 供扫描侧先重扫出高亮；_settleRanks 是 ranks 承诺的 resolve 函数暂存
//   （loadPromise 异常时兜底 resolve null，承诺永不悬空）。
//   word-loader.js / projection.js / query.js 经 import 引用同一实例读写。
// 本文件还含：DEFAULT_SOURCE_LANG 常量、_ts() 时间戳辅助、setQuietBatch/
//   getLearnLang 导出、chrome.storage 源语言与语言列表档位初始读取及变更监听
//   （模块加载时注册一次，ESM 模块缓存保证副作用只执行一次）。
// ============================================================

// 默认源语言（与 popup.js DEFAULTS.learnLanguage 一致）
export const DEFAULT_SOURCE_LANG = 'en';

// === 加载状态 ===
// 当前已加载的语言（缓存 key），避免同语言重复加载
// 统一词典：Map<word_lower, entry>，entry 含单词全部属性--
//   { rank, tags, lemma, translation, translationLang, phonetic }
// 用户裁定"词典只有一个，所有关于单词的属性都在其中"：
//   - rank/tags：装载/投影时全量就位；lemma：投影带出已持久化的词形（跨会话免重还原）；
//   - translation/translationLang/phonetic：体积大，词条保留字段、首次 lookupFull 按需
//     直读 IDB 懒填充，此后直读内存词典（免每次查 IDB）。
// 加载 Promise（避免并发加载）
// 批量处理静音开关：分屏扫描/整句注释等批量路径在批内置静音，
//   使"一屏扫描只打印一条统计"（logBatch 汇总），①②③逐词日志仅在用户主动查词时打印。
export const dictState = {
  loadedLang: null,
  dictMap: null,
  loadPromise: null,
  currentLearnLang: DEFAULT_SOURCE_LANG,
  quietBatch: false,
  ranksReadyLang: null,                // 分阶段 Stage 1 就绪语言（rank-only 可扫）
  ranksPromise: null,                  // 分阶段 Stage 1 承诺（同语言复用）
  _settleRanks: null,                  // ranks 承诺 resolve 暂存（异常兜底用）
  maxRank: 0                          // 词频表上界（当前语言 wordfreq 最大 rank = 词数），
                                      //   词频范围上界默认值来源；装载/投影构建时维护
};

// === 释义语言词表（第581次，用户裁定"扫描生词的时候，剔除释义语言表"） ===
// 学习语言文本里的词若在释义语言词表里也存在（中日同形汉字词/同源词等），
//   用户本就认识 → 扫描生词时直接剔除，不算生词。词表经 loadWordfreq(释义语言)
//   按同源路径（SW 代理 + SHA-256 校验 + cBpack 解码）装载为 Set，仅作成员判定。
dictState.currentMeaningLang = null;   // 当前释义语言（storage.meaningLanguage，默认 zh）
dictState.meaningWords = null;         // Set<string> 释义语言词表（就绪后剔除才启用）
dictState.meaningWordsLang = null;     // 已就绪词表语言（≠ currentMeaningLang 即待装载）
dictState.meaningWordsPromise = null;  // 在途装载 Promise（单例防并发重复拉包；带 _lang 标记）
dictState.meaningFailAt = 0;           // 上次装载失败时间戳（60s 冷却，防逐词触发重试风暴）

/** 设置/取消词典逐词日志静音（批量处理期间置 true，结束置 false）
 * 引用计数而非全局布尔：多个批量路径并发时（分屏扫描与整句注释交错），
 *   任一路径的 finally 置 false 会提前解除其它仍在进行批次的静音，导致逐词日志
 *   刷屏（用户："后台一直打印查询词典"）。置 true 计数加一，置 false 减一，
 *   计数为 0 才真正解除静音。
 */
let _quietDepth = 0;
export function setQuietBatch(v) {
  if (v) _quietDepth += 1;
  else _quietDepth = Math.max(0, _quietDepth - 1);
  dictState.quietBatch = _quietDepth > 0;
}

// === 时间戳辅助 ===
export function _ts() {
  const d = new Date();
  return d.toLocaleTimeString('en-GB', { hour12: false }) + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

// === 读取当前 learnLanguage（chrome.storage.local） ===
// 缓存值 + 监听变化，避免每次 lookup 都读 storage
if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
  chrome.storage.local.get({ learnLanguage: DEFAULT_SOURCE_LANG, meaningLanguage: 'zh' }, (res) => {
    dictState.currentLearnLang = res.learnLanguage || DEFAULT_SOURCE_LANG;
    dictState.currentMeaningLang = res.meaningLanguage || 'zh';
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.learnLanguage && changes.learnLanguage.newValue !== dictState.currentLearnLang) {
      console.log(`[VocabRadar][dictionary][${_ts()}] learnLanguage 变更: ${dictState.currentLearnLang} -> ${changes.learnLanguage.newValue}, 重新加载词频`);
      dictState.currentLearnLang = changes.learnLanguage.newValue;
      // 切换语言时清空缓存，触发懒重载（分阶段字段一并清，否则旧语言 ranks 承诺残留）
      dictState.loadedLang = null;
      dictState.dictMap = null;
      dictState.loadPromise = null;
      dictState.ranksReadyLang = null;
      dictState.ranksPromise = null;
      dictState._settleRanks = null;
      dictState.maxRank = 0;
    }
    // langListTier（2026-10-29 三档数据集，用户裁定"形式不变内容变"单档位键）：档位
    //   同时决定语言下拉列表与词频文件档位（data_<tier>/<tier>_<码>）——变更即失效
    //   词典缓存，触发懒重载拉当前语言新档文件（与 learnLanguage 变更同款清理）。
    if (area === 'local' && changes.langListTier && changes.langListTier.newValue !== changes.langListTier.oldValue) {
      console.log(`[VocabRadar][dictionary][${_ts()}] langListTier 变更: ${changes.langListTier.oldValue} -> ${changes.langListTier.newValue}, 重新加载词频`);
      dictState.loadedLang = null;
      dictState.dictMap = null;
      dictState.loadPromise = null;
      dictState.ranksReadyLang = null;
      dictState.ranksPromise = null;
      dictState._settleRanks = null;
      dictState.maxRank = 0;
      // 第581次：释义语言词表按档位文件装载，档位变更一并失效（懒重载）
      dictState.meaningWords = null;
      dictState.meaningWordsLang = null;
      dictState.meaningWordsPromise = null;
      dictState.meaningFailAt = 0;
    }
    // 第581次：释义语言变更 → 旧词表作废，下次判定触发按新语言懒装载
    if (area === 'local' && changes.meaningLanguage && changes.meaningLanguage.newValue !== dictState.currentMeaningLang) {
      console.log(`[VocabRadar][dictionary][${_ts()}] meaningLanguage 变更: ${dictState.currentMeaningLang} -> ${changes.meaningLanguage.newValue}, 释义语言词表重载`);
      dictState.currentMeaningLang = changes.meaningLanguage.newValue;
      dictState.meaningWords = null;
      dictState.meaningWordsLang = null;
      dictState.meaningWordsPromise = null;
      dictState.meaningFailAt = 0;
    }
  });
}

/**
 * 读取当前源语言（统一词典 key 前缀用）
 * @returns {string}
 */
export function getLearnLang() {
  return dictState.currentLearnLang || DEFAULT_SOURCE_LANG;
}
