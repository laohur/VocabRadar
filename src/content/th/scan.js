// 文本提示 - 扫描/注释/生命周期模块（ES module）
//
// 职责：
//   1. 生命周期：startHint / stopHint / rescanNow / clearHighlights
//   2. 设置变更入口：setRankThreshold / setAnnotateOov / setAnnotateRepeat
//   3. TreeWalker + requestIdleCallback 分批扫描（scheduleScan / scanSubtree / processBatch）
//   4. 文本节点处理与查词包裹（processTextNode / queryWord / wrapWordAt）
//   5. 侧邻注释（appendSideAnnotation / backfillSideAnnotation / applySideAnnotationToAll /
//      removeAllSideAnnotations）
//   6. 可见性切换与清理（updateWordVisibility / clearProcessedAttr / unwrapSingle /
//      validateSpan / cleanupStaleSpans / unwrapAll）
//   7. MutationObserver 增量扫描（startObserver）
//   8. 文档级事件委托兜底（installDelegationGuard）
//   9. 诊断快照（getDiagState）
//
// 模块级副作用（只能有一份）：
//   - installDelegationGuard 的 3 个 document capture 监听（window.__beaverHintDelegation 幂等守卫）
//   - startHint 中的 window scroll 监听（thState.scrollHandler 幂等守卫）
//
// 跨模块调用：tooltip.js 提供浮层处理器；panel.js 提供查词面板；core.js 提供共享状态/常量/工具。
import { lookupFull, prefetchFull, getDiagState as getDictDiagState, ensureReady, ensureRanksReady, setQuietBatch, isLoaded as isDictLoaded, getLearnLang } from '../../lib/dictionary.js';
// 分词+选词（带原文位置）：2026-10-05（用户："改了语言，并不生效，还是按照英语扫"）——
//   页面扫描原自有 WORD_G_PATTERN+SELECT_PATTERN（纯 ASCII 英文）选词层，非英语 token
//   在此整批滤光；收口到 tokenizer 按学习语言的同一口径（Segmenter locale 分词）。
import { extractWordMatches } from '../../lib/tokenizer.js';
// 流水日志接 debugLog 阀门（引导页「调试日志」开关）：console.log 直出的
//   启动/停止/清扫/去重/挂载成功等流水默认静默；warn/error 异常信号不受阀门影响
//   （30s 门闸 console.error 保留，不可讳疾忌医）。
import { isDebugLog } from '../../lib/log-flag.js';
import { getDiagState as getLemmatizerDiagState } from '../../lib/lemmatizer.js';
import { translate, PRIO_WEB } from '../../lib/translator.js';
import { initLang } from '../../lib/i18n.js';
import { isBalancedParens, pickCleanShortTrans } from '../../lib/dict-clean.js';
import { beginBatch, countChars, countTokens, countUnique, incField, incScalar, getBatches, logBatch } from '../../lib/dict-stats.js';
import { emitBlock, resetScan } from '../page-scan-bus.js';
import { lookupWord, getRankMax, setRankMax, setMyWords, myWordsHit, isSameForm } from '../../lib/annotator.js';
// 第581次：释义语言词表命中判定（扫描生词剔除，用户裁定"剔除释义语言表"）
import { isMeaningLangWord } from '../../lib/dictionary.js';
// 用户拍板"拆分懒加载"：tooltip.js / panel.js 及其重依赖（chat.js、main-text.js、phonetics.js、
//   diverse-lemmas/languages 词形表等）只服务 hover 悬浮 / 右键面板 / OCR 面板等
//   **交互**场景——启动路径（startHint→扫描）不再静态加载它们：本模块只绑惰性
//   转发壳，首次交互才动态 import 真实现（模块缓存后近零开销）。两个 ensure 均
//   幂等（thState.tooltip/panel 存在即 return），_uiLoad 完成后自动补建容器，
//   保证 onWordHover 等转发时容器已就绪。未加载即无容器，hide 类调用直接跳过
//   （stopHint/scroll 时模块未加载 = 浮层/面板不存在 = 无需隐藏）。
let _uiMods = null;
function _uiLoad() {
  if (!_uiMods) {
    _uiMods = Promise.all([import('./tooltip.js'), import('./panel.js')])
      .then(([tt, pp]) => {
        tt.ensureTooltip();
        pp.ensurePanel();
        return { tt, pp };
      })
      .catch((e) => { _uiMods = null; throw e; }); // 失败不缓存，允许下次交互重试
  }
  return _uiMods;
}
import {
  thState, HIGHLIGHT_CLASS, FIRST_CLASS, LATER_CLASS, HIDE_WORD_CLASS, SIDE_ANN_CLASS,
  FLEX_WRAP_CLASS,
  PROCESSED_ATTR, TOOLTIP_ID, PANEL_ID, STYLE_ID,
  SKIP_TAGS, NON_CONTENT_SELECTOR, JS_SENTINELS,
  waitForBody, isContextValid, injectStyles, applyColorVars, pickColors,
  thMark, thAdd, getHintTiming
} from './core.js';
// 注释模板 annTemplate（annBrackets 布尔键已由启动迁移取代）——渲染走 renderAnnText
import { renderAnnText, DEFAULT_ANN_TEMPLATE } from '../../lib/styles.js';

// 模块级：扫描门闸看门狗定时器（见 scheduleScan#run 的 release）。
// scanRunning 只靠 onDone 复位，异常路径会永久卡死全部扫描且无任何日志
//   （「生词提示消失」形态）。模块级定时器做兜底解闸，只能有一份。
let _scanWatchdog = null;

export async function startHint(settings) {
  // 启动契约：整个启动过程包 try/catch 永不 reject——任一早期语句同步抛错会让
  //   startHint 在 _enabled=true 之前 reject，调用方 await 中断 → 监听器永不注册
  //   → 后续改设置全部失效（诊断实证 effective.enabled=false 但存储要求启动，
  //   即"网页无提示"形态）。_enabled 尽快置 true；出错记 _lastStartError 供诊断窗
  //   展示，并依赖 text-hint.js 的 3s 自愈重试。
  thState.startedEver = true;
  thState.lastStartError = null;
  // 全链路计时起点（用户症状「解析至多一秒，但体感好几秒才出现网页提示」）
  thMark('hint:start');
  try {
    // 初始化 i18n，使 t() 返回界面语言对应文案
    initLang().catch(() => { /* ignore */ });
    // NaN 防御：rankThreshold 非有限数字时回退默认值——`?? 0` 不触发（NaN 非
    //   null/undefined），_rankThreshold=NaN 会使 `rank > NaN` 恒 false，所有词按表外处理。
    //   用户裁定（"改回原来的5000-∞"）：默认词频阈值 5000（与 core.js 全仓同批同步）。
    thState.rankThreshold = (typeof settings.rankThreshold === 'number' && isFinite(settings.rankThreshold))
      ? settings.rankThreshold : 5000;
    // 词频范围上界（storage.rankThresholdMax，0/缺省=不限制）
    setRankMax(settings.rankThresholdMax);
    // My Words（用户生词/熟词表，优先级高于词频范围；storage.myWords={new:[],known:[]}）
    const _mwInit = settings.myWords || {};
    setMyWords(_mwInit.new, _mwInit.known);
    thState.annotateOov = settings.annotateOov === true;  // 默认 false（注释表外词默认不选）
    thState.annotateRepeat = settings.annotateRepeat === true;  // 默认 false（不注释重复生词）
    // 侧邻注释模板（旧布尔键 annBrackets 由启动迁移取代），缺省用 DEFAULT_ANN_TEMPLATE
    thState.annTemplate = (typeof settings.annTemplate === 'string' && settings.annTemplate.trim())
      ? settings.annTemplate : DEFAULT_ANN_TEMPLATE;
    thState.colors = pickColors(settings);
    thState.enabled = true;
    // 启动时清扫残留注释（用户质问"网页提示同样单词重复，识别了哪些单词难道你记不住吗"）：
    //   扩展重载（chrome://extensions 刷新）不刷新页面，旧 content script 挂的
    //   .beaver-side-ann 残留在页上且可能无 data-word 属性，页级 [data-word] 兜底查不到
    //   → 新脚本账本为空 → 同词再挂 → 重复。无 data-word 的节点无法反查词名（模板渲染
    //   只有释义），留着只会作恶（重复/劫持），直接删除；带 data-word 的由页级兜底拦截。
    purgeLegacySideAnnotations();
    // panelHideDelay 的 config.json 读取保持非阻塞（fire-and-forget）：该配置只影响
    //   "悬浮提示失焦后停留多久"，首屏用不到；若阻塞 await 会把「词典开始装载」
    //   硬性推后一个网络/磁盘往返。取到即覆盖 thState.panelHideDelay（默认 5000ms）。
    // tooltipShowDelay 同批读取（20261014：飘窗停留延时，默认 300ms）。
    (async () => {
      try {
        const url = chrome.runtime.getURL('src/data/config.json');
        const res = await fetch(url);
        const cfg = await res.json();
        if (typeof cfg.panelHideDelay === 'number') thState.panelHideDelay = cfg.panelHideDelay;
        if (typeof cfg.tooltipShowDelay === 'number') thState.tooltipShowDelay = cfg.tooltipShowDelay;
      } catch (_) { /* ignore，用默认 5000ms / 300ms */ }
    })();
    // 词典装载调度（用户裁定"网页先异步装载词典"）：不阻塞首屏扫描启动；装载异常
    //   必须捕获，不得中断启动。就绪后 rescanNow() 重扫补齐 rank/tags（重扫前所有词
    //   按表外处理，annotateOov=false 时不高亮＝短暂无提示属预期，装完即出）。
    //   跨页 IDB 投影命中时 ensureReady 毫秒级返回，重扫代价可忽略；真正冷构建
    //   （首次/损坏自愈）不卡首屏。可靠性保障：rescanNow 是对账/诊断共路函数，
    //   完成回调只跑一次（_dictRescanArmed 幂等），失败静默由 3s 自愈兜底。
    let _dictRescanArmed = false;
    // 分阶段投影：ranks 先行——首屏高亮只认 rank，ranks 到即重扫出高亮
    //   （tags/lemma 为空，悬浮细节随后补）；整投影就绪的既有重扫补全细节。两扫各跑一次，
    //   均走同一 rescanNow（清 wordCache/seenWords/processed 后全量重扫），语义不变。
    let _ranksRescanArmed = false;
    try {
      ensureRanksReady().then(() => {
        thMark('hint:ranksReady');
        if (_ranksRescanArmed) return;
        _ranksRescanArmed = true;
        thMark('hint:ranksRescan');
        try { rescanNow(); } catch (e) { console.warn('[VocabRadar][text-hint] 词频先行重扫失败:', e); }
      }).catch((e) => {
        console.warn('[VocabRadar][text-hint] 词频装载失败（等整词典就绪重扫）:', e);
      });
      ensureReady().then(() => {
        thMark('hint:dictReady');
        if (_dictRescanArmed) return;
        _dictRescanArmed = true;
        thMark('hint:dictRescan');
        try { rescanNow(); } catch (e) { console.warn('[VocabRadar][text-hint] 词典就绪重扫失败:', e); }
      }).catch((e) => {
        console.warn('[VocabRadar][text-hint] 词典装载失败（按表外词高亮继续）:', e);
      });
    } catch (e) {
      console.warn('[VocabRadar][text-hint] 词典装载调度失败:', e);
    }
    injectStyles();
    applyColorVars();
    // tooltip/panel 惰性化：启动时不再同步建容器，首次交互动态加载时 _uiLoad
    //   内自动 ensure；此处仅预热（不 await，不阻塞扫描），失败静默（下次交互重试）。
    _uiLoad().catch(() => {});
    // 委托兜底（幂等）——覆盖 Firefox 直绑监听器失效场景
    installDelegationGuard();
    // 等待 body 就绪后再扫描和观察，避免 document.body 为 null 时
    //   scheduleScan/startObserver 无效。多数情况 body 已就绪，立即返回。
    const scanRoot = await waitForBody();
    thMark('hint:bodyReady');
    // 重启即代表注释语义可能变化（设置变了）：清空总线历史并通知侧栏清去重，
    //   侧栏等新一批 emit 重建列表。
    resetScan();
    scheduleScan(scanRoot);
    startObserver();
    // 硬约束："右键查询的飘窗固定不动"。用户明确："滚动说明失去注意力了"——
    //   scroll 触发时立即隐藏 tooltip 和 panel（两者均 position:fixed 本就视口固定，
    //   无需重定位，跟随滚动反而违反约束）。
    // 用户要求"只翻译可见正文区域"：scroll 时重新扫描新进入视口的文本节点，
    //   节流 500ms，避免滚动频繁触发。
    // scroll 监听幂等注册：startHint 可被 3s 自愈 / 5s 对账 / 诊断按钮 / storage
    //   事件重复调用，叠加监听器会导致多次启动重复扫描（网页重复提示）。
    let _scrollScanTimer = null;
    if (!thState.scrollHandler) {
      thState.scrollHandler = () => {
        // 未加载 = 无浮层/面板可藏，跳过；已加载才转发隐藏
        if (_uiMods) _uiMods.then((m) => m.tt.onScrollHide()).catch(() => {});
        // 节流重新扫描可见区域
        if (_scrollScanTimer) clearTimeout(_scrollScanTimer);
        _scrollScanTimer = setTimeout(() => {
          if (thState.enabled) scheduleScan(document.body || document.documentElement);
        }, 500);
      };
      window.addEventListener('scroll', thState.scrollHandler, { capture: true, passive: true });
    }
    if (isDebugLog()) console.log(`[VocabRadar][text-hint] 已启动 rankThreshold=${thState.rankThreshold}`, thState.colors);
  } catch (e) {
    thState.lastStartError = String((e && e.message) || e);
    console.error('[VocabRadar][text-hint] startHint 出错（已尽力继续）:', e);
  }
}

