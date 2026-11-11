// 注解组装（基于 wordfreq 词频 + translator 在线释义）
//
// 反思（2026-08-02）：
//   - 旧版基于 wordbank.json（含静态 translations），词典命中时直接返回 translations
//   - 新版 dictionary.js lookup 仅返回 { rank, tags }（不再含 translations），
//     所有词的释义都通过 translator.js 在线查询后 fnv1aHash 100分桶缓存本地
//   - lookupWord 统一返回 pending=true（释义待异步获取），由调用方决定阻塞/非阻塞模式
//   - getAnnotations 中"词典命中"和"表外"分支合并为统一的异步翻译流程

import { lookup, lookupWithLemmatizer, getLearnLang, setQuietBatch, isLoaded, isMeaningLangWord } from './dictionary.js';
// 第一百九十九次：hasCachedLemma 守卫已删除（自败守卫，见 getAnnotationsInner 内注释）
import { extractWords } from './tokenizer.js';
import { translate, getMeaningLang, targetScriptOk } from './translator.js';
import { getWordsBatch, updateFields } from './word-db.js';
// 反思（2026-08-16 第七十次）：词典层数据来源账本——getAnnotations 每次处理
//   真实计数 文本字符/分词/去重单词 与 各属性(rank/lemma/tags/释义) 来自统一词典(IDB)
//   直读 还是 临时组装，供诊断悬浮窗展示（详见 dict-stats.js）。
import { beginBatch, countChars, countTokens, countUnique, incField, incScalar, logBatch } from './dict-stats.js';
// 反思（2026-08-16 第六十六次）：释义清洗——统一词典中可能缓存了早期未清洗的
//   "原形(释义)的屈折说明"脏数据（如 "v. 促进( facilitate的第三人称单数 ); ..."），
//   读缓存时清洗一次，旧脏数据不再污染页面/侧栏注释。
import { cleanDictEntry } from './dict-clean.js';
// 第367次：0命中诊断接 diagLog 阀门（引导页「诊断日志」开关）
import { isDiagLog } from './log-flag.js';
// 20261014 用户令"给用户看的一并走 i18n"：rankToStage 的"表外"随 UI 语言（th.outside）
import { t } from './i18n.js';
// 第三百七十次（方案A）：诊断记录器——每句注释统计/单词翻译结果上报，诊断悬浮窗读取。
import { reportLine, reportTranslate } from './ann-diag.js';

// 已打印词形日志的词（2026-08-18 第七十三次）：词形日志仅第一次打印，
//   避免 IDB 写回失败/页面刷新后"首次查询词形"反复刷屏。
// 反思（2026-08-18 第七十四次）：本 Set 已移除——词形日志统一由 dictionary.js
//   按用户三种情形（①首次查词典 ②词典外单词 ③词典缺属性组装）打印，此处不再重复。

// === 词频范围上界（唯一属主，模块级） ===
// 默认 Infinity = 不限制（仅用下界，兼容全部既有行为）；消费方启动/设置变更时
//   经 setRankMax 写入（storage.rankThresholdMax，0/缺省=不限制）。
let _rankMax = Infinity;

/** 设置词频上界（0/无效值=不限制）。供各消费方读取配置后写入 */
export function setRankMax(v) {
  _rankMax = (typeof v === 'number' && isFinite(v) && v > 0) ? v : Infinity;
  return _rankMax;
}

/** 读当前词频上界（±Infinity=不限制）。供显示口径再过滤（filterByCurrentRank 等） */
export function getRankMax() {
  return _rankMax;
}

// === 首现注释台账（会话级，修复 later 轻注释的 IDB 写回竞态） ===
// 反思（2026-10-30）：用户报"字幕 3 分钟之后只有文字、没有生词注释"。
//   根因不是时间窗，而是两条通路叠加：
//   ① later 轻注释（isFirst:false）此前只读 getWordsBatch 的 idbByWord 快照，
//      而首现注释的 rank/lemma/translation 是 processWord 里异步写回 IDB 的；
//   ② 视频侧 ASR 缓存回放是"一次性同步 fire 上百句"，句 A 先同步占位 _seenWords，
//      句 B 立即判为 seen 走 later 通路——此时 IDB 尚无记录 → laterNote 全部 skip，
//      整句 0 注释，且被 _annotationsCache 永久缓存 → 3:01 之后的循环段落全是纯文本。
//   修法：会话内为"首现处理中"的词开一张台账（key 含 learnLang/meaningLang），
//   首现结论（含异步译文）落账；后句的 later 通路先查台账，未结则等（有超时兜底），
//   命中就直接产 isFirst:false 轻注释，不再依赖 IDB 的写回时序。
//   台账缺失（如首现发生在别的调用方/本次会话之前）时仍回退 IDB 读（laterNote）。
const _firstNoteLedger = new Map();   // key -> { settled, value, promise, resolve }
const _FIRST_NOTE_LEDGER_MAX = 4000;
// 后句等待首现结论的上限：翻译卡住时不至于让整句注释永久 pending（超时回退 IDB 读）
const _FIRST_NOTE_WAIT_MS = 6000;

function _firstNoteKey(lang, meaningLang, word) {
  return `${lang}|${meaningLang}|${word}`;
}

/** 开一条首现台账（同步调用，保证同批并发句能立刻查到"处理中"） */
function _openFirstNote(key) {
  // 同一词可能被多个消费方（视频侧栏 / 字幕叠加 各自的 seen 集合）同时判为首现：
  //   此处复用尚未结算的条目，避免后开者覆盖前开者、把前者的等待者晾到超时。
  const existed = _firstNoteLedger.get(key);
  if (existed && !existed.settled) return existed;
  const entry = { key, settled: false, value: null, promise: null, resolve: null };
  entry.promise = new Promise((res) => { entry.resolve = res; });
  _firstNoteLedger.set(key, entry);
  // 简单容量保护：超限时淘汰最早插入的一条（Map 保持插入序）
  if (_firstNoteLedger.size > _FIRST_NOTE_LEDGER_MAX) {
    const oldest = _firstNoteLedger.keys().next();
    if (!oldest.done) _firstNoteLedger.delete(oldest.value);
  }
  return entry;
}

