// ============================================================================
// vs/subtitle-renderer.js -- 字幕/生词表面板渲染子模块
// ----------------------------------------------------------------------------
// 职责：
//   - 全量渲染字幕标签页（槽位创建/大间隔分隔符/当前行高亮滚动）
//   - 生词表标签页渲染与增量追加（音标异步填充、表外词异步翻译回填）
//   - 注释获取统一入口（Promise 缓存 + 跨字幕去重 + 生词收集守卫）
//   - ASR 识别结果插入字幕面板（appendASRSubtitle，与普通字幕同源处理）
//   - 底部按钮：词单切换 onWordListToggle / 复制 onCopy / 评论填入 onCommentClick
// 关系：
//   - 渲染状态归属本模块：_subEntries/_allAnnotations/_seenWords/_noAnnotation/
//     _detailMode/_activeSubIdx/_windowSlots/_windowSize/_annotationsCache/
//     _collectedSubs/_wordOnlyMode；门面经 setNoAnnotation/setDetailMode/
//     getDetailMode/resetRenderState 接驳读写
//   - 经受控循环 import 读取门面导出的 getRoot/getSubtitlesRef/getActiveVideo/
//     getRankThreshold/getAnnotateOov/getAnnotateRepeat/getCfg/getActiveTab/
//     showNoSubtitle/clearLoading/toast（均为函数声明、提升后可用，运行时安全）
//   - getRoot()/getSubtitlesRef()/getActiveVideo()/getRankThreshold()/getAnnotateOov()/getAnnotateRepeat()/getCfg()/
//     getActiveTab() 归属门面，本模块读走 getter，写仍由门面内部完成
//   - requestSyncHeightOnce/autoExpandOnce 来自 vs/sidebar-layout.js（同级）
// ============================================================================

import { log } from './logger.js';
import { formatTime, setHourlyFormat, copyToClipboard, flashButton, escapeHtml, cssEscape, normSubText } from './dom-utils.js';
import { pickRandomLinesForComment, findMainCommentContainer, ensureYtCommentsLoaded, expandCommentBox, fillCommentInput, scrollMinIntoView } from './comment-fill.js';
import { autoExpandOnce, requestSyncHeightOnce } from './sidebar-layout.js';
import { getAnnotations, getRankMax, rankToStage, resetDiag } from '../../lib/annotator.js';
// 渲染端词面定位（Unicode 词界/CJK 子串，修 ASCII \b 对重音/CJK 词失配——2026-10-05）
import { findWordPositions } from '../../lib/tokenizer.js';
// 视频侧栏字幕注释的翻译优先级档（2=视频侧栏，先于网页正文批量）
import { PRIO_VIDEO, PRIO_LOW } from '../../lib/translator.js';
import { lemmaFamily } from '../../lib/lemmatizer.js';
// 用户"评论带上[注音]"：补 getPhoneticsBatch——评论组装前批量预取注音
// 注音包裹为半角方括号 [x]（20260930 曾误改 /x/，同日用户裁定改回 [x]）
import { getPhonetic, getPhoneticsBatch } from '../../lib/phonetics.js';
import { t } from '../../lib/i18n.js';
import { isBalancedParens, pickCleanShortTrans } from '../../lib/dict-clean.js';
// 渲染层漏斗上报——计算层有产出但页面无高亮时区分三段过滤（译文/阈值/开关）
import { reportRender } from '../../lib/ann-diag.js';
// 原形折叠：diverse-lemmas 语言名单（纯数据无依赖），用于判定
// 当前目标语是否有词形还原覆盖；无覆盖语种不显示常显原形（中/日原形即本身，无意义）。
import { LANGUAGES } from '../../lib/vendor/diverse-lemmas/languages.js';
import { addSubtitle as overlayAddSubtitle } from '../subtitle-overlay.js';
// 视频侧栏底部对话按钮 —— 对话面板唯一实现在 lib/chat.js
import { openChatPanel } from '../../lib/chat.js';
import {
  getRoot, getSubtitlesRef, getActiveVideo, getRankThreshold, getAnnotateOov,
  getAnnotateRepeat, getAnnTemplate, getCfg, getActiveTab, getSyncEnabled, showNoSubtitle, clearLoading, toast
} from '../video-sidebar.js';
// 注释模板拆分（{word} 丢弃，取前后字面量包释义）
import { splitAnnTemplate } from '../../lib/styles.js';
// 双语副行取数统一入口（lib/bilingual-track.js）：站上第二语言字幕文件优先
// + 时间重叠对齐（D1+D2），站上无第二语言文件时其内部回退 bilingual-trans
// 实时翻译——与视频内叠加字幕共用同一编排、缓存与语言对监听
import { fetchBilingualLine } from '../../lib/bilingual-track.js';

// === 渲染状态 ===
let _subEntries = [];         // 当前窗口内的字幕条目 [{sub, annotations, el, subIdx}]
let _allAnnotations = [];     // 生词本：所有首次出现的生词注释
let _seenWords = new Set();   // 跨字幕去重
// 用户："依旧重复单词。"：词表已收词键集（wordDedupKey 口径）。
//   此前 collectAnnotations 用 `_allAnnotations.some(...)` 判重，是 check-then-act：
//   多条字幕的注释 Promise 各自 .then 里"先扫数组、后 insertAnnotationsOrdered push"，
//   两步之间可被另一条字幕的回调插入同词 → 重复。改为键集判重+当场登记（同步无窗口）。
//   与 _allAnnotations 的同步一律走 setAllAnnotations()，避免键集与数组各清一半。
let _wordKeys = new Set();

/** 整体替换 _allAnnotations 并同步重建词键集（唯一替换入口） */
function setAllAnnotations(arr) {
  _allAnnotations = Array.isArray(arr) ? arr : [];
  _wordKeys = new Set();
  for (const a of _allAnnotations) {
    const k = wordDedupKey(a && a.word);
    if (k) _wordKeys.add(k);
  }
}

/**
 * 生词本只读快照（视频侧栏 learn 草稿组装用）。
 * 返回内部数组引用——外部只许读不许改写，写入一律走 setAllAnnotations（唯一替换入口）。
 */
export function getAllAnnotations() {
  return _allAnnotations;
}

/** 登记词键（true = 首次，可入表；false = 别处已收，丢弃） */
function addWordKey(key) {
  if (!key || _wordKeys.has(key)) return false;
  _wordKeys.add(key);
  return true;
}
let _noAnnotation = false;    // 不显示注释（Annotation 按钮非 active 时为 true）
let _detailMode = false;      // 详略模式：false=简略（注释跟在生词后不另起一行），true=详细（注释另起一行，老版本格式）
let _activeSubIdx = -1;       // 当前激活字幕索引
// === 全量渲染模式 ===
// 用户反馈"字幕限制死了，不可滚动查看。应当可以滚动查看全部，生词表也是"。
//   此前滑动窗口固定 5 个槽位，用户无法查看完整字幕列表。改为全量渲染所有字幕，
//   面板区域 overflow-y:auto 支持滚动，highlightCurrent 仅负责高亮当前行。
let _windowSlots = [];        // 保留变量名兼容旧代码
let _windowSize = 0;          // 全量渲染模式下窗口大小为 0
let _annotationsCache = new Map();  // sub对象 -> annotations Promise 缓存（按需获取，避免重复查词）
// _annotationsCache 改存 Promise（原存 Array）。
//   根因：appendASRSubtitle 先 splice sub 进 getSubtitlesRef() 再 await getAnnotations，
//   await 期间 timeupdate → updateSlotContent 见缓存未命中 → fetchAnnotationsForSlot
//   又调 getAnnotations。两者共享 _seenWords，后完成的用 [] 覆盖缓存 → 内联注释消失。
//   改 Promise 后两者复用同一 Promise，杜绝重复查词与覆盖。
let _collectedSubs = new WeakSet();  // 已收集进 _allAnnotations 的 sub 对象（避免重复 push）

// === 双语字幕（第514次，storage.overlayBilingual 默认关）===
// 用户裁定"应当影响视频侧栏的字幕、视频叠加字幕、取消侧栏字幕注释"：
//   开启时字幕面板正文纯文本（同 Annotation 关闭口径，无高亮无注释），
//   整句译文填在 annContainer（.beaver-sub-trans），注释收集（含生词表
//   数据侧）一并停——关闭双语后 rerenderPanelOnly 清缓存重算恢复。
//   副行数据源编排在 lib/bilingual-track.js（语言对监听自持），
//   实时翻译兜底与会话缓存在 lib/bilingual-trans.js。
let _bilingual = false;
try {
  chrome.storage.local.get({ overlayBilingual: false }, (r) => {
    _bilingual = r.overlayBilingual === true;
  });
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    if (ch.overlayBilingual) {
      _bilingual = ch.overlayBilingual.newValue === true;
      try { rerenderPanelOnly(); } catch (e) { /* ignore */ }
    } else if (_bilingual && (ch.learnLanguage || ch.meaningLanguage)) {
      // 语言对变化：lib 已清译文缓存，这里重渲染取新语言译文
      try { rerenderPanelOnly(); } catch (e) { /* ignore */ }
    }
  });
} catch (e) { /* 非扩展上下文容错 */ }

// === 渲染字幕标签页（全量渲染模式）===
// 全量渲染所有字幕，面板区域 overflow-y:auto 支持滚动查看全部内容。
// 表外单词用非阻塞翻译（onAsyncTranslate 回调），避免首次下载 Translator
// 模型（几十 MB）阻塞首屏——先显示"翻译中..."占位，翻译完成后异步回填 DOM。
//
// 全量渲染架构：
//   用户反馈"字幕限制死了，不可滚动查看。应当可以滚动查看全部，生词表也是"。
//   此前滑动窗口固定 5 个槽位，用户无法查看完整字幕列表。改为全量渲染所有字幕，
//   面板区域支持滚动，highlightCurrent 仅负责高亮当前行并滚动到可视区。
// 用户反馈「asr，生词表有内容，过了一会儿再看看，全都没了」。
//   根因：appendASRSubtitle 首批字幕到达时先调 collectAnnotations（push _allAnnotations +
//   appendWordPanelItems），再调 renderSubtitlePanel（清空 _allAnnotations/_seenWords/
//   _annotationsCache/_collectedSubs）→ 已收集的生词数据丢失。后续若 renderWordPanel 被调用
//   （如 rerender），从空的 _allAnnotations 重建 → 生词表空白。
//   新增 keepAnnotations 参数，appendASRSubtitle 调用时传 true 保留注释状态。
//   renderSubtitlePanel 默认 keepAnnotations=false（全量重渲染场景需要清空）。
async function renderSubtitlePanel(keepAnnotations = false) {
  const panel = getRoot().querySelector('#beaver-subtitle-panel');
  panel.innerHTML = '';
  _subEntries = [];
  if (!keepAnnotations) {
    setAllAnnotations([]);   // 同步清词键集
    _seenWords.clear();
    _annotationsCache.clear();
    _collectedSubs = new WeakSet();
  }
  // _asrCacheLoaded 重置移到 updateSubtitles 中，
  //   避免 renderSubtitlePanel 被重新渲染时误清缓存标记导致频繁刷新。
  _windowSlots = [];
  _activeSubIdx = -1;
  resetDiag();

  if (!getSubtitlesRef() || getSubtitlesRef().length === 0) {
    showNoSubtitle();
    return;
  }
  clearLoading();

  // 面板级小时格式开关：视频 duration ≥1h 或已有字幕段最大 start ≥1h →
  //   整面板统一 h:mm:ss，避免逐条判定造成的 m:ss/h:mm:ss 混排（grid 时间列宽窄不齐）。
  //   ref 最大 start 兜底 duration 未知场景（ASR 段已推进到小时级）。
  {
    const dv = getActiveVideo();
    const maxStart = getSubtitlesRef().reduce((mx, s) => Math.max(mx, s.start || 0), 0);
    const useH = (dv && isFinite(dv.duration) && dv.duration >= 3600) || maxStart >= 3600;
    setHourlyFormat(useH);
    getRoot().classList.toggle('beaver-hourly', useH);
  }

  // 全量渲染所有字幕
  // 分隔符口径（用户要求）：
  //   1) 用户要求"空行，不要写时间"→ 分隔符改为纯空行（无 textContent）
  //   2) 用户要求"前后连续区间应当合并"→ 连续大间隔合并为一个分隔符
  //   3) 阈值从 2s 提到 5s：ASR 自然句间停顿 2-4s 不算间断
  //   算法：标记每个字幕前的间隔是否为"大间隔"(>5s)，
  //     仅在"大间隔"变为"非大间隔"的转折点（即间断区间的起点）插入一个分隔符。
  const GAP_THRESHOLD = 5.0;
  let wasDiscontinuous = false;
  // 先在 DocumentFragment 里建好全部行，循环结束一次性挂载。
  //   原逐行 panel.appendChild 在超长字幕（json3 碎片 14331 条实测）下触发上千次
  //   重排，是"等了很久也无注释"卡顿的放大器；碎片已由 parser 合并根治，此处
  //   消除逐行挂载开销且不改变任何行为（"可滚动查看全部"全量模式保留）。
  const frag = document.createDocumentFragment();
  for (let i = 0; i < getSubtitlesRef().length; i++) {
    const sub = getSubtitlesRef()[i];
    let isDiscontinuous = false;
    if (i > 0) {
      const prev = getSubtitlesRef()[i - 1];
      const prevEnd = (prev && typeof prev.end === 'number' && isFinite(prev.end)) ? prev.end : (prev?.start || 0);
      const curStart = (sub && typeof sub.start === 'number' && isFinite(sub.start)) ? sub.start : 0;
      isDiscontinuous = (curStart - prevEnd) > GAP_THRESHOLD;
    }
    // 间断区间起点：当前不连续 且 之前是连续的 → 插入分隔符
    if (isDiscontinuous && !wasDiscontinuous) {
      const sep = document.createElement('div');
      sep.className = 'beaver-sub-gap';
      frag.appendChild(sep);
    }
    wasDiscontinuous = isDiscontinuous;
    const slot = createEmptySlot();
    slot.dataset.idx = String(i);
    slot.querySelector('.beaver-sub-time').textContent = formatTime(sub.start || 0) + '\u00a0\u00a0';
    slot.querySelector('.beaver-sub-content').textContent = sub.text || '';
    frag.appendChild(slot);
    _windowSlots.push(slot);
    _subEntries.push({ sub, annotations: null, el: slot, subIdx: i });
  }
  panel.appendChild(frag);
  // 不对全部行即时 fire 注释（5540 行会瞬间塞满 translator 串行队列），
  //   改走懒注释（可视区滑入才算注 + 首屏直算当前播放附近行），见 armLazyAnnotation。
  armLazyAnnotation();

  panel.onclick = onPanelClick;

  const v = getActiveVideo();
  const curT = (v && isFinite(v.currentTime)) ? v.currentTime : 0;
  // 开幕定位（十版）：瞬时居中
  highlightCurrent(curT, 'center');
  // 面板渲染后补测一次高度（ASR 首批/轨道切换路径）
  requestSyncHeightOnce();
  log('字幕面板已全量渲染, 总字幕=', getSubtitlesRef().length);
}

