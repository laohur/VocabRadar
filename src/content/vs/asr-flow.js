// =============================================================================
// vs/asr-flow.js —— ASR 开关与缓存加载子模块
// -----------------------------------------------------------------------------
// 职责：toggleASR()（ASR 按钮启动/停止，预识别架构 backend job 主路径；
//       P2 实时采音为直播/下载失败回落的正式支路）、
//       stopASRInternal()（停止识别但保留已识别字幕）、loadASRCacheIfAny()/
//       loadASRCacheWithCoverage()（无字幕时自动加载 ASR 缓存 + 覆盖率）、
//       selectASRTrackAndContinue()（选中 ASR 轨道并按覆盖率增量识别）。
// 状态内聚：_asrUnsub（startASR/startLiveASR 取消订阅）、_videoKey（当前视频缓存 key）、
//       _liveMode（P2 实时采音会话标记）、_lastAsrCacheCoverage（上次覆盖率）
//       仅本模块读写，随函数一并迁入。
// 关系：依赖 ../../lib/asr-client.js（startASR/stopASR/hasASRCache/getCachedSubtitles/
//       getASRCoverage）、../../lib/live-asr-client.js（startLiveASR/stopLiveASR，P2）、
//       ../vs-asr-progress.js、./asr-stage.js、./subtitle-renderer.js、
//       ./sidebar-layout.js、./playback-gate.js、../subtitle-overlay.js、./dom-utils.js、
//       ../../lib/i18n.js（t）、./logger.js（log）；因需读写门面 _root/_subtitles/
//       _asrActive/_asrCacheLoaded/_userPickedASR/_asrTrackIndex，经 getRoot/
//       getSubtitlesRef/setSubtitles/isASRActive/setAsrActive/getAsrCacheLoaded/
//       setAsrCacheLoaded/setUserPickedASR/getAsrTrackIndex 对门面
//       构成受控循环 import——本模块顶层仅自身状态与函数声明，绝不触碰门面绑定，
//       门面绑定调用全部发生在函数体内（运行时门面已初始化完毕，安全）。
//       等价改写：loadASRCache* 原直读 `_video`，改走 getActiveVideo()（拆分约定，
//       SPA 换集失效时返回新元素，与 vs/* 子模块同口径）。
//       门面经 export 接驳 loadASRCacheIfAny/loadASRCacheWithCoverage/
//       selectASRTrackAndContinue（vc/controller 引用方符号不变）。
// =============================================================================

import { startASR, stopASR, hasASRCache, getCachedSubtitles, getASRCoverage, getJobHandoff } from '../../lib/asr-client.js';
import { startLiveASR, stopLiveASR, flushLiveASR, cancelLiveASR } from '../../lib/live-asr-client.js';
import { getHostVerdict, noteHostOutcome, hostOf } from '../../lib/host-capability.js';
import { showASRProgress, hideASRProgress, updateASRProgressFill } from '../vs-asr-progress.js';
import { pushDiagLine, clearDiagLines, updateASRProgressFromStage } from './asr-stage.js';
import { resetRenderState, appendASRSubtitle, rerenderPanelOnly, setLiveTail, clearLiveTail } from './subtitle-renderer.js';
import { tryCloudForAsr } from './loading.js';
import { setSizeFrozen } from './sidebar-layout.js';
import { installPlaybackGate, uninstallPlaybackGate } from './playback-gate.js';
import { setSubtitles as overlaySetSubtitles, setLiveTail as overlaySetLiveTail } from '../subtitle-overlay.js';
import { makeVideoKey, setDisplayTimeBase, isLiveVideo } from './dom-utils.js';
import { t } from '../../lib/i18n.js';
import { log } from './logger.js';
import { onAsrStopped } from './auto-share.js';
import {
  getRoot, getSubtitlesRef, getActiveVideo, isASRActive, updateSubtitles, toast,
  setSubtitles, setAsrActive, getAsrCacheLoaded, setAsrCacheLoaded,
  setUserPickedASR, getAsrTrackIndex, clearLoading
} from '../video-sidebar.js';

// === 模块状态（仅本模块读写，随函数自门面迁入） ===
let _asrUnsub = null;        // ASR 字幕回调取消订阅
let _videoKey = '';          // 当前视频缓存 key（URL-based）
let _lastAsrCacheCoverage = 0; // 上次 ASR 缓存的覆盖率（避免重复加载时重新计算）
let _toggleStarting = false; // toggleASR 启动支路同步重入闸（第585次：并发双触发双双过 isASRActive 闸 → 双 job）
let _liveMode = false;       // 实时采音模式（停止时不走 job 交接）
let _liveFallback = false;   // 本次点击是否已从 job 失败回落到实时（防重复回落）
let _deferredLive = false;   // 点播：已开始采音缓存，等整片下载确认（失败即 flush）
let _jobDownloaded = false;  // 本次 job 是否已走通下载阶段（= 该站点取流可用，第645次）