/** 停止文本提示，清除所有高亮 */
export function stopHint() {
  thState.enabled = false;
  if (thState.observer) { thState.observer.disconnect(); thState.observer = null; }
  if (thState.scrollHandler) { window.removeEventListener('scroll', thState.scrollHandler, { capture: true }); thState.scrollHandler = null; }
  thState.scanScheduled = false;
  // 停止时一并复位扫描门闸：若停在扫描中途，scanRunning 残留 true 会让
  //   重启后的 scheduleScan 永久静默。
  thState.scanRunning = false;
  thState.scanPendingRoot = null;
  // 一并清掉看门狗定时器，避免停用后仍打出"强制解闸"错误日志。
  if (_scanWatchdog) { clearTimeout(_scanWatchdog); _scanWatchdog = null; }
  // 补拆高亮（用户报"扩展关闭侧栏后，网页依旧提示"）：只断观察器、停扫描门闸
  //   会让已注入的 .beaver-word 高亮全部残留（关侧栏 / 注释开关关 / 对账停用三条
  //   路径全部中招）。与 clearHighlights 同款 unwrapAll + resetScan（总线清空，
  //   侧栏同步清列表）；重启路径 startHint 会整页重扫重新包裹，无残留风险。
  unwrapAll();
  resetScan();
  // 停止后注释宿主已不在；不清账本会让重启后这些词永远无法重挂注释。
  thState.annSeenWords.clear();
  // UI 模块未加载 = 无浮层/面板可藏，跳过；已加载才转发隐藏
  if (_uiMods) _uiMods.then((m) => m.tt.hideTooltip()).catch(() => {});
  if (_uiMods) _uiMods.then((m) => m.pp.hidePanel()).catch(() => {});
  if (isDebugLog()) console.log('[VocabRadar][text-hint] 已停止');
}

/**
 * 强制重新扫描整页正文（诊断悬浮窗"重扫"按钮 / 自愈路径用；scheduleScan 因诊断
 * 需要"看网页是否变化"而导出）。
 * 重扫前必须清空 seenWords 与 wordCache：
 *   - seenWords：clearProcessedAttr 后 TreeWalker 会重新包裹所有出现，若保留首扫
 *     记录，全部出现被判 isFirst=false → later 类，laterEnabled=false（默认）时
 *     .beaver-hide-later 全透明 →"高亮全部消失"。
 *   - wordCache（用户："生词很少，调整词频后正常"）：startHint 异步装载词典后，
 *     首屏扫描可能早于 dictMap 就绪，lookupFull 直接 return null，这批"假 null"
 *     会写进 wordCache；不清缓存则 `info === undefined` 判据失效，全部命中假 null
 *     → 无高亮/生词极少。setter 们都清 wordCache，故"调整词频后正常"。
 */
export function rescanNow() {
  if (!thState.enabled) return;
  thState.wordCache.clear();
  thState.seenWords.clear();
  clearProcessedAttr();
  resetScan();
  scheduleScan(document.body || document.documentElement);
}

/**
 * 删除全部高亮包裹（诊断悬浮窗"删高亮"按钮用）：仅剥 span，不停止观察器——
 *   只想去掉效果再看网页是否变化，保留后续扫描能力（stopHint 才会停观察器）。
 */
export function clearHighlights() {
  unwrapAll();
  resetScan();
  // 高亮全拆＝注释宿主已不在，账本一并清零（重扫可重挂）
  thState.annSeenWords.clear();
  if (isDebugLog()) console.log('[VocabRadar][text-hint] 已删除全部高亮');
}

/**
 * 学习/释义语言切换 setter（storage.learnLanguage / meaningLanguage 变化时调用）：
 * 词典投影按语言键构建（dictionary/state.js 监听 learnLanguage 清就绪态触发懒重建），
 * 切换后旧高亮的词面/释义全部过期——先拆全部包裹并清账本（clearHighlights 同款
 * unwrapAll + resetScan），再等词典按新语言重建就绪后整页重扫（同 startHint 的
 * 就绪重扫模式）。防抖在调用方（text-hint.js onChanged）侧：三处 UI 连续写多键时
 * 合并为一次拆扫。meaningLanguage 变化同样重扫：已包裹 span 上的释义是旧语言的
 * 产物，重扫后按新语言重取。重建失败按表外词重扫继续（同 startHint 失败语义）。
 */
export function onLangChanged() {
  if (!thState.enabled) return;
  clearHighlights();
  ensureReady().then(() => {
    rescanNow();
  }).catch((e) => {
    console.warn('[VocabRadar][text-hint] 语言切换后词典重建失败（按表外词重扫继续）:', e);
    try { rescanNow(); } catch (_) { /* ignore */ }
  });
}

/**
 * 修改阈值：CSS class 切换可见性（不 unwrapAll）。
 * 用户反馈"调整词频后页面破坏，正文消失，白屏"：unwrapAll 移除全部 span 再重扫
 *   整个 body 属大量 DOM 修改，会触发网站脚本 MutationObserver 响应 → 页面重新
 *   渲染 → 白屏。故只切换 HIDE_WORD_CLASS，不改变 DOM 结构：
 *   - 阈值升高（更少词显示）：给高频词 span 加 .beaver-word-hidden
 *   - 阈值降低（更多词显示）：清除 PROCESSED_ATTR 重新扫描包裹新增词
 * @param {number} v
 */
export function setRankThreshold(v) {
  const oldThreshold = thState.rankThreshold;
  thState.rankThreshold = (typeof v === 'number' && isFinite(v)) ? v : 5000;
  thState.wordCache.clear();
  thState.seenWords.clear();
  if (thState.enabled) {
    // 切换已包裹 span 的可见性（不改变 DOM 结构）
    updateWordVisibility();
    // 阈值降低：可能有之前跳过的高频词现在需要显示，重新扫描
    // 阈值升高：不需要重新扫描（updateWordVisibility 已隐藏高频词）
    if (thState.rankThreshold < oldThreshold) {
      clearProcessedAttr();
      resetScan();
      scheduleScan(document.body || document.documentElement);
    }
  }
}

/**
 * 词频上界 setter（storage.rankThresholdMax 变化时调用，与 setRankThreshold 同构）
 * 上界调小（排除更多极生僻词）：重扫隐藏已包超界词；调大：updateWordVisibility 即可。
 * @param {number} v 上界（0/缺省=不限制）
 */
export function setRankThresholdMax(v) {
  const oldMax = getRankMax();
  setRankMax(v);
  if (thState.enabled) {
    updateWordVisibility();
    if (getRankMax() < oldMax) {
      clearProcessedAttr();
      resetScan();
      scheduleScan(document.body || document.documentElement);
    }
  }
}

/**
 * My Words setter（storage.myWords 变化时调用）
 * 生词/熟词变化双向影响可见性（熟词要隐藏、生词要显示），updateWordVisibility
 * 只认 dataset.rank 无法覆盖 → 一律清标记全量重扫（与 setRankThreshold 缩小同策略）。
 * @param {string[]} [newList] 生词表（小写单词数组）
 * @param {string[]} [knownList] 熟词表
 */
export function setMyWordsLists(newList, knownList) {
  setMyWords(newList, knownList);
  thState.wordCache.clear();
  if (thState.enabled) {
    clearProcessedAttr();
    resetScan();
    scheduleScan(document.body || document.documentElement);
  }
}

/**
 * 修改"注释表外词"开关：CSS class 切换可见性（不 unwrapAll，与 setRankThreshold 同理）
 * @param {boolean} v
 */
export function setAnnotateOov(v) {
  thState.annotateOov = !!v;
  thState.wordCache.clear();
  thState.seenWords.clear();
  // 表外词开关决定注释集合：重扫前清总线，侧栏随后收到新 emit 重建列表（避免旧词残留）。
  resetScan();
  if (thState.enabled) {
    updateWordVisibility();
  }
}

/**
 * 修改"注释重复生词"开关
 * 变化后需重新扫描才能对已包裹节点生效（同一文本节点内去重逻辑在 processTextNode）
 * @param {boolean} v
 */
export function setAnnotateRepeat(v) {
  thState.annotateRepeat = !!v;
  thState.wordCache.clear();
  thState.seenWords.clear();
  if (thState.enabled) {
    clearProcessedAttr();
    resetScan();
    scheduleScan(document.body || document.documentElement);
  }
}

/**
 * 修改"侧邻注释模板"（annTemplate 字符串模板，annBrackets 布尔键已由启动迁移取代）
 * 变化后需重新扫描才能对已包裹节点生效（模板拼在 processTextNode 追加时）
 * @param {string} v
 */
export function setAnnTemplate(v) {
  thState.annTemplate = (typeof v === 'string' && v.trim()) ? v : DEFAULT_ANN_TEMPLATE;
  thState.wordCache.clear();
  thState.seenWords.clear();
  if (thState.enabled) {
    clearProcessedAttr();
    resetScan();
    scheduleScan(document.body || document.documentElement);
  }
}

/**
 * 遍历所有 .beaver-word span，有翻译的追加 .beaver-side-ann（开关从 false→true 时调用）
 *   - dataset.translations 非空 → 直接追加
 *   - dataset.translations 为空但 _wordCache 有缓存 → 回填并追加
 *   - 都没有 → 不追加（翻译完成后 backfillSideAnnotation 会自动追加）
 */