// === 创建空槽位（固定结构，内容后续填充）===
function createEmptySlot() {
  const div = document.createElement('div');
  div.className = 'beaver-sub-item';
  div.dataset.idx = '-1';
  div.innerHTML = `
    <div class="beaver-sub-text">
      <span class="beaver-sub-time"></span>
      <span class="beaver-sub-content"></span>
    </div>
    <div class="beaver-ann-container"></div>
  `;
  return div;
}

// === 懒注释 ===
// YouTube json3 合并后仍有 5540 行（14331 碎片实测）：首屏对全部行 fire getAnnotations
// 会把几千个生词瞬间塞进 translator 全局串行队列——一个慢词拖住全队列（诊断实测
// 112~126s/词），侧栏又走低优先级更被页面高优先级插队 → 注释全卡在 pending，
// 面板看似"无注释"（而网页提示因高优先级反而有释义）。
// 改法：slot 滑入可视区（±400px 预取）才触发 collectAnnotationsForSlot；首屏另行直算
// 当前播放附近 ±60 行＋顶部 40 行（面板初始在顶，observer 覆盖；播放跟随滚到中间时由滚动触发）。
// ASR 单条插入仍直接注释（单行无队列压力）。无 IntersectionObserver 时回退全量（旧行为）。
// 延伸（20261022 用户裁定"当前屏幕附近优先扫描，扫完还要延伸的而不是不动了"）：
//   近旁直算与可视区触发之外，后台从当前播放行向外逐环补注全部未注释槽，见 scheduleExtendScan。
let _lazyObserver = null;

/** 单槽触发注释（幂等：每槽只 arm 一次，触发后即 unobserve）。
 *  prio：翻译优先级档——可视区/播放点近旁走默认 PRIO_VIDEO，后台延伸链走 PRIO_LOW。 */
function lazyFireSlot(slot, prio = PRIO_VIDEO) {
  if (!slot) return;
  if (slot.dataset.annArmed === '1') return;
  const idx = Number(slot.dataset.idx);
  if (!isFinite(idx) || idx < 0) return;
  slot.dataset.annArmed = '1';
  try { if (_lazyObserver) _lazyObserver.unobserve(slot); } catch (_) { /* ignore */ }
  collectAnnotationsForSlot(slot, idx, prio);
}

/**
 * 布防懒注释：近当前播放行/顶部行直接触发，其余交 observer。
 * renderSubtitlePanel（全量重建）与 rerenderPanelOnly（开关切换重查）共用。
 */
function armLazyAnnotation() {
  const root = getRoot();
  const panel = root ? root.querySelector('#beaver-subtitle-panel') : null;
  if (!panel || !_windowSlots || _windowSlots.length === 0) return;
  try { if (_lazyObserver) _lazyObserver.disconnect(); } catch (_) { /* ignore */ }
  _lazyObserver = null;
  // 当前播放位置：优先注释用户实际在看的行附近
  let curIdx = -1;
  try {
    const v = getActiveVideo();
    const curT = (v && isFinite(v.currentTime)) ? v.currentTime : 0;
    const subs = getSubtitlesRef();
    for (let i = 0; i < subs.length; i++) {
      const s = subs[i];
      if (!s || typeof s.start !== 'number' || typeof s.end !== 'number') continue;
      if (curT >= s.start && curT <= s.end) { curIdx = i; break; }
    }
    if (curIdx === -1 && curT > 0) {
      for (let i = 0; i < subs.length; i++) {
        if (subs[i] && typeof subs[i].start === 'number' && subs[i].start > curT) { curIdx = Math.max(0, i - 1); break; }
      }
    }
  } catch (_) { /* ignore */ }
  const NEAR = 60, HEAD = 40;
  let observer = null;
  if (typeof IntersectionObserver !== 'undefined') {
    try {
      observer = new IntersectionObserver((entries) => {
        for (const en of entries) {
          if (en.isIntersecting && en.target) lazyFireSlot(en.target);
        }
      }, { root: panel, rootMargin: '400px 0px', threshold: 0 });
      _lazyObserver = observer;
    } catch (_) { observer = null; }
  }
  for (let i = 0; i < _windowSlots.length; i++) {
    const slot = _windowSlots[i];
    if (!slot) continue;
    slot.dataset.annArmed = '';
    const nearCur = (curIdx >= 0 && Math.abs(i - curIdx) <= NEAR);
    if (nearCur || i < HEAD || !observer) {
      lazyFireSlot(slot);
    } else {
      try { observer.observe(slot); } catch (_) { lazyFireSlot(slot); }
    }
  }
  // 近旁直算+可视区布防完成后，启动向外延伸的后台补注链
  scheduleExtendScan(curIdx);
}

// === 延伸扫描（扫完近旁继续向外，而不是停在可视区等滚动）===
// 用户裁定："当前屏幕附近优先扫描，扫完还要延伸的而不是不动了。"懒注释的近旁
//   直算（±60+顶部40）与 observer 滑入触发只覆盖"看到过的"行——不滚动/seek 跨跳
//   的行永远不会被注释（"有些生词并没有扫"）。延伸链从当前播放行向外逐环
//   （前环+后环交替，ring 递增）分批补注未注释槽，直到全清：
//   - 优先级序（20261022 用户定稿）：字幕当前(PRIO_VIDEO=2) > 网页当前页
//     (PRIO_WEB=1) > 字幕剩余(本链 PRIO_LOW=0) ≥ 网页剩余——网页扫描只做视口
//     ±1 屏、无"剩余"流；ASR/OCR 后台请求默认也落 0 档，与本链 FIFO 混排。
//   - 扫出即显示（用户裁定"只要扫出来就应该显示，之后有啥字段补啥字段"）：
//     生词判定走本地词典（rank/标签/原形，毫秒级），扫到即高亮上屏/进生词表；
//     缺译文 pending 占位，译文按 PRIO_LOW 在队列慢慢出、onAsyncTranslate 回填。
//     故本链不做冷却限速（曾 6 槽/1.5s 被用户否："生词绝大部分是本地词典，
//     即便如此限速也不应当这么慢"），只按 requestIdleCallback 空闲分批防主线程
//     卡顿（同 th/scan.js 的批次节奏；无 rIC 回退 setTimeout）。
//   - 每批从 ring=1 重扫（已注释槽只查一个 dataset 标记，开销可忽略），天然自愈：
//     ASR 中插/位移漏掉的槽后续批次仍会补到。
//   - 换集/开关重臂（armLazyAnnotation 再入）经 cancelExtendScan gen++ 作废旧链；
//     双语/注释关闭即停（重开走 rerenderPanelOnly 重臂，链自然重启）。
let _extendGen = 0;
const EXTEND_BATCH = 40;   // 每个空闲批补注槽数（同 th/scan 50 节点/批量级）

function scheduleExtendScan(curIdx) {
  cancelExtendScan();
  const gen = _extendGen;
  const base = curIdx >= 0 ? curIdx : 0;
  const queueTick = () => {
    if (gen !== _extendGen) return;
    if ('requestIdleCallback' in window) requestIdleCallback(tick, { timeout: 200 });
    else setTimeout(tick, 30);
  };
  const tick = () => {
    if (gen !== _extendGen) return;
    if (_bilingual || _noAnnotation) return;   // 注释管线旁路/关闭：停链（重开时重臂）
    const slots = _windowSlots;
    const len = slots ? slots.length : 0;
    if (!len) return;
    let fired = 0;
    for (let ring = 1; ring < len && fired < EXTEND_BATCH; ring++) {
      // 前后环交替（先播放方向，后已播方向），由近及远
      for (const i of [base + ring, base - ring]) {
        if (i < 0 || i >= len) continue;
        const slot = slots[i];
        if (!slot || slot.dataset.annArmed === '1') continue;
        lazyFireSlot(slot, PRIO_LOW);
        if (++fired >= EXTEND_BATCH) break;
      }
    }
    // 没打满本批额度 = 环扫完全清 → 停；否则空闲后再批
    if (fired >= EXTEND_BATCH) queueTick();
  };
  queueTick();
}

function cancelExtendScan() {
  _extendGen++;
}

// === 面板点击事件委托 ===
// 同步开关（Sync display）：开启=点击字幕跳转播放进度并高亮该行；
//   关闭=仅滚动/高亮该行（侧栏独立浏览字幕），不改变播放进度。
function onPanelClick(e) {
  const item = e.target.closest('.beaver-sub-item');
  if (!item || item.dataset.idx === '-1') return;
  const idx = parseInt(item.dataset.idx, 10);
  if (isNaN(idx)) return;
  const sub = getSubtitlesRef()[idx];
  if (sub && isFinite(sub.start)) {
    const v = getActiveVideo();
    if (v && getSyncEnabled()) v.currentTime = sub.start;
    log(getSyncEnabled() ? '跳转到' : '滚动到', sub.start, 's');
    // 十版：sync 开→catchup（先保证可见，随后高亮逐段朝中央追赶）；
    //   sync 关→nearest（仅保证可见，不触发播放跟随）。
    //   第三参传 idx（权威下标）：点哪是哪，不按时间反猜，杜绝落邻居行
    highlightCurrent(sub.start, getSyncEnabled() ? 'catchup' : 'nearest', idx);
  }
}

// === 表外单词异步翻译完成回调 ===
// getAnnotations 非阻塞模式下，表外单词 translate 完成后调用此函数。
// - 有译文：去掉 pending + 填译文 → 注释行/生词条目显示译文
// - 无译文（translate 失败/translator 关闭）：移除字幕条目中的注释行（"没结果就算了"），
//   但生词表条目保留——词表为空是用户反馈的问题，单词本身仍应展示（无译文而已）。
//   此前无译文时移除生词表条目，导致 translator 关闭时词表全空。
//   当 getAnnotateOov()=false 时，表外词（rank=null）不应显示注释。
//   虽然 collectAnnotations 已过滤表外词，但 onAsyncTranslate 仍会处理翻译结果并更新 UI。
//   表外词且未开启注释时直接返回，不更新字幕注释和生词表。
function onAsyncTranslate(ann) {
  if (!getRoot() || !ann || !ann.word) return;
  if (ann.rank === null && !getAnnotateOov()) return;
  // 同形回显（ann.dropped，annotator 异步回填时已把该词从注释数组 splice 并标记）：
  //   源词=释义 → 不是生词。删生词表 DOM 条目 + 从 _allAnnotations 移除
  //   （评论/复制/导出/对话全直读该数组）。_wordKeys/_seenWords 键保留——
  //   其他字幕不再收集此词，杜绝重复收集→再翻译→再丢弃的空转。
  //   slot 重绘守卫不能用 anns.some(word===)（该词已 splice，恒 false）——
  //   改按字幕文本含该词正则判定（与 highlightWords 的 \b 口径一致），
  //   重绘用已 splice 的缓存数组，高亮/注释自然消失。
  if (ann.dropped) {
    const key = wordDedupKey(ann.word);
    const wordSel = cssEscape(key);
    getRoot().querySelectorAll(`.beaver-word-item[data-word="${wordSel}"]`).forEach((item) => item.remove());
    const _dropIdx = _allAnnotations.findIndex((a) => wordDedupKey(a && a.word) === key);
    if (_dropIdx >= 0) _allAnnotations.splice(_dropIdx, 1);
    // 句文本含词判定改 findWordPositions（与 highlightWords 同口径；\b 对 CJK/重音词失配）
    const hasWord = (t) => findWordPositions(String(t || ''), ann.word, false).length > 0;
    getRoot().querySelectorAll('.beaver-sub-item').forEach((slot) => {
      const idxAttr = slot.dataset.idx;
      if (idxAttr == null || idxAttr === '-1') return;
      const subIdx = parseInt(idxAttr, 10);
      if (isNaN(subIdx)) return;
      const sub = getSubtitlesRef()[subIdx];
      if (!sub || !hasWord(sub.text)) return;
      const p = _annotationsCache.get(sub);
      if (!p) return;
      Promise.resolve(p).then((anns) => {
        if (!Array.isArray(anns)) return;
        fillSlotAnnotations(slot, sub, anns);
      });
    });
    return;
  }
  // 与 createWordPanelItem 的 data-word 同键（trim+小写）
  const wordSel = cssEscape(wordDedupKey(ann.word));
  const hasTrans = (ann.translations && ann.translations.length > 0);
  // 字幕区改为 生词(注释)，注释为随机短义项；
  //   生词表仍用完整释义 translations.join('；')。
  //   简略/详细模式统一走 fillSlotAnnotations 重绘整个 slot（fillSlotAnnotations 内部根据 _detailMode 分支，
  //   并过滤无翻译词）。pending 词翻译成功后该词有翻译，fillSlotAnnotations 不再过滤，显示高亮+注释。
  //   翻译失败（无 shortTrans）时 fillSlotAnnotations 过滤掉该词，不高亮、不显示。
  // 生词表完整释义同样过滤括号不配对的截断残片
  const wordPanelTransTxt = hasTrans
    ? ann.translations.filter((s) => Boolean(s) && isBalancedParens(s)).join('；')
    : '';

  // 字幕区：遍历所有 slot，对包含该 word 的 sub 重新调 fillSlotAnnotations
  const slots = getRoot().querySelectorAll('.beaver-sub-item');
  slots.forEach((slot) => {
    const idxAttr = slot.dataset.idx;
    if (idxAttr == null || idxAttr === '-1') return;
    const subIdx = parseInt(idxAttr, 10);
    if (isNaN(subIdx)) return;
    const sub = getSubtitlesRef()[subIdx];
    if (!sub) return;
    // 取已 resolve 的注释（同步从缓存 Promise 拿结果）
    const p = _annotationsCache.get(sub);
    if (!p) return;
    Promise.resolve(p).then((anns) => {
      if (!Array.isArray(anns)) return;
      // 仅当该 sub 的注释中包含此 word 才重绘（避免无关 slot 重复重绘）
      if (!anns.some((a) => a.word === ann.word)) return;
      fillSlotAnnotations(slot, sub, anns);
    });
  });

  // 生词表：更新对应条目的释义
  const items = getRoot().querySelectorAll(`.beaver-word-item[data-word="${wordSel}"]`);
  items.forEach((item) => {
    item.classList.remove('pending');
    if (hasTrans) {
      const trans = item.querySelector('.beaver-w-trans');
      if (trans) trans.textContent = wordPanelTransTxt;
    }
  });
}