// === ASR 识别：切换开关（预识别架构，与普通字幕同源处理） ===
// 预识别方案：backend job 单路径（此前的 B站下载管线与 captureStream 回退已删除）。
// 点击 ASR 按钮时触发：
//   启动：保存当前字幕 → 清空面板 → asr-client 自动识别当前所在分钟并预识别后续分钟
//   停止：停止识别 → 保留 ASR 字幕不清空
// ASR 识别结果直接进入 _subtitles/_subEntries（与普通字幕同源），
// 复制/总结/评论按钮和 highlightCurrent 同步高亮自动生效。

export async function toggleASR(clickX, clickY) {
  if (isASRActive()) {
    // 停止：保留 ASR 字幕不清空，仅停止识别
    // 停止不弹 toast（用户要求“除非报错否则不浮窗”）。
    stopASRInternal();
    return;
  }
  // 第585次（B站双 startASR 根因治理）：启动链有多个 await（云端共享查询/覆盖率查询），
  //   setAsrActive(true) 在链尾才置位——两条触发路径（controller selectASRTrackAndContinue
  //   与 setTracks ASR 轨道分支，均先异步查覆盖率）并发到达时各自通过 isASRActive() 闸，
  //   双双 startASR 提交两个 job（用户实测：双 startASR 相隔 3ms、双 job-submitted、
  //   双 gate、三次缓存写入）。同步重入闸：启动一经开始，后续并发触发一律忽略
  //   （防抖收敛点；停止支路不设闸，闸只罩启动）。
  if (_toggleStarting) {
    log('toggleASR: 启动进行中，忽略并发重复触发');
    return;
  }
  _toggleStarting = true;
  try {
    await toggleASRStart(clickX, clickY);
  } finally {
    _toggleStarting = false;
  }
}

/** 实时/缓存两种模式的统一状态文案（界面必须跟随 uiLanguage，不出现内部计数）。 */
function _handleLiveStatus(s) {
  const stage = (s && s.stage) || '';
  const info = (s && s.info) || '';
  const friendly = ({
    'live-start': t('liveAsr.capturing'),
    'live-buffering': t('liveAsr.capturing'),
    'live-capture': t('liveAsr.capturing'),
    'live-rms': t('liveAsr.audioReady'),
    'live-pause': t('liveAsr.paused'),
    'live-play': t('liveAsr.resumed'),
    'live-rate': t('liveAsr.rateChanged'),
    'live-seek': t('liveAsr.seeked'),
    'live-ended': t('liveAsr.ended'),
    'live-silent': t('liveAsr.silent'),
    'live-lag': t('liveAsr.behind', { sec: info }),
    'live-drop': t('liveAsr.dropped'),
    'live-chunk-fail': t('liveAsr.segmentFailed', { reason: info }),
    'live-segs': t('liveAsr.newCaption')
  })[stage] || info || '';
  console.log('[VocabRadar][asr][live]', friendly);
  pushDiagLine('live · ' + stage + (info ? ' · ' + info : ''));
  showASRProgress(t('liveAsr.title'), friendly);
}

/** 点播：点击即采音并缓存（不立即上传），等整片下载确认失败后再一次性 flush。 */
async function startDeferredLive(v) {
  try {
    await startLiveASR({
      videoKey: makeVideoKey(),
      videoElement: v,
      defer: true,
      onText: (seg) => {
        appendASRSubtitle(seg).catch((e) => console.warn('[VocabRadar][asr][live] appendASRSubtitle 失败:', e));
      },
      onTail: (segs) => {
        try { setLiveTail(segs); } catch (e) { /* ignore */ }
        try { overlaySetLiveTail(segs); } catch (e) { /* ignore */ }
      },
      onStatus: (s) => {
        // 预采音阶段不覆盖下载进度条，只进诊断日志；失败后 flush 会切回实时状态。
        console.log('[VocabRadar][asr][live][defer]', (s && s.stage) || '', (s && s.info) || '');
        pushDiagLine('capture · ' + ((s && s.stage) || '') + ((s && s.info) ? ' · ' + s.info : ''));
      },
      onError: (err) => {
        // 采音失败不应该拖垮下载路径：放弃实时兜底，job 照常走。
        _deferredLive = false;
        console.warn('[VocabRadar][asr][live] 预采音失败，仅走下载:', err);
      },
      onDeferredFull: () => {
        // 缓存到上限（30 秒）仍未确认下载成功：放弃等待，直接用缓存转实时。
        if (!_deferredLive) return;
        _deferredLive = false;
        _liveMode = true;
        _asrUnsub = null;
        try { stopASR(); } catch (e) { /* ignore */ }
        setAsrActive(true);
        setUserPickedASR(true);
        setSizeFrozen(true);
        showASRProgress(t('liveAsr.title'), t('liveAsr.capturing'));
      }
    });
    _deferredLive = true;
  } catch (e) {
    _deferredLive = false;
    console.warn('[VocabRadar][asr][live] 预采音启动失败，仅走下载:', e);
  }
}