/** 落账并唤醒等待者（ann=null 表示首现没产出注释，后句同样跳过） */
function _settleFirstNote(entry, ann) {
  if (!entry || entry.settled) return;
  entry.settled = true;
  entry.value = ann || null;
  entry.resolve(entry.value);
}

/** 等首现结论：返回 ann / null（已结=无注释）/ undefined（超时，调用方回退 IDB） */
function _awaitFirstNote(entry) {
  if (entry.settled) return Promise.resolve(entry.value || null);
  return new Promise((res) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; res(undefined); } }, _FIRST_NOTE_WAIT_MS);
    entry.promise.then((v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      res(v || null);
    });
  });
}


// === My Words（用户生词/熟词表，唯一属主，模块级） ===
// 优先级高于词频范围：熟词一律不标注；生词绕过词频上下界强制标注。
//   消费方启动/设置变更时经 setMyWords 写入（storage.myWords = {new:[], known:[]}，
//   词已小写化）。匹配规则：词形本身或词条原形（lemma）命中均算——
//   用户标记的是查询窗里看到的词，其屈折形式（running/ran）按同一单词对待。
let _newWords = new Set();
let _knownWords = new Set();

/** 设置 My Words 生词/熟词集合（数组元素应为小写单词）。供各消费方读取配置后写入 */
export function setMyWords(newList, knownList) {
  _newWords = new Set(Array.isArray(newList) ? newList : []);
  _knownWords = new Set(Array.isArray(knownList) ? knownList : []);
  return { new: _newWords.size, known: _knownWords.size };
}

/** My Words 命中判断（词形或原形）：known=熟词应跳过；fresh=生词应强制标注 */
export function myWordsHit(word, lemma) {
  return {
    known: _knownWords.has(word) || (!!lemma && _knownWords.has(lemma)),
    fresh: _newWords.has(word) || (!!lemma && _newWords.has(lemma))
  };
}

/**
 * 查单个词的核心逻辑（词典命中+rank>阈值 → 返回 pending 占位；高频词 → null）
 * 这是文本提示与字幕提示共享的底层查词函数，杜绝两处重复代码导致行为不一致。
 *
 * 返回值：
 *   - 词典命中且超阈值：{isWord:true, rank, tags, lemma, translations:[], pending:true}
 *     （释义需调用方通过 translator.js 异步获取，translations 暂为空数组占位）
 *   - 表外单词（词典未命中）：{isWord:true, rank:null, tags:[], lemma:null, translations:[], pending:true}
 *     （与词典命中行为一致，rank=null 区分）
 *   - 词典命中但 rank<=阈值（高频词）：null
 *
 * 反思（2026-08-02）：
 *   - 旧版词典命中返回 pending:false + 静态 translations（来自 wordbank.json）
 *   - 新版移除 wordbank.json，所有词的释义都改为在线查询后缓存本地
 *   - 故所有"待显示词"统一返回 pending:true，由调用方异步获取 translations
 *   - tags 仍来自 wordlists.jsonl（仅英文，2026-09-18 改 JSONL），与 rank 同步返回
 *
 * 反思（2026-08-02 修正）：传递 lemma 字段（词形还原原形）供浮层显示
 *   - 词典直接命中：lemma=null
 *   - 词形还原后命中（running→run）：lemma='run'
 *   - 表外词：lemma=null
 *
 * NaN 防御：entry.rank 非有限数字时视为表外（rank=null），避免 NaN 参与比较
 *
 * @param {string} word 小写单词
 * @param {number} threshold 词频阈值
 * @returns {{isWord:boolean,rank:number|null,tags:string[],lemma:string|null,translations:string[],pending:boolean}|null}
 */
export function lookupWord(word, threshold = 0) {
  // My Words 过滤（优先级高于词频范围，2026-09-18）：熟词一律不标注
  if (_knownWords.has(word)) return null;
  const entry = lookup(word);
  // 生词命中（词形或词条原形）→ 绕过词频上下界强制标注
  const fresh = _newWords.has(word) || (entry && entry.lemma && _newWords.has(entry.lemma));
  // 第581次（用户裁定"扫描生词的时候，剔除释义语言表"）：释义语言词表命中 →
  //   学习语言文本里的词若释义语言里也有，用户本就认识，不算生词。
  //   My Words 生词标记（fresh）优先放行；词表未就绪时放行（懒装载中）。
  if (!fresh && isMeaningLangWord(word)) return null;
  // 词典命中且 rank 在阈值范围内（>下界 且 <=上界）；生词表命中则无视范围
  if (entry && typeof entry.rank === 'number' && isFinite(entry.rank)
      && (fresh || (entry.rank > threshold && entry.rank <= _rankMax))) {
    return {
      isWord: true,
      rank: entry.rank,
      tags: entry.tags || [],
      lemma: entry.lemma || null,  // 词形还原原形（直接命中为 null，词形还原后命中为原形）
      translations: [],  // 反思（2026-08-02）：释义改由 translator 异步获取，暂返回空数组
      pending: true      // 标记释义待异步获取
    };
  }
  // 表外单词（wordfreq 无记录，或词形还原后仍未命中）
  if (!entry) {
    return {
      isWord: true,
      rank: null,
      tags: [],
      lemma: null,
      translations: [],
      pending: true
    };
  }
  // 词典命中但 rank <= 阈值（高频词，不显示）
  return null;
}