// === 高亮字幕中的生词 ===
// 简略模式（inlineAnnotations=true）：注释直接跟在生词高亮 span 后，不另起一行。
//   格式：<span class="beaver-word">word</span><span class="beaver-ann-inline">(释义)</span>
//   释义为确定性短义项（lib/dict-clean.js#pickCleanShortTrans）。无释义时仅高亮，不加括号。
// 用户要求「字幕的单词注释跟在字幕正文里面的生词后，不另起一行，这是简略模式。
//   详细模式是之前老版本（注释另起一行）」。
function highlightWords(text, annotations, inlineAnnotations = false) {
  if (!annotations || annotations.length === 0) return escapeHtml(text);
  // 2026-10-05 重写：改为"原始文本定位 → 按位置切片拼 HTML"。旧实现先
  //   escapeHtml(text) 再按词正则替换：①撇号被转义成 &#39;，don't/teacher's 类词
  //   永远匹配不上（高亮整体消失）；②ASCII \b 对重音词（café）与 CJK 词失配；
  //   ③替换进 span 的是小写 annotation.word，原文词面大小写被抹掉（"Muffin Man"
  //   显示成小写）。findWordPositions 统一三处渲染口径（Unicode 词界/CJK 子串），
  //   切片用原文词面，三个问题一次消除。占位符机制随之不需要（位置互不嵌套）。
  const hits = [];
  for (const a of annotations) {
    // 用户反馈"一行之中你注释了两次"。注释重复生词勾选后每次出现都注释；
    // 与 ws/scanner.js highlightWords 同步对齐——重复开关关闭时，
    //   后续出现（isFirst===false）不包高亮 span 保持纯文本（页面 .beaver-hide-later
    //   默认透明语义的字幕侧对应实现），消除同一生词多处重复提示。
    if (!getAnnotateRepeat() && a.isFirst === false) continue;
    for (const pos of findWordPositions(text, a.word, getAnnotateRepeat())) {
      hits.push({ start: pos.start, end: pos.end, ann: a });
    }
  }
  if (hits.length === 0) return escapeHtml(text);
  // 按起点排序（同起点长词优先），去重叠——长词不被短词拆散
  hits.sort((x, y) => x.start - y.start || y.end - x.end);
  const valid = [];
  let lastEnd = 0;
  for (const h of hits) {
    if (h.start >= lastEnd) { valid.push(h); lastEnd = h.end; }
  }
  let html = '';
  let pos = 0;
  for (const h of valid) {
    html += escapeHtml(text.slice(pos, h.start));
    // 词面用原文切片（保大小写），不用小写 annotation.word
    const cls = h.ann.isFirst === false ? 'beaver-word later' : 'beaver-word';
    let replacement = `<span class="${cls}">${escapeHtml(text.slice(h.start, h.end))}</span>`;
    if (inlineAnnotations) {
      const shortTrans = pickCleanShortTrans(h.ann.translations);
      if (shortTrans) {
        // 注释按模板拼装（{word} 变量丢弃——词已在高亮 span 中，取前后字面量包释义）
        const { pre, post } = splitAnnTemplate(getAnnTemplate());
        replacement += `<span class="beaver-ann-inline">${escapeHtml(pre)}${escapeHtml(shortTrans)}${escapeHtml(post)}</span>`;
      }
    }
    html += replacement;
    pos = h.end;
  }
  html += escapeHtml(text.slice(pos));
  return html;
}

// === 渲染生词表标签页 ===
function renderWordPanel() {
  const panel = getRoot().querySelector('#beaver-word-panel');
  panel.innerHTML = '';
  for (const a of _allAnnotations) {
    const div = createWordPanelItem(a);
    panel.appendChild(div);
  }
  log('生词表渲染:', _allAnnotations.length, '词');
}

/**
 * 创建单条生词表条目 DOM 元素
 *
 * 原形折叠三件套（lemmaDisplayOf/supportsLemmaLang/toggleLemmaGroup
 * 与下方 createWordPanelItem 内渲染配合）。目标语言缓存不从门面 video-sidebar.js
 * 导入 getVideoLearnLang，避免门面↔子模块循环 import；与 _videoLearnLang 同源
 * （storage learnLanguage），各自监听跟随。
 */
let _renderLearnLang = 'en';
// 原形折叠诊断：首个词表条目渲染时打一行门闸状态（之后不再打），
// 用户反馈"没见着原形/折叠按钮"时凭此行区分：扩展未更新 / 语种无覆盖 / 其他。
let _lemmaDiagDone = false;
try {
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get({ learnLanguage: 'en' }, (res) => {
      if (res && typeof res.learnLanguage === 'string' && res.learnLanguage) _renderLearnLang = res.learnLanguage;
    });
    if (chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        // 2026-10-05（用户："视频侧栏的生词并没有跟随设定语言"）：学习/释义语言切换都
        //   清算——学习语言变：生词本与三条注释缓存全是旧语言数据，不清则词表继续显示
        //   旧语言生词、新语言的词被旧 seen 集拦截；释义语言变：注释里已有译文是旧释义
        //   语言产物，不清则换释义语言不生效（此前只听 learnLanguage，第518次补齐）。
        //   setAllAnnotations([]) 唯一入口同步清词键集；rerenderPanelOnly 清缓存+懒重算；
        //   renderWordPanel 立即清词表面板。
        const langChanged = area === 'local' && (
          (changes.learnLanguage && typeof changes.learnLanguage.newValue === 'string' && changes.learnLanguage.newValue) ||
          (changes.meaningLanguage && typeof changes.meaningLanguage.newValue === 'string' && changes.meaningLanguage.newValue)
        );
        if (!langChanged) return;
        if (changes.learnLanguage && typeof changes.learnLanguage.newValue === 'string' && changes.learnLanguage.newValue) {
          _renderLearnLang = changes.learnLanguage.newValue;
        }
        try { setAllAnnotations([]); } catch (_) { /* ignore */ }
        try { rerenderPanelOnly(); } catch (_) { /* ignore */ }
        try { renderWordPanel(); } catch (_) { /* ignore */ }
      });
    }
  }
} catch (_) { /* 非扩展上下文默认 en */ }

/**
 * 目标语是否有词形还原覆盖（diverse-lemmas LANGUAGES 名单为准）
 * @param {string} lang 语言码
 * @returns {boolean}
 */
function supportsLemmaLang(lang) {
  if (!LANGUAGES) return false;
  return Object.prototype.hasOwnProperty.call(LANGUAGES, String(lang || '').toLowerCase());
}

/**
 * 条目展示用原形：有还原结果用还原值，否则用词面小写（原词即原形也说）
 * 用户反馈"首字母还在大写"——历史 IDB 存在表层大小写原形坏档，
 *   此处统一小写（词典惯例），归组键本就小写不受影响。
 * @param {{word:string,lemma?:string|null}} a 注释条目
 * @returns {string} 原形文本（小写键形式）
 */
function lemmaDisplayOf(a) {
  const w = String((a && a.word) || '');
  const l = String((a && a.lemma) || '').trim();
  return (l || w.toLowerCase() || w).toLowerCase();
}

/**
 * 同原形归组键（与展示值同口径：lemma 缺失即词面小写）
 * @param {{word:string,lemma?:string|null}} a 注释条目
 * @returns {string}
 */
function lemmaKeyOf(a) {
  return lemmaDisplayOf(a).toLowerCase();
}

/**
 * 原形折叠开关（导出给门面 video-sidebar.js 的点击委托调用）
 *
 * 用户要求"展开的时候再查"——归组查询发生在点击展开瞬间。
 * 展开改纯词单行——此前逐行列词＋释义，但上下文译文常 pending、
 *   家族词多无缓存译文，空释义行像 bug。现同行只列词（`, ` 分隔，块底色，不斜体）：
 *   ①上下文成员（_allAnnotations 现场值，当前词置顶加粗）；②SW 反查整表补齐家族
 *   （lemmaFamily 只要词不要详情，又快一截），去重后追加。用户问"为啥只有大写没有
 *   小写"——去重键大小写不敏感，大写表层会折叠掉小写，展示层统一小写（词典惯例）。
 * @param {HTMLElement} itemEl 生词表条目 div.beaver-word-item
 */
export function toggleLemmaGroup(itemEl) {
  if (!itemEl || !itemEl.isConnected) return;
  const box = itemEl.querySelector('.beaver-w-lemma-group');
  const btn = itemEl.querySelector('.beaver-w-lemma-toggle');
  if (!box || !btn) return;
  // 已展开 → 收起并清空（下次展开重新查，保证与最新数据一致）
  if (box.style.display !== 'none') {
    box.style.display = 'none';
    box.innerHTML = '';
    btn.classList.remove('open');
    btn.title = t('th.lemmaExpand');
    return;
  }
  const key = String(box.dataset.lemma || '').toLowerCase();
  if (!key) return;
  const seen = new Set();
  const words = [];
  const pushWord = (w) => {
    const s = String(w || '').trim().toLowerCase();
    if (!s || seen.has(s)) return;
    seen.add(s);
    words.push(s);
  };
  // 当前词置顶（展示统一小写）
  pushWord(itemEl.dataset.word || '');
  for (const m of _allAnnotations) {
    if (lemmaKeyOf(m) !== key) continue;
    pushWord(m.word);
  }
  if (words.length === 0) return;
  const selfLower = words[0];
  box.innerHTML = words.map((w) => (w === selfLower ? `<b>${escapeHtml(w)}</b>` : escapeHtml(w))).join(', ')
    + `<span class="beaver-w-lemma-more">, …</span>`;
  box.style.display = '';
  btn.classList.add('open');
  btn.title = t('th.lemmaCollapse');
  // 同族补齐（异步）：整表家族去重后追加；失败/无新增时吃掉占位
  lemmaFamily(key, _renderLearnLang, 20).then((fam) => {
    if (!box.isConnected || box.style.display === 'none') return;
    const ph = box.querySelector('.beaver-w-lemma-more');
    const extra = [];
    for (const w of (fam || [])) {
      const s = String(w || '').trim().toLowerCase();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      extra.push(s);
    }
    const html = extra.map((w) => escapeHtml(w)).join(', ');
    if (ph) ph.outerHTML = extra.length > 0 ? ', ' + html : '';
    else if (extra.length > 0) box.insertAdjacentHTML('beforeend', ', ' + html);
  }).catch(() => {
    const ph = box.querySelector('.beaver-w-lemma-more');
    if (ph) ph.remove();
  });
}

/**
 * 创建单条生词表条目 DOM 元素
 * @param {{word:string,rank:number|null,tags:string[],translations:string[],pending?:boolean,lemma?:string|null}} a
 * @returns {HTMLDivElement}
 */
function createWordPanelItem(a) {
  if (!_lemmaDiagDone) {
    _lemmaDiagDone = true;
    try { log(`原形折叠门闸: learnLang=${_renderLearnLang} 有覆盖=${supportsLemmaLang(_renderLearnLang)} 首词=${(a && a.word) || ''} 原形=${lemmaDisplayOf(a)}`); } catch (_) {}
  }
  const div = document.createElement('div');
  div.className = 'beaver-word-item' + (a.pending ? ' pending' : '');
  // data-word 统一存规范化键（trim+小写），与 appendWordPanelItems
  //   的查重 selector、onAsyncTranslate 的回填 selector 三处同键，否则查重形同虚设。
  div.dataset.word = wordDedupKey(a.word);
  // 把词序键写进 DOM，appendWordPanelItems 靠它定位插入点，
  //   使词表 DOM 顺序恒等于字幕顺序（而非注释异步完成顺序）。
  div.dataset.seq = String(annSeq(a));
  const rankText = rankToStage(a.rank);
  const transText = (a.translations && a.translations.length > 0)
    ? escapeHtml(a.translations.join('；'))
    : '';
  const tagsText = (a.tags && a.tags.length > 0) ? escapeHtml(a.tags.join(',')) : '';
  // 整体一段自然换行，各 span 用空格分隔，inline 文本流。
  //   只渲染有内容的 span，避免空 span 产生多余空格。
  // 用户反馈"视频提示字幕区有释义，生词表中却没有"。
  //   根因：pending 状态下 translations 为空，此前不创建 .beaver-w-trans span，
  //   onAsyncTranslate 翻译成功后 item.querySelector('.beaver-w-trans') 返回 null
  //   → 释义无法填入。字幕区有释义是因为 fillSlotAnnotations 重建整个 slot。
  //   始终创建 .beaver-w-trans span（即使为空），便于 onAsyncTranslate 后续更新。
  // 用户反馈"没看到音标"。
  //   根因：音标仅在详细模式注释行中显示，生词表不显示音标。
  //   生词表条目也加音标 span，异步填充。
  let html = `<span class="beaver-w-word">${escapeHtml(a.word || '')}</span>`;
  // 用户要求"音标前加一个喇叭按钮"。点击朗读单词（Web Speech API）。
  // 用户要求"喇叭音标应当紧贴"，去掉两者之间的空格
  html += ` <button class="beaver-w-speak" data-word="${escapeHtml(a.word || '')}" title="🔊">🔊</button><span class="beaver-w-phonetic" data-word="${escapeHtml(a.word || '')}"></span>`;
  // 词形：词汇表显示词形还原原形（running→run）。
  //   与悬浮提示/右键面板的 lemma-row 一致，仅当原形不同于词面时显示。
  // 用户要求"词形还原即便原形也要说，右加上折叠符号，
  //   若展开列出所有同原词形的单词，展开的时候再查"。
  //   词形还原有覆盖的语种（diverse-lemmas LANGUAGES 名单，如 en/de/fr 有，zh/ja 无）常显
  //   原形 chip＋折叠（toggleLemmaGroup，懒查）；无覆盖语种（中/日等）沿用旧口径（仅原形≠词面时显示）。
  // 用户要求 chip 化——"从Lemma: word▶ 改为斜体+底色，
  //   点击展开，移除前后缀"。原形 chip 即按钮（斜体＋底色见 CSS），无"原形："前缀
  //   无 ▶/▼ 后缀，展开态靠 .open 换底色区分，title 保留文字说明。
  const lemmaText = lemmaDisplayOf(a);
  if (supportsLemmaLang(_renderLearnLang)) {
    html += ` <button class="beaver-w-lemma-toggle" data-lemma="${escapeHtml(lemmaText)}" title="${escapeHtml(t('th.lemmaExpand'))}">${escapeHtml(lemmaText)}</button><div class="beaver-w-lemma-group" data-lemma="${escapeHtml(lemmaText)}" style="display:none"></div>`;
  } else {
    const lemma = (a.lemma || '').trim();
    if (lemma && lemma.toLowerCase() !== String(a.word || '').toLowerCase()) {
      html += ` <span class="beaver-w-lemma">${escapeHtml(t('th.lemma'))}: ${escapeHtml(lemma)}</span>`;
    }
  }
  html += ` <span class="beaver-w-trans">${transText}</span>`;
  if (tagsText) html += ` <span class="beaver-w-tags">${tagsText}</span>`;
  if (rankText) html += ` <span class="beaver-w-rank">${rankText}</span>`;
  div.innerHTML = html;
  // 异步填充音标
  if (a.word) {
    fillWordPanelPhonetic(div, a.word);
  }
  return div;
}