/** P2 实时字幕启动支路：清面板 → startLiveASR（页面采音）→ 回调复用 ASR 轨道上屏。
 *  与 URL job 路径的区别：不做云端共享查询、不装播放闸门、停止时不交接 job。 */
async function startLiveASRMode(v, clickX, clickY) {
  _liveMode = true;
  _deferredLive = false;
  // 直播 currentTime 可能是“开播以来秒数”（实机 46807s≈13:00:07）：显示基准归零，
  //   内部 start/end 仍是绝对媒体时间，点击跳转与当前行高亮不受影响（第631次）。
  // 点播走实时（站点 bad 的直接采音路径）必须保留真实时间轴，不能归零，
  //   否则面板从 0:00 起、与画面完全错位（第645次）。
  try {
    setDisplayTimeBase(isLiveVideo(v) && Number(v.currentTime) > 0 ? Number(v.currentTime) : 0);
  } catch (e) { /* ignore */ }
  _videoKey = makeVideoKey();
  setAsrCacheLoaded(false);
  const _root = getRoot();
  const asrBtn = _root && _root.querySelector('#beaver-asr-toggle');
  if (asrBtn) asrBtn.classList.add('active');
  setUserPickedASR(true);
  const _asrTrackIndex = getAsrTrackIndex();
  if (_asrTrackIndex >= 0) {
    const sel = _root && _root.querySelector('#beaver-track-select');
    if (sel && sel.value !== String(_asrTrackIndex)) sel.value = String(_asrTrackIndex);
  }
  showASRProgress(t('liveAsr.title'), t('liveAsr.preparing'));
  clearDiagLines();
  pushDiagLine('—— 开始实时识别 ——');
  // 第656次：清掉上一步字幕获取留下的 loading 骨架/15s 超时计时器，
  //   否则 ASR 运行中还会弹"点击 🎤"提示（用户实测）。
  try { clearLoading(); } catch (e) { /* ignore */ }
  // 与 URL job 路径同口径：清空侧栏/overlay/窗口槽位，准备接收实时段
  setSubtitles([]);
  try { overlaySetSubtitles([]); } catch (e) { /* ignore */ }
  try { overlaySetLiveTail([]); } catch (e) { /* ignore */ }
  clearLiveTail();
  resetRenderState();
  const panel = _root && _root.querySelector('#beaver-subtitle-panel');
  if (panel) panel.innerHTML = '';
  const wp = _root && _root.querySelector('#beaver-word-panel');
  if (wp) wp.innerHTML = '';

  try {
    _asrUnsub = await startLiveASR({
      videoKey: _videoKey,
      videoElement: v,
      onText: (seg) => {
        appendASRSubtitle(seg).catch((e) => console.warn('[VocabRadar][asr][live] appendASRSubtitle 失败:', e));
      },
      onTail: (segs) => {
        // 未定稿尾段：只上屏/叠加，不写 ref、不进缓存；每次轮询整体替换。
        try { setLiveTail(segs); } catch (e) { /* ignore */ }
        try { overlaySetLiveTail(segs); } catch (e) { /* ignore */ }
      },
      onStatus: _handleLiveStatus,
      onError: (err) => {
        console.warn('[VocabRadar][asr][live] 错误:', err);
        stopASRInternal();
        // 复用现有错误标签（技术原因原样带出，不遮蔽）
        showASRProgress(t('asr.errorLabel'), String(err.message || err).slice(0, 60));
        setTimeout(() => { hideASRProgress(); }, 5000);
      }
    });
    // 启动期间被停止（极端时序）：采音已起也要立刻收掉，避免按钮已复位仍在上传
    if (!_liveMode) {
      try { _asrUnsub(); } catch (e) { /* ignore */ }
      _asrUnsub = null;
      return;
    }
    setAsrActive(true);
    setUserPickedASR(true);
    setSizeFrozen(true);
    pushDiagLine('live started videoKey=' + _videoKey);
    log('实时识别已启动');
  } catch (e) {
    const msg = String(e.message || e);
    console.warn('[VocabRadar][asr][live] 启动失败:', e);
    if (!e || !e.silent) toast(msg, { x: clickX, y: clickY, error: true, duration: 10000 });
    stopASRInternal();
  }
}