export function applySideAnnotationToAll() {
  const spans = document.querySelectorAll('.' + HIGHLIGHT_CLASS);
  spans.forEach((span) => {
    // 跳过视频提示内的 span（侧栏有独立渲染）
    // 跳过字幕 overlay（由 subtitle-overlay.js 独立渲染，无 dataset.word，校验必败）
    if (span.closest && span.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay')) return;
    // 校验 span 仍有效
    if (!validateSpan(span)) return;
    const word = span.dataset.word;
    if (!word) return;
    // 优先用 dataset.translations
    let transList = [];
    if (span.dataset.translations) {
      transList = span.dataset.translations.split('；').filter(Boolean);
    }
    // dataset.translations 为空时，从 _wordCache 获取
    if (transList.length === 0) {
      const cached = thState.wordCache.get(word.toLowerCase());
      if (cached && cached.translations && cached.translations.length > 0) {
        transList = cached.translations;
        span.dataset.translations = transList.join('；');
      }
    }
    if (transList.length > 0) {
      appendSideAnnotation(span, transList);
    }
  });
}

/**
 * 移除所有 .beaver-side-ann（非侧栏内）
 * 开关从 true→false 时调用，高亮 span 保留
 */
export function removeAllSideAnnotations() {
  document.querySelectorAll('.' + SIDE_ANN_CLASS).forEach((el) => {
    if (el.closest && el.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay')) return;  // 跳过侧栏/overlay
    el.remove();
  });
  // 注释全移除＝账本清零（重挂不受历史拦截）
  thState.annSeenWords.clear();
}

// === 扫描 ===

/** 调度扫描（requestIdleCallback / setTimeout）
 * 门闸双键：scanScheduled 防"调度重入"（run() 一进入就置回 false），
 *   scanRunning 防执行期再入——否则 scanSubtree 分批推进期间（持续很久），
 *   scroll（500ms 节流）与 MutationObserver 可再次调度，多轮并发扫描
 *   交错遍历同一棵树 → 重复查词、日志不断、扫描迟迟不完（用户："文本许久在扫"）。
 *   执行中的调度请求合并进 scanPendingRoot（不同 root 合并为整个 body），本轮结束后补跑一轮。
 */
export function scheduleScan(root) {
  if (!root) return;  // 防御：root 为 null 时跳过（body 未就绪等）
  if (thState.scanRunning) {
    // 扫描执行中：合并请求，不并发再起一轮
    if (!thState.scanPendingRoot) thState.scanPendingRoot = root;
    else if (thState.scanPendingRoot !== root) thState.scanPendingRoot = document.body || document.documentElement;
    return;
  }
  if (thState.scanScheduled) return;
  thState.scanScheduled = true;
  thMark('hint:sched');   // 埋点：进入空闲调度排队的时刻
  const run = () => {
    thState.scanScheduled = false;
    thMark('hint:runStart');  // 埋点：真正开跑（与 hint:sched 之差＝空闲回调等待，最长 2000ms）
    if (!thState.enabled) return;
    thState.scanRunning = true;
    // 门闸只靠 onDone 复位，onDone 不来就是"整页永久停扫且无日志"（「生词提示消失」即此形态）。
    //   看门狗：本轮 30s 未回报即强制解闸并出声，既不遮蔽问题（console.error 打出），
    //   又不至于让用户永远看不到高亮。
    let settled = false;
    const release = (byWatchdog) => {
      if (settled) return;
      settled = true;
      if (_scanWatchdog) { clearTimeout(_scanWatchdog); _scanWatchdog = null; }
      thState.scanRunning = false;
      if (byWatchdog) {
        console.error('[VocabRadar][text-hint] 扫描 30s 未完成，强制解除 scanRunning 门闸（本轮结果可能不完整）');
      }
      const pending = thState.scanPendingRoot;
      thState.scanPendingRoot = null;
      if (pending && thState.enabled) scheduleScan(pending);
    };
    if (_scanWatchdog) clearTimeout(_scanWatchdog);
    _scanWatchdog = setTimeout(() => release(true), 30000);
    scanSubtree(root, () => release(false));
  };
  if ('requestIdleCallback' in window) {
    requestIdleCallback(run, { timeout: 2000 });
  } else {
    setTimeout(run, 200);
  }
}

/** TreeWalker 遍历文本节点，分批处理
 * @param {Node} root 扫描根
 * @param {Function} [onDone] 全部批次处理完毕（或提前终止）时回调一次；
 *        供 scheduleScan 解除 scanRunning 门闸用。OCR 等直接调用方不传。
 */
export function scanSubtree(root, onDone) {
  const done = () => { if (typeof onDone === 'function') { try { onDone(); } catch (e) { /* 忽略 */ } } };
  // 扫描前清理失效高亮（框架更新 DOM 导致的 textContent 错位）
  if (root === document.body) cleanupStaleSpans();
  // 用户要求"翻译过多，只翻译可见正文区域"：仅处理视口内（含上下各1屏缓冲）的
  //   文本节点，减少翻译量；滚动时通过 _scrollScanPending 触发重新扫描补新节点。
  // 用户报障「视频网站中，网页的生词提示消失」（正文完全无高亮）：某些视频站在
  //   全屏/画中画切换瞬间 window.innerHeight 读到 0，视口条件退化为
  //   `rect.bottom<0 || rect.top>0`，几乎全部文本节点被 REJECT → 整页无高亮且无日志。
  //   故退到 documentElement.clientHeight；仍拿不到高度时直接放弃视口过滤（宁多扫不漏扫）。
  const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
  const skipViewportFilter = !(vh > 0);
  if (skipViewportFilter) {
    console.warn('[VocabRadar][text-hint] 视口高度读到 0，本轮跳过视口过滤（全量扫描）');
  }
  const walkBound = vh * 2;  // 上下各1屏缓冲
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      // 坑：parent.dataset[PROCESSED_ATTR] 永远返回 undefined（dataset 键为驼峰式
      //   beaverDone，非 data-beaver-done），已处理节点不被跳过、重复扫描。
      //   必须用 hasAttribute 精确判断。
      if (parent.hasAttribute && parent.hasAttribute(PROCESSED_ATTR)) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (SKIP_TAGS.has(tag)) return NodeFilter.FILTER_REJECT;
      // 非正文 ARIA 角色 + 可见性过滤
      //   closest() 一次检查所有祖先：aria-hidden / contenteditable / 非正文 role
      //   参考 Readability.js 的内容区域识别 + 沙拉查词的选词范围限制
      if (parent.closest && parent.closest(NON_CONTENT_SELECTOR)) {
        return NodeFilter.FILTER_REJECT;
      }
      // display:none 过滤：offsetParent===null 表示元素或祖先被 display:none 隐藏
      //   例外：position:fixed 元素 offsetParent 也为 null 但可见，需排除
      if (parent.offsetParent === null) {
        const pos = getComputedStyle(parent).position;
        if (pos !== 'fixed') return NodeFilter.FILTER_REJECT;
      }
      // 已在我们高亮 span 内
      if (parent.classList && parent.classList.contains(HIGHLIGHT_CLASS)) {
        return NodeFilter.FILTER_REJECT;
      }
      // 本扩展插入页面的译文/注释节点必须排除——否则 show in page 插入含英文的
      //   译文瞬间经 observer 触发重扫，译文内英文被当正文再查词再高亮再挂注释
      //   （"网页提示重复"的真正漏口，与 annSeenWords 账本无关的新路径；
      //   kiss-translator 即把自身插入元素列入恒忽略清单 KISS_IGNORE_SELECTOR）。
      //   classList 直判挡"文本直接在插入节点内"，closest 挡"包在插入节点里的
      //   内层元素"（如译文里再嵌 span），双保险。
      if (parent.classList && (parent.classList.contains('beaver-page-insert')
        || parent.classList.contains(SIDE_ANN_CLASS))) {
        return NodeFilter.FILTER_REJECT;
      }
      if (parent.closest && parent.closest('.beaver-page-insert, .beaver-side-ann')) {
        return NodeFilter.FILTER_REJECT;
      }
      // 防递归注释：跳过本扩展自身创建的元素（sidebar、overlay、tooltip、panel）
      // 否则 TreeWalker 会扫描 sidebar 内的注释文本，对注释结果再次注释
      // #beaver-ocr-panel 选择器保留：OCR 结果面板已拆除（OCR 改写字幕轨道，
      //   见 vs/ocr.js），防扩展更新后旧 content script 残留面板被扫描误入
      // 诊断面板（#beaver-debug-panel）也跳过：防止面板自身文本被高亮，干扰诊断
      // 坑：XML/SVG 等特殊节点的 parentElement 没有 closest 方法，调用会抛 TypeError；
      //   异常从 acceptNode 冒出会中断 walker.nextNode() 循环 → scanSubtree 的 done()
      //   永不执行 → scanRunning 永久为 true → 整页永久无高亮且无日志。closest 必须带存在性守卫。
      if (parent.closest && parent.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay, #beaver-hint-tooltip, #beaver-context-panel, #beaver-ocr-panel, #beaver-debug-panel')) {
        return NodeFilter.FILTER_REJECT;
      }
      if (node.nodeValue.trim().length < 2) return NodeFilter.FILTER_REJECT;
      // 可见性检查：仅处理视口附近（上下各1屏缓冲）的节点
      if (skipViewportFilter) return NodeFilter.FILTER_ACCEPT;
      const rect = parent.getBoundingClientRect();
      if (rect.bottom < -walkBound || rect.top > vh + walkBound) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  // 遍历必须包 try/catch——acceptNode 内任何异常都会从 walker.nextNode() 抛出，
  //   越过下方的分批 .catch，使 done() 永不执行，scanRunning 永久卡 true（全页永久停扫），
  //   这是"生词提示消失"的首号根因。异常不遮蔽（console.error 打出），已收集到的节点照常处理。
  const all = [];
  thMark('hint:walkStart');
  try {
    while (walker.nextNode()) all.push(walker.currentNode);
  } catch (e) {
    console.error('[VocabRadar][text-hint] TreeWalker 遍历中断（已收集 ' + all.length + ' 个节点，继续处理）:', e);
  }
  thMark('hint:walkEnd');
  thAdd('nodes', all.length);
  // 分批
  let i = 0;
  const BATCH = 50;
  const next = () => {
    if (!thState.enabled || i >= all.length) { done(); return; }
    const end = Math.min(i + BATCH, all.length);
    const batch = all.slice(i, end);
    i = end;
    thAdd('batches', 1);
    processBatch(batch).then(() => {
      if (i < all.length) {
        // 批间空闲超时 250ms：忙页（SPA 持续占主线程）会一路顶到超时，
        //   11 批白等 11s（用户质问："你在分屏处理么…咋要处理这么多？"）
        if ('requestIdleCallback' in window) requestIdleCallback(next, { timeout: 250 });
      } else {
        thMark('hint:scanDone');
        done();
      }
    }).catch(() => { done(); });
  };
  next();
}

/** 处理一批文本节点（每批 50 个，一次扫描屏）
 * try/catch 防止 surroundContents 异常中断扫描。
 * 批次级账本：processBatch 创建一个 stats，各 processTextNode 累计入同一 stats，
 *   批次结束调 logBatch 打印一次统计（不逐文本节点打印，避免日志刷屏）。
 * 扫描期间置词典静音（setQuietBatch(true)）：①②③ 逐词日志不在批量扫描时刷屏，
 *   一屏只打印 logBatch 一条统计（用户："扫描出来一屏的单词没有打印统计，是统计，不是逐条打印"）。
 */
export async function processBatch(textNodes) {
  const stats = beginBatch('text-hint', '分屏扫描（每批' + textNodes.length + '节点）');
  setQuietBatch(true);
  try {
    // processTextNode 是 for + await 串行，每个首见词在 lookupFull 里要走一次
    //   getWord 的 SW 消息往返；50 个节点一批就可能几百次往返串起来。
    //   故每批开跑前一次性批量预取（prefetchFull → WORD_DB_GET_BATCH，
    //   SW 侧单事务并发 get），把本批词的完整记录一次取回内存；随后逐词查词全部
    //   命中内存，不再逐词往返。预取失败静默（退回逐词路径，行为不变）。
    const preWords = [];
    const preLang = getLearnLang();
    for (const tn of textNodes) {
      const t = tn && tn.nodeValue;
      if (!t || t.trim().length < 2) continue;
      // 2026-10-05：选词收口 tokenizer.extractWordMatches（按学习语言，原 SELECT_PATTERN 纯 ASCII）
      for (const w of extractWordMatches(t, preLang)) {
        if (!JS_SENTINELS.has(w.word.toLowerCase())) preWords.push(w.word.toLowerCase());
      }
    }
    try { await prefetchFull(preWords); } catch (e) { /* 预取失败不影响本批 */ }
    for (const tn of textNodes) {
      if (!thState.enabled) break;
      if (!tn.isConnected) continue;
      try {
        await processTextNode(tn, stats);
      } catch (e) {
        // 单个节点失败不中断整个批次
        console.warn('[VocabRadar][text-hint] processTextNode 失败:', e && e.message);
      }
    }
  } finally {
    setQuietBatch(false);
  }
  logBatch(stats);
}

/**
 * 获取 block 原始文本（供 web-sidebar 同源读取）
 * 单一来源架构——页面"先选出"原文本记录到块上，文本侧栏直接读取（不自行重扫）。
 *   记录时机在首个文本节点包裹前，此时块内其余文本节点仍是原文，因此需跳过
 *   已注入的 .beaver-side-ann 侧邻注释；拼接规则与 web-sidebar getBlockText 一致
 *   （相邻文本补空格、块级元素补换行、跳过隐藏元素）。
 * @param {Element} block 块级容器
 * @returns {string} 原文本（无侧邻注释）
 */
export function getBlockOriginText(block) {
  const parts = [];
  const BLOCK_TAGS = new Set(['P','DIV','LI','TD','TH','H1','H2','H3','H4','H5','H6','BLOCKQUOTE','DD','DT','CAPTION','FIGCAPTION','ARTICLE','SECTION','MAIN','TR','UL','OL','TABLE','BR']);
  // 短行合并修复（与 ws/core.js#getBlockText 同步，改一处须同步另一处）：同一父容器下
  //   不同行内子元素原仅对 BLOCK_TAGS 补换行，行内 span 之间只补空格，
  //   导致多短行→一长句。此处对 INLINE_TAGS 同口径补换行。
  const INLINE_TAGS = new Set(['SPAN','B','I','EM','STRONG','A','FONT','U','S','SUP','SUB','CODE','MARK','SMALL','BIG','LABEL','Q','CITE','ABBR','TIME','VAR','SAMP','KBD']);
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.textContent || !node.textContent.trim()) return NodeFilter.FILTER_REJECT;
      const el = node.parentElement;
      if (!el) return NodeFilter.FILTER_REJECT;
      try {
        if (el.closest && el.closest('.' + SIDE_ANN_CLASS)) return NodeFilter.FILTER_REJECT;
      } catch (e) { /* ignore */ }
      try {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return NodeFilter.FILTER_REJECT;
      } catch (e) { /* ignore */ }
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  let lastEl = null;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    let txt = node.textContent || '';
    const el = node.parentElement;
    let isNewlineBlock = false;
    if (el && BLOCK_TAGS.has(el.tagName)) {
      txt = '\n' + txt + '\n';
      isNewlineBlock = true;
    } else if (lastEl && el !== lastEl) {
      try {
        const lastParent = lastEl.parentElement;
        const curParent = el.parentElement;
        if (lastParent && curParent && lastParent === curParent && INLINE_TAGS.has(lastEl.tagName) && INLINE_TAGS.has(el.tagName)) {
          if (txt && !/^[\s\u00a0\u3000\n]/.test(txt)) {
            txt = '\n' + txt;
            isNewlineBlock = true;
          }
        } else {
          const isNested = (lastEl.contains && el.contains) ? (lastEl.contains(el) || el.contains(lastEl)) : false;
          if (!isNested) {
            try {
              const csLast = getComputedStyle(lastEl);
              const csCur = getComputedStyle(el);
              const isBlock = (d) => d === 'block' || d === 'list-item' || d === 'table' || d === 'flex' || d === 'grid' || d === 'table-cell' || d === 'table-row';
              if (isBlock(csLast.display) || isBlock(csCur.display)) {
                if (txt && !/^[\s\u00a0\u3000\n]/.test(txt)) {
                  txt = '\n' + txt;
                  isNewlineBlock = true;
                }
              }
            } catch (_) {}
          }
        }
      } catch (_) {}
    }
    lastEl = el;
    if (!isNewlineBlock && parts.length > 0) {
      const prev = parts[parts.length - 1];
      if (prev && txt && !/[\s\u00a0\u3000\n]$/.test(prev) && !/^[\s\u00a0\u3000\n]/.test(txt)) {
        parts.push(' ');
      }
    }
    parts.push(txt);
  }
  return parts.join('');
}