/**
 * 同形回显判定（20261029 裁定3升级：规范化后互含也不算生词）。
 * 归一化口径：trim + 小写 + 去所有空白 + 去 Unicode 标点/符号（中英通吃——
 *   「看看 看看」这类带空格回显旧 trim+lower 全等判定拦不住）。
 * 判定：任一方归一后为空（纯标点/空白）→ 不拦；全等 → 拦；互为子串 → 拦
 *   （「规范化分词后若有包含关系，则不认为是需要注释的生词」，用户裁定原话；
 *   口径=归一化字符串包含，覆盖裸回显/复读/嵌套变体）。
 * 「若源词跟释义相同，则不应当当作生词」（2026-09-30 用户裁定，全链路生效）。
 * 翻译层（translator）按第460/461次既有裁定照常产出并缓存同形结果（不在此拦截），
 *   生词认定层/渲染层据本判定拦截：IDB 直读同形→跳过、异步回填同形→splice+dropped、
 *   阻塞模式同形→不 push；th/scan 网页正文高亮复用本判定。
 * @param {string} word 源词
 * @param {string} translation 释义
 * @returns {boolean} 同形/互含返回 true
 */
export function isSameForm(word, translation) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const w = norm(word);
  const t = norm(translation);
  if (!w || !t) return false;
  return w === t || w.includes(t) || t.includes(w);
}
// 反思（第581次）：第580次同语言释义判定 isSameLangDef（假名指纹+学习语言词表反查）
//   已整体废弃——用户裁定"判定过于复杂，应当简单普世，扫描生词的时候，剔除释义语言表"。
//   改为扫描期源头剔除：生词认定各入口经 isMeaningLangWord（dictionary/query.js）判
//   释义语言词表命中即不算生词（学习语言≠释义语言才判；My Words 生词标记仍优先放行）。

/**
 * 对一条字幕文本提取注解
 *
 * 流程：
 *   1. extractWords(text.lower(), lang) 分词+选词（按学习语言）
 *   2. 对每个 word：
 *      - lookupWord 判定是否需要显示（高频词跳过）
 *      - 需要显示 → 通过 translator.translate(word) 异步获取释义
 *        - 词典命中：保留 rank + tags（来自 wordfreq + wordlists）
 *        - 表外：rank=null, tags=[]（仍尝试翻译，结果存入缓存）
 *   3. 去重（seen 集合，跨多次调用需传入外部 seen）
 *
 * 释义获取有两种模式：
 *   - 阻塞模式（onAsyncTranslate 不传）：await translate(word)，翻译完才返回。
 *     首次触发会下载 Translator 模型（几十 MB），可能拖慢渲染。text-hint-impl 用此模式。
 *   - 非阻塞模式（onAsyncTranslate 传入）：先返回 translations:[] + pending:true 占位，
 *     translate 在后台执行，完成后调 onAsyncTranslate(ann)。sidebar 用此模式避免阻塞首屏。
 *
 * 反思（2026-08-02）：
 *   - 旧版区分"词典命中"（直接返回静态 translations）和"表外"（异步翻译）两个分支
 *   - 新版统一为异步翻译流程：所有词都需通过 translator 获取释义（在线查询后缓存本地）
 *   - 简化代码：合并分支，统一调用 translate(word)
 *
 * @param {string} text 字幕文本
 * @param {number} rankThreshold 词频阈值（默认 0=显示所有词典词）
 * @param {Set<string>} seen 去重集合（跨字幕共享，由调用方维护）
 * @param {(ann:{word,tags,translations,rank,pending:boolean})=>void} [onAsyncTranslate]
 *        单词异步翻译完成回调（非阻塞模式）。不传则用阻塞模式。
 * @param {boolean|number} [priority=false] 翻译优先级档（第461次起为档位、布尔兼容，
 *        原样透传 translate()：true/3=交互，2=视频侧栏，1=网页正文，false/0=其他）
 * @param {{laterAnnotations?:boolean}} [opts=null] 第571次（方案甲·用户裁定）：later
 *        轻注释开关——laterAnnotations=true 时 seen 重复词复用首现同款过滤链（熟词/
 *        词频范围/同形回显），通过则产 {isFirst:false} 轻注释（只读 IDB 已有记录，
 *        不发翻译请求）。仅视频侧字幕流（vs/subtitle-renderer.js）开启；其余调用方
 *        不传 opts，行为零变化。
 * @returns {Promise<Array<{word, tags, translations, rank, pending?}>>}
 */
export async function getAnnotations(text, rankThreshold = 0, seen = new Set(), onAsyncTranslate = null, priority = false, opts = null) {
  // 反思（2026-08-19 第八十次）：整句注释属批量路径（视频侧栏/文本侧栏/字幕叠加/ASR/OCR），
  //   处理期间置词典静音，使 ①②③ 逐词日志不刷屏；logBatch 统计统一由 text-hint 分屏扫描输出。
  setQuietBatch(true);
  try {
    return await getAnnotationsInner(text, rankThreshold, seen, onAsyncTranslate, priority, opts);
  } finally {
    setQuietBatch(false);
  }
}