/** toggleASR 启动支路（第585次拆出：函数体原样迁移，仅供同步重入闸包裹调用） */
async function toggleASRStart(clickX, clickY) {
  // 启动
  const v = getActiveVideo();
  if (!v) {
    toast(t('toast.noVideo'), { x: clickX, y: clickY });
    return;
  }
  // 实时优先场景（正式行为）：
  //   1) 直播/无时长——整片下载不存在，点击即页面采音；直播的 currentTime 是
  //      “开播以来秒数”，显示基准归零（isLiveVideo 兼容 YouTube DVR 直播
  //      duration 为有限值的实机情形）；
  //   2) 有限时长点播——先读站点结论（第645次，见 lib/host-capability.js）：
  //      ok      → 直接提交整片 job，不再预采音（该站点取流已实证可用）；
  //      bad     → 直接实时采音，不再白等下载（连续两次下载阶段失败才记 bad）；
  //      unknown → 点击即采音缓存；job 确认可用则丢弃缓存、下载失败立即转实时。
  const _isLivePage = isLiveVideo(v);
  if (_isLivePage) {
    await startLiveASRMode(v, clickX, clickY);
    return;
  }
  _liveFallback = false;
  _jobDownloaded = false;
  const _hostCap = await getHostVerdict(location.href);
  if (_hostCap === 'bad') {
    console.warn('[VocabRadar][asr] 站点整片下载已实证不可用（' + hostOf(location.href) +
      '），跳过 job 直接实时采音');
    await startLiveASRMode(v, clickX, clickY);
    return;
  }
  if (_hostCap === 'ok') {
    console.log('[VocabRadar][asr] 站点整片下载已实证可用（' + hostOf(location.href) +
      '），跳过预采音直接提交整片 job');
  } else {
    await startDeferredLive(v);
  }
  const _root = getRoot();
  // 用户批评「谁给你的胆子清空asr结果的！那还要缓存干啥！」：
  //   若面板字幕已由 loadASRCacheIfAny 预加载缓存，点ASR应接续不清空，直接实时识别。
  //   skipReplay=true 时：不清空 _subtitles，startASR 跳过 replayCachedSegs（已预加载）。
  const skipReplay = getAsrCacheLoaded() && getSubtitlesRef().length > 0;
  setAsrCacheLoaded(false);  // 决策完毕，重置（换集/重建时也会重置）
  if (!skipReplay) {
    _videoKey = makeVideoKey();
  }
  // P5（20261018 用户令"应当asr时候能够拉取"）：ASR 的语义是获取字幕——云端有
  // 共享版本先取云端（免费版自动；付费版面板内确认，含"跳过，直接识别"出口），
  // 云端没有/用户跳过才回落本地转写。无字幕面板已显示云端报价时不重复查——
  // 免费版早已自动上屏，可见报价即付费版，用户再点 ASR=明确要识别
  const _panel0 = _root.querySelector('#beaver-subtitle-panel');
  if (!(_panel0 && _panel0.querySelector('.beaver-subs-cloud-btn'))) {
    const taken = await tryCloudForAsr();
    if (taken) {
      // 云端字幕已可用：不再需要实时兜底，丢弃预采音缓存。
      if (_deferredLive) { _deferredLive = false; try { cancelLiveASR(); } catch (e) { /* ignore */ } }
      return;
    }
    // 云端没有或用户跳过：付费确认块可能占着面板——skipReplay 场景还原缓存字幕
    // （随后 ASR 保留它接续）；非 skipReplay 场景下方板随即被清空，无需还原
    if (skipReplay) rerenderPanelOnly();
  }
  // 不记录墙钟偏移：asr-client 的 onText 回调直接返回绝对视频秒数（backend 直出），
  // appendASRSubtitle 直接使用。
  // 选中态：背景色
  const asrBtn = _root.querySelector('#beaver-asr-toggle');
  if (asrBtn) asrBtn.classList.add('active');
  setAsrActive(true);
  // 用户点 ASR 按钮启动，置标记防止后续 setTracks 覆盖轨道选中态
  setUserPickedASR(true);
  // 同步轨道下拉框到 ASR 轨道（点击按钮启动时，下拉框也应切到 ASR）
  const _asrTrackIndex = getAsrTrackIndex();
  if (_asrTrackIndex >= 0) {
    const sel = _root.querySelector('#beaver-track-select');
    if (sel && sel.value !== String(_asrTrackIndex)) sel.value = String(_asrTrackIndex);
  }
  // 显示 ASR 进度条
  showASRProgress(t('asr.preparing'), '');
  // 清空阶段时间线，开始新会话（诊断仅走日志通道）
  clearDiagLines();
  pushDiagLine('—— 开始识别 ——');
  // 用户裁定："点击识别立即暂停"被否决——点击识别不改变播放状态，识别在后台进行
  // （直连下载或回退采集）。
  // ASR 结果直接进入 _subtitles/_subEntries（与普通字幕同源），
  // 复制/总结/评论按钮和 highlightCurrent 同步高亮自动生效。
  // 非缓存预加载场景：清空面板准备接收 ASR 结果；缓存预加载场景：保留缓存字幕接续实时识别。
  if (!skipReplay) {
    setSubtitles([]);
    // 用户反馈"选的是asr，叠加字幕却是其他轨道的时间戳错乱"：
    //   根因：此处清空了侧栏 _subtitles，但视频叠加字幕（subtitle-overlay）从未同步清空——
    //   overlay 里仍留着切换前的原生轨道字幕，继续按其时间戳渲染，与 ASR 侧栏字幕
    //   两套来源并存 → 视频上显示的是旧轨道内容且时间戳对不上。同步清空 overlay。
    try { overlaySetSubtitles([]); } catch (e) { /* ignore */ }
    resetRenderState();
    // 用户反馈"字幕区空白，生词表倒是一大堆"：
    //   根因：清空 _subtitles 但没清 _windowSlots/_activeSubIdx/面板 DOM，
    //   appendASRSubtitle 检查 _windowSlots.length===0 来决定是否初始化面板，
    //   旧槽位不为空 → 不调 renderSubtitlePanel → 面板保留旧 DOM 不更新。
    //   collectAnnotations 仍 push 生词到 _allAnnotations + appendWordPanelItems → 生词表有数据。
    //   同步清 _windowSlots + _activeSubIdx + 面板 DOM，让首批 ASR 结果正确初始化面板。
    // 用户反馈"点了一下asr按钮，结果字幕清空了，生词表还一长串"：
    //   根因：_allAnnotations=[] 清了数组但 #beaver-word-panel DOM 未清，旧生词条目残留。
    //   现同步清 #beaver-word-panel DOM。
    const panel = _root.querySelector('#beaver-subtitle-panel');
    if (panel) panel.innerHTML = '';
    const wp = _root.querySelector('#beaver-word-panel');
    if (wp) wp.innerHTML = '';
  }
  try {
    _asrUnsub = await startASR({
      videoKey: _videoKey,
      videoElement: v,
      skipReplay,
      onText: (seg) => {
        // 整片下载+转写已产出字幕 → 不再需要实时兜底，丢弃预采音缓存。
        if (_deferredLive) { _deferredLive = false; try { cancelLiveASR(); } catch (e) { /* ignore */ } }
        // appendASRSubtitle 为 async（getAnnotations 异步翻译），fire-and-forget + catch 防止 unhandledrejection
        appendASRSubtitle(seg).catch((e) => console.warn('[VocabRadar][asr][' + new Date().toLocaleTimeString('en-GB', { hour12: false }) + '.' + String(Date.now() % 1000).padStart(3, '0') + '] appendASRSubtitle 失败:', e));
      },
      onStatus: (s) => {
        // 用户要求“除非报错，否则不要给用户浮窗”：所有非错误状态仅打印日志
        //   + 更新进度条（此前 loading/ready/stage 多种状态都弹 toast，干扰严重），
        //   错误由 onError 回调处理。
        const _t = new Date().toLocaleTimeString('en-GB', { hour12: false }) + '.' + String(Date.now() % 1000).padStart(3, '0');
        if (s.status === 'loading') {
          const pct = Math.round(s.progress || 0);
          console.log('[VocabRadar][asr][' + _t + '] model:', (s.file || ''), pct + '%');
          showASRProgress(t('asr.modelDownloading'), (s.file || '') + ' ' + pct + '%');
          updateASRProgressFill(pct);
        } else if (s.status === 'ready') {
          console.log('[VocabRadar][asr][' + _t + '] model ready');
          showASRProgress(t('asr.modelReady'), '');
          updateASRProgressFill(0);
        } else if (s.status === 'stage') {
          console.log('[VocabRadar][asr][' + _t + ']', '[' + s.stage + ']', s.info || '');
          updateASRProgressFromStage(s);
          // 下载阶段走通（取流完成）→ 该站点整片下载结论记 ok（第645次）。
          //   只认“进入转写/完成”，下载中途失败才算站点不可用。
          if (!_jobDownloaded && (s.stage === 'job-transcribe' || s.stage === 'gate-done')) {
            _jobDownloaded = true;
            noteHostOutcome(location.href, true).catch(() => { /* ignore */ });
          }
          // 任务完成（即使 0 段）：整片路径已确认，丢弃预采音缓存。
          if (s.stage === 'gate-done' && _deferredLive) {
            _deferredLive = false;
            try { cancelLiveASR(); } catch (e) { /* ignore */ }
          }
        }
      },
      onError: (err) => {
        console.warn('[VocabRadar][asr][' + new Date().toLocaleTimeString('en-GB', { hour12: false }) + '.' + String(Date.now() % 1000).padStart(3, '0') + '] ASR 错误:', err);
        const code = err && err.code;
        // 下载阶段就失败（未进入转写）→ 记一次站点不可用（连续两次才判 bad）。
        if (code === 'JOB_FAILED' && !_jobDownloaded) {
          noteHostOutcome(location.href, false, err && err.reason).catch(() => { /* ignore */ });
        }
        const canFallback = !_liveFallback && (code === 'JOB_FAILED' || code === 'JOB_SUBMIT_FAILED');
        if (canFallback && _deferredLive) {
          // 已从点击起缓存了音频：不再重开采集，直接把缓存全部送实时（不丢开头）。
          _liveFallback = true;
          _deferredLive = false;
          _liveMode = true;
          _asrUnsub = null;
          const ok = flushLiveASR();
          if (!ok) {
            stopASRInternal();
            startLiveASRMode(v, clickX, clickY).catch((e) => {
              console.warn('[VocabRadar][asr] 实时回落失败:', e);
              showASRProgress(t('asr.errorLabel'), String((e && e.message) || e).slice(0, 60));
              setTimeout(() => { hideASRProgress(); }, 5000);
            });
            return;
          }
          setAsrActive(true);
          setUserPickedASR(true);
          setSizeFrozen(true);
          showASRProgress(t('liveAsr.title'), t('liveAsr.capturing'));
          console.warn('[VocabRadar][asr] 下载不可用，缓存转实时:', ok);
          return;
        }
        // asr-client 的 onError 仅在终态触发（backend job failed / job 丢失且重提失败），
        //   lib 层轮询已停，此处必须同步复位按钮态（否则按钮卡在 active）
        stopASRInternal();
        if (canFallback) {
          // 没有预采音缓存（采集失败/不支持）：按旧路径重新开实时。
          _liveFallback = true;
          console.warn('[VocabRadar][asr] job 不可用，回落实时采音:', String(err && (err.reason || err.message) || err));
          startLiveASRMode(v, clickX, clickY).catch((e) => {
            console.warn('[VocabRadar][asr] 实时回落失败:', e);
            showASRProgress(t('asr.errorLabel'), String((e && e.message) || e).slice(0, 60));
            setTimeout(() => { hideASRProgress(); }, 5000);
          });
          return;
        }
        // 进度条显示错误 5 秒后收起（stopASRInternal 已置非 active，不能再用 isASRActive 守卫，否则永不隐藏）
        showASRProgress(t('asr.errorLabel'), String(err.message || err).slice(0, 60));
        setTimeout(() => { hideASRProgress(); }, 5000);
      }
    });
    console.log('[VocabRadar][asr][' + new Date().toLocaleTimeString('en-GB', { hour12: false }) + '.' + String(Date.now() % 1000).padStart(3, '0') + '] 已启动');
    // ASR 启动成功 → 本页会话冻结自动重塑（startSyncHeight/对位/补测停写）。
    // 不随 ASR 停止解冻——用户裁定"不因 asr 等活动重塑窗口"，解冻会让停止瞬间再次改写。
    // （例外：换集重建外框时由 startSidebar 统一解冻——见 video-sidebar.js 换集分支。
    //   否则冻结遇上换集清空高度后 apply 永久停写，外框退化为内容自适应，
    //   字幕全量渲染把容器撑成内容高——"侧栏显示全部字幕直到结束"根因。）
    setSizeFrozen(true);
    // 用户裁定：闸门停用（恢复开关见 _gateEnabled）
    installPlaybackGate();
  } catch (e) {
    console.warn('[VocabRadar][asr][' + new Date().toLocaleTimeString('en-GB', { hour12: false }) + '.' + String(Date.now() % 1000).padStart(3, '0') + '] ASR 启动失败:', e);
    const msg = String(e.message || e);
    // 扩展上下文失效（扩展被重载/更新后旧 content script 仍在页面上）
    if (msg.includes('CONTEXT_INVALIDATED') || msg.includes('Extension context invalidated')) {
      if (_deferredLive) { _deferredLive = false; try { cancelLiveASR(); } catch (e2) { /* ignore */ } }
      toast(t('asr.ctxInvalidated'), { x: clickX, y: clickY, error: true, duration: 10000 });
      stopASRInternal();
      return;
    }
    // 提交失败但已从点击起缓存了音频：立即转实时（不丢开头）；backend 失联除外。
    if (_deferredLive && e.code !== 'BACKEND_UNAVAILABLE'
        && !msg.startsWith('backend not available') && !msg.startsWith('无后端')) {
      _deferredLive = false;
      _liveMode = true;
      _asrUnsub = null;
      if (!flushLiveASR()) {
        stopASRInternal();
        startLiveASRMode(v, clickX, clickY).catch((e2) => {
          console.warn('[VocabRadar][asr] 实时回落失败:', e2);
        });
        return;
      }
      setAsrActive(true);
      setUserPickedASR(true);
      setSizeFrozen(true);
      showASRProgress(t('liveAsr.title'), t('liveAsr.capturing'));
      return;
    }
    if (_deferredLive) { _deferredLive = false; try { cancelLiveASR(); } catch (e2) { /* ignore */ } }
    // 用户要求"整个处理不了直接不显示窗口，别现眼"：ASR 启动失败（如无音轨）
    // 静默退出，仅控制台保留 warn 日志供诊断。
    // backend 是唯一路径，其不可用须如实报错引导（用户裁定）；报错文案已本地化
    //   （asr-client 用 t('asr.backendUnavailable') 生成），故判断以 err.code 为准，
    //   文案兜底同时认中英两种语言（原文案仅中文，语言切换后匹配不到）。
    const _m = String(e.message || e);
    if (e.code === 'BACKEND_UNAVAILABLE' || _m.startsWith('backend not available') || _m.startsWith('无后端')) {
      toast(String(e.message || e), { x: clickX, y: clickY, error: true, duration: 8000 });
    }
    stopASRInternal();
  }
}