/**
 * 异步填充生词表条目的音标
 * 用户反馈"没看到音标"，生词表也应显示音标。
 * @param {HTMLElement} item 生词表条目 div
 * @param {string} word 单词
 */
async function fillWordPanelPhonetic(item, word) {
  const span = item.querySelector('.beaver-w-phonetic');
  if (!span) return;
  span.textContent = '…';
  try {
    const phon = await getPhonetic(word);
    if (!item.isConnected) return;
    span.textContent = phon || '';
  } catch (_) {
    span.textContent = '';
  }
}

/**
 * 用户："侧栏中 词汇的顺序跟句子/字幕的顺序不一致"：词序键。
 * 根因：词表顺序此前等于"注释 Promise 完成顺序"——renderSubtitlePanel 循环里
 *   collectAnnotationsForSlot 是并发 fire（不 await），谁先查完词谁先进表，
 *   与字幕先后无关。修正：给每条注释打上「字幕时间 × 句内词序」复合键，
 *   数组与 DOM 一律按此键有序插入。
 * 为何用 start 而非字幕下标：ASR 是按时间二分插入字幕的，中途插入会让其后
 *   所有字幕的下标整体后移，已入表旧词的下标键就此失真；start 是绝对时间，
 *   与面板顺序（按 start 升序）恒等，插入多少条都不失真。
 * 量纲：start 秒 → 毫秒取整 → ×1000 留出低位给句内词序（句内词数 < 1000）。
 * @param {{start?:number}} sub 字幕对象
 * @param {number} wordIdx 词在该条字幕注释数组中的下标
 */
function makeSeq(sub, wordIdx) {
  const start = (sub && typeof sub.start === 'number' && isFinite(sub.start) && sub.start > 0)
    ? sub.start : 0;
  const w = (typeof wordIdx === 'number' && wordIdx >= 0) ? Math.min(wordIdx, 999) : 0;
  return Math.round(start * 1000) * 1000 + w;
}

/**
 * 缺失词序键者一律排表尾，绝不占首位（此前回退 0 恰好抢占表首，
 *   是"词序与字幕不一致"的最显眼表现）。
 */
const SEQ_TAIL = Number.MAX_SAFE_INTEGER;

/** 取注释的词序键（缺失一律排末尾，见 SEQ_TAIL 注释） */
function annSeq(a) {
  const v = a && a.seq;
  return (typeof v === 'number' && isFinite(v)) ? v : SEQ_TAIL;
}

/**
 * 按 seq 有序插入 _allAnnotations（从尾部回退，绝大多数情况一步到位）。
 * 同键保持先来先到（稳定），故用 > 而非 >=。
 * @param {Array} fresh 已带 seq 的新注释
 */
function insertAnnotationsOrdered(fresh) {
  for (const a of fresh) {
    let i = _allAnnotations.length;
    while (i > 0 && annSeq(_allAnnotations[i - 1]) > annSeq(a)) i--;
    _allAnnotations.splice(i, 0, a);
  }
}

/**
 * 生词去重键（trim + 小写）
 * 用户反馈"评论提示里 ego 重复两遍"。根因：collectAnnotations 往 _allAnnotations
 * 直接 push，数组层从未按词去重；而 appendWordPanelItems 只在 DOM 层查重，
 * 于是面板看着不重复，走 _allAnnotations 的评论/复制/导出却重复。
 * 与 ws/scanner.js 的 wordDedupKey 同键，两侧行为一致。
 */
function wordDedupKey(w) {
  return String(w || '').trim().toLowerCase();
}

/**
 * 用户："字幕注释了高频词"：注释显示口径的唯一关口。
 *
 * 根因：高频词/表外词过滤此前只做在 collectAnnotations 的词表分支（fresh），
 *   而字幕行注释走 fillSlotAnnotations(slot, sub, anns)，用的是**未过滤的 anns**。
 *   anns 由 ensureAnnotations 缓存，可能是阈值尚未从设置读回时算出的（缺省阈值更低），
 *   于是字幕行照旧挂着高频词注释，与词表口径分裂。
 *   现把过滤抽成本函数，字幕行与词表共用同一份判据。
 * @param {Array} anns 原始注释数组
 * @returns {Array} 按当前 annotateOov + rankThreshold 过滤后的注释
 */
function filterByCurrentRank(anns) {
  if (!Array.isArray(anns)) return [];
  const thr = getRankThreshold();
  const maxR = getRankMax();
  const oov = getAnnotateOov();
  return anns.filter((a) => {
    if (!a) return false;
    if (a.rank === null || a.rank === undefined) return !!oov;   // 表外词
    if (typeof a.rank === 'number' && isFinite(a.rank)
        && typeof thr === 'number' && isFinite(thr) && a.rank <= thr) return false;   // 高频词
    if (typeof a.rank === 'number' && isFinite(a.rank) && a.rank > maxR) return false;   // 超词频上界（极生僻词）
    return true;
  });
}

/**
 * 增量追加生词到词表面板（ASR 追加字幕时调用，避免全量重渲染）
 * 仅追加新出现的词（已存在于 DOM 的跳过）
 * @param {Array} anns - 新增注释数组
 */
function appendWordPanelItems(anns) {
  if (!getRoot() || !anns || anns.length === 0) return;
  const panel = getRoot().querySelector('#beaver-word-panel');
  if (!panel) return;
  // 批内也去重（同一批里可能含同词的不同词面，如 Ego/ego）
  const batchSeen = new Set();
  for (const a of anns) {
    const key = wordDedupKey(a.word);
    if (!key || batchSeen.has(key)) continue;
    // 跳过已存在的同名单词（去重）
    const wordSel = cssEscape(key);
    if (panel.querySelector(`.beaver-word-item[data-word="${wordSel}"]`)) continue;
    batchSeen.add(key);
    const div = createWordPanelItem(a);
    // 用户："视频侧栏字幕跟词汇顺序无关"：条目创建后立即写
    //   dataset.seq。insertItemBySeq 依赖读取已有条目的 dataset.seq 定位插点，
    //   不写则 Number(undefined)=NaN → 一律按 SEQ_TAIL 处理 → 插序整体倒置。
    const seq = annSeq(a);
    div.dataset.seq = String(seq);
    // 按 seq 有序插入 —— 从末尾往前找第一个 seq 不大于本词的条目，
    //   插到它后面；无则插到最前。异步先到的靠后字幕词不会再霸占表首。
    insertItemBySeq(panel, div, seq);
  }
  log('词表增量追加:', anns.length, '词, 总计:', _allAnnotations.length);
  // 每批追加后安排一次全量重排兜底（见 resortWordPanelSoon）
  resortWordPanelSoon();
}

/**
 * 用户："两种侧栏中 词汇的顺序跟字幕的顺序不一致"：
 *   增量插入的顺序只在"插入时 seq 已正确"时才成立；ASR 追加字幕、异步翻译回填、
 *   注释开关切换等场景一旦有条目晚打/漏打 seq，顺序就永久错乱且无纠正机会。
 *   现补防抖收尾重排：以 _allAnnotations（按 seq 有序）为准重挂 DOM，并清除
 *   数组与 DOM 中的同键重复项，作为顺序与去重的最终保障。
 */
let _resortTimer = null;
function resortWordPanelSoon() {
  if (_resortTimer) clearTimeout(_resortTimer);
  _resortTimer = setTimeout(() => {
    _resortTimer = null;
    try { resortWordPanel(); } catch (e) {
      console.warn('[VocabRadar][video-sidebar] 词表重排失败:', e);
    }
  }, 600);
}

/** 按 seq 全量重排词表数组与 DOM（同键去重） */
function resortWordPanel() {
  const root = getRoot();
  if (!root) return;
  const panel = root.querySelector('#beaver-word-panel');
  if (!panel) return;
  // 1. 数组：稳定排序（同键保持先来先到）+ 同键去重
  const sorted = _allAnnotations
    .map((a, i) => ({ a, i }))
    .sort((x, y) => (annSeq(x.a) - annSeq(y.a)) || (x.i - y.i))
    .map((x) => x.a);
  const seen = new Set();
  const uniq = [];
  for (const a of sorted) {
    const key = wordDedupKey(a.word);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    uniq.push(a);
  }
  const dupRemoved = _allAnnotations.length - uniq.length;
  // 整体替换（同步重建词键集），不原地 length=0+push，
  //   否则被清掉的重复词键滞留键集，该词此后再也无法入表。
  setAllAnnotations(uniq);
  // 2. DOM：按数组顺序重挂（appendChild 会移动已有节点），多余条目移除
  const items = Array.from(panel.querySelectorAll('.beaver-word-item'));
  const byWord = new Map();
  for (const el of items) {
    const k = el.dataset.word || '';
    if (byWord.has(k)) { el.remove(); continue; }
    byWord.set(k, el);
  }
  for (const a of uniq) {
    const key = wordDedupKey(a.word);
    const el = byWord.get(key);
    if (!el) continue;
    el.dataset.seq = String(annSeq(a));
    panel.appendChild(el);
    byWord.delete(key);
  }
  for (const el of byWord.values()) el.remove();
  if (dupRemoved > 0) {
    console.warn(`[VocabRadar][video-sidebar] 词表重排清除重复词 ${dupRemoved} 条`);
  }
}

/**
 * 把条目按 seq 插入面板（保持面板与字幕同序）。
 * @param {HTMLElement} panel 词表面板
 * @param {HTMLElement} div 待插入条目
 * @param {number} seq 本条目的词序键
 */
function insertItemBySeq(panel, div, seq) {
  const items = panel.querySelectorAll('.beaver-word-item');
  let ref = null;   // 插入位置的后继节点
  for (let i = 0; i < items.length; i++) {
    // dataset.seq 缺失/非法时按 SEQ_TAIL（表尾）解读，与 annSeq 一致，
    //   此前 `|| 0` 会让无键条目被当成最小键而霸占表首。
    const raw = Number(items[i].dataset.seq);
    const cur = isFinite(raw) ? raw : SEQ_TAIL;
    if (cur > seq) { ref = items[i]; break; }
  }
  panel.insertBefore(div, ref);
}

// === 重新计算并渲染（词频变化时） ===
export async function rerender() {
  await renderSubtitlePanel();
  renderWordPanel();
}

// === 仅重渲染面板（注释按钮切换时）===
// 需同时清 _collectedSubs，否则注释 off→on 时 sub 已标记 collected，
//   collectAnnotations 跳过 push，生词无法重新进入生词表/内联。
// 用户反馈「点击 detail 并没有切换」。
//   根因：此前清缓存后调 highlightCurrent，但 highlightCurrent 不重绘注释。
//   annotation 切换清缓存+清 _seenWords+遍历 slot 重新调 collectAnnotationsForSlot 重新获取；
//   detail 切换不清缓存，直接调 rerenderSlotsFromCache 从缓存重绘（见 detail 按钮绑定）。
export function rerenderPanelOnly() {
  // 清除注释缓存 + 已收集标记 + 去重集合，让 collectAnnotationsForSlot 重新获取（应用 _noAnnotation 新值）
  _annotationsCache.clear();
  _collectedSubs = new WeakSet();
  _seenWords = new Set();
  // 遍历所有 slot 重新触发注释获取+回填
  // 改走懒注释（全量 fire 会重演 5540 行堵队列，开关注换即卡死）
  armLazyAnnotation();
  // 重新高亮当前行（五版：跳转规则——当前行可见则不滚，避免开关切换引发无谓滚动）
  const v = getActiveVideo();
  const curT = (v && isFinite(v.currentTime)) ? v.currentTime : 0;
  _activeSubIdx = -1;
  highlightCurrent(curT, 'center');
}

// 遍历所有 _windowSlots，从 _annotationsCache 取已 resolve 的 anns 重新调 fillSlotAnnotations。
// 用于 _detailMode 切换后立即重绘（注释数据不变，仅渲染方式变）。
// 未 resolve 的 pending 注释跳过（保持原样，onAsyncTranslate 完成后会单独重绘）。
export function rerenderSlotsFromCache() {
  if (!_windowSlots) return;
  _windowSlots.forEach((slot, idx) => {
    const sub = getSubtitlesRef()[idx];
    if (!sub) return;
    const p = _annotationsCache.get(sub);
    if (!p) return;
    Promise.resolve(p).then((anns) => {
      if (!Array.isArray(anns)) return;
      if (slot.dataset.idx === String(idx)) {
        fillSlotAnnotations(slot, sub, anns);
      }
    }).catch(() => { /* 失败已在 ensureAnnotations 出声并清缓存，此处只吞掉二次拒绝 */ });
  });
}