/** 处理单个文本节点：提取单词 → 查词 → 包裹高亮 */
export async function processTextNode(textNode, stats) {
  const text = textNode.nodeValue;
  if (!text || text.trim().length < 2) return;

  const parent = textNode.parentElement;
  if (!parent || parent.hasAttribute(PROCESSED_ATTR)) return;
  parent.setAttribute(PROCESSED_ATTR, '1');

  // 单一来源——本块首个文本节点处理时，把块原始文本记录到 data-beaver-orig，
  //   供文本侧栏直接读取（不自行重扫、不重复注释）。幂等：首次记录后不再覆盖；
  //   此时块内其余文本节点仍是原文，仅需跳过已注入的侧邻注释。
  // block 提升到函数级（scanBlock），供总线 emit 复用——总线推全块原文本
  //   （data-beaver-orig）而非本文本节点片段，保证侧栏句子完整而非碎片
  //   （片段会破坏拆句："The quick brown " 与 "fox jumps"）。
  let scanBlock = null;
  try {
    // 块选择器与 web-sidebar scanPageTextFromSpans 一致（同块 → 同源），避免记录在
    //   更大的 article/section/main 上导致侧栏按其内层 div 读不到 data-beaver-orig。
    const block = parent.closest('p, div, li, td, th, h1, h2, h3, h4, h5, h6, blockquote, dd, dt, caption, figcaption, label');
    scanBlock = block;
    if (block && !block.dataset.beaverOrig) {
      const orig = getBlockOriginText(block);
      if (orig && orig.trim().length >= 3) {
        block.dataset.beaverOrig = orig;
      }
    }
  } catch (e) { /* 记录失败不影响高亮 */ }

  // 提取单词及位置（2026-10-05：按学习语言分词选词，原 WORD_G_PATTERN+SELECT_PATTERN
  //   为英文专用口径，非英语页面 token 在此整批滤光——"改了语言还是按英语扫"网页端根因）
  // 过滤 JS 特殊值（NaN/undefined/Infinity）：页面 JS 异常产生的文本，非真实单词，不应高亮
  const words = extractWordMatches(text, getLearnLang())
    .filter((w) => !JS_SENTINELS.has(w.word.toLowerCase()));
  if (words.length === 0) return;

  // 未勾选「注释重复生词」时，同一文本节点内重复出现的词只注释首次
  //   （用户报障"一行之中你注释了两次"的修复）；勾选后每次出现都包裹高亮。
  if (!thState.annotateRepeat) {
    const seen = new Set();
    const dedup = [];
    for (const w of words) {
      const lower = w.word.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      dedup.push(w);
    }
    words.length = 0;
    words.push(...dedup);
  }

  // 查词：词典同步命中 + 表外 translator 异步
  const highlights = [];
  // 批次级账本：stats 由 processBatch 创建，本函数累计 chars/tokens/unique +
  //   各属性 dict/asm + 跳过计数，不逐文本节点创建/打印。
  countChars(stats, text.length);
  countTokens(stats, words.length);
  const batchUnique = new Set();
  // 词典未就绪时 lookupFull 直接 return null，这种"假 null"绝不能写进 wordCache
  //   （否则词典就绪后重扫仍命中缓存 →"生词很少"）。dictReady 在循环外取一次即可：
  //   同一批次内装载状态不会来回翻转，即便中途就绪，本批漏缓存只是多查一次，
  //   不会产生错误结果。
  const dictReady = isDictLoaded();
  for (const w of words) {
    if (!batchUnique.has(w.word.toLowerCase())) { batchUnique.add(w.word.toLowerCase()); countUnique(stats, 1); }
    const lower = w.word.toLowerCase();
    let info = thState.wordCache.get(lower);
    if (info === undefined) {
      info = await queryWord(lower, w.word, stats);
      thAdd('queries', 1);   // 埋点：逐词串行查词次数（每词 1~3 次 SW 往返）
      // 只在词典已就绪时缓存 null（此时 null 表示"确定为高频词/表外词"）；
      // 未就绪时的 null 不可信，留待词典就绪后重查。
      if (info !== null || dictReady) thState.wordCache.set(lower, info);
    } else {
      // 本批未重新查词典（全局缓存命中）
      incScalar(stats, 'cacheHit');
    }
    if (info && info.isWord) {
      const isFirst = !thState.seenWords.has(lower);
      thState.seenWords.add(lower);
      highlights.push({ ...w, ...info, isFirst });
    }
  }

  if (highlights.length === 0) return;
  if (!textNode.isConnected || textNode.nodeValue !== text) return;

  // flex/grid 容器整包再拆（排版保护）：flex 容器的每个子节点（含文本节点）都是独立
  //   flex item，直接 surroundContents 拆分会把 1 个匿名 item 打散成 N 个——文字分列、
  //   被 align-items:stretch 拉高成大方块（PayPal 警告横幅实证：标题行父元素非 flex
  //   高亮正常，正文段落父元素是 flex 即散架）。先把整个文本节点 1:1 套进无样式包裹
  //   span（item 数不变，同 old-immersive-translate encapsulateTextNode / Hypothesis
  //   相邻文本组单包裹的业界做法），再在包裹层内部恢复正常行内流包词。
  //   检测穿透 display:contents 祖先（其子内容在最近非 contents 祖先上参与布局）；
  //   放在"确认有词要包"之后——不高亮就不动 DOM，包裹层零白增。
  //   行内元素（<b>/<a> 等）内部的文本不在此列：行内元素自身已是 item，拆其内部
  //   文本不改变 item 数，照常轻量包裹。
  if (findFlexGridContainer(parent)) {
    try {
      const wrap = document.createElement('span');
      wrap.className = FLEX_WRAP_CLASS;
      wrap.setAttribute(PROCESSED_ATTR, '1');   // 防扫描/自观察器把包裹层内文本当正文回扫
      parent.insertBefore(wrap, textNode);
      wrap.appendChild(textNode);
    } catch (e) {
      console.warn('[VocabRadar][text-hint] flex/grid 容器整包失败，本节点不高亮:', e);
      return;   // 兜底：宁可此地不高亮，不可打散页面排版
    }
  }

  // 包裹（从后往前，避免位置偏移）
  for (let i = highlights.length - 1; i >= 0; i--) {
    try {
      wrapWordAt(textNode, highlights[i]);
    } catch (e) {
      console.warn('[VocabRadar][text-hint] wrap 失败', e);
    }
  }

  // 单次扫描总线——把块文本 + 注释结果推给文本侧栏（text-hint 是唯一扫描器，
  //   侧栏不二次扫描）。词条带 rank/tags/translations/lemma/isFirst，翻译异步完成前
  //   translations 可能为空，侧栏对 pending 词自行 translate 回填。
  //   文本取全块原文本（data-beaver-orig，无侧邻注释）而非本节点片段——侧栏拆句
  //   需完整句子；块内各文本节点都携带同一全块文本，侧栏按 _seenSentences 去重，
  //   每个句子只在其词条所在节点推送时落入。
  const emitText = (scanBlock && scanBlock.dataset && scanBlock.dataset.beaverOrig)
    ? scanBlock.dataset.beaverOrig
    : text;
  // 用户要求重申："网页提示依旧走全规则（整页 TreeWalker），只有他保留了菜单"
  //   ——菜单/导航词必须进侧栏，总线保持全量 emit（词集对账"仅网页 21"即容器过滤误伤的实证）。
  try {
    emitBlock({
      text: emitText,
      words: highlights.map((h) => ({
        word: h.word,
        rank: h.rank,
        tags: h.tags || [],
        translations: h.translations || [],
        lemma: h.lemma || '',
        isFirst: h.isFirst !== false
      }))
    });
  } catch (e) { console.warn('[VocabRadar][page-scan-bus] emitBlock 失败:', e); }
}