// 停止 ASR 识别，保留 ASR 字幕结果
// 用户反馈"关停asr发现你清理字幕，大错"：停止 ASR 仅停止识别，
// ASR 识别出来的字幕保留在面板中，不清空、不恢复旧字幕
// （此前曾恢复原字幕清空 ASR 结果）。
// 用户反馈"asr中途退出"：添加调用栈日志，
//   记录 stopASRInternal 的调用来源，便于诊断自动停止的根因。
export function stopASRInternal(skipRestore) {
  // 打印调用栈，诊断 ASR 中途退出的根因
  const _stack = new Error().stack;
  const _caller = _stack ? _stack.split('\n').slice(2, 5).map(s => s.trim()).join(' <- ') : 'unknown';
  console.log('[VocabRadar][asr][' + new Date().toLocaleTimeString('en-GB', { hour12: false }) + '.' + String(Date.now() % 1000).padStart(3, '0') + '] stopASRInternal 被调用, skipRestore=' + !!skipRestore + ', 调用来源: ' + _caller);
  // P3 分流快照：必须在 stopASR() 之前取（stopJobPolling 即清 jobId）
  //   P2 实时模式无 job，跳过快照与 stopASR（实时用 stopLiveASR）
  if (_deferredLive) {
    _deferredLive = false;
    try { cancelLiveASR(); } catch (e) { /* ignore */ }
  }
  const _live = _liveMode;
  _liveMode = false;
  if (_live) { try { setDisplayTimeBase(0); } catch (e) { /* ignore */ } }
  const _jobHandoff = _live ? null : getJobHandoff();
  if (_asrUnsub) { try { _asrUnsub(); } catch (e) { /* ignore */ } _asrUnsub = null; }
  try { if (_live) stopLiveASR(); else stopASR(); } catch (e) { /* ignore */ }
  setAsrActive(false);
  // P3 用户令：只有完整识别的字幕才合格——任务进行中交接 SW 续拉到完整；
  // 已完成的就地收割入库（自动共享开关在字幕库页顶，由作者判定上传）
  // 实时采音（P2）无 backend job，不交接、不入库（结果只上屏）。
  if (!_live) onAsrStopped(_jobHandoff);
  // 卸载播放闸门；若暂停由闸门所为则恢复播放（不把用户卡在暂停态）
  uninstallPlaybackGate(true);
  // ASR 停止后清除用户选中标记，后续 setTracks 可正常按 pickedIndex 选轨
  setUserPickedASR(false);
  const _root = getRoot();
  const asrBtn = _root.querySelector('#beaver-asr-toggle');
  if (asrBtn) asrBtn.classList.remove('active');
  // 隐藏 ASR 进度条
  hideASRProgress();
  // 会话结束标注（仅日志）
  pushDiagLine('—— 已停止 ——');
  // 保留 ASR 字幕，不恢复旧字幕，不清理面板
  console.log('[VocabRadar][asr][' + new Date().toLocaleTimeString('en-GB', { hour12: false }) + '.' + String(Date.now() % 1000).padStart(3, '0') + '] 已停止，字幕保留');
}