// === 面板滚动（十版，2026-10-05）===
// 用户裁定（十版）："点新的，当前段说完之后，高亮往上一段，内容也要同步，
//   直到居中。最终状态都是居中。"并经请示裁决点旧行为："内容不动，高亮逐行
//   下沉到中央后居中"；被点行"不一定贴底，若不是点到最底的话"——已可见即
//   保持原位。九版 nearest 被否（高亮永远到不了中央）。
// 四种模式（highlightCurrent 第二参）：
//   'catchup'：点击且 sync 开——先 nearest 保证被点行可见（可见则不动），置
//     追赶标记；随后每次跨行（timeupdate 的 'follow'）高亮朝面板中央移动
//     "一段"（相邻行实测位置差）：下方（点新）内容瞬时上滚两段、高亮净上浮
//     一段；上方（点旧）内容不动、高亮自然下沉一段；与换段同帧，无动画。
//     落点越过/到达中央 → 该行直接居中，追赶结束。
//   'nearest'：点击且 sync 关——仅保证可见，不追赶。
//   'follow'：timeupdate——追赶中走上浮/下沉步进；否则瞬时居中（今天修改前行为）。
//   'center'：seeked、开幕、重绘、ASR——瞬时居中；进入滚动分支即清追赶标记。
// 点击引发的 seeked 与 click 同行（highlightCurrent 早退 `idx===_activeSubIdx`），
//   不进滚动分支，故不会误清追赶；用户主动拖进度条跨行才会居中清追赶。
let _catchup = false;

// nearest：行不可见时最小滚动贴边（下方贴底/上方贴顶），完整可见则不动
function scrollNearest(panel, slotRect, panelRect) {
  if (slotRect.bottom > panelRect.bottom) {
    panel.scrollTop += slotRect.bottom - panelRect.bottom;
  } else if (slotRect.top < panelRect.top) {
    panel.scrollTop -= panelRect.top - slotRect.top;
  }
}
// center：瞬时滚动使行居中
function scrollCenter(panel, slotRect, panelRect) {
  panel.scrollTop = panel.scrollTop + (slotRect.top - panelRect.top)
    - panelRect.height / 2 + slotRect.height / 2;
}

// === 高亮当前字幕（全量渲染模式）===
// 全量渲染模式下，所有字幕已渲染到 DOM，highlightCurrent 仅负责高亮当前行并滚动到可视区。
// 用户要求"字幕应当可以滚动查看全部"。
//   此前滑动窗口固定槽位，改为全量渲染后，highlightCurrent 只处理高亮和滚动，
//   不再更新槽位内容。
export function highlightCurrent(time, mode = 'follow', hintIdx = -1) {
  if (typeof time !== 'number' || !isFinite(time)) return;
  if (!_windowSlots || _windowSlots.length === 0) return;

  // hintIdx：点击路径由 onPanelClick 传入被点槽位的精确下标（权威，点哪是哪），
  //   不做时间反猜——闭区间反查在字幕首尾相接（被点行起点==前一行终点）或
  //   ASR 段区间重叠时会命中前一行，表现为"选不中、高亮落邻居"。
  let idx = (Number.isInteger(hintIdx) && hintIdx >= 0) ? hintIdx : -1;
  if (idx === -1) {
    // 半开区间 [start,end)：边界时刻归下一行（首尾相接不再落前行）；
    //   tailIdx 兜底：time 恰落在某行末端点（其后是非连续空隙）时保留该行。
    //   第575次：改倒扫——数据源可能有行间重叠（backend 滚动 VTT 等），正扫
    //   第一命中是最旧行、重叠期高亮滞后；倒扫取 start 最大（最新）命中行，
    //   无重叠数据时行为与原正扫完全一致（tailIdx 语义同原"最后一个 start<=time 的行"）。
    let tailIdx = -1;
    const subs = getSubtitlesRef();
    for (let i = subs.length - 1; i >= 0; i--) {
      const s = subs[i];
      if (!s || typeof s.start !== 'number' || typeof s.end !== 'number') continue;
      if (time >= s.start && time < s.end) { idx = i; break; }
      if (time >= s.start && tailIdx === -1) tailIdx = i;
    }
    if (idx === -1 && tailIdx >= 0 && time <= subs[tailIdx].end) {
      idx = tailIdx;
    }
  }

  if (idx === -1) {
    if (_activeSubIdx !== -1) {
      _windowSlots.forEach((s) => s.classList.remove('active'));
      _activeSubIdx = -1;
    }
    return;
  }

  if (idx === _activeSubIdx) return;

  _windowSlots.forEach((s) => s.classList.remove('active'));
  if (idx >= 0 && idx < _windowSlots.length) {
    _windowSlots[idx].classList.add('active');
    // 曾用 scrollIntoView：它会连带滚动所有可滚动父级（包括整个网页），用户
    //   输入时网页被意外滚动。改为直接操作面板 scrollTop，只滚面板本身。
    // 十版四种模式见文件顶部滚动说明（catchup/nearest/follow/center）
    const panel = getRoot().querySelector('#beaver-subtitle-panel');
    if (panel) {
      const slot = _windowSlots[idx];
      const slotRect = slot.getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      if (mode === 'catchup') {
        // 点击（sync 开）：保证被点行可见（已可见则不动），置追赶标记
        scrollNearest(panel, slotRect, panelRect);
        _catchup = true;
      } else if (mode === 'nearest') {
        // 点击（sync 关）：仅保证可见
        scrollNearest(panel, slotRect, panelRect);
      } else if (mode === 'follow' && _catchup) {
        // 追赶步进：高亮朝中央移动"一段"（相邻行实测位置差），瞬时、与换段同帧
        const prevSlot = _windowSlots[_activeSubIdx];
        const step = prevSlot
          ? Math.abs(slotRect.top - prevSlot.getBoundingClientRect().top)
          : 0;
        if (step < 1) {
          scrollCenter(panel, slotRect, panelRect);
          _catchup = false;
        } else {
          const centerY = panelRect.top + panelRect.height / 2;
          const below = slotRect.top + slotRect.height / 2 >= centerY;
          // 新行在中央下方（点新）→ 内容上滚 2*step，高亮净上浮一段；
          //   在上方（点旧）→ 内容不动，高亮自然下沉一段（上滚 0）。
          //   越过中央：步进落位会跨过中线，则直接居中并结束追赶。
          if (below) {
            const newTop = slotRect.top - 2 * step;
            const crossed = newTop + slotRect.height / 2 <= centerY;
            if (crossed) { scrollCenter(panel, slotRect, panelRect); _catchup = false; }
            else { panel.scrollTop += slotRect.top - newTop; }
          } else {
            const crossed = slotRect.top + slotRect.height / 2 >= centerY;
            if (crossed) { scrollCenter(panel, slotRect, panelRect); _catchup = false; }
            // 上方步进=不动（内容锁死）
          }
        }
      } else {
        // 默认瞬时居中（seeked/开幕/重绘/ASR/无追赶的自然播放）
        scrollCenter(panel, slotRect, panelRect);
        // 进入此分支即清追赶（仅跨行 seeked 能到达：点击引发的同行 seeked 已早退）
        _catchup = false;
      }
    }
  }

  _activeSubIdx = idx;
  const sub = getSubtitlesRef()[idx];
  const range = sub && isFinite(sub.start) && isFinite(sub.end)
    ? `[${formatTime(sub.start)}-${formatTime(sub.end)}]`
    : '';
  log('当前字幕 idx=', idx, range);
}

// === 更新槽位内容（同步部分：时间+正文；异步部分：注释按需获取）===
function updateSlotContent(slot, subIdx) {
  const sub = getSubtitlesRef()[subIdx];
  if (!sub) { slot.style.display = 'none'; slot.dataset.idx = '-1'; return; }
  slot.style.display = '';
  slot.dataset.idx = String(subIdx);

  const start = (typeof sub.start === 'number' && isFinite(sub.start)) ? sub.start : 0;
  slot.querySelector('.beaver-sub-time').textContent = formatTime(start) + '\u00a0\u00a0';

  // 注释统一走 collectAnnotationsForSlot（内部用 Promise 缓存复用，避免重复查词）。
  // 先同步显示纯文本（无高亮），注释 Promise resolve 后回填高亮+注释行。
  // 此前区分缓存命中/未命中两条路径，缓存存 Array 时存在竞态覆盖。
  //   改 Promise 缓存后统一一条路径，collectAnnotationsForSlot 内部 await ensureAnnotations
  //   命中已 resolve 的 Promise 仅一次微任务延迟（paint 前完成，无闪烁）。
  slot.querySelector('.beaver-sub-content').textContent = sub.text || '';
  slot.querySelector('.beaver-ann-container').innerHTML = '';
  collectAnnotationsForSlot(slot, subIdx);
}

// === 填充槽位的正文高亮 + 注释行 ===
function fillSlotAnnotations(slot, sub, anns) {
  // 双语字幕（第514次）：异步注释 resolve 到达（onAsyncTranslate/
  // rerenderSlotsFromCache 等路径）一律忽略，槽位保持纯文本+译文渲染
  if (_bilingual) { fillBilingualSlot(slot, sub); return; }
  const contentSpan = slot.querySelector('.beaver-sub-content');
  const annContainer = slot.querySelector('.beaver-ann-container');
  // 用户"无论有没有释义，提示都应当有"：正文高亮不过滤无译文词
  //   （高亮 span 自带 dataset，hover 弹卡兜底查询）。注释行仍仅渲染有译文/pending
  //   的词，维持「没翻译的不要显示」要求（见下方注释行循环头部守卫）。
  //   validAnns 保留"有译文"口径供漏斗上报（诊断连续性），不再参与正文过滤。
  const annList = anns || [];
  const validAnns = annList.filter(a => pickCleanShortTrans(a.translations));
  // 字幕行与词表共用同一份阈值/表外词过滤，杜绝字幕注释高频词
  const shownAnns = filterByCurrentRank(annList);
  // 渲染层漏斗上报——raw(计算层产出)→valid(有译文)→shown(过阈值)
  //   定位丢在哪段；shown 为高亮口径（含无译文词），valid 仍为有译文数。
  try {
    reportRender({
      text: String(sub.text || '').slice(0, 30),
      noAnn: _noAnnotation === true,
      raw: annList.length,
      valid: validAnns.length,
      shown: shownAnns.length
    });
  } catch (_) {}
  // 用户要求「字幕的单词注释跟在字幕正文里面的生词后，不另起一行，这是简略模式。
  //   详细模式是之前老版本」。
  //   简略模式：highlightWords 第三参 true，注释作为 inline span 跟在生词后；annContainer 清空。
  //   详细模式：highlightWords 第三参 false，annContainer 渲染独立注释行（老版本格式 生词(注释)）。
  if (_detailMode) {
    // 详细模式：正文仅高亮（不带注释），注释独立成行
    contentSpan.innerHTML = highlightWords(sub.text || '', _noAnnotation ? [] : shownAnns, false);
    annContainer.innerHTML = '';
    if (_noAnnotation) return;
  } else {
    // 简略模式：注释跟在生词后，annContainer 清空不渲染独立行
    contentSpan.innerHTML = highlightWords(sub.text || '', _noAnnotation ? [] : shownAnns, true);
    annContainer.innerHTML = '';
    return;
  }
  // 详细模式注释行：展示完整注释信息
  //   - 词头 + 阶数 + 标签（如 [初中][高中]）
  //   - 全部释义（保留词典完整条目，不再截取随机短义项）
  //   简略模式：注释跟在生词后（inline），仅随机短义项，不另起一行。
  //   详细模式：独立成行，显示 Rank、标签、完整释义。
  for (const a of shownAnns) {
    // 无译文且非 pending 的词不渲染注释行（维持
    //   「没翻译的不要显示」；正文已高亮可 hover 弹卡）。pending 显示"翻译中..."。
    if (!pickCleanShortTrans(a.translations) && !a.pending) continue;
    const line = document.createElement('div');
    line.className = 'beaver-ann-line' + (a.pending ? ' pending' : '');
    line.dataset.word = a.word || '';
    let html = '';
    if (_detailMode) {
      // 详细模式：显示完整注释信息
      // 1. 词头（深绿背景白字）
      html += `<span class="beaver-ann-word">${escapeHtml(a.word || '')}</span>`;
      // 用户要求"音标前加一个喇叭按钮"。点击朗读单词（Web Speech API）。
      html += `<button class="beaver-ann-speak" data-word="${escapeHtml(a.word || '')}" title="🔊">🔊</button>`;
      // 2. 注音（异步填充，phonemize 懒加载 5MB bundle）
      //    用户要求"用在单词详细注释的时候"，仅详细模式显示
      html += `<span class="beaver-ann-phonetic" data-word="${escapeHtml(a.word || '')}"></span>`;
      // 3. 阶数（如有；不显示原始 rank 数字，只显示阶数）
      if (a.rank != null && isFinite(a.rank)) {
        html += `<span class="beaver-ann-rank">${rankToStage(a.rank)}</span>`;
      }
      // 4. 标签（如有）
      if (a.tags && a.tags.length > 0) {
        for (const tag of a.tags) {
          html += `<span class="beaver-ann-tags">${escapeHtml(tag)}</span>`;
        }
      }
      // 5. 全部释义（保留词典完整条目）
      // 过滤括号不配对的截断残片（历史缓存中已存的 "短裤( shor" 类条目）
      const allTrans = (a.translations || []).filter((s) => Boolean(s) && isBalancedParens(s));
      if (allTrans.length > 0) {
        html += `<span class="beaver-ann-detail-trans">${escapeHtml(allTrans.join(' | '))}</span>`;
      } else if (a.pending) {
        html += `<span class="beaver-ann-detail-trans pending">${escapeHtml(t('ws.translating'))}</span>`;
      }
    } else {
      // 简略模式：随机短义项，生词(注释) 格式
      const shortTrans = pickCleanShortTrans(a.translations);
      const transText = shortTrans ? escapeHtml(shortTrans) : '';
      if (transText) {
        html = `<span class="beaver-ann-word">${escapeHtml(a.word || '')}</span><span class="beaver-ann-paren">(</span><span class="beaver-ann-trans">${transText}</span><span class="beaver-ann-paren">)</span>`;
      } else {
        html = `<span class="beaver-ann-word">${escapeHtml(a.word || '')}</span>`;
      }
    }
    line.innerHTML = `<div class="beaver-ann-content">${html}</div>`;
    annContainer.appendChild(line);
    // 注音异步填充（仅详细模式）
    // 用户要求"使用 phonemize 给单词注音，用在单词详细注释的时候"。
    //   phonetics.getPhonetic 懒加载 phonemize-bundle.mjs（5.1MB），首次调用 1-2 秒，
    //   后续命中 _cache Map 直接返回。await 期间 line 可能被 fillSlotAnnotations 重绘移除，
    //   故 await 后校验 line.isConnected，避免向已脱离 DOM 的 span 写入（无效且浪费）。
    if (_detailMode && a.word) {
      fillPhoneticAsync(line, a.word, sub && sub.text);
    } else {
      console.log('[VocabRadar][video-sidebar] 跳过音标填充: _detailMode=' + _detailMode + ' word="' + (a.word || '') + '"');
    }
  }
}