/** getAnnotations 实际实现（批量静音包裹外层，见上方 wrapper） */
async function getAnnotationsInner(text, rankThreshold = 0, seen = new Set(), onAsyncTranslate = null, priority = false, opts = null) {
  // 反思（2026-08-16 第七十二次）：词典只加载一次——startHint/web-sidebar 启动时已加载，
  //   此处不再逐句调 loadDictionary()（用户反馈"每次都加载 wordfreq/wordlists"）。
  //   若 Maps 未就绪（极端竞态），lookup 返回 null，走表外分支。
  // rankThreshold 防御：非数字或 NaN 时回退默认值。
  // 第一百八十五次（用户："也不知道你咋选词的…有高频词"）：旧版回退 0 等于"不过滤高频词"，
  //   与全仓默认阈值（popup/service-worker/th/core/ws/core/video-sidebar 等）不一致；
  //   一旦调用方漏传或传入 NaN（配置未就绪的竞态），高频词就整批漏进词表。
  // 2026-09-29（用户："默认提示4000-5000词频"）：兜底曾改 4000；同日（用户："改回原来的5000-∞"）
  //   撤销词频带，统一兜底恢复 5000（与 popup/sw/th/core/ws/core/video-sidebar/config.json 一致）。
  const threshold = (typeof rankThreshold === 'number' && !isNaN(rankThreshold)) ? rankThreshold : 5000;
  // 第三百七十五次：垃圾 token 便宜守卫——单字母碎片与超长拼接串（频道 handle/URL 片，
  //   如诊断所见 crashcoursekids/youtubecrashcourse/bsky 类）不进 IDB 批量与翻译队列；
  //   英文实词长度恒在 2~24 区间，真词零影响（a/I 本就因高频被滤，此处只是提前止损）。
  //   2026-10-05（用户："改了语言，并不生效，还是按照英语扫"）：分词按学习语言选词
  //   （extractWords(text, lang)），下限移入分词层按语言放宽（CJK 单字词下限 1）。
  const lang = getLearnLang();
  const words = extractWords(text.toLowerCase(), lang).filter((w) => w.length <= 24);
  const annotations = [];
  // 反思（2026-08-16 第七十次）：每批处理的真实账本——文本字符数 / 分词数 / 去重单词数，
  //   以及各属性 词典直读 vs 临时组装 的数量（计数点在下方真实读取/翻译处）。
  const stats = beginBatch('annotator', '整句注释（字幕/侧栏 逐句）');
  countChars(stats, text.length);
  countTokens(stats, words.length);
  // 第三百七十次：整句处理计时起点（诊断窗：每句算注耗时，配合字幕时间线定位晚到段）。
  const _annT0 = Date.now();
  const batchUnique = new Set();

  // 反思（2026-08-13 第五十次）：用户要求"统一词典——刷新页面/换网站后应从词典加载，
  //   只有词典之外的词才重新构建（词频/词形/翻译），还遗漏了注音"。
  //   根因：旧版 lookupWord 只查内存 Maps（wordfreq/wordlists），翻译只查 word-cache
  //   （chrome.storage.local 分桶），均未走 word-db（IndexedDB 统一词典）：
  //   每次刷新页面都重新解压 wordfreq、重新词形还原、重新组装 rank/lemma/tags，
  //   phonetic 也不进统一词典。
  //   修正：getAnnotations 主路径改为从统一词典 IDB 批量读取完整记录
  //   （rank/lemma/tags/translation/phonetic），命中直接用、不再重建；
  //   仅词典之外的词才从 Maps 组装 rank/lemma/tags 并写回 IDB；
  //   翻译命中 IDB（translationLang 匹配）则不再调 translate。
  //   word-db 放在 SW 层（扩展源 IDB），跨页面/跨网站共享（详见 word-db.js）。
  let idbRecords = [];
  try {
    idbRecords = await getWordsBatch(lang, words);
  } catch (e) { /* IDB 失败降级：全部走 Maps */ }
  const idbByWord = new Map();
  for (let i = 0; i < words.length; i++) {
    if (idbRecords[i]) idbByWord.set(words[i], idbRecords[i]);
  }

  // 诊断：首批打印词典状态 + 每词 lookup 结果，排查"字幕0生词"
  // 第367次：_diag 采集同步受 diagLog 阀门控制——阀门关闭时（打包默认）不再为
  //   每词构造诊断字符串（模板串+push 在热路径上纯属浪费），零开销直通。
  const diagOn = isDiagLog();
  const _diag = [];
  // 第369次（方案A层2）：词级并行——旧版逐词串行 await（lookupWithLemmatizer/
  //   updateFields/translate），一个词慢全句慢，N 个生词 N 倍叠加（首词 30s 时
  //   其余词排队等）；渲染端 collectAnnotateMatches（371次前名 collectEdgeMatches）
  //   按词正则匹配+位置排序，与 anns 数组顺序无关，可安全并行。改法：①同步段先做 seen 占位+批内去重（零 await，
  //   182 次 TOCTOU 窗口保持为零；247 次"!isLoaded 不占位"语义保持）；②
  //   Promise.all 并行处理，总耗时=最慢单词；③诊断条目局部化（旧版
  //   `_diag[_diag.length-1] +=` 在并行下会改到别的词的条目）。
  const pendingWords = [];
  // 第571次（方案甲·用户裁定）：seen 重复词的 later 轻注释。视频侧字幕流生词在
  //   片头集中首现后，后续整句全为已见词——原 seen 分支一律 continue（第182次跨句
  //   去重语义），整句 0 注释 0 高亮，用户看到"扫到一半不扫了"。opts.laterAnnotations
  //   开启时（仅 vs/subtitle-renderer.js 传），seen 词经首现同款过滤链后产
  //   {isFirst:false} 轻注释：只读 IDB 已有记录（idbByWord 在本循环前已就绪），
  //   不发翻译请求、不占 seen、不计 unique（首现时已计过）。渲染端 highlightWords
  //   按"注释重复生词"开关决定是否渲染 later（开关关=纯文本，维持原可见行为）；
  //   生词表由 _wordKeys 键集判重，轻注释不重复入表。rec 缺失=首现链路未完成
  //   （冷装载期不产注释也不写回），维持 skipSeen——与第247次哲学一致。
  const laterAnnotations = !!(opts && opts.laterAnnotations);
  // later 轻注释判定：复用 processWord 过滤链（My Words 熟词 → 词频范围 → 同形回显）。
  //   返回 true=被拦（维持 skipSeen 账），false=轻注释已产出。
  const laterNote = (word) => {
    const skip = () => { incScalar(stats, 'skipSeen'); if (diagOn) _diag.push(`${word}:skip(seen)`); return true; };
    const rec = idbByWord.get(word);
    if (!rec) return skip();
    const rank = (rec.rank === undefined || rec.rank === null) ? null : rec.rank;
    const lemma = (typeof rec.lemma === 'string' && rec.lemma) ? rec.lemma : word;
    const tags = Array.isArray(rec.tags) ? rec.tags : [];
    const _mw = myWordsHit(word, lemma);
    if (_mw.known) return skip();
    // 第581次：释义语言词表剔除（My Words 生词标记优先；词表未就绪时放行）
    if (!_mw.fresh && isMeaningLangWord(word)) return skip();
    if (rank !== null && typeof rank === 'number' && isFinite(rank)
        && !_mw.fresh && (rank <= threshold || rank > _rankMax)) return skip();
    const meaningLang = getMeaningLang();
    const idbTrans = (rec.translation && rec.translationLang === meaningLang && targetScriptOk(rec.translation, meaningLang)) ? rec.translation : null;
    let translations = [];
    if (idbTrans) {
      const cleanTrans = cleanDictEntry(idbTrans);
      // 同形回显拦截（口径与 processWord IDB 直读分支一致）
      if (cleanTrans && isSameForm(word, cleanTrans)) return skip();
      if (cleanTrans) translations = [cleanTrans];
    }
    annotations.push({ word, lemma, tags, translations, rank, pending: false, isFirst: false });
    if (diagOn) _diag.push(`${word}:later`);
    return false;
  };
  // 台账命中路径（2026-10-30）：首现结论已落账 → 直接复制成轻注释。
  //   首现能产出注释，说明它已过完整过滤链（My Words 熟词/词频范围/同形回显），
  //   同一 batch 内 threshold/_rankMax/My Words 不变，重复词必然同样通过，无需再判一遍。
  const laterFromFirst = (word, ann) => {
    annotations.push({
      word,
      lemma: (typeof ann.lemma === 'string' && ann.lemma) ? ann.lemma : word,
      tags: Array.isArray(ann.tags) ? ann.tags : [],
      translations: Array.isArray(ann.translations) ? ann.translations.slice() : [],
      rank: (ann.rank === undefined) ? null : ann.rank,
      pending: false,
      isFirst: false
    });
    if (diagOn) _diag.push(`${word}:later(first)`);
    return false;
  };
  // 台账 key：本句为哪些词开了首现台账（word -> entry），批末据此落账
  const _firstEntries = new Map();
  // 首现正在处理中的重复词：先收集，等 Promise.all(pendingWords) 后再逐条结算
  const _laterDeferred = [];
  {
    const uniqSet = new Set();
    for (const word of words) {
      if (seen.has(word)) {
        if (laterAnnotations) {
          if (uniqSet.has(word)) { incScalar(stats, 'skipSeen'); if (diagOn) _diag.push(`${word}:skip(seen)`); continue; }
          uniqSet.add(word);
          // 优先查首现台账：并发句抢跑时 IDB 还没写回，只有台账知道"这词首现产了什么"
          const entry = _firstNoteLedger.get(_firstNoteKey(lang, getMeaningLang(), word));
          if (entry) { _laterDeferred.push({ word, entry }); continue; }
          laterNote(word);
          continue;
        }
        incScalar(stats, 'skipSeen'); if (diagOn) _diag.push(`${word}:skip(seen)`); continue;
      }
      if (isLoaded()) seen.add(word);   // 同步占位（182 次：check 与 act 间窗口压零）
      if (uniqSet.has(word)) continue;  // 批内去重（与词典就绪时 seen 去重等价）
      if (isLoaded()) { batchUnique.add(word); countUnique(stats, 1); }
      uniqSet.add(word);
      // 开台账必须与 seen.add 在同一同步段：后句一看到 seen 就要能查到"处理中"
      if (laterAnnotations && isLoaded()) {
        _firstEntries.set(word, _openFirstNote(_firstNoteKey(lang, getMeaningLang(), word)));
      }
      pendingWords.push(word);
    }
  }
  // 本词首现结论落账：主要覆盖 processWord 的早退分支与阻塞/IDB 直读分支。
  //   异步翻译（onAsyncTranslate）在译文回填后另行落账，故此处遇到 pending 条目先不动。
  const settleFirstNoteFor = (word) => {
    const entry = _firstEntries.get(word);
    if (!entry || entry.settled) return;
    const ann = annotations.find((a) => a && a.word === word && !a.dropped) || null;
    if (ann && ann.pending) return;   // 等异步译文回填后由回调落账
    _settleFirstNote(entry, ann);
  };
  const processWord = async (word) => {
    try {
      return await processWordCore(word);
    } finally {
      settleFirstNoteFor(word);
    }
  };
  const processWordCore = async (word) => {
    // 反思（2026-08-30 第一百八十二次）：用户报障「视频侧栏的句子…生词重复高亮注释」。
    //   根因是本函数对 seen 的用法是 check-then-act（TOCTOU）：上一行做 has() 检查，
    //   而 seen.add() 原先分散在下方三个 push 分支里，两者之间横跨
    //   getWordsBatch / lookupWithLemmatizer / updateFields / translate 四个 await。
    //   vs/subtitle-renderer.js#renderSubtitlePanel 对所有字幕槽同步 fire
    //   collectAnnotationsForSlot（不 await），N 个并发调用共享同一个 _seenWords Set：
    //   句 A 还卡在 await 时句 B 已通过 has() 检查 → 同一个词被多个句子同时收录 → 跨句重复注释。
    //   修正：检查通过即刻占位登记（同步语义），把 check 与 act 之间的窗口压到零。
    //   高频词/无译文等后续 continue 分支也已登记：这些词本就不产注释，登记后其他句子
    //   同样不产注释，与单线程顺序执行的结果一致，不改变可见行为。
    // 第二百四十七次（用户 13:33 github.com 日志：0命中诊断 words 与 lookup 全是
    //   skip(seen)，词典加载=否）：词典冷装载（1~17s）期间的首批扫描把整页词都写进
    //   共享 seen（check-then-act 占位），但词典未就绪时 lookup 全 null → 全部"表外"假象
    //   被滤掉（annotateOov=false）→ 0 注释且词已被占位 → 词典就绪后同会话 skip(seen)
    //   永不再查 → 侧栏/提示永久为空。修法：词典未就绪时不登记 seen（本轮不产注释也不
    //   占位），词典就绪后的重扫可重新查词，桌面条目正常产出。
    if (isLoaded()) {
      seen.add(word);
      if (!batchUnique.has(word)) { batchUnique.add(word); countUnique(stats, 1); }
    }

    // 1. rank/lemma/tags：IDB 有则直接用（词典内单词不重建）；否则 Maps 组装并写回
    // 反思（2026-08-16 第六十九次）：完备性 = 词典记录已带词形字段（lemma 为字符串）。
    //   旧版把 lemma===null（基础形词典词，如 the/run，原词即原形）判为不完备，每次刷新
    //   页面都重新词形还原、逐个组装词形。现首次遇到某词即写回 lemma 字段（变形词存原形、
    //   基础形存小写原词；显示守卫 lemma!==word 不会误显示"原形"行），之后刷新直接读词典字段。
    const rec = idbByWord.get(word);
    let rank = null;
    let lemma = null;
    let tags = [];
    if (rec && rec.rank !== undefined && typeof rec.lemma === 'string' && rec.tags !== undefined) {
      // 统一词典(IDB)直读命中：三个属性都来自词典
      rank = rec.rank;
      lemma = rec.lemma;
      tags = rec.tags || [];
      incField(stats, 'rank', 'dict');
      incField(stats, 'lemma', 'dict');
      incField(stats, 'tags', 'dict');
    } else {
      // 仅首次遇到的单词（IDB 未命中/无词形字段）才组装一次，结果写回词典供后续直读
      let mapResult = lookup(word);
      // 反思（2026-08-15 第六十四次）：统一词典按需--词形未缓存且 IDB 无记录时，
      //   查词 miss 可能是"变形词未还原"（如 ran/children），按需补词形后重查一次。
      // 第一百九十九次：去掉 `!hasCachedLemma(word, lang)` 守卫（自败守卫：缓存暖
      //   ≠ 词条 lemma 正确；lemmatizeOne 自带逐词缓存，重复调用零开销）。
      if (!mapResult || (mapResult.lemma === null && mapResult.rank !== null)) {
        mapResult = await lookupWithLemmatizer(word) || mapResult;
      }
      // 组装账：无论词频表命中/词形还原/纯表外，rank/lemma/tags 都属"临时组装"来源
      rank = mapResult ? mapResult.rank : null;
      lemma = (mapResult && mapResult.lemma) ? mapResult.lemma : word;
      tags = mapResult ? mapResult.tags : [];
      incField(stats, 'rank', 'asm');
      incField(stats, 'lemma', 'asm');
      incField(stats, 'tags', 'asm');
      // 组装结果写回统一词典：之后刷新/换站直接读词典字段，不再逐词组装
      // 第三百六十六次（YouTube 侧栏字幕无注释·层2）：冷装载期 lookup 全 null，组装结果
      //   全是 rank:null/lemma:原词 的坏数据——写回 IDB 后上方完备性判据放行（rank:null
      //   !==undefined、lemma 是字符串、tags 是数组），后续每次查询（含词典就绪后重查）
      //   都直读坏记录 → 永远表外且刷新不恢复。与第247次"不登记 seen"同哲学：冷装载期
      //   查询结果不可信，不持久化。词典就绪后的组装（真表外词 rank:null）仍正常写回。
      if (isLoaded()) {
        try { await updateFields(lang, word, { rank, lemma, tags }); } catch (e) { /* 写回失败不阻塞 */ }
      }
    }
    // 第369次（诊断条目局部化）：并行下 _diag.length-1 可能指向其他词刚 push 的条目，
    //   记住本词条目下标，下方"追加跳过原因"只改自己的条目。
    const diagIdx = diagOn ? (_diag.push(`${word}:${rank !== null ? `r${rank}` : '表外'}`) - 1) : -1;

    // 2. My Words + 阈值范围过滤（2026-09-18）：My Words 优先级高于词频范围——
    //    熟词一律跳过；生词（词形或原形命中）绕过词频上下界强制标注。
    //    跳过账复用 highFreq 通道（诊断串区分真实原因），不新增统计键。
    const _mw = myWordsHit(word, lemma);
    if (_mw.known) {
      incScalar(stats, 'highFreq');
      if (diagIdx >= 0) _diag[diagIdx] += ':熟词跳过';
      return; // 第369次：原循环 continue，processWord 内改 return（跳过本词）
    }
    // 第581次（用户裁定"扫描生词的时候，剔除释义语言表"）：释义语言词表命中 →
    //   学习语言文本里的词若释义语言里也有，用户本就认识，不算生词。
    //   My Words 生词标记（fresh）优先放行；词表未就绪时放行（懒装载中，如实不遮蔽）。
    //   跳过账复用 highFreq 通道，诊断串单独标 ':释义语言剔除' 便于观察剔除量。
    if (!_mw.fresh && isMeaningLangWord(word)) {
      incScalar(stats, 'highFreq');
      if (diagIdx >= 0) _diag[diagIdx] += ':释义语言剔除';
      return; // 第369次：原循环 continue，processWord 内改 return
    }
    if (rank !== null && typeof rank === 'number' && isFinite(rank)
        && !_mw.fresh && (rank <= threshold || rank > _rankMax)) {
      incScalar(stats, 'highFreq');
      if (diagIdx >= 0) _diag[diagIdx] += ':高频跳过';
      return; // 第369次：原循环 continue，processWord 内改 return
    }

    // 3. 释义：优先用统一词典缓存的翻译（translationLang 匹配则无需再调 translate）
    // 反思（2026-08-15 第六十次修正）：旧版用源语言 lang 比对 translationLang，
    //   translationLang 记录的是"目标语言"（释义语言），与源语言永不等 → IDB 翻译
    //   缓存永远视为未命中 → 每次都走异步 translate（即使词典已有译文）。
    //   修正：用 translator 当前目标语言比对，命中则直接取词典译文，符合
    //   "找单词数据只有找词典，词典是缓存层，找不着了再去原始渠道并回填"。
    // 反思（2026-09-27）：补 targetScriptOk 文字系统校验——旧渠道缺陷的存量脏缓存
    //   （中文释义配任意 translationLang）在此失效，走 translate 重翻后覆盖修复。
    const meaningLang = getMeaningLang();
    const idbTrans = (rec && rec.translation && rec.translationLang === meaningLang && targetScriptOk(rec.translation, meaningLang)) ? rec.translation : null;
    if (idbTrans) {
      const cleanTrans = cleanDictEntry(idbTrans);
      if (cleanTrans) {
        // 同形回显拦截（IDB 直读路径）：源词=释义（LLM 裸回显/同字形语言对脏缓存，
        //   翻译层照常写缓存）→ 不是生词，不产注释。
        //   跳过账复用 highFreq 通道（与上方熟词/高频跳过同哲学：不新增统计键）。
        if (isSameForm(word, cleanTrans)) {
          incScalar(stats, 'highFreq');
          if (diagIdx >= 0) _diag[diagIdx] += ':同形跳过';
          return; // 第369次：原循环 continue，processWord 内改 return
        }
        // 释义来自统一词典(IDB)缓存译文（语言匹配）
        incField(stats, 'trans', 'dict');
        annotations.push({
          word,
          lemma,          // 词形还原原形（2026-08-14 第五十四次：透传给词汇表展示"词形"）
          tags,
          translations: [cleanTrans],
          rank,
          pending: false
        });
        return; // 第369次：原循环 continue，processWord 内改 return
      }
    }

    // 4. 词典中无缓存翻译（或语言不匹配）：翻译（translator 成功后写回 IDB）
    // 释义账：词典无目标语言译文 → 需在线翻译组装（结果写回 IDB，下次直读）
    incField(stats, 'trans', 'asm');
    if (onAsyncTranslate) {
      // 非阻塞模式：先返回占位，异步翻译完成后回填
      const ann = {
        word,
        lemma,          // 词形还原原形（2026-08-14 第五十四次）
        tags,
        translations: [],
        rank,
        pending: true      // 标记翻译进行中
      };
      annotations.push(ann);
      const _trT0 = Date.now();   // 第三百七十次：翻译计时（诊断窗：通道健康/耗时）
      translate(word, priority).then((translated) => {
        ann.translations = translated ? [translated] : [];
        ann.pending = false;
        // 同形回显拦截（异步回填才发现）：源词=释义 → 不是生词。
        //   从 annotations splice 移除（渲染端持有的同引用数组随之收敛）+
        //   打 dropped 标记，仍回调 onAsyncTranslate——渲染端据 dropped
        //   删生词表词条/拆已挂高亮（「没有释义先标出来」的回收半程）。
        //   reportTranslate 照常上报（渠道侧翻译确实成功，健康账不失真）。
        if (translated && isSameForm(word, translated)) {
          ann.dropped = true;
          const _sameIdx = annotations.indexOf(ann);
          if (_sameIdx >= 0) annotations.splice(_sameIdx, 1);
          if (diagIdx >= 0) _diag[diagIdx] += ':同形丢弃';
          onAsyncTranslate(ann);
          settleFirstNoteFor(word);   // 2026-10-30：同形丢弃 → 台账记 null，后句同样不产轻注释
          return;
        }
        reportTranslate({ word, ok: !!translated, ms: Date.now() - _trT0, async: 1 });
        onAsyncTranslate(ann);
        settleFirstNoteFor(word);     // 2026-10-30：译文回填后落账，供重复词直接复用
      }).catch((e) => {
        ann.pending = false;
        reportTranslate({ word, ok: false, err: String((e && e.message) || e).slice(0, 80), ms: Date.now() - _trT0, async: 1 });
        console.warn(`[VocabRadar][annotator] 单词翻译失败: ${word}`, e);
        onAsyncTranslate(ann);
        settleFirstNoteFor(word);     // 翻译失败也是终态（无译文），落账避免后句白等超时
      });
    } else {
      // 阻塞模式：await translate，翻译完才返回
      const _trT0 = Date.now();   // 第三百七十次：翻译计时（诊断窗：通道健康/耗时）
      const translated = await translate(word, priority);
      reportTranslate({ word, ok: !!translated, ms: Date.now() - _trT0, async: 0 });
      // 同形回显拦截（阻塞模式）：源词=释义 → 不是生词，不 push（无回调可打标记，
      //   数组尚未含本词，直接 return 即整链不见此词）
      if (translated && isSameForm(word, translated)) {
        incScalar(stats, 'highFreq');
        if (diagIdx >= 0) _diag[diagIdx] += ':同形跳过';
        return;
      }
      annotations.push({
        word,
        lemma,          // 词形还原原形（2026-08-14 第五十四次）
        tags,
        translations: translated ? [translated] : [],
        rank
      });
    }
  }; // 第369次：原 for 循环体，现封装为单词处理函数 processWord

  // 第369次：并行派发——总耗时=最慢单词（旧版逐词串行 await，N 个生词 N 倍叠加）。
  //   processWord 直接 push 共享 annotations，无需收集返回值展平；
  //   渲染端 collectAnnotateMatches（371次前名 collectEdgeMatches）按词正则匹配+位置排序，与数组顺序无关。
  await Promise.all(pendingWords.map(processWord));

  // 2026-10-30：结算"首现处理中"的重复词——等首现结论（含异步译文）落地后再产轻注释。
  //   这一步必须在 pendingWords 之后：首现词的 rank/lemma/译文要等 processWord/translate 完成。
  //   超时（首现翻译卡住）回退 IDB 读，避免整句注释被一个慢词拖死。
  if (_laterDeferred.length) {
    await Promise.all(_laterDeferred.map(async (item) => {
      const ann = await _awaitFirstNote(item.entry);
      if (ann === undefined) { laterNote(item.word); return; }
      if (ann) { laterFromFirst(item.word, ann); return; }
      incScalar(stats, 'skipSeen');
      if (diagOn) _diag.push(`${item.word}:skip(seen)`);
    }));
  }

  // 第三百七十次（方案A）：每句注释统计上报（环形缓冲，诊断悬浮窗「字幕」标签读取）——
  //   词数/seen跳过/高频跳过/产出/pending/词典就绪/耗时，定位"0注释"是被跳过还是被翻译拖住。
  try {
    reportLine({
      text: String(text || '').slice(0, 40),
      words: words.length,
      skipSeen: stats.skipSeen || 0,
      skipHigh: stats.highFreq || 0,
      out: annotations.length,
      pending: annotations.filter((a) => a.pending).length,
      oov: annotations.filter((a) => a.rank === null).length,
      dictReady: isLoaded(),
      ms: Date.now() - _annT0
    });
  } catch (_) {}

  // 空结果诊断：words 非空但 0 命中时，打印词典状态 + 前10词 lookup 结果
  // 排查"字幕0生词"——若 wordfreq 未加载，所有词都走表外分支
  // 仅首次 0 命中打印一次，避免多字幕刷屏
  if (words.length > 0 && annotations.length === 0 && !_0HitLogged) {
    // 第367次：诊断类日志接 diagLog 阀门（引导页「诊断日志」开关）。
    //   注意：阀门关闭时同样置位 _0HitLogged——本批"仅首次"语义保持，
    //   开关勾选后从下一批 0 命中起打印，不回溯补打。
    _0HitLogged = true;
    if (isDiagLog()) {
      const the = lookup('the');  // 用已知词探测词典是否加载
      const sample = words.slice(0, 10).join(',') + (words.length > 10 ? ` ...共${words.length}词` : '');
      const diagSample = _diag.slice(0, 10).join('|');
      console.warn('[VocabRadar][annotator] 0命中诊断(仅首次):',
        '词典加载=', the ? `是(the:rank${the.rank})` : '否(lookup(the)=null)',
        'threshold=', threshold,
        'words(前10)=', sample,
        'lookup(前10)=', diagSample);
    }
  }

  // 反思（2026-08-16 第七十二次）：annotator 逐句调用——不再每句打印 logBatch，
  //   避免侧栏/字幕路径大量刷屏；仅保留 0 命中诊断（上方已打印）。
  //   logBatch 统计由 text-hint processBatch（分屏扫描批次级）统一输出。

  return annotations;
}