/**
 * 查询单词，返回高亮信息或 null
 * @param {string} lower 小写单词
 * @param {string} original 原始大小写
 * @returns {Promise<{isWord,rank,tags,translations}|null>}
 *
 * 用途：高亮包裹（processTextNode 调用）。受 _rankThreshold 限制：
 *   - rank<=阈值的高频词 → 返回 null（不高亮）
 *   - 词典命中且超阈值 → 返回 info（释义异步获取，不阻塞高亮）
 *   - 表外单词 → 返回 info（rank=null，释义异步获取）
 *
 * 右键查询有独立的 queryWordForPanel（用户主动查词有啥显示啥，不受阈值限制）；
 *   本函数保留阈值过滤专供高亮包裹。查词逻辑统一调用共享 lookupWord
 *   （两侧 tokenizer 曾不一致导致"同阈值不同结果"）。
 *
 * 用户反馈"原先有个设计，词典查不到释义就跳过。现在取消词典了，是不是仍然沿用
 *   此逻辑？没有释义先标出来。"——翻译返回 null 时本函数仍返回 null 会导致
 *   "注释生僻词"开关未开或翻译失败时所有词都不高亮。故先返回高亮信息（rank+tags），
 *   释义异步获取：translate 仍调用（用于缓存和后续 hover 显示释义），但不阻塞高亮；
 *   翻译成功后通过 _wordCache 更新（下次该词出现时已有缓存）。
 *
 * 数据来源账本——rank/lemma/tags 的来源由 lookupFull 在 needsMaps 决策点真实计数
 *   （本函数把 stats 透传过去）；释义的来源在本函数决策点计数（IDB 译文命中=dict，
 *   否则在线获取=asm）；高频/表外跳过也在本函数真实计数。
 */
export async function queryWord(lower, original, stats) {
  // 统一词典——高亮路径优先从 IDB 读 rank/lemma/tags（lookupFull），词典内单词
  //   刷新页面/换网站后不再重建；仅 IDB 未命中才走 lookupWord（Maps 组装，
  //   lookupFull 会写回 IDB）。lookupWord 保留作回退（IDB 读取失败时降级）。
  let full = null;
  try { full = await lookupFull(lower, stats); } catch (e) { /* IDB 失败降级到 lookupWord */ }
  let rank = null;
  let tags = [];
  let lemma = null;
  if (!full) {
    // lookupFull 异常降级：此路径未在 lookupFull 计数，此处补记组装来源
    const info = lookupWord(lower, thState.rankThreshold);
    if (!info) {
      if (stats) incScalar(stats, 'highFreq'); // 高频词（rank<=阈值）
      return null;
    }
    rank = info.rank;
    tags = info.tags || [];
    lemma = info.lemma || null;
    if (stats) { incField(stats, 'rank', 'asm'); incField(stats, 'lemma', 'asm'); incField(stats, 'tags', 'asm'); }
  } else {
    rank = full.rank;
    tags = full.tags || [];
    lemma = full.lemma || null;
    // IDB 命中路径需手动做阈值范围过滤（lookupWord 内部已做，此处补上）
    // My Words：生词（词形或原形）绕过词频范围强制标注
    const _fresh = myWordsHit(lower, lemma).fresh;
    // 第581次（用户裁定"扫描生词的时候，剔除释义语言表"）：释义语言词表命中 →
    //   学习语言文本里的词若释义语言里也有，用户本就认识，不算生词不高亮。
    //   My Words 生词标记优先放行；词表未就绪时放行（懒装载中）。
    //   降级路径由 lookupWord 内部同判。跳过账复用 highFreq 通道。
    if (!_fresh && isMeaningLangWord(lower)) {
      if (stats) incScalar(stats, 'highFreq');
      return null;
    }
    if (rank !== null && typeof rank === 'number' && isFinite(rank)
        && !_fresh && (rank <= thState.rankThreshold || rank > getRankMax())) {
      if (stats) incScalar(stats, 'highFreq');
      return null;
    }
  }

  // My Words 熟词拦截（优先级高于词频范围）：词形或原形命中熟词表一律不标注。
  //   降级路径 lookupWord 内部已挡词形熟词，此处补原形熟词与 IDB 命中路径。
  if (myWordsHit(lower, lemma).known) {
    if (stats) incScalar(stats, 'highFreq');
    return null;
  }

  // annotateOov=false 时跳过表外词（rank=null），与 sidebar.js 行为一致：
  //   表外词不注释、不收集。右键查询不受此限（queryWordForPanel 不检查，
  //   用户主动查词有啥显示啥）
  if (rank === null && !thState.annotateOov) {
    if (stats) incScalar(stats, 'oov');
    return null;
  }

  // 翻译同一通道——查询时若统一词典 IDB 已有目标语言译文
  //   （translationLang===_meaningLang），直接同步返回该译文，不再异步 translate。
  //   否则首次出现的 span 无释义，侧邻注释回填走的是 translate 的结果；
  //   两次走不同数据源会产生不同译文。
  if (full && full.translation && full.translationLang === thState.meaningLang) {
    // 同形回显拦截（IDB 直读路径）：源词=释义（LLM 裸回显/同字形语言对脏缓存）
    //   → 不是生词，不高亮（与 annotator.processWord IDB 直读拦截同口径）。
    //   跳过账复用 highFreq 通道，不新增统计键。
    if (isSameForm(original, full.translation)) {
      if (stats) incScalar(stats, 'highFreq');
      return null;
    }
    if (stats) incField(stats, 'trans', 'dict');
    return {
      isWord: true,
      rank,
      tags,
      lemma,
      translations: [full.translation]
    };
  }

  // 先返回高亮信息（rank + tags + lemma），不等待翻译
  // 用户要求："没有释义先标出来"——不因 translate 返回 null 而跳过高亮；
  //   同时传递 lemma（词形还原原形）供浮层显示
  const result = {
    isWord: true,
    rank,        // 词典命中为数字，表外为 null
    tags,
    lemma,       // 词形还原原形（running→run，直接命中为 null）
    translations: []  // 释义暂为空，异步获取后通过 _wordCache 更新
  };

  // 异步获取释义（不阻塞高亮）：
  // - 成功：缓存到 _wordCache，下次该词出现时 translations 已就绪
  //   同时回填到已渲染的 .beaver-word span（侧邻注释异步回填）
  // - 失败/开关未开：translations 保持空数组，word 仍被高亮
  //   hover 浮层显示"暂无释义"（与右键面板一致）
  // 扩展更新后 chrome.runtime 上下文失效，跳过翻译避免刷屏
  if (!isContextValid()) return result;
  // 释义账：词典无目标语言译文 → 需在线翻译获取（结果写回 IDB，下次直读）
  if (stats) incField(stats, 'trans', 'asm');
  // 网页正文高亮批量释义走档1（悬停/查词档3、视频侧栏档2在其前）
  translate(original, PRIO_WEB).then((translated) => {
    if (translated) {
      // 同形回显拦截（异步回填才发现）：源词=释义 → 不是生词。
      //   拆掉该词已挂的全部高亮 span（unwrapSingle 内同步清 annSeenWords 账本）；
      //   不写 _wordCache（防止同页后续出现被当作有释义生词再高亮）、不回填侧邻注释。
      //   重扫时 queryWord 会因 IDB 同形缓存直判 null，不会再高亮。
      if (isSameForm(original, translated)) {
        unwrapWordSpans(lower);
        return;
      }
      // 更新缓存：下次该词出现时直接命中
      thState.wordCache.set(lower, {
        isWord: true,
        rank,
        tags,
        lemma,
        translations: [translated]
      });
      // 侧邻注释异步回填：找到所有该词的 .beaver-word span，
      //   更新 dataset.translations 并追加 .beaver-side-ann (释义)。
      //   首次出现时 translations 为空未插入 .beaver-side-ann，
      //   翻译完成后回填，用户无需 hover 即可看到释义
      if (thState.colors.sideAnnotation && thState.enabled) {
        backfillSideAnnotation(lower, [translated]);
      }
    }
  }).catch((e) => {
    // 扩展更新/重载后旧内容脚本的 chrome.runtime 上下文失效，翻译必然失败
    // 这是预期行为（非真实错误），标记后跳过后续翻译，避免控制台刷屏
    const msg = e && (e.message || String(e));
    if (msg && /Extension context invalidated/.test(msg)) {
      thState.contextInvalidated = true;
      return;
    }
    console.warn(`[VocabRadar][text-hint] 异步翻译失败: ${original}`, e);
  });

  return result;
}

/** 用 span 包裹文本节点内 [start, end) 区间；对应类别关闭则跳过 */
export function wrapWordAt(textNode, h) {
  // 始终包裹所有出现（首次+后续），不因 laterEnabled=false 跳过后续。
  //   后续出现的可见性由 CSS .beaver-hide-later 控制（零重扫切换）。
  //   firstEnabled 恒为 true（首次出现总是高亮），保留判断以防未来变更。
  if (h.isFirst && !thState.colors.firstEnabled) return;
  const range = document.createRange();
  range.setStart(textNode, h.start);
  range.setEnd(textNode, h.end);
  const span = document.createElement('span');
  // 首次加 FIRST_CLASS，后续加 LATER_CLASS（用于 CSS 控制可见性）
  span.className = HIGHLIGHT_CLASS + (h.isFirst ? ' ' + FIRST_CLASS : ' ' + LATER_CLASS);
  span.dataset.word = h.word;
  // NaN 防御：rank 为非有限数字时存空串，避免 dataset.rank='NaN' → onWordHover Number('NaN')=NaN
  span.dataset.rank = (typeof h.rank === 'number' && isFinite(h.rank)) ? String(h.rank) : '';
  span.dataset.tags = (h.tags || []).join(',');
  span.dataset.translations = (h.translations || []).join('；');
  // 词形还原原形（仅词形还原后命中时非空，如 running→run；直接命中或表外为空）
  span.dataset.lemma = h.lemma || '';
  range.surroundContents(span);
  thState.wrapCount++;  // 诊断计数
  // 埋点：首次高亮时刻（thMark 首次为准）——诊断窗曾因漏打此埋点恒显示
  //   "★首个高亮 未发生"，不是真实症状而是埋点没打，属"看不见即误判"。
  thMark('hint:firstHighlight');

  // 侧邻注释：启用且有释义时，在 span 后插入 (释义) 兄弟节点
  //   异步翻译完成时通过 appendSideAnnotation 回填（queryWord translate.then 调用）
  if (thState.colors.sideAnnotation && h.translations && h.translations.length > 0) {
    appendSideAnnotation(span, h.translations);
  }

  // tooltip.js 惰性动态加载，事件处理经 _uiLoad 转发（微任务延迟对交互无感）
  span.addEventListener('mouseenter', (e) => _uiLoad().then((m) => m.tt.onWordHover(e)).catch(() => {}));
  span.addEventListener('mouseleave', (e) => _uiLoad().then((m) => m.tt.onWordLeave(e)).catch(() => {}));
  span.addEventListener('click', (e) => _uiLoad().then((m) => m.tt.onWordClick(e)).catch(() => {}));
  // 标记"直绑监听器已挂"。Firefox 下部分动态 span 的直绑监听器
  // 可能因未知机制失效（用户实测：前几个有悬浮提示、之后只有高亮无悬浮）——
  // 文档级委托兜底（installDelegationGuard）据此判定是否代为触发。
  span.__beaverDirect = true;
}