/**
 * 异步填充详细注释行的注音 span
 *   - line 可能在 await 期间被 fillSlotAnnotations 重绘替换（换集/重扫），需 isConnected 校验
 *   - getPhonetic 内部已缓存（_cache Map），同一单词重复调用 O(1)
 *   - 注音失败返回空串，span 保持空（CSS :empty 不占位）
 * 用户反馈"没看到音标"。
 *   - 新增 console.log 诊断日志，打印 word 和结果，便于排查
 *   - 新增 span.isConnected 校验（span 可能随 line 一起被重绘移除）
 *   - 新增加载中占位符 "…"，让用户知道注音正在加载（bundle 5.1MB 首次 1-2 秒）
 * @param {HTMLElement} line 详细注释行 .beaver-ann-line
 * @param {string} word 单词
 */
async function fillPhoneticAsync(line, word, context) {
  const span = line.querySelector('.beaver-ann-phonetic');
  if (!span) return;
  // 加载中占位符（让用户知道注音正在加载）
  span.textContent = '…';
  try {
    // 日文连带上下文查注音——字幕整句透传，ja 包内句 parse 取 token 读法；
    //   非 ja 语言忽略 context 参数，行为不变。
    const phon = await getPhonetic(word, undefined, context);
    // await 期间 line 可能已被重绘移除（fillSlotAnnotations 重建 annContainer.innerHTML）
    if (!line.isConnected) {
      console.log('[VocabRadar][phonetics] line 已断开, 丢弃结果: "' + word + '"');
      return;
    }
    // 重新查询 span（line 可能被重绘，span 可能已是新元素）
    const curSpan = line.querySelector('.beaver-ann-phonetic');
    if (!curSpan) return;
    if (phon) {
      curSpan.textContent = phon;
      console.log('[VocabRadar][phonetics] 填充成功: "' + word + '" → "' + phon + '"');
    } else {
      // 注音失败，清空占位符（CSS :empty 不占位）
      curSpan.textContent = '';
      console.warn('[VocabRadar][phonetics] 注音为空: "' + word + '"（bundle 可能未加载或 phonetizeWord 失败）');
    }
  } catch (e) {
    console.warn('[VocabRadar][phonetics] 注音失败:', word, e);
    // 清空占位符
    if (line.isConnected) {
      const curSpan = line.querySelector('.beaver-ann-phonetic');
      if (curSpan) curSpan.textContent = '';
    }
  }
}

// === 注释获取统一入口（Promise 缓存，杜绝 appendASRSubtitle 与渲染槽位竞态）===
// 用户反馈"字幕列表一两个生词，生词表十几个生词，匹配么？"。
//   根因：appendASRSubtitle 先 splice sub 进 getSubtitlesRef()，再 await getAnnotations（让出事件循环）。
//   await 期间 timeupdate → updateSlotContent 见缓存未命中 → fetchAnnotationsForSlot 又调
//   getAnnotations。两者共享 _seenWords：先完成的拿真实生词并入 _allAnnotations；后完成的
//   拿 []（词已 seen）并覆盖 _annotationsCache → 字幕内联注释消失，生词表却累计正确。
//   _annotationsCache 改存 Promise；ensureAnnotations 缓存复用，collectAnnotations
//   保证 _allAnnotations.push/appendWordPanelItems 只执行一次（_collectedSubs 守卫），
//   并在换集（sub 被移出 getSubtitlesRef()）后跳过陈旧 push。

// 返回 sub 的注释 Promise（缓存命中复用，未命中创建）。无副作用（不 push 生词表）。
// prio：翻译优先级档（可视区/近旁 PRIO_VIDEO，后台延伸 PRIO_LOW），仅在缓存未命中
//   首次创建时生效——已入队请求不可改档。
function ensureAnnotations(sub, prio = PRIO_VIDEO) {
  let p = _annotationsCache.get(sub);
  if (p) return p;
  const text = (typeof sub.text === 'string') ? sub.text : '';
  p = (_noAnnotation || !text)
    ? Promise.resolve([])
    // 第571次（方案甲·用户裁定）：laterAnnotations 开启——seen 重复词产 isFirst=false
    //   轻注释（annotator.js laterNote，只读 IDB 不发翻译），后续整句不再 0 注释；
    //   渲染端 highlightWords 按"注释重复生词"开关决定 later 是否包 span（L513/L531）。
    : getAnnotations(text, getRankThreshold(), _seenWords, onAsyncTranslate, prio, { laterAnnotations: true })
      // 失败不得进缓存：旧版把 reject 的 Promise 原样存下，同一 sub 之后永远复用这次
      //   失败（懒注释又已把它标成 annArmed=1），该行从此没有任何注释且无人知晓——
      //   "字幕文字在、生词不注释"最像的一条静默通路。删掉缓存 + 出声，下一次
      //   （滚动/延伸/重绘）会真正重算。
      .catch((e) => {
        _annotationsCache.delete(sub);
        console.warn('[VocabRadar][video-sidebar] 整句注释失败（已丢弃缓存待重试）:',
          (e && e.message) || e);
        throw e;
      });
  _annotationsCache.set(sub, p);
  return p;
}

// 获取注释并收集进生词表（_allAnnotations.push + appendWordPanelItems 仅首次执行）。
// 守卫：_collectedSubs 防重复 push；getSubtitlesRef().indexOf(sub)===-1 防换集后陈旧 push。
// 用户要求"默认不注释表外词，取消了注释表外词，生词表依然有表外词"。
//   根因：getAnnotations 返回所有注释（含表外词），collectAnnotations 未过滤直接 push。
//   当 getAnnotateOov()=false 时，过滤掉 rank=null 的表外词，只收集词典内单词。
async function collectAnnotations(sub, prio = PRIO_VIDEO) {
  // 双语字幕（第514次）：注释管线整体旁路——渲染与生词表数据侧收集一并停
  //   （appendASRSubtitle 结尾的直调也经此处拦截）；关闭双语后
  //   rerenderPanelOnly 清缓存重算恢复。
  if (_bilingual) return [];
  const anns = await ensureAnnotations(sub, prio);
  const subIdx = getSubtitlesRef().indexOf(sub);
  if (subIdx === -1) return anns;  // sub 已被换集移除，不收集
  if (!_collectedSubs.has(sub)) {
    _collectedSubs.add(sub);
    // 过滤口径抽到 filterByCurrentRank，与字幕行注释完全一致
    //   （原本表外词过滤与高频词过滤分散两处，字幕行漏了高频词过滤）
    const filtered = filterByCurrentRank(anns);
    // 用户："评论提示里 ego 重复两遍"：_allAnnotations 数组层去重。
    //   此前直接 push，重复来源有二：① rerenderPanelOnly 清了 _seenWords 却没清
    //   _allAnnotations，注释按钮 off→on 会把同一批词再 push 一遍；② 同批内同词的
    //   不同词面（Ego/ego）。评论/复制/导出/对话全直读 _allAnnotations，故此处必须去重。
    const batchSeen = new Set();
    const fresh = filtered.filter((a) => {
      const key = wordDedupKey(a.word);
      if (!key || batchSeen.has(key)) return false;
      // 键集判重+当场登记，消除 check-then-act 竞态
      if (!addWordKey(key)) return false;
      batchSeen.add(key);
      return true;
    });
    // 在收集处打词序键 —— 高位取字幕 start（面板即按 start 升序排），
    //   低位取该词在本句注释数组中的下标（= 原文出现顺序，annotator 全链无重排）。
    // 句内词序按 wordDedupKey 定位，不依赖对象同一性
    //   （anns.indexOf(a) 在 a 来自 filtered 的浅层拷贝或跨批对象时返回 -1 → 词序退化为 0）。
    const baseKeys = anns.map((x) => wordDedupKey(x && x.word));
    for (const a of fresh) {
      const w = baseKeys.indexOf(wordDedupKey(a.word));
      a.seq = makeSeq(sub, w >= 0 ? w : baseKeys.length);
    }
    insertAnnotationsOrdered(fresh);
    appendWordPanelItems(fresh);
  }
  return anns;
}

// 槽位注释获取+回填（替换原 fetchAnnotationsForSlot，统一走 collectAnnotations）
// === 双语字幕槽位（第514次）===
// 正文纯文本（无高亮无注释，同 Annotation 关闭口径），整句副行填在
// annContainer（.beaver-sub-trans，与注释行同 grid 对齐）；副行经
// lib/bilingual-track 异步取（站上第二轨优先、实时翻译兜底），
// 失败/超时静默无译文行。
function fillBilingualSlot(slot, sub) {
  const contentSpan = slot.querySelector('.beaver-sub-content');
  if (contentSpan) contentSpan.textContent = sub.text || '';
  const container = slot.querySelector('.beaver-ann-container');
  if (container) container.innerHTML = '';
  fetchBilingualLine(sub, getSubtitlesRef()).then((trans) => {
    if (!_bilingual || !trans) return;
    // 槽位已换字幕/已脱离面板 → 丢弃（同 collectAnnotationsForSlot 回填守卫口径：
    // ASR 前段插行使 idx 位移，按对象身份判定）
    const cur = _windowSlots.indexOf(slot);
    if (cur < 0 || !_subEntries[cur] || _subEntries[cur].sub !== sub) return;
    if (container) {
      container.innerHTML = '<div class="beaver-sub-trans"><div class="beaver-sub-trans-content"></div></div>';
      const line = container.querySelector('.beaver-sub-trans-content');
      if (line) line.textContent = trans;
    }
  }).catch(() => { /* 译文失败静默：原文完整展示 */ });
}

async function collectAnnotationsForSlot(slot, subIdx, prio = PRIO_VIDEO) {
  const sub = getSubtitlesRef()[subIdx];
  if (!sub) return;
  // 双语字幕（第514次）：注释管线旁路——纯文本正文 + 整句译文
  if (_bilingual) { fillBilingualSlot(slot, sub); return; }
  let anns;
  try {
    anns = await collectAnnotations(sub, prio);
  } catch (e) {
    // 失败不能留下"已布防"的假象：lazyFireSlot 已置 annArmed=1 并 unobserve，
    //   不还原则该槽永不再试，表现为"这行只有文字、永远没有生词"。
    //   还原布防标志 + 重新交给可视区 observer（下次滑入/滚动会再试），
    //   并出声（旧版 fire-and-forget 拒绝是静默的，排查时看不到任何线索）。
    if (slot) {
      try { slot.dataset.annArmed = ''; } catch (_) { /* ignore */ }
      try { if (_lazyObserver) _lazyObserver.observe(slot); } catch (_) { /* ignore */ }
    }
    console.warn('[VocabRadar][video-sidebar] 槽位注释失败（已解除布防，滑入时重试）:',
      (e && e.message) || e, 'idx=', subIdx);
    return;
  }
  // 首批诊断：打印首条字幕文本+阈值+命中生词数
  if (subIdx === 0) {
    const text = (typeof sub.text === 'string') ? sub.text : '';
    log('首批字幕诊断 text=', JSON.stringify(text.slice(0, 60)),
        'threshold=', getRankThreshold(), '命中生词=', anns.length);
  }
  // 只在槽位仍显示同一条字幕时回填——按对象身份判定，不用 dataset.idx：
  //   ASR 在 await 期间/之后的前段插行使槽位 idx 整体位移，idx 字符串比较会误丢回填。
  //   槽位与 sub 一一对应（全量渲染重建槽位，旧槽位脱离 DOM 即跳过）。
  const cur = _windowSlots.indexOf(slot);
  if (cur >= 0 && _subEntries[cur] && _subEntries[cur].sub === sub) {
    fillSlotAnnotations(slot, sub, anns);
  }
}

// === 底部按钮处理 ===

// 词单模式：点击后只剩单词，移走所有注释
// 用户要求"导出按钮改称词单，不再飘窗，点击后只剩单词，移走所有注释"
// 此前用弹窗+textarea，用户嫌飘窗。
//   改为视图切换：点击切换到词表面板，CSS 隐藏音标/释义/标签/词阶，只剩单词。
//   再点击恢复正常视图。按钮 active 态指示当前是否词单模式。
// 用户反馈"词汇按钮扩展到了整行"。
//   根因：隐藏字幕/练习标签后，词汇标签 flex:1 扩展整行。
//   不隐藏标签页，只切换到词汇面板+CSS隐藏注释列。切其他标签时自动退出词单模式。
let _wordOnlyMode = false;
export function onWordListToggle() {
  if (_allAnnotations.length === 0) {
    toast(t('toast.noContent'));
    return;
  }
  _wordOnlyMode = !_wordOnlyMode;
  const btn = getRoot().querySelector('#beaver-export');
  if (_wordOnlyMode) {
    btn.classList.add('active');
    // 切换到词汇标签页（但不隐藏其他标签）
    getRoot().querySelectorAll('.beaver-tab').forEach((tab) => tab.classList.remove('active'));
    const wordTab = getRoot().querySelector('.beaver-tab[data-tab="words"]');
    if (wordTab) wordTab.classList.add('active');
    // 显示词汇面板，隐藏其他面板
    getRoot().querySelectorAll('.beaver-panel-section').forEach((p) => p.style.display = 'none');
    const wordPanel = getRoot().querySelector('#beaver-word-panel');
    if (wordPanel) {
      wordPanel.style.display = '';
      wordPanel.classList.add('beaver-word-only');
    }
  } else {
    btn.classList.remove('active');
    const wordPanel = getRoot().querySelector('#beaver-word-panel');
    if (wordPanel) wordPanel.classList.remove('beaver-word-only');
  }
}