/**
 * 无字幕时自动加载 ASR 缓存（若有）。
 * 用户反馈「asr缓存结果并没有出现在轨道，只有识别后才出现」：
 *   用户确认期望「有缓存自动加载显示」，时机「仅无字幕时自动加载」
 *   （符合约束「字幕加载优先级：优先显示找到的字幕内容，其次显示ASR结果」）。
 *   流程：生成 videoKey → 查 hasASRCache → 有则 getCachedSubtitles 取字幕数组
 *   → 按 start 排序 → updateSubtitles 填充字幕面板。
 *   点 ASR 按钮时走 startASRInternal 清空重建（startASR 内部 replayCachedSegs 回放+实时接续）。
 * @returns {Promise<boolean>} 是否成功加载了缓存字幕
 */
export async function loadASRCacheIfAny() {
  const v = getActiveVideo();
  if (!v) {
    log('loadASRCacheIfAny: 无 video, 跳过');
    return false;
  }
  const videoKey = makeVideoKey();
  const has = await hasASRCache(videoKey);
  if (!has) {
    log('loadASRCacheIfAny: 无 ASR 缓存, videoKey=', videoKey);
    return false;
  }
  const subs = await getCachedSubtitles(videoKey);
  if (!subs || subs.length === 0) {
    log('loadASRCacheIfAny: 缓存为空, videoKey=', videoKey);
    return false;
  }
  // 按 start 排序（缓存段顺序未必严格递增，highlightCurrent 假定有序）
  subs.sort((a, b) => (a.start || 0) - (b.start || 0));
  _videoKey = videoKey;  // 保存供后续 ASR 按钮复用
  log('loadASRCacheIfAny: 检测到 ASR 缓存, 自动加载', subs.length, '条, videoKey=', videoKey);
  await updateSubtitles(subs);  // 内部 renderSubtitlePanel 会重置 _asrCacheLoaded=false
  setAsrCacheLoaded(true);  // updateSubtitles 之后再设 true，标记面板字幕来源为缓存预加载
  return true;
}