/**
 * 文档级事件委托兜底：直绑监听器未生效的 .beaver-word span
 * 由 capture 阶段委托触发同样的 hover/leave/click 处理；直绑正常时按时间戳去重跳过。
 * 触发即打 warn 日志（诊断信号：证明存在监听器丢失现象）。
 */
export function installDelegationGuard() {
  if (window.__beaverHintDelegation) return;
  window.__beaverHintDelegation = true;
  // 用户报障「视频侧栏的句子 高亮词鼠标滑过后会去掉底色」：本 hit() 是全文件唯一
  //   没有排除自家侧栏的函数（其余 8 处都跳过 #beaver-sidebar）。视频侧栏的
  //   .beaver-word 由 vs/subtitle-renderer.js 生成、无 dataset.word、无 __beaverDirect，
  //   被委托当成「直绑失效的正文 span」→ onWordHover → validateSpan 读不到 dataset 必失败
  //   → unwrapSingle 把 span 拆掉 → 底色随类名一起消失（文字和括号注释还留着）。
  //   修正：命中后若落在两个侧栏内一律视为未命中，交由侧栏自身的事件处理。
  const hit = (e) => {
    const el = (e.target && e.target.closest) ? e.target.closest('.' + HIGHLIGHT_CLASS) : null;
    if (!el || !el.isConnected) return null;
    if (el.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay')) return null;
    return el;
  };
  document.addEventListener('mouseover', (e) => {
    const el = hit(e);
    if (!el) return;
    const now = Date.now();
    if (now - (el.__beaverLastHover || 0) < 150) return;
    el.__beaverLastHover = now;
    if (el.__beaverDirect) return;
    console.warn('[VocabRadar][text-hint] hover 委托兜底触发（该 span 直接监听器未生效）word=', el.dataset.word);
    // 经 _uiLoad 转发，确保 tooltip 模块已加载
    _uiLoad().then((m) => m.tt.onWordHover({ currentTarget: el, stopPropagation() {} })).catch(() => {});
  }, { capture: true });
  document.addEventListener('mouseout', (e) => {
    const el = hit(e);
    if (!el || el.__beaverDirect) return;
    const now = Date.now();
    if (now - (el.__beaverLastHover || 0) >= 0 && !el.__beaverDirect) _uiLoad().then((m) => m.tt.onWordLeave()).catch(() => {});
  }, { capture: true });
  document.addEventListener('click', (e) => {
    const el = hit(e);
    if (!el) return;
    const now = Date.now();
    if (now - (el.__beaverLastClick || 0) < 300) return;
    el.__beaverLastClick = now;
    if (el.__beaverDirect) return;
    // 经 _uiLoad 转发，确保 tooltip/panel 模块已加载
    _uiLoad().then((m) => m.tt.onWordClick({ currentTarget: el, stopPropagation() {} })).catch(() => {});
  }, { capture: true });
}

/**
 * 清扫残留的侧邻注释节点（无 data-word 属性的 .beaver-side-ann）
 * 背景两类：
 * 1) data-word 是后版本才挂的属性，扩展重载（不刷新页面）后旧节点残留，
 *    页级 [data-word] 兜底查不到它们 → 同词重复挂注释（用户报障"网页提示依旧重复提示"）。
 *    这类节点无法反查词名（模板渲染只有释义），保留只会作恶，直接删除。
 * 2) 同词多注释去重：带 data-word 的节点，扩展重载后新账本为空、页面旧注释仍在，
 *    同词可再挂。启动按文档序保留每词首个、其余移除；重复模式开启时逐处注释
 *    是设计行为，不去重（见函数内）。
 * 跳过侧栏/字幕 overlay/诊断面板容器（内部渲染另有体系）。
 */
function purgeLegacySideAnnotations() {
  try {
    const stale = document.querySelectorAll('.beaver-side-ann:not([data-word])');
    let n = 0;
    stale.forEach((el) => {
      if (el.closest && el.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay, #beaver-debug-panel')) return;
      el.remove();
      n++;
    });
    if (n > 0 && isDebugLog()) console.log('[VocabRadar][text-hint] 清扫残留注释 ' + n + ' 个（无 data-word）');
    // 同词多注释去重——按文档序保留每词首个，其余移除（容器内渲染不参与）；
    //   重复模式开启时逐处注释是设计行为，跳过。与挂载自愈（appendSideAnnotation
    //   末段）同口径：重复不再依赖定位漏口即被消除。
    if (!thState.annotateRepeat) {
      const seen = new Set();
      let d = 0;
      document.querySelectorAll('.beaver-side-ann[data-word]').forEach((el) => {
        if (el.closest && el.closest(
          '#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay, #beaver-debug-panel')) return;
        const w = String(el.dataset.word || '').toLowerCase();
        if (!w) return;
        if (seen.has(w)) { el.remove(); d++; }
        else seen.add(w);
      });
      if (d > 0 && isDebugLog()) console.log('[VocabRadar][text-hint] 启动清扫同词重复注释 ' + d + ' 个');
    }
  } catch (e) {
    console.warn('[VocabRadar][text-hint] 清扫残留注释失败:', e);
  }
}

/**
 * 在 .beaver-word span 后插入/更新侧邻注释 (释义) 兄弟节点
 * 半角括号，释义用独立配色（--beaver-ann-bg/fg）
 *   - 若 span 后已存在 .beaver-side-ann 兄弟，更新其文本（避免重复插入）
 *   - 若无，创建 <span class="beaver-side-ann">(释义)</span> 插入到 span.nextSibling 前
 *   - 释义取第一条（短义项），多条用；分隔
 *
 * 用户报障"依旧重复：Skip(跳) to main content / Skip(跳) to Ask Learn chat experience"：
 *   processTextNode 的 annotateRepeat 去重只作用于**单个文本节点内部**，同一个词出现在
 *   不同块（如两个 skip-link）时各自都是该节点内的首次，于是都挂上了 (释义)，与
 *   「注释重复生词」开关的语义不符（用户预期是整页只注释首次）。页级"是否首次"信息
 *   其实已有：wrapWordAt 依据 thState.seenWords 给后续出现的 span 打 LATER_CLASS。
 *   故此处消费该标记：未勾选「注释重复生词」时，LATER_CLASS 的 span 不挂侧邻注释。
 *   与侧栏句子 tab 的判据（ws/scanner.js 按 isFirst 卡住）同语义、同受该开关控制。
 *   高亮本身不受影响（后续出现仍高亮，可见性由 .beaver-hide-later 管）。
 * @param {HTMLElement} span .beaver-word span
 * @param {string[]} translations 释义数组
 */
export function appendSideAnnotation(span, translations) {
  if (!span || !translations || translations.length === 0) return;
  // 页级注释账本——seenWords 会被 rescanNow/setRankThreshold/setAnnotateOov/
  //   setAnnotateRepeat/setAnnTemplate 清空（高亮语义需要），清空后同词新 span 误判
  //   isFirst=true → FIRST 类绕过 LATER 拦截 → 同词挂第二处注释（用户报"网页提示
  //   重复了"根因）。annSeenWords 只记"已挂注释的词"，不随上述清空翻转，仅注释
  //   全移除时清空（removeAllSideAnnotations/clearHighlights/stopHint）。
  const annWord = (span.dataset && span.dataset.word) ? String(span.dataset.word).toLowerCase() : '';
  // 页级去重——非首次出现的词，未开开关时不注释
  if (!thState.annotateRepeat && span.classList && span.classList.contains(LATER_CLASS)) return;
  // 账本已记该词＝页面上已有它的注释——除非本 span 自带注释（更新路径：
  //   模板变更/回填经兄弟复用重渲染），否则不挂第二处。
  // 豁免判据收紧——紧邻注释须 data-word 与本词一致才算"本 span 自带注释"。
  //   宽松判据只看 class，紧邻是别的词的注释时也放行，下方复用分支会把别人注释的
  //   data-word/释义改写成本词（注释劫持：原词注释丢失且账本仍记，原词此后永久
  //   无法重挂）。
  const sibAnn = span.nextElementSibling;
  const ownAnn = sibAnn && sibAnn.classList && sibAnn.classList.contains(SIDE_ANN_CLASS)
    && (!annWord || sibAnn.dataset.word === annWord);
  if (!thState.annotateRepeat && annWord && thState.annSeenWords.has(annWord) && !ownAnn) {
    if (isDebugLog()) console.log('[VocabRadar][text-hint] 注释去重拦截（annSeenWords 已记该词）：', annWord);
    return;
  }
  // 页级 DOM 存在性兜底——annSeenWords 未记该词但页面上已有同词注释时
  //   （账本被部分清理/历史节点无账本记录等），同样拦截。与上一条同口径：本 span
  //   自带注释（兄弟复用更新路径）不拦，否则模板变更/回填会被误杀。
  //   判据用 annSpan 的 data-word（下方挂载时写入；历史节点无该属性查不到，
  //   但那些节点本就已被账本覆盖，无回归风险）。
  if (!thState.annotateRepeat && annWord && !ownAnn) {
    // 查询排除容器——侧栏/字幕 overlay 等容器内部渲染的同词节点不该拦住
    //   主文档挂载（容器渲染另有体系，与 purge/自愈同口径）
    const dup = Array.from(document.querySelectorAll('.'
      + SIDE_ANN_CLASS + '[data-word="' + CSS.escape(annWord) + '"]'))
      .find((el) => !(el.closest && el.closest(
        '#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay, #beaver-debug-panel')));
    if (dup) {
      if (isDebugLog()) console.log('[VocabRadar][text-hint] 注释去重拦截（页级 DOM 已有同词注释）：', annWord);
      return;
    }
  }
  // 用户裁定"侧邻注释都用短释"：全量 join 改短释单项（detail 卡片不受影响）
  const transText = pickCleanShortTrans(translations);
  if (!transText) return;
  // 检查是否已有侧邻注释兄弟节点（避免重复插入）
  // 复用须 data-word 与本词一致——紧邻是别的词的注释时新建节点插入本词后
  //   （直接复用＝改写别人注释，见上方劫持说明）。
  let annSpan = span.nextElementSibling;
  if (!annSpan || !annSpan.classList || !annSpan.classList.contains(SIDE_ANN_CLASS)
    || (annWord && annSpan.dataset.word !== annWord)) {
    annSpan = document.createElement('span');
    annSpan.className = SIDE_ANN_CLASS;
    span.parentNode.insertBefore(annSpan, span.nextSibling);
  }
  // 注释节点挂词名——页级 [data-word] 去重判据（含新建与兄弟复用两路，
  //   复用旧节点缺属性时补挂）
  if (annWord) annSpan.dataset.word = annWord;
  // 注释文本由 annTemplate 模板渲染（{meaning} 前后字面量拼释义，
  //   {word} token 丢弃——生词 span 已独立存在，不重复输出）
  annSpan.textContent = renderAnnText(thState.annTemplate, transText);
  // 挂载/更新成功即记账（仅非重复模式——重复模式下注释本就逐处挂）
  if (annWord && !thState.annotateRepeat) thState.annSeenWords.add(annWord);
  // 注释自愈兜底——LATER 拦截/账本拦截/页级兜底三道静态防线仍拦不住某条
  //   未知路径的重复挂载（用户反馈"网页提示依旧重复提示"）。无论漏口在哪，
  //   挂载成功后物理清扫页面上同词的多余注释：保留本 span 这份，其余（排除侧栏/
  //   字幕/诊断容器内的渲染）移除并留取证——重复不再依赖定位漏口即被消除。
  if (annWord && !thState.annotateRepeat) {
    document.querySelectorAll('.'
      + SIDE_ANN_CLASS + '[data-word="' + CSS.escape(annWord) + '"]').forEach((el) => {
      if (el === annSpan) return;
      if (el.closest && el.closest(
        '#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay, #beaver-debug-panel')) return;
      el.remove();
      if (isDebugLog()) console.log('[VocabRadar][text-hint] 注释自愈：移除同词多余注释（' + annWord + '）');
    });
  }
  // 无条件取证日志——用户反馈"网页提示依旧重复提示，是最新版"，但其 console 中
  //   零防线输出（LATER 拦截/账本拦截/页级 DOM 拦截/自愈均无一条日志），与
  //   "annotateRepeat=false＋防线全在本函数"矛盾：重复注入在逻辑上不可能经本函数。
  //   挂载成功留痕后，下次复现 console 四路对账（挂载/账本拦截/DOM 拦截/自愈）
  //   即可定位漏口；同时打印是否落在排除容器内（容器内的重复属设计性无视）。
  //   走 debugLog 阀门：每词一条属流水日志，默认静默；取证时在引导页打开
  //   「调试日志」开关即可恢复四路对账能力（对账口径不变）。
  if (annWord && isDebugLog()) {
    const exContainer = span.closest && span.closest(
      '#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay, #beaver-debug-panel');
    console.log('[VocabRadar][text-hint] 注释挂载成功（' + annWord + '）'
      + (exContainer ? ' @排除容器:' + (exContainer.id || exContainer.className || exContainer.tagName) : ''));
  }
  thMark('hint:firstAnn');   // 埋点：首条侧注释可见时刻
}

/**
 * 异步回填侧邻注释到所有该词的 .beaver-word span
 * 翻译完成后调用，回填到已渲染但未含释义的 span
 *   - 跳过视频提示内的 span（侧栏有独立渲染逻辑）
 *   - 跳过失效 span（textContent 与 dataset.word 不符，框架已改动 DOM）
 *   - 更新 dataset.translations 并追加 .beaver-side-ann
 * @param {string} lower 小写单词
 * @param {string[]} translations 释义数组
 */
export function backfillSideAnnotation(lower, translations) {
  if (!lower || !translations || translations.length === 0) return;
  const spans = document.querySelectorAll('.' + HIGHLIGHT_CLASS);
  spans.forEach((span) => {
    // 跳过视频提示内的 span（侧栏有独立渲染，不复用文本提示的侧邻注释）
    // 跳过字幕 overlay（由 subtitle-overlay.js 独立渲染，无 dataset.word）
    if (span.closest && span.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay')) return;
    // 大小写不敏感匹配 data-word
    const word = span.dataset.word;
    if (!word || word.toLowerCase() !== lower) return;
    // 校验 span 仍有效（框架可能改动 textContent）
    if (!validateSpan(span)) return;
    // 更新 dataset.translations
    // 过滤括号不配对的截断残片（历史缓存中的半截释义）
    const okTrans = translations.filter((s) => Boolean(s) && isBalancedParens(s));
    span.dataset.translations = okTrans.join('；');
    // 追加侧邻注释（appendSideAnnotation 内部已处理去重）
    appendSideAnnotation(span, okTrans);
  });
}

/**
 * 遍历所有 .beaver-word span，根据当前 _rankThreshold 和 _annotateOov
 * 切换 .beaver-word-hidden class（不改变 DOM 结构，仅切换 class）
 * 用 CSS class 代替 unwrapAll，避免 DOM 修改触发白屏
 */
export function updateWordVisibility() {
  document.querySelectorAll('.' + HIGHLIGHT_CLASS).forEach((span) => {
    if (span.closest && span.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay, #beaver-debug-panel')) return;
    const rankStr = span.dataset.rank;
    const rank = rankStr ? parseInt(rankStr, 10) : NaN;
    let shouldHide = false;
    if (isNaN(rank)) {
      // 表外词：受 _annotateOov 控制
      shouldHide = !thState.annotateOov;
    } else {
      // 词典命中：受阈值范围控制（rank<=下界=高频词=隐藏；rank>上界=极生僻=隐藏）
      shouldHide = (rank <= thState.rankThreshold) || (rank > getRankMax());
    }
    span.classList.toggle(HIDE_WORD_CLASS, shouldHide);
  });
}

/**
 * 清除所有 PROCESSED_ATTR 标记（阈值降低时让 TreeWalker 重新扫描已跳过的节点）
 */
export function clearProcessedAttr() {
  document.querySelectorAll('[' + PROCESSED_ATTR + ']').forEach((el) => {
    if (el.closest && el.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay, #beaver-debug-panel')) return;
    el.removeAttribute(PROCESSED_ATTR);
  });
}

/**
 * 判定 el 向上（含自身）最近的"实际布局容器"是否为 flex/grid：
 *   文本节点的直接父元素命中 flex/inline-flex/grid/inline-grid 时，包词拆分会把
 *   1 个匿名 item 打散成 N 个独立 item，排版散架，须走整包再拆；display:contents
 *   祖先自己不生成盒子，其子内容在最近非 contents 祖先上参与布局，须穿透后再判。
 *   普通块级/行内容器返回 null（拆分只动行内流，安全）。
 * @param {Element} el 文本节点的直接父元素
 * @returns {Element|null} 命中的 flex/grid 容器；非 flex/grid 布局返回 null
 */
function findFlexGridContainer(el) {
  for (let i = 0; el && el.nodeType === Node.ELEMENT_NODE && i < 6; i++) {
    let display = '';
    try { display = getComputedStyle(el).display || ''; } catch (e) { return null; }
    if (display.indexOf('flex') !== -1 || display.indexOf('grid') !== -1) return el;
    if (display !== 'contents') return null;
    el = el.parentElement;
  }
  return null;
}

/**
 * 拆掉一个空的 flex/grid 整包层：内部已无生词 span 时把内容搬回原位并移除包裹层，
 *   还原原文结构（站点 CSS 子选择器少一个命中面）。非整包层或仍有生词时不动。
 * @param {Element} el 待检元素
 * @returns {boolean} 是否实际拆除
 */
function tryUnwrapFlexWrapper(el) {
  if (!el || !el.classList || !el.classList.contains(FLEX_WRAP_CLASS)) return false;
  if (el.querySelector('.' + HIGHLIGHT_CLASS)) return false;
  const outer = el.parentNode;
  if (!outer) return false;
  while (el.firstChild) outer.insertBefore(el.firstChild, el);
  outer.removeChild(el);
  return true;
}

export function unwrapSingle(el) {
  const parent = el.parentNode;
  if (!parent) return;
  // 同步移除 span 后紧跟的 .beaver-side-ann 兄弟
  const annSibling = el.nextElementSibling;
  if (annSibling && annSibling.classList && annSibling.classList.contains(SIDE_ANN_CLASS)) {
    annSibling.remove();
    // 删注释须同步清账本——annSeenWords 记"页面已有该词注释"，注释随 span 失效
    //   被拆后若不清，该词在页面上永久无法再挂注释（账本反向缺口）。
    //   cleanupStaleSpans / observer characterData 分支均经 unwrapSingle 调用，
    //   此处一并覆盖。
    const w = el.dataset && el.dataset.word;
    if (w) thState.annSeenWords.delete(String(w).toLowerCase());
  }
  while (el.firstChild) parent.insertBefore(el.firstChild, el);
  parent.removeChild(el);
  // 生词拆出后若宿主是我们的 flex/grid 整包层且已空，顺手把包裹层也拆掉还原
  tryUnwrapFlexWrapper(parent);
  // 不调 parent.normalize()，避免触发网站脚本 DOM 响应
}

/**
 * 校验高亮 span 是否仍有效（textContent 仍是 dataset.word）
 * @returns {boolean} 有效返回 true，失效返回 false（调用方应 unwrap）
 */
export function validateSpan(el) {
  const word = el.dataset.word;
  if (!word) return false;
  // textContent 可能含首尾空白，trim 后比较；大小写不敏感（原词可能首字母大写）
  return el.textContent.trim().toLowerCase() === word.toLowerCase();
}

/**
 * 同形回显兜底：拆掉页面上该词的全部高亮 span（含侧邻注释）。
 * 「先高亮后异步翻译」哲学的回收半程——翻译回填时才发现源词=释义（LLM 裸回显/
 *   同字形语言对脏缓存），该词不是生词，把已经包上的 span 拆回去。
 * 边界与 backfillSideAnnotation 一致：跳过侧栏/字幕 overlay 内的 span；
 * unwrapSingle 内部同步清 annSeenWords 账本，注释随 span 拆除不留反向缺口。
 * @param {string} lower 小写单词
 */
function unwrapWordSpans(lower) {
  if (!lower) return;
  document.querySelectorAll('.' + HIGHLIGHT_CLASS).forEach((span) => {
    if (span.closest && span.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay')) return;
    const word = span.dataset.word;
    if (!word || word.toLowerCase() !== lower) return;
    if (!validateSpan(span)) return;
    unwrapSingle(span);
  });
}

/** 清理全文档所有失效的 beaver-word span（扫描前/SPA 切换时调用） */
export function cleanupStaleSpans() {
  const stale = [];
  document.querySelectorAll('.' + HIGHLIGHT_CLASS).forEach((el) => {
    // 跳过侧栏内的 span：侧栏有独立渲染，不因 textContent 校验而剥掉高亮
    // 跳过字幕 overlay：由 subtitle-overlay.js 独立渲染，无 dataset.word，校验必败
    if (el.closest && el.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay')) return;
    if (!validateSpan(el)) stale.push(el);
  });
  for (const el of stale) unwrapSingle(el);
  // 诊断：用户报障「视频网站中，网页的生词先会高亮又消失」——剥离动作此前完全无痕，
  //   无法区分是本函数、unwrapAll 还是 observer 干的。按"失效原因"分类留痕
  //   （无 dataset / 文本不符），下次可一眼定位剥离者。
  if (stale.length > 0) {
    const noData = stale.filter((el) => !el.dataset.word).length;
    console.warn('[VocabRadar][text-hint] 清理失效高亮 ' + stale.length +
      ' 个（无 dataset.word=' + noData + '，文本不符=' + (stale.length - noData) + '）');
  }
  // 整包层清扫：站方直接移走生词 span 时（不经 unwrapSingle）包裹层会残留成裸壳，
  //   整页扫描前顺手拆掉已空的包裹层还原原文结构（tryUnwrapFlexWrapper 内部
  //   自查"仍有生词不动"，含词的包裹层不受影响）。
  document.querySelectorAll('.' + FLEX_WRAP_CLASS).forEach((wrap) => {
    if (wrap.closest && wrap.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay')) return;
    tryUnwrapFlexWrapper(wrap);
  });
}

// === 移除所有高亮 ===

export function unwrapAll() {
  // 侧边栏(#beaver-sidebar)有独立的生词注释渲染，unwrapAll 不应移除侧栏内的
  //   .beaver-word 元素。否则切换词频阈值时这里的 unwrapAll 会剥掉侧栏生词的
  //   高亮包裹，导致注释颜色丢失。
  // 全函数禁止 normalize()：document.body.normalize() 递归合并所有后代文本节点，
  //   触发网站脚本 DOM 变化响应，导致正文被重新渲染或丢失（用户诊断确认的元凶）。
  // 补上 #beaver-subtitle-overlay：视频页上 text-hint 与 subtitle-overlay 必然同页共存
  //   （manifest 中 text-hint.js 对 <all_urls> 无 exclude），overlay 的 .beaver-word
  //   由 subtitle-overlay.js 独立渲染，原先会被这里一并剥掉；同时加剥离计数留痕。
  let _unwrapped = 0;
  document.querySelectorAll('.' + HIGHLIGHT_CLASS).forEach((el) => {
    if (el.closest && el.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay')) return;  // 跳过侧栏/字幕 overlay 元素
    const parent = el.parentNode;
    if (!parent) return;
    // 移除 span 后紧跟的 .beaver-side-ann 兄弟节点——先移除兄弟再 unwrap，
    //   避免 .beaver-side-ann 残留显示释义而无生词
    const annSibling = el.nextElementSibling;
    if (annSibling && annSibling.classList && annSibling.classList.contains(SIDE_ANN_CLASS)) {
      annSibling.remove();
    }
    while (el.firstChild) parent.insertBefore(el.firstChild, el);
    parent.removeChild(el);
    _unwrapped++;
  });
  // 清理孤立的 .beaver-side-ann（span 已被框架移除但 ann 残留）
  document.querySelectorAll('.' + SIDE_ANN_CLASS).forEach((el) => {
    if (el.closest && el.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay')) return;  // 跳过侧栏/字幕 overlay 元素
    el.remove();
  });
  // 整包层清扫：词已全部拆出、注释已移除，flex/grid 包裹层没有存在意义，
  //   拆掉还原原文结构（stopHint/clearHighlights 后不留空壳，站点 CSS 子选择器少一个命中面）。
  document.querySelectorAll('.' + FLEX_WRAP_CLASS).forEach((wrap) => {
    if (wrap.closest && wrap.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay')) return;
    tryUnwrapFlexWrapper(wrap);
  });
  document.querySelectorAll('[' + PROCESSED_ATTR + ']').forEach((el) => {
    if (el.closest && el.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay')) return;  // 跳过侧栏/字幕 overlay
    el.removeAttribute(PROCESSED_ATTR);
  });
  // 诊断：剥离全部高亮是"高亮又消失"最猛的一条路径，此前无痕。
  //   打印剥离数量，便于与 stopHint/clearHighlights 的日志对齐定位调用者。
  if (_unwrapped > 0) {
    console.warn('[VocabRadar][text-hint] 已剥离全部正文高亮 ' + _unwrapped + ' 个');
  }
}

// === MutationObserver：增量扫描新节点 ===

export function startObserver() {
  if (thState.observer) thState.observer.disconnect();
  thState.observer = new MutationObserver((mutations) => {
    if (!thState.enabled) return;
    for (const m of mutations) {
      // 新增节点：增量扫描
      for (const n of m.addedNodes) {
        if (n.nodeType !== Node.ELEMENT_NODE) continue;
        // 跳过我们自己的浮层/面板
        if (n.id === TOOLTIP_ID || n.id === PANEL_ID || n.id === STYLE_ID) continue;
        if (n.closest && n.closest('#' + TOOLTIP_ID + ', #' + PANEL_ID)) continue;
        // 跳过侧边栏（#beaver-sidebar）：侧边栏有独立的生词注释渲染逻辑，
        //   文本提示 MutationObserver 不应扫描/包裹侧栏内的生词，避免与侧栏
        //   .beaver-word 样式冲突（切换词频阈值后 text-hint 重新包裹侧栏内容
        //   导致注释颜色丢失的实证）
        if (n.id === 'beaver-sidebar' || (n.closest && n.closest('#beaver-sidebar, #beaver-web-sidebar'))) continue;
        // 跳过 web-sidebar 和诊断面板，防止面板日志 div 触发 scheduleScan 造成无谓扫描
        if (n.id === 'beaver-web-sidebar' || (n.closest && n.closest('#beaver-web-sidebar, #beaver-debug-panel'))) continue;
        // 跳过视频内字幕 overlay：subtitle-overlay.js 每次字幕换行都整体替换
        //   innerHTML，新节点里的 .beaver-word 无 dataset.word；若被这里调度扫描，
        //   text-hint 会把它当正文重新包裹/清理。
        if (n.id === 'beaver-subtitle-overlay' || (n.closest && n.closest('#beaver-subtitle-overlay'))) continue;
        // 跳过 beaver-word、beaver-side-ann、beaver-flex-wrap 自身（防止重复扫描已包裹的内容；
        //   整包层自带 PROCESSED_ATTR 已挡回扫，此处跳过只是免掉一轮无效 scheduleScan）
        if (n.classList && (n.classList.contains(HIGHLIGHT_CLASS) || n.classList.contains(SIDE_ANN_CLASS) || n.classList.contains(FLEX_WRAP_CLASS))) continue;
        // 跳过本扩展插入页面的译文节点（.beaver-page-insert）——插入含英文译文会
        //   经此处 scheduleScan 触发重扫，译文内英文被再高亮再注释（"网页提示重复"
        //   漏口之二，walker acceptNode 已同步排除）。classList 直判＋closest 双保险。
        if (n.classList && n.classList.contains('beaver-page-insert')) continue;
        if (n.closest && n.closest('.beaver-page-insert')) continue;
        scheduleScan(n);
      }
      // 文本变化：若发生在 beaver-word span 内，span 内容已被框架改动 → 清理失效 span
      // （避免高亮出现在已被替换成中文/空的旧位置，即"凭空造词"）
      if (m.type === 'characterData') {
        const parent = m.target.parentElement;
        if (parent && parent.classList && parent.classList.contains(HIGHLIGHT_CLASS)) {
          // 用户报障「视频网站中，网页的生词先会高亮又消失」：本分支原先没有任何
          //   容器跳过，是全文件唯一的遗漏点。视频页上 text-hint 与 video-sidebar /
          //   subtitle-overlay 必然同页共存，侧栏与 overlay 的 .beaver-word 由
          //   vs/subtitle-renderer.js、subtitle-overlay.js 生成且不带 dataset.word，
          //   字幕滚动时的文本变更会命中这里 → validateSpan 读不到 dataset 必失败
          //   → unwrapSingle 把 span 拆掉。与其余清理函数取齐，跳过自家容器。
          if (parent.closest && parent.closest('#beaver-sidebar, #beaver-web-sidebar, #beaver-subtitle-overlay, #beaver-debug-panel')) continue;
          if (!validateSpan(parent)) unwrapSingle(parent);
        }
      }
    }
  });
  // body 可能未就绪（Bing 等特殊页面），waitForBody 已确保 body 存在，但仍做防御性检查
  const observeTarget = document.body || document.documentElement;
  if (!observeTarget) return;
  thState.observer.observe(observeTarget, { childList: true, subtree: true, characterData: true });
}

/**
 * 诊断信息：供诊断悬浮窗展示文本提示运行状态。
 * 返回当前生效的实值（设置、词典、词形、扫描计数、浮层状态），便于定位
 * "网页无提示"等问题的真实根因。
 */
export async function getDiagState() {
  const settings = await new Promise((resolve) => {
    try {
      chrome.storage.local.get({
        textHintEnabled: true, sidebarEnabled: true, webSidebarEnabled: true,
        learnLanguage: 'en', meaningLanguage: 'zh', rankThreshold: 5000,
        annotateOov: false, hintFirstEnabled: true, hintSideAnnotation: false,
        hintLaterEnabled: false,
        uiLanguage: 'en'
      }, resolve);
    } catch (_) { resolve({}); }
  });
  const dict = getDictDiagState();
  const lem = getLemmatizerDiagState();
  const sample = {};
  // 诊断样本查词也会触发 query.js 的 ①②③ 逐词日志，诊断窗每次刷新都刷屏。
  //   用 quiet 括起来（引用计数安全）。
  setQuietBatch(true);
  try {
    for (const w of ['hello', 'computer', 'running', 'bilibili']) {
      try {
        // lookupFull 是 async，不 await 会拿到 Promise 对象，isWord/rank/lemma
        //   全部 undefined，样本永远显示 {tags:null, trans:null}，误导"词典没实现"。
        const r = await lookupFull(w);
        if (!r) { sample[w] = { error: '词典未就绪' }; continue; }
        sample[w] = {
          isWord: r.isWord, rank: r.rank, lemma: r.lemma,
          tags: (r.tags || []).length ? r.tags.join(',') : null,
          trans: r.pending ? 'pending' : ((r.translations && r.translations[0]) || null)
        };
      } catch (e) {
        sample[w] = { error: String(e && e.message || e) };
      }
    }
  } finally {
    setQuietBatch(false);
  }
  return {
    url: location.href,
    settings: {
      textHintEnabled: settings.textHintEnabled, sidebarEnabled: settings.sidebarEnabled,
      webSidebarEnabled: settings.webSidebarEnabled,
      learnLanguage: settings.learnLanguage, meaningLanguage: settings.meaningLanguage,
      rankThreshold: settings.rankThreshold, annotateOov: settings.annotateOov,
      hintLaterEnabled: settings.hintLaterEnabled,
      hintSideAnnotation: settings.hintSideAnnotation,
      uiLanguage: settings.uiLanguage
    },
    effective: {
      enabled: thState.enabled, rankThreshold: thState.rankThreshold, annotateOov: thState.annotateOov,
      annotateRepeat: thState.annotateRepeat,
      sideAnnotation: thState.colors ? thState.colors.sideAnnotation : null,
      laterEnabled: thState.colors ? thState.colors.laterEnabled : null,
      firstEnabled: thState.colors ? thState.colors.firstEnabled : null,
      startedEver: thState.startedEver, lastStartError: thState.lastStartError,
      contextValid: isContextValid()
    },
    dict,
    lemmatizer: lem,
    // 全链路分段计时进诊断——用户症状「解析至多一秒，但体感好几秒才出现提示」，
    //   解析之外的耗时（空闲回调等待、词典装载、逐词串行查词、批间等待）必须能被看见。
    timing: getHintTiming(),
    counts: {
      wrappedWords: thState.wrapCount, seenWords: thState.seenWords.size, queryCache: thState.wordCache.size
    },
    // 扫描门闸进诊断字段——scanRunning 卡 true 是"整页无高亮"的隐形根因，
    //   不进快照就永远看不见。
    scan: {
      scanRunning: thState.scanRunning, scanScheduled: thState.scanScheduled,
      scanPendingRoot: thState.scanPendingRoot ? (thState.scanPendingRoot.nodeName || 'node') : null
    },
    // 词典层数据来源账本——最近几批"整句/逐块"处理的文本字符/分词/去重单词 与
    //   各属性(rank/lemma/tags/释义) 词典直读 vs 组装 的真实计数。
    //   页内各处理模块（annotator 整句 / text-hint 逐块）共用同一账本，此处统一展示。
    stats: getBatches(),
    ui: {
      tooltipVisible: !!(document.getElementById('beaver-hint-tooltip') && document.getElementById('beaver-hint-tooltip').style.display !== 'none'),
      panelVisible: !!(document.getElementById('beaver-context-panel') && document.getElementById('beaver-context-panel').style.display !== 'none'),
      panelExists: !!document.getElementById('beaver-context-panel'),
      tooltipExists: !!document.getElementById('beaver-hint-tooltip')
    },
    sample,
    lang: navigator.language
  };
}