// 复制：复制当前标签页整个面板的文本（字幕+注释 或 生词表）到剪切板
// 滑动窗口模式：字幕 tab 遍历所有 getSubtitlesRef()（非仅窗口内），注释从 _annotationsCache 读
// 用户反馈"视频提示生词表明明一堆，复制或者评论按钮说没有单词"。
//   此前用 hasTranslation 过滤无译文的词，导致词表有词但复制报"无内容"。
//   不过滤，无译文词也纳入复制（20261030 起空段整段丢弃不占位）；仅当字幕未加载或生词表为空时才提示。
export async function onCopy() {
  const body = await buildPanelBody();
  // body === null 表示当前标签页（练习）不支持导出/复制，提示已在 buildPanelBody 内发出
  if (body === null) return;
  // 空内容保护：禁止只复制前缀（字幕未加载/生词表为空时 body 为空）
  if (!body.trim()) {
    toast(t('toast.noContent'));
    log('复制取消: body 为空, subtitles=', getSubtitlesRef().length, 'anns=', _allAnnotations.length);
    return;
  }
  const text = getCfg().prefixCopy + body;
  log('复制文本长度:', text.length);
  const ok = await copyToClipboard(text);
  if (ok) {
    toast(t('toast.copied'));
    flashButton(getRoot().querySelector('#beaver-copy'));
  } else {
    toast(t('toast.copyFail'));
    log('复制失败，文本预览:', text.slice(0, 100));
  }
}

/**
 * 单独拼装「字幕全文 + 各条注释」
 * 抽出的理由：复制/导出要的是"当前标签页所见内容"，而对话要讨论的恒是字幕文本；
 *   此前三方共用 buildPanelBody，切到生词表标签后点对话就把整张词汇表预填进输入框
 *   （用户："历史对话预填对话咋成了词汇表？"）。抽出此函数供对话单独调用，
 *   复制/导出的行为完全不变。
 * 用户："字幕窗口复制，用的侧邻注释复制出来却是详细注释了"：
 *   注释行格式跟随页内详略模式——侧邻（简略）模式复制 `word(短释义)`，与页内
 *   inline 注释同形；详细模式维持四段 `word | 释义 | 标签 | 词阶`。过滤口径同时
 *   跟随页内显示（有译文 pickCleanShortTrans + filterByCurrentRank 过阈值），
 *   所见即所得：页内没显示的词，复制里也不再出现。
 * 用户："聊天窗口选取正文错误，带了注释"：includeAnns=false
 *   只出字幕正文（对话讨论的是原文，注释不属于正文），chat 调用点改传 false；
 *   learn 草稿/复制/导出默认 true 行为不变。
 * 用户："显示的是啥就是啥，注释按钮、详细按钮都应当作用"：
 *   复制内容完整跟随页内显示状态——注释按钮 off（_noAnnotation）时只出字幕
 *   正文不带任何注释行；注释按钮 on 时格式随 _detailMode（简略=侧邻短释义 /
 *   详细=四段完整格式）。显示口径唯一关口，杜绝"页内没注释、复制却带注释"。
 * @param {boolean} [includeAnns=true] 是否携带注释行（仍受页内注释按钮开关约束）
 * @returns {Promise<string>} 字幕正文文本
 */
// 导出——视频侧栏 learn 草稿（文本=字幕正文）与 chat 共用同一正文源
export async function buildSubtitleBody(includeAnns = true) {
  let body = '';
  // 整个字幕面板：每条字幕 + 其下所有注释（格式随详略模式，见函数头）
  // 混源适配（用户裁定"字幕来源多样，有的带说话人，有的不带"）：同一列表可能
  //   站点官方轨（无 speaker）+ ASR moss 补段（带 speaker）+ 旧缓存回放段（无）
  //   混存。只要列表里出现任一带 speaker 的段，无 speaker 的段就显式标
  //   `Speaker ?`——不标会让 LLM 把无标签行误并给某个已标说话人或当旁白，
  //   显式未知才是如实口径；全部无 speaker（纯站点轨/纯旧缓存）则一行标签不加。
  const subsRef = getSubtitlesRef();
  const hasSpeaker = subsRef.some((s) => s && typeof s.speaker === 'number' && s.speaker >= 0);
  for (let i = 0; i < subsRef.length; i++) {
    const sub = subsRef[i];
    if (!sub) continue;
    // 说话人前缀（方案 D）：段带 speaker（moss diarization）时拼 1-based 标签，
    //   聊天上下文据此区分多人；混源时无 speaker 段标 Speaker ?（未知）
    let spk = '';
    if (typeof sub.speaker === 'number' && sub.speaker >= 0) {
      spk = `Speaker ${sub.speaker + 1}: `;
    } else if (hasSpeaker) {
      spk = 'Speaker ?: ';
    }
    body += `${formatTime(sub.start)} ${spk}${sub.text || ''}\n`;
    // includeAnns 且页内注释按钮开（!_noAnnotation）才带注释
    //   （用户："显示的是啥就是啥"）——注释按钮 off 时复制只有正文，与页内一致
    if (!includeAnns || _noAnnotation) continue;
    const annsP = _annotationsCache.get(sub);
    const anns = annsP ? await annsP : [];
    // 口径对齐 fillSlotAnnotations——有译文 + 过阈值，仅出页内所显
    const validAnns = (anns || []).filter(a => pickCleanShortTrans(a.translations));
    for (const a of filterByCurrentRank(validAnns)) {
      body += _detailMode
        ? `  ${formatAnnotationLine(a)}\n`
        : `  ${formatAnnotationSide(a)}\n`;
    }
  }
  return body;
}

/**
 * 拼装当前标签页正文（复制 / 导出共用，避免两处格式分叉）
 * @returns {Promise<string|null>} 正文文本；null 表示当前标签页不支持（已 toast）
 */
async function buildPanelBody() {
  let body = '';
  if (getActiveTab() === 'subtitle') {
    body = await buildSubtitleBody();
  } else if (getActiveTab() === 'words') {
    // 整个生词表（含无译文词）。20261022 用户裁定：复制格式同样跟随详略开关——
    //   简略=word(短释义)（20261030 起无译文直接 word 不带括号），与字幕页复制同口径，杜绝
    //   "没选详细注释，复制却是详细注释"；详细维持四段完整格式。
    for (const a of _allAnnotations) {
      body += _detailMode
        ? `${formatAnnotationLine(a)}\n`
        : `${formatAnnotationSide(a)}\n`;
    }
  } else {
    toast(t('toast.learnNoCopy'));
    return null;
  }
  return body;
}

/**
 * 导出当前标签页正文为 .txt 文件（copy 右侧按钮）
 * manifest 未申请 downloads 权限，走 Blob + URL.createObjectURL + a[download]。
 */
export async function onExportFile() {
  const body = await buildPanelBody();
  if (body === null) return;
  if (!body.trim()) {
    toast(t('toast.noContent'));
    return;
  }
  const text = getCfg().prefixCopy + body;
  try {
    // 文件名用页面标题（剔除文件系统非法字符）+ 时间戳，避免同名覆盖
    const base = String(document.title || 'VocabRadar').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60).trim() || 'VocabRadar';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = base + '_' + stamp + '.txt';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    // 延迟回收：立刻 revoke 会让部分浏览器的下载中断
    setTimeout(() => {
      try { a.remove(); } catch (_) { /* ignore */ }
      try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ }
    }, 4000);
    toast(t('ws.exported'));
    flashButton(getRoot().querySelector('#beaver-export-file'));
  } catch (e) {
    // 不遮蔽错误：把原始异常带给用户
    toast(t('ws.exportFail') + String((e && e.message) || e));
  }
}

/**
 * 视频侧栏对话按钮（评论按钮左侧）
 * 按用户要求"没有内容也能唤起"——正文为空不 toast 拦截，
 *   照样打开空面板（此时无引用、输入框为空），由用户自由提问。
 * 用户："预填对话咋成了词汇表？"：讨论对象恒为字幕全文。
 *   此前走 buildPanelBody，会随当前标签页变化——切到生词表就预填整张词汇表、
 *   切到练习页则 toast 拦截后预填空。对话要讨论的是原文，与看哪个标签页无关，
 *   故改为直接调 buildSubtitleBody（复制/导出仍走 buildPanelBody，行为不变）。
 * 传 kind='video-sidebar' —— 用 chatVideoSubtitlePrompt（仅提醒可能多人混说，
 *   2026-11-02 起不再要求区分说话人），字幕全文由面板顶部「The context is」上下文区承载。
 * 用户："聊天窗口选取正文错误，带了注释"：buildSubtitleBody(false)
 *   只取字幕正文——对话讨论的是原文，注释不是正文，且注释已随逐词渲染在页面上。
 */
export async function onChatClickVs() {
  const body = await buildSubtitleBody(false);
  await openChatPanel(String(body || ''), 'video-sidebar');
}

// 工具：注释是否有有效译文（非空且非空白）
// 用于评论"选有释义的"过滤与侧邻注释 validAnns 口径；复制仍含全部（20261030 起空段丢弃，见 formatAnnotationLine）
function hasTranslation(a) {
  return Array.isArray(a.translations) && a.translations.some((t) => t && String(t).trim());
}

// 格式化单条注释为文本行：单词 | 释义 | 标签 | 词阶
// 用户要求"单词注释除了释义，还有标签、词阶属性，评论中也带上"。
//   此前评论只有"单词 释义"，缺少标签和词阶。统一为完整四段格式。
//   释义完整不简化（annotator.js 已移除 sim_translate 截断）。
// 沿革：曾因"生词表明明一堆，复制或者评论按钮说没有单词"改为不过滤
//   （无译文词释义列显示"-"）；后用户裁定"评论选词的时候，选有释义的"——
//   评论路径重新按 hasTranslation 过滤（无译文词填进评论只是"-"噪音），
//   复制路径维持不过滤。过滤后为空时 toast.noTrans 如实提示（区别于表空）。
function formatAnnotationLine(a, forComment, phon) {
  const transArr = a.translations || [];
  const tags = (a.tags && a.tags.length > 0) ? a.tags.join(',') : '';
  const stage = rankToStage(a.rank);  // 含 null/0 → th.outside（随 UI 语言，20261014）
  // 用户"评论带上[注音]，{原形}若非原形"：评论行单词后带 [注音]
  //   （getPhoneticsBatch 批量预取，缺失回空不拼）；词面非原形（a.lemma 与 word
  //   大小写不敏感不等，同 ws/scanner.js 口径）再带 {原形}。复制路径不传参维持原格式。
  // 包裹符号用斜线 / /（20260930 曾改 / /，同日裁定改回 [ ]，20261029 用户裁定再改回 / /）。
  let head = a.word;
  if (forComment) {
    if (phon) head += ` /${phon}/`;
    const lemma = (a.lemma || '').trim();
    if (lemma && lemma.toLowerCase() !== String(a.word || '').toLowerCase()) head += ` {${lemma}}`;
  }
  // 20261030 用户裁定：空字段"-"占位纯属垃圾——空段（无释义/无标签）整段丢弃
  const segs = [head, transArr.length > 0 ? transArr.join('；') : '', tags, stage];
  return segs.map((s) => String(s || '').trim()).filter(Boolean).join(' | ');
}

// 侧邻注释文本格式——与页内简略模式 inline 注释同形：word(短释义)
// 调用方已保证 a 过滤自 validAnns（有译文）；20261030 用户裁定空字段"-"占位删除：
//   无短释义时不再 `word(-)`，直接 `word`
function formatAnnotationSide(a) {
  const shortTrans = pickCleanShortTrans(a.translations);
  return shortTrans ? `${a.word}(${shortTrans})` : String(a.word || '');
}