/**
 * 加载 ASR 缓存并返回覆盖率，供 video-controller 判断是否需自动继续识别。
 * 用户要求「若是用户首选英语，而且已经有asr缓存，
 *   那么应当优先加载asr轨道，不足之处还要自动识别」。
 *   本函数加载缓存字幕到面板，同时返回覆盖率供调用方决定是否自动启动 ASR。
 * @returns {Promise<{loaded:boolean, coverage:number}>}
 */
export async function loadASRCacheWithCoverage() {
  // 用户反馈"经常刷新字幕区"。
  //   根因：video-controller 每次 handleSubtitlesArrived 都调用本函数，
  //   每次都 updateSubtitles 清空当前字幕重新加载缓存，导致频繁刷新。
  //   若缓存已加载则跳过，返回上次的覆盖率。
  if (getAsrCacheLoaded()) {
    log('loadASRCacheWithCoverage: 缓存已加载, 跳过, coverage=', _lastAsrCacheCoverage.toFixed(2));
    return { loaded: true, coverage: _lastAsrCacheCoverage };
  }
  const v = getActiveVideo();
  if (!v) {
    log('loadASRCacheWithCoverage: 无 video, 跳过');
    return { loaded: false, coverage: 0 };
  }
  const videoKey = makeVideoKey();
  const has = await hasASRCache(videoKey);
  if (!has) {
    log('loadASRCacheWithCoverage: 无 ASR 缓存, videoKey=', videoKey);
    return { loaded: false, coverage: 0 };
  }
  const subs = await getCachedSubtitles(videoKey);
  if (!subs || subs.length === 0) {
    log('loadASRCacheWithCoverage: 缓存为空, videoKey=', videoKey);
    return { loaded: false, coverage: 0 };
  }
  subs.sort((a, b) => (a.start || 0) - (b.start || 0));
  _videoKey = videoKey;
  log('loadASRCacheWithCoverage: 加载 ASR 缓存', subs.length, '条, videoKey=', videoKey);
  await updateSubtitles(subs);
  setAsrCacheLoaded(true);
  const duration = (v.duration && !isNaN(v.duration)) ? v.duration : 0;
  const coverage = await getASRCoverage(videoKey, duration);
  _lastAsrCacheCoverage = coverage;  // 保存覆盖率，供后续跳过时返回
  log('loadASRCacheWithCoverage: 覆盖率=', coverage.toFixed(2), 'duration=', duration.toFixed(1));
  return { loaded: true, coverage };
}