// 0命中诊断只打印一次的标志（模块级，避免每条字幕都刷屏）
let _0HitLogged = false;

/** 重置 0 命中诊断标志（rerender 时由 sidebar 调用，允许下次再打印一次） */
export function resetDiag() { _0HitLogged = false; }

/**
 * 阶显示：rank//1000 阶，表外显示 th.outside（en=Outside / zh=表外）
 * NaN 防御：rank 非Finite 数字时显示 th.outside，避免出现"NaN阶"
 * @param {number|null|undefined} rank
 * @returns {string}
 */
export function rankToStage(rank) {
  // 20261014 用户令"给用户看的一并走 i18n"：原三处硬编码'表外'改走 th.outside，
  //   与 th/core.js formatStage 同一口径（英文界面不再出现中文"表外"）。
  if (rank === null || rank === undefined) return t('th.outside');
  if (typeof rank !== 'number' || !isFinite(rank)) return t('th.outside');
  if (rank <= 0) return t('th.outside');
  // 反思（2026-08-05 修正）：用户反馈"右键查询咋还有0阶"。
  //   旧版 Math.floor(rank/1000) 对 rank 1-999 返回"0阶"，不符合直觉。
  //   改为 1-based：rank 1-1000 → 1阶，rank 1001-2000 → 2阶，以此类推。
  // 第二百一十三次（用户："无论界面啥语言，x阶都改为 Levelx"）：词阶统一英文 Level 形态，
  //   英文界面不再出现中文"阶"；表外则随 UI 语言（20261014，见上）。
  return `Level${Math.floor((rank - 1) / 1000) + 1}`;
}