// 评论按钮：点击即把整个生词本填入"视频正下方主评论框"
// 两处关键修复：
//   1. 旧实现 scrollMinIntoView(bili-comments) 会把整个评论区滚进视口，bili-comments
//      很长，主评论框在其顶部之上（视频正下方），结果 deepQuery 命中评论区底部"回复框"。
//      改为：滚到"主评论框容器"（#comment , .comment-wrapper, bili-comments 顶部），
//      用 block:'center' 让主评论框居中，绝不在评论列表里找框。
//   2. 空内容保护：_allAnnotations 为空或译文全 pending 时禁止只填前缀。
//   3. fillCommentInput 限定在"视频正下方主评论区"内查找，不进入评论项列表。
// 20261029 用户裁定："评论限定十个生词，并且要按照单词字节长度权重筛选"——
//   COMMENT_MAX_WORDS=10 恒生效（此前只有字符上限，词表大时能填远超 10 词）。
// 另有字符上限（各平台/场景评论上限不同，B站前端实测约 1000 字符，见 commentMaxLen）：
//   组装全文后若超限，同样按权重选取若干行重新组装，保证可发送。
//   算法：权重 = 单词 UTF-8 字节长（越长越优先），Efraimidis–Spirakis 加权抽样→
//   贪心加入直到再加超任一限/选满 10 词→恢复原始字幕顺序（保证阅读连贯）。
//   单行就超限的极端情况下，该行被跳过。
const COMMENT_MAX_WORDS = 10;
export async function onCommentClick() {
  // 用户裁定"评论选词的时候，选有释义的"：评论只含有译文的生词（无译文词
  //   释义列只能显示"-"，填进评论是噪音）。旧裁定"不过滤"（修"词表有词但
  //   评论说没有单词"）由此收紧——当时根因是译文全 pending，如今过滤后为空
  //   走 toast.noTrans 如实提示，不回退到填"-"行。
  // 用户"评论带上[注音]，{原形}若非原形"：组装前批量预取注音——
  //   getPhoneticsBatch 并行走 getPhonetic 内存/持久化缓存（不传 lang 随
  //   getPhonetic 内部回落学习语言；失败回空串不拼）。去重词表避免重复查。
  //   formatAnnotationLine(a, true, phon) 启用 [注音]/{原形} 增强格式（包裹 [x]）。
  const validAnns = _allAnnotations.filter(hasTranslation);
  const words = [...new Set(validAnns.map((a) => a.word).filter(Boolean))];
  const phons = await getPhoneticsBatch(words).catch(() => []);
  const phonMap = new Map(words.map((w, i) => [w, phons[i] || '']));
  const lines = validAnns.map((a) => formatAnnotationLine(a, true, phonMap.get(a.word) || ''));
  // 加权概率权重 = 单词 UTF-8 字节长（越长越优先），与 lines 一一对应
  const weights = validAnns.map((a) => new TextEncoder().encode(a.word || '').length);
  if (lines.length === 0) {
    // 生词表非空但译文全未就绪（或表本身就空）——如实区分提示
    toast(t(_allAnnotations.length ? 'toast.noTrans' : 'toast.noContent'));
    log('评论填入取消: 有译文的生词为 0, anns=', _allAnnotations.length);
    return;
  }
  const prefix = getCfg().prefixComment;
  const maxLen = getCfg().commentMaxLen || 0;
  let usedLines = lines;
  let trimmed = false;
  // 上限筛选：词数上限恒生效；字符上限（≤0 视为不限）按需生效。
  //   两限合一交 pickRandomLinesForComment（权重=单词 UTF-8 字节长加权抽样）。
  const fullLen = prefix.length + lines.reduce((s, l) => s + l.length + 1, 0);
  if (lines.length > COMMENT_MAX_WORDS || (maxLen > 0 && fullLen > maxLen)) {
    usedLines = pickRandomLinesForComment(
      lines, maxLen > 0 ? maxLen : Infinity, prefix.length, weights, COMMENT_MAX_WORDS);
    trimmed = true;
    log(`评论筛选: 加权选取 ${usedLines.length}/${lines.length} 词（上限 ${COMMENT_MAX_WORDS} 词` +
      (maxLen > 0 ? `，全文 ${fullLen} vs ${maxLen} 字符）` : '）'));
    if (usedLines.length === 0) {
      // 极端：所有单行都超 commentMaxLen，无法填入
      toast(t('toast.commentFail'));
      log('评论填入取消: 所有单行均超 commentMaxLen');
      return;
    }
  }
  const cmtText = prefix + usedLines.join('\n');
  log('准备填入评论, 文本预览:', cmtText.slice(0, 100));
  // 先给视觉反馈
  flashButton(getRoot().querySelector('#beaver-comment'));

  // 定位"视频正下方主评论框容器"：B站结构为 #commentapp > bili-comments，
  // 主评论框在 bili-comments 顶部（评论列表之上）。滚到该容器顶部而非底部。
  // YouTube 评论区懒加载：未滚到时占位不在 DOM 里，此前第一次点击只滚加载、
  // 第二次才真填。先主动等占位出现，一次点成。
  if (/youtube\./.test(location.hostname)) {
    await ensureYtCommentsLoaded(6000);
  }
  const mainCommentContainer = findMainCommentContainer();
  if (mainCommentContainer) {
    scrollMinIntoView(mainCommentContainer);
    await new Promise((r) => setTimeout(r, 450));
  }
  await expandCommentBox();
  const ok = await fillCommentInput(cmtText);
  if (ok) {
    if (trimmed) {
      toast(t('toast.commentTrimmed', { picked: usedLines.length, total: lines.length }));
    } else {
      toast(t('toast.commentFilled'));
    }
  } else {
    toast(t('toast.commentFail'));
    log('评论框未命中, mainContainer=', mainCommentContainer ? mainCommentContainer.tagName : '无');
  }
}

// 追加一条 ASR 识别结果到字幕区域（作为普通字幕条目，与普通字幕完全同源）。
//   asr-client 的 onText 回调直接返回视频相对秒数（seg.start/seg.end），
//   无需墙钟偏移反算。B站路径通过 PCM 偏移精确计算，回退路径通过 video.currentTime 跟踪。
//   offscreen 启用 return_timestamps=true，返回 chunk 级时间戳，
//   asr-client 按 chunk 拆分后逐条调用 onText，每条字幕有精确的起止时间。
//   ASR 结果直接进入 getSubtitlesRef()，复制/OCR/评论和 highlightCurrent 自动生效。
//   滑动窗口模式：不直接插入 DOM/_subEntries，只插入 getSubtitlesRef() +
//   缓存注释。窗口内容由 highlightCurrent 在下次 timeupdate 时自然更新。
// seg: {start, end, text}（start/end 为视频相对秒数）。
// 用户反馈"字幕要按照时间顺序，不是识别顺序"。
// 此前直接 push 到末尾，若识别段乱序到达（如 Whisper 处理时间差异），字幕顺序错乱。
// 按 start 时间二分查找插入位置，保持 getSubtitlesRef() 有序。
export async function appendASRSubtitle(seg) {
  if (!getRoot() || !seg || !seg.text) return;
  // 首批 ASR 结果到达 → 自动展开一次（启动折叠态的解除）
  autoExpandOnce();
  // seg.start/seg.end 已经是视频相对秒数，直接使用
  let videoStart = (typeof seg.start === 'number' && isFinite(seg.start)) ? seg.start : 0;
  let videoEnd = (typeof seg.end === 'number' && isFinite(seg.end)) ? seg.end : (videoStart + 5);
  if (videoStart < 0) videoStart = 0;
  if (videoEnd <= videoStart) videoEnd = videoStart + 1;
  // ASR 段推进到小时级 → 切整面板 h:mm:ss（只开不关——时长一旦过小时，
  //   不会回落；renderSubtitlePanel 全量渲染时会按最新时长重新判定/复位）。
  if (videoStart >= 3600) {
    setHourlyFormat(true);
    getRoot().classList.toggle('beaver-hourly', true);
  }
  const sub = {
    start: videoStart,
    end: videoEnd,
    text: seg.text
  };
  // 说话人标签（方案 D，可选字段）：仅 backend moss 引擎的段带 speaker；
  //   只存字段不进页面/overlay 渲染——Speaker 标签仅在复制/导出/聊天文本中拼出
  if (typeof seg.speaker === 'number' && seg.speaker >= 0) sub.speaker = seg.speaker;

  // 按 start 时间查找插入位置（二分查找）
  let lo = 0, hi = getSubtitlesRef().length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (getSubtitlesRef()[mid].start < videoStart) lo = mid + 1;
    else hi = mid;
  }
  const insertIdx = lo;

  // 第573次：跨段连续重复合并——与时间前邻条目归一同文且时间相邻（≤2s，
  //   对齐后端 asr_tc._SEG_MERGE_GAP）则不插新条目，延伸前条 end。后端已在
  //   追加点合并（asr_job/transcribe_file 出口），此层兜住补转乱序、缓存
  //   回放、OCR 截帧重复等到达序≠时间序场景并补齐已发尾段的 end 延伸。
  const prevMerge = getSubtitlesRef()[insertIdx - 1];
  if (prevMerge && prevMerge.text
      && normSubText(prevMerge.text) === normSubText(sub.text)) {
    const mPrevEnd = (typeof prevMerge.end === 'number' && isFinite(prevMerge.end)) ? prevMerge.end : (prevMerge.start || 0);
    if (videoStart <= mPrevEnd + 2.0) {
      prevMerge.end = Math.max(mPrevEnd, videoEnd);
      // speaker 口径同后端 try_merge_seg：合并双方标注不一致则弃标
      if (prevMerge.speaker != null && prevMerge.speaker !== sub.speaker) delete prevMerge.speaker;
      log('ASR 字幕重复段并入前条 idx=', insertIdx - 1, 'text=', String(sub.text).slice(0, 40));
      // overlay 与 ref 共享同一 sub 对象引用（overlay addSubtitle 不拷贝），
      //   end 变更自动可见；同文注释已在前条收集过，无需重复
      return;
    }
  }

  // 插入 getSubtitlesRef()
  getSubtitlesRef().splice(insertIdx, 0, sub);
  // 同步单条 ASR 字幕到视频内字幕 overlay（全屏时显示）
  overlayAddSubtitle(sub);

  // ==== 同步段（此处到 highlightCurrent 之间禁止插入任何 await）====
  // 乱序根因（用户报"识别字幕时间错乱"）：面板插入此前放在 await collectAnnotations
  //   之后，而 insertIdx 是 await 之前算的。asr-client 同批循环同步 fire 多段 →
  //   各段按注释完成顺序用陈旧索引插 DOM → 面板乱序/首批重复上屏。
  //   同步插入使同批/跨批天然串行化，insertIdx 永不陈旧。

  // 全量渲染模式：直接创建字幕条目并追加到面板
  const panel = getRoot().querySelector('#beaver-subtitle-panel');
  if (panel) {
    // ASR 前台一直无更新的分支空洞：加载占位在场或尚无任何槽位
    //   都强制走全量渲染。此前外层"占位||无槽位"、内层再判"无槽位"，组合出
    //   "占位在场但已有槽位"时既不重渲染也不追加的空洞段（seg 只进了 ref，
    //   面板永不显示）。合并后占位必被 renderSubtitlePanel 清除，段必上屏。
    if (panel.querySelector('.beaver-loading') || _windowSlots.length === 0) {
      // 首批 ASR 结果：初始化全量渲染面板
      // 传 keepAnnotations=true 保留 collectAnnotations 已收集的生词，
      //   避免 renderSubtitlePanel 清空 _allAnnotations 后生词表丢失已收集的内容。
      renderSubtitlePanel(true);
    } else {
      // 后续 ASR 结果：直接追加到面板末尾（全量渲染模式）
      const slot = createEmptySlot();
      slot.dataset.idx = String(insertIdx);
      slot.querySelector('.beaver-sub-time').textContent = formatTime(sub.start || 0) + '\u00a0\u00a0';
      slot.querySelector('.beaver-sub-content').textContent = sub.text || '';

      // 三处修正：
      //   1) 分隔符改为纯空行（无 textContent）
      //   2) 阈值提到 5s：ASR 自然句间停顿不算间断
      //   3) 合并连续间隔：仅在间断区间起点插入一个分隔符
      //     判断：当前间隔>5s 且 前一条字幕是连续的（间隔<=5s）→ 新间断区间起点
      const GAP_THRESHOLD = 5.0;
      const prevSub = getSubtitlesRef()[insertIdx - 1];
      if (prevSub) {
        const prevEnd = (typeof prevSub.end === 'number' && isFinite(prevSub.end)) ? prevSub.end : (prevSub.start || 0);
        const curStart = videoStart;
        const curGap = curStart - prevEnd;
        if (curGap > GAP_THRESHOLD) {
          // 当前是大间隔，检查前一条字幕是否也在大间隔中
          const prevPrevSub = getSubtitlesRef()[insertIdx - 2];
          let prevWasDiscontinuous = false;
          if (prevPrevSub) {
            const ppEnd = (typeof prevPrevSub.end === 'number' && isFinite(prevPrevSub.end)) ? prevPrevSub.end : (prevPrevSub.start || 0);
            const prevStart = (typeof prevSub.start === 'number' && isFinite(prevSub.start)) ? prevSub.start : 0;
            prevWasDiscontinuous = (prevStart - ppEnd) > GAP_THRESHOLD;
          }
          // 仅在 前一条是连续的 情况下插入分隔符（间断区间起点）
          if (!prevWasDiscontinuous) {
            const sep = document.createElement('div');
            sep.className = 'beaver-sub-gap';
            // 锚点必须用 _windowSlots（只含字幕行）：panel.children 还含 gap 行，
            //   用 children 下标会把分隔符插错位置
            panel.insertBefore(sep, _windowSlots[insertIdx] || null);
          }
        }
      }

      // 二分查找插入位置，保持字幕有序
      const insertBeforeEl = _windowSlots.find((s, i) => i >= insertIdx);
      if (insertBeforeEl) {
        panel.insertBefore(slot, insertBeforeEl);
      } else {
        panel.appendChild(slot);
      }
      _windowSlots.splice(insertIdx, 0, slot);
      _subEntries.splice(insertIdx, 0, { sub, annotations: null, el: slot, subIdx: insertIdx });
      // 更新后续条目的 data-idx
      for (let i = insertIdx + 1; i < _windowSlots.length; i++) {
        _windowSlots[i].dataset.idx = String(i);
        if (_subEntries[i]) _subEntries[i].subIdx = i;
      }
      collectAnnotationsForSlot(slot, insertIdx);
    }
  }
  log('ASR 字幕已插入 idx=', insertIdx, 'text=', seg.text.slice(0, 40));
  // 插入字幕后主动调 highlightCurrent，让当前时间附近的字幕立即高亮
  //   （十版：瞬时居中）
  if (getActiveVideo() && _windowSlots.length > 0) {
    try { highlightCurrent(getActiveVideo().currentTime, 'center'); } catch (e) { /* ignore */ }
  }

  // ==== 异步段：生词注释收集+诊断（纯数据侧，DOM 顺序已定，不再影响上屏顺序）====
  // 统一入口 collectAnnotations，避免与渲染槽位竞态覆盖缓存
  const anns = await collectAnnotations(sub);
  // 诊断日志：排查"ASR 字幕无生词注释，生词表空"
  //   later=：本次判为"重复词轻注释"（isFirst=false）的条数——该值>0 而画面上
  //   无高亮，即"注释重复生词"开关未开（渲染层按开关隐藏），并非注释管线故障；
  //   anns=0 且 later=0 才是真的没算出注释（词典/去重/过滤器问题）。
  log('ASR 注释诊断 text=', JSON.stringify(sub.text.slice(0, 50)),
      'noAnn=', _noAnnotation, 'rank=', getRankThreshold(),
      'anns=', anns.length, 'later=', anns.filter((a) => a && a.isFirst === false).length,
      'repeat=', getAnnotateRepeat(), '总生词=', _allAnnotations.length);
}
// ============================================================================
// 渲染状态接驳导出（门面经此读写，等价于原同模块直接赋值）
// ============================================================================
export function setNoAnnotation(v) { _noAnnotation = v; }
export function setDetailMode(v) { _detailMode = v; }
export function getDetailMode() { return _detailMode; }
// 渲染状态整体重置：换集/骨架重建/destroySidebar/ASR 启动清空共用同一序列，
// 语句与原门面内联清空块逐字一致，仅提取为函数（机械搬移，行为不变）
export function resetRenderState() {
  _subEntries = [];
  setAllAnnotations([]);   // 同步清词键集
  _seenWords.clear();
  _annotationsCache.clear();
  _collectedSubs = new WeakSet();
  _windowSlots = [];
  _activeSubIdx = -1;
  // 换集/销毁时断开懒注释 observer（防旧 slot 引用滞留）
  try { if (_lazyObserver) _lazyObserver.disconnect(); } catch (_) { /* ignore */ }
  _lazyObserver = null;
}