/**
 * 选中 ASR 轨道并按需自动继续识别。
 * 用户要求「选择asr轨道后，若识别区间未覆盖全文，则继续识别，
 *   asr按钮此时才默认选中」。本函数检查 ASR 缓存覆盖率，不完整时调 toggleASR 启动增量识别
 *   （asr-client 的 biliRecognizeLoop 自动跳过已监听段，只识别未覆盖部分）。
 * @param {number} coverage - 缓存覆盖率 0-1，<1 视为不完整
 */
export function selectASRTrackAndContinue(coverage) {
  const _root = getRoot();
  if (!_root) return;
  // 同步轨道下拉框到 ASR
  const _asrTrackIndex = getAsrTrackIndex();
  if (_asrTrackIndex >= 0) {
    const sel = _root.querySelector('#beaver-track-select');
    if (sel) sel.value = String(_asrTrackIndex);
  }
  if (coverage < 1) {
    // 缓存不完整，自动启动 ASR 继续识别未覆盖部分
    log('selectASRTrackAndContinue: 缓存不完整(coverage=' + coverage.toFixed(2) + '), 自动启动 ASR');
    // 置标记防止后续 setTracks 覆盖 ASR 选中态
    setUserPickedASR(true);
    if (!isASRActive()) {
      const asrBtn = _root.querySelector('#beaver-asr-toggle');
      if (asrBtn) {
        const rect = asrBtn.getBoundingClientRect();
        toggleASR(rect.left, rect.top);
      } else {
        toggleASR(0, 0);
      }
    }
  } else {
    log('selectASRTrackAndContinue: 缓存完整(coverage=' + coverage.toFixed(2) + '), 仅选中 ASR 轨道');
  }
}
