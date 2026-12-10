// ============================================================
// 文件职责：视频控制器启动主流程（src/content/vc/controller.js）
// 内容：startVideoController（启动入口：设置读取 -> waitForVideo ->
//   sidebar 骨架 -> 字幕获取（B站/YouTube/generic）-> 轨道优先级填充）、
//   reviveSidebarIfPossible（侧栏复活通道）、getSettings、isSupportedPage、
//   removeExistingSidebar、PLATFORM 常量、_requestId 换集竞态保护、
//   _storageListenerRegistered storage.onChanged 监听注册。
// 本地状态（仅本模块使用）：_storageListenerRegistered/_requestId/PLATFORM；
//   跨模块状态（started/currentPlatform/lastInitUrl/lastInitKey）统一存于
//   ./state.js 的 vcState；视频检测与换集监听（waitForVideo/waitForVideoReady/
//   observeVideoChange）在 ./video-detect.js。
// 受控循环 import 说明：本模块 import ./video-detect.js，video-detect.js 反向
//   import 本模块的 startVideoController（triggerReloadGlobal 换集重启用）。
//   两端均为函数声明（提升后可用），顶层不在模块加载时调用对方导出函数，
//   运行时调用安全，无 TDZ 风险（项目先例：vs/* 子模块与 video-sidebar.js 门面）。
// ============================================================

import { getBilibiliSubtitles, fetchBilibiliTrack, getYouTubeSubtitles, fetchYouTubeTrack } from '../../lib/subtitle/index.js';
import { startOverlay, stopOverlay, setOverlayEnabled, setRankThreshold, setRankThresholdMax, setMyWordsLists } from '../subtitle-overlay.js';
import { startSidebar, updateSubtitles, showNoSubtitle, setTracks, destroySidebar, loadASRCacheIfAny, loadASRCacheWithCoverage, selectASRTrackAndContinue, currentVideoKey, isASRActive, setUserPickedTrack, setUserPickedASR } from '../video-sidebar.js';
import { vcState } from './state.js';
import { waitForVideo, waitForVideoReady, observeVideoChange } from './video-detect.js';
// 停用规则（Deactivate）抑制表——匹配/存储唯一来源 lib/deactivate.js，
//   本模块按「视频侧栏/视频叠加字幕」两位组合编排启动内容。
import { suppressionFor } from '../../lib/deactivate.js';
// 20261014 用户令"给用户看的一并走 i18n"：catch 里的错误提示随 UI 语言
import { t } from '../../lib/i18n.js';

// storage.onChanged 监听器必须注册在 startVideoController 开头（若放在字幕处理之后，
// 字幕为空/失败走 autoStartASR 提前 return，监听器永不注册，popup 切换 Subtitle Hints
// 完全无效），且用 flag 防重复。
let _storageListenerRegistered = false;

const PLATFORM = {
  BILIBILI: 'bilibili',
  YOUTUBE: 'youtube',
  GENERIC: 'generic'  // 多站支持，无公开字幕API的站点
};

// 用户反馈"字幕乱贴，不是一个视频"。
// 根因：SPA 换集时旧 startVideoController 仍在 await subtitlesPromise，
// 新 startVideoController 已开始，旧字幕后到达会覆盖新字幕（竞态）。
// 每次startVideoController 递增 _requestId，字幕到达后检查 ID 是否匹配，
// 不匹配则丢弃（过期字幕）。triggerReload 触发的新请求 ID 更大，旧请求被作废。
let _requestId = 0;

// 用户批复"事件驱动重拉"：YouTube timedtext 捕获监听的当前 handler。
//   每轮 startVideoController 注册本轮 handler 前先移除上一轮的（闭包绑定本轮
//   video/settings/sup/myRequestId），换集重入不累积监听器。
let _ttLastHandler = null;

// 抑制组合键（视频侧栏/叠加字幕两位布尔串）——startVideoController
// 每次启动刷新；deactivateRules 变化时与新组合比较，不同即清场重编排。
let _lastSupKey = '';
function _supKey(sup) {
  return (sup.videoSidebar ? '1' : '0') + (sup.overlay ? '1' : '0');
}

/** 读取设置 */
function getSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get({
      rankThreshold: 5000,   // 用户："改回原来的5000-∞"
      rankThresholdMax: 0,   // 词频范围上界，0/缺省=不限制（默认全表频段）
      // 缺键会让 subtitle-overlay 真值守卫不清空但也从不 setMyWords（My Words 过滤失效）
      myWords: { new: [], known: [] },
      learnLanguage: 'en',   // 所学语言（默认选轨唯一依据，20261029 裁定）
      meaningLanguage: 'zh',   // 释义语言
      uiLanguage: 'en',      // 界面语言（不参与选轨）
      sidebarEnabled: true,  // 侧栏开关，默认显示
      annotateRepeat: false  // overlay-only 模式直启 overlay 时透传注释重复生词开关
    }, resolve);
  });
}

// 2026-10-05（用户："改了语言，并不生效，还是按照英语扫"）：学习语言切换 → 重拉字幕轨。
//   根因：startVideoController 是一次性拉取，settings.learnLanguage 被本轮闭包固定，
//   popup 改语言后侧栏仍显示旧语言轨道（词典/侧栏注释层已各自跟随，唯独字幕轨不换）。
//   落点复用 ttHandler：侧栏 updateSubtitles / overlay-only startOverlay（自清场可重入）。
//   20261029 裁定后重拉语义：新语言无 learn 轨（pickedIndex=-1）→ 清旧语言字幕 +
//   下拉刷新（旧语言继续扫词违背"不是用户选定的语言就不应该注释"）。
//   防抖/竞态：_langPullSeq 丢弃连续切换的过期拉取；_requestId 校验丢弃换集后旧拉取。
let _langPullSeq = 0;
async function rePullSubtitlesForLang() {
  const seq = ++_langPullSeq;
  const reqAtStart = _requestId;
  try {
    if (isASRActive()) return;
    const settings = await getSettings();   // 闭包内 settings 已过期，重取新语言
    const video = await waitForVideo();
    let result = null;
    if (vcState.currentPlatform === PLATFORM.YOUTUBE) {
      result = await getYouTubeSubtitles(settings.learnLanguage);
    } else if (vcState.currentPlatform === PLATFORM.BILIBILI) {
      result = await getBilibiliSubtitles(settings.learnLanguage);
    } else {
      return;   // generic 无官方轨，语言切换只影响注释层（已由侧栏自身处理）
    }
    if (seq !== _langPullSeq || reqAtStart !== _requestId) return;   // 过期拉取丢弃
    const sup = await suppressionFor(location);
    const subs = result ? (Array.isArray(result) ? result : (result.subtitles || [])) : [];
    if (!subs.length) {
      // 20261029 裁定：pickedIndex=-1（无 learn 轨）= 明确"不启用"信号——旧语言
      //   字幕继续扫词违背裁定，清空并刷新下拉（轨道列表留下拉手选、选中态空白）。
      //   result=null（获取失败）或 pickedIndex>=0（命中但内容暂空）仍保留现状防误清。
      if (result && !Array.isArray(result) && result.pickedIndex === -1 && !sup.videoSidebar) {
        setUserPickedTrack(null);
        setUserPickedASR(false);
        await updateSubtitles([]);
        if (result.tracks && result.tracks.length) {
          const fetchFn = (vcState.currentPlatform === PLATFORM.BILIBILI) ? fetchBilibiliTrack : fetchYouTubeTrack;
          setTracks(result.tracks, -1, fetchFn);
        }
      } else {
        console.log('[VocabRadar][video-controller] 语言切换重拉无字幕，保留现状（ASR/无字幕兜底不变）');
      }
      return;
    }
    console.log('[VocabRadar][video-controller] 学习语言切换 → 重拉轨道成功: ' + subs.length + ' 条 (' + settings.learnLanguage + ')');
    if (!sup.videoSidebar) {
      // 改语言=用户主动重置，旧手选轨道失效（新语言按 learn 层重新定轨）；
      //   且此前重拉只 updateSubtitles 不动下拉，下拉选中态 stale（仍显示旧轨）。
      //   先 updateSubtitles（自动链看到字幕即空转）再 setTracks 刷新下拉。
      setUserPickedTrack(null);
      setUserPickedASR(false);  // 同理清 ASR 手选标记，防下拉保持 ASR 而内容已换官方轨
      await updateSubtitles(subs);
      if (result.tracks && result.tracks.length && Number.isInteger(result.pickedIndex)) {
        const fetchFn = (vcState.currentPlatform === PLATFORM.BILIBILI) ? fetchBilibiliTrack : fetchYouTubeTrack;
        setTracks(result.tracks, result.pickedIndex, fetchFn);
      }
    } else {
      // overlay-only（侧栏被停）：startOverlay 自带清场重启，重复调用安全
      startOverlay(video, subs, {
        rankThreshold: settings.rankThreshold,
        rankThresholdMax: settings.rankThresholdMax,
        myWords: settings.myWords,
        enabled: true,
        annotateRepeat: settings.annotateRepeat === true
      });
    }
  } catch (e) {
    console.warn('[VocabRadar][video-controller] 语言切换重拉异常:', e);
  }
}

/** 判断当前页面是否为本扩展支持的目标视频页
 * 用户要求"处理不了的视频不显示窗口，参照videoseek"。
 * 非目标页面（B站番剧/首页/空间、YouTube非watch页）不注入侧栏，避免"现眼"。
 * B站普通视频页 /video/BVxxx 或 /video/avxxx 支持；番剧 /bangumi/ 不支持。
 * **B站直播 live.bilibili.com/<room>（含 /blanc/<room>）2026-12-09 起支持**：
 *   直播无官方字幕轨，注入侧栏只是为了提供 🎤 实时 ASR（P1，docs/plan-实时字幕.md）。
 * YouTube 仅 /watch 页支持；首页/搜索/频道/shorts 等不支持。
 */
function isSupportedPage(platform) {
  const path = location.pathname;
  if (platform === PLATFORM.BILIBILI) {
    // 直播域名与正片不同域：live.bilibili.com/<房间号>
    if (location.hostname.endsWith('live.bilibili.com')) {
      return /^\/(\d+|blanc\/\d+|blackboard\/\d+)(\/|$)/.test(path);
    }
    return /\/video\/(BV[\w]+|av\d+)/i.test(path);
  }
  if (platform === PLATFORM.YOUTUBE) {
    return /\/(watch|shorts)($|\?|\/)/i.test(path);
  }
  // generic 平台（TikTok/抖音/小红书/X/FB/IG/流媒体）
  //   无统一 URL 模式判定视频页，放宽为"只要有 video 元素就支持"，
  //   由 waitForVideo 超时兜底（15秒无 video 则不注入侧栏）。
  if (platform === PLATFORM.GENERIC) {
    return true;
  }
  return false;
}

/** 清理已存在的侧栏（SPA 从视频页导航到非视频页时调用）
 * 必须调用 destroySidebar 而非简单 remove，
 * 否则 reinjectGuard 的 MutationObserver 会重新插入已移除的 _root。
 */
function removeExistingSidebar() {
  try {
    destroySidebar();
  } catch (e) {
    console.warn('[VocabRadar][video-controller] 销毁侧栏失败:', e);
  }
}

/**
 * 召唤复活视频侧栏
 * YouTube/B站正片页上若侧栏因任何原因缺席（DOM 被 SPA 重渲染吞掉、
 *   重插失败等），startVideoController 会因 isSupportedPage 通过但 vcState.started（原 _started）守卫
 *   直接 return--用户点悬浮球/🎬 按钮毫无反应，整页"啥都没有"。
 *   此处提供显式复活通道：侧栏还在 DOM 就按状态机语义恢复（清 userClosed +
 *   unified-open 展开）；真缺席则重置启动状态强制重启控制器。
 * @param {string} platform 'bilibili' | 'youtube' | 'generic'
 */
export function reviveSidebarIfPossible(platform) {
  try {
    const vsb = document.querySelector('#beaver-sidebar');
    if (vsb && document.contains(vsb)) {
      // ✕ 关闭残留标记：复活路径统一清除（与 wireUnifiedFormEvents 语义一致）
      if (vsb.dataset && vsb.dataset.userClosed) {
        try { delete vsb.dataset.userClosed; } catch (_) { /* ignore */ }
      }
      window.dispatchEvent(new CustomEvent('beaver-unified-open', { detail: { form: 'video' } }));
      return;
    }
    console.log('[VocabRadar][video-controller] 视频侧栏缺席，强制重启控制器:', platform, location.href);
    stopOverlay();
    vcState.started = false;
    vcState.lastInitUrl = '';
    vcState.lastInitKey = null;
    startVideoController(platform).catch((e) => {
      console.warn('[VocabRadar][video-controller] 复活视频侧栏失败:', e);
    });
  } catch (e) {
    console.warn('[VocabRadar][video-controller] reviveSidebarIfPossible 异常:', e);
  }
}

/**
 * 启动视频控制器
 * @param {string} platform 'bilibili' | 'youtube'
 */
export async function startVideoController(platform) {
  if (vcState.started) return;

  // 先读本页停用规则抑制组合——「视频侧栏」+「视频叠加字幕」全停
  // 即尽量不活动：清场（拆侧栏/停 overlay）后返回，仅保留 observeVideoChange
  // （幂等 history hook），SPA 换集回来时重跑本函数重新按规则编排。
  const sup = await suppressionFor(location);
  _lastSupKey = _supKey(sup);
  if (sup.videoSidebar && sup.overlay) {
    console.log('[VocabRadar][video-controller] 停用规则：视频侧栏+叠加字幕全停，本页视频链路不启动:',
      location.href, '规则=', sup.matchedPats.join(','));
    removeExistingSidebar();
    try { stopOverlay(); } catch (_) { /* ignore */ }
    vcState.started = false;
    observeVideoChange();
    return;
  }

  // 用户反馈"有的视频中没出现侧栏"：
  // 根因：从非视频页（B站首页/搜索/频道）SPA 导航到视频页时，首次 startVideoController
  //   因 isSupportedPage 返回 false 直接 return，history hook 未注册。SPA 导航到视频页后
  //   URL 变化但无监听器触发，侧栏不出现。
  // 1) vcState.currentPlatform 赋值移到 isSupportedPage 检查之前；
  //    2) 非目标页面也注册 history hook（幂等），确保 SPA 导航到视频页时能触发；
  //    3) triggerReloadGlobal 去掉 if(!started) return，改为根据当前 URL 决定启动/清理。
  vcState.currentPlatform = platform;  // 供 triggerReloadGlobal 用（无论是否目标页都赋值）

  // 用户要求"处理不了的视频不显示窗口，参照videoseek"。
  // 非目标页面不注入侧栏，避免在番剧/直播/首页等页面"现眼"。
  // SPA 导航到非目标页时，清理已存在的侧栏。
  if (!isSupportedPage(platform)) {
    console.log('[VocabRadar][video-controller] 非目标视频页，不注入侧栏:', location.href);
    removeExistingSidebar();
    // 非目标页也注册 history hook，确保 SPA 导航到视频页时能触发
    observeVideoChange();
    return;
  }

  vcState.started = true;
  vcState.lastInitUrl = location.href;  // 记录当前 URL，供 triggerReloadGlobal 比较检测 loadstart 误触发
  vcState.lastInitKey = currentVideoKey(); // 视频稳定标识（bv/v/p/cid 组合），伪换集过滤基准
  const myRequestId = ++_requestId;
  console.log('[VocabRadar][video-controller] startVideoController 请求 ID:', myRequestId, 'URL:', location.href);

  // 用户反馈「依旧不能识别视频切换」：observeVideoChange()（注册 history hook 检测换集）
  //   此前只在字幕成功/通用路径调用，字幕失败/无字幕/空字幕等提前 return 的路径均未注册
  //   -> 首个视频无字幕时 hook 永不注册，后续换集无法检测。
  //   在 vcState.started=true 后立即注册（幂等），覆盖所有成功/失败路径。
  observeVideoChange();

  try {
    const settings = await getSettings();
    const video = await waitForVideo();

    // 提前注册 + flag 防重复（理由见模块顶部说明）
    if (!_storageListenerRegistered) {
      _storageListenerRegistered = true;
      chrome.storage.onChanged.addListener((changes) => {
        if (changes.rankThreshold) {
          setRankThreshold(changes.rankThreshold.newValue);
        }
        // 词频上界变化 → 清缓存重渲染（词频范围，key rankThresholdMax）
        if (changes.rankThresholdMax) {
          setRankThresholdMax(changes.rankThresholdMax.newValue);
        }
        // My Words（用户生词/熟词表）变化 → 清缓存重渲染
        if (changes.myWords) {
          const _mw = changes.myWords.newValue || {};
          setMyWordsLists(_mw.new, _mw.known);
        }
        // 用户在 popup 切换侧栏开关时，实时显示/隐藏侧栏。
        if (changes.sidebarEnabled) {
          import('../video-sidebar.js').then(({ showSidebar, hideSidebar }) => {
            if (changes.sidebarEnabled.newValue) showSidebar();
            else hideSidebar();
          }).catch(() => { /* ignore */ });
        }
        // 停用规则变化——抑制组合与当前编排不一致时清场重编排：
        //   destroySidebar 内含停 ASR/停 overlay/拆 observer，随后
        //   startVideoController 按新抑制表重建（全停则入口分支直接返回）。
        //   组合未变（同两位）则忽略——四大功能开关各自既有监听不受影响。
        if (changes.deactivateRules) {
          suppressionFor(location).then((sup2) => {
            const key2 = _supKey(sup2);
            if (key2 === _lastSupKey) return;
            _lastSupKey = key2;
            console.log('[VocabRadar][video-controller] 停用规则组合变化，重新编排视频链路:', key2);
            try { destroySidebar(); } catch (_) { /* ignore */ }
            try { stopOverlay(); } catch (_) { /* ignore */ }
            vcState.started = false;
            startVideoController(vcState.currentPlatform || 'generic').catch((e) => {
              console.warn('[VocabRadar][video-controller] 规则变化重编排失败:', e);
            });
          }).catch(() => { /* ignore */ });
        }
        // 学习语言变化 → 重拉字幕轨（2026-10-05，见 rePullSubtitlesForLang 处说明）
        if (changes.learnLanguage) {
          rePullSubtitlesForLang();
        }
      });
      console.log('[VocabRadar][video-controller] storage.onChanged 监听器已注册');
    }

    // 检测到 video 立即启动 sidebar 骨架（B站/YouTube），与字幕获取并行
    // subtitleOverlay 已移除（用户要求「去掉字幕提示」），侧栏始终创建并显示，
    //   用户可用 ✕ 按钮手动关闭；根据 sidebarEnabled 决定初始可见性——
    //   sidebarEnabled=false 时 hidden=true，侧栏创建但 display:none。
    // 「视频侧栏」被停用规则命中时不建侧栏——若「视频叠加字幕」
    //   允许（能走到这里必然允许，全停在函数入口已返回），后续走 overlay-only
    //   分支把字幕直接喂给 subtitle-overlay（见字幕结果处理处）。
    const sidebarHidden = settings.sidebarEnabled === false;
    // 用户报"视频侧栏依旧不可见"：deactivate.js 语义 sup.videoSidebar=true = 「视频侧栏」
    //   被停用；此前条件写反（被停时才建侧栏、未停时反而跳过），所有视频页都走
    //   "未停用"错误分支=永不注入侧栏。现在未停用（!sup.videoSidebar）才建侧栏；
    //   被停用才走 overlay-only（下方各分支）。
    if (!sup.videoSidebar) {
      startSidebar(video, { hidden: sidebarHidden }).catch((e) => console.error('[VocabRadar][video-controller] sidebar 骨架启动失败:', e));
    } else {
      // 停用规则命中：不建侧栏，字幕结果处理处按 overlay-only 分支直接喂叠加字幕
      console.log('[VocabRadar][video-controller] 停用规则：视频侧栏被停用，仅叠加字幕模式（规则=', sup.matchedPats.join(','), '）');
    }

    // generic 平台（TikTok/抖音/小红书/X/FB/IG/流媒体）无公开字幕API，
    //   跳过字幕获取，直接走无字幕分支（先尝试 ASR 缓存，无缓存才显示"无字幕"提示）。
    //   用户确认范围「侧栏+ASR无字幕获取」。
    if (platform === PLATFORM.GENERIC) {
      // 侧栏被停时 generic 无字幕来源（公开字幕 API 缺失，ASR 采集在侧栏内），
      //   overlay-only 模式无从取字幕，视频链路到此为止（无界面）。
      // 被停用（sup.videoSidebar=true）才到此分支
      if (sup.videoSidebar) {
        console.log('[VocabRadar][video-controller] generic+侧栏被停用：无字幕来源，不启动叠加字幕');
        return;
      }
      try {
        await waitForVideoReady(video);
      } catch (e) {
        console.warn('[VocabRadar][video-controller] generic: video 未就绪, 降级继续:', e.message);
      }
      if (myRequestId !== _requestId) return;
      console.log('[VocabRadar][video-controller] generic 平台: 跳过字幕获取, 尝试 ASR 缓存');
      if (!await loadASRCacheIfAny()) {
        showNoSubtitle();
      }
      // observeVideoChange() 已在函数开头注册（幂等），此处不再重复
      return;
    }

    // 用户批复"事件驱动重拉"：YouTube timedtext 捕获信号 → 自动重拉。
    //   getYouTubeSubtitles 是一次性拉取：初始未开 CC（或轨道晚到）时失败返回 null，
    //   走 showNoSubtitle/ASR 兜底后永不再试；用户随后点开 CC，播放器请求 timedtext 被
    //   page-fetch.js 捕获（youtube-fetcher 广播 vr-timedtext-captured），此前该信号
    //   无人消费——侧栏永远"无字幕"。修法：监听信号重拉轨道，拿到字幕即 updateSubtitles
    //   （其内部自动同步 overlay）。防风暴：每视频轮次限 3 次；字幕已在手（_subOk）/
    //   ASR 运行中不重拉。换集重入：移除上一轮 handler 注册本轮（闭包绑定本轮
    //   video/settings/sup/myRequestId），过期轮次请求直接丢弃。
    //   20261031 用户裁定追加「就绪后重拉+定时兜底」：初始拉取失败（播放器晚就绪/
    //   广告/全路失败）后由 scheduleAutoRepull 自动重试（各"无字幕"终态处调用），
    //   不再依赖用户点 CC（开源先例：AlwaysCC/subtitle.im 均为就绪后持续重试模式）。
    let _subOk = false;        // 本轮字幕是否已成功上屏（侧栏/overlay-only 直启/ASR 缓存）
    let _ttRetryCount = 0;     // 本轮重拉计数（每轮限 3 次）
    let _repullTimers = [];    // 定时兜底句柄（上屏即清；换集由 myRequestId 守卫拦截）
    let scheduleAutoRepull = null; // 就绪后重拉调度器（YouTube 分支赋值；B站不调度保持 null）
    if (platform !== PLATFORM.BILIBILI) {
      if (_ttLastHandler) {
        try { window.removeEventListener('vr-timedtext-captured', _ttLastHandler); } catch (_) { /* ignore */ }
      }
      // 重拉主体（捕获信号与定时兜底共用）：守卫→计数→重拉→上屏；成功即清定时兜底
      const doRepull = async (why) => {
        try {
          if (myRequestId !== _requestId) return;   // 过期轮次（换集后双保险）
          if (_subOk || isASRActive()) return;       // 字幕已在手/ASR 运行中，不重拉
          if (_ttRetryCount >= 3) return;            // 每视频限 3 次防风暴
          _ttRetryCount += 1;
          console.log('[VocabRadar][video-controller] ' + why + ' → 重拉 YouTube 轨道（第 ' + _ttRetryCount + '/3 次）');
          const result2 = await getYouTubeSubtitles(settings.learnLanguage);
          if (myRequestId !== _requestId) return;    // 重拉期间换集，丢弃
          const subs2 = result2 ? (Array.isArray(result2) ? result2 : (result2.subtitles || [])) : [];
          if (!subs2.length) {
            console.log('[VocabRadar][video-controller] 重拉仍无字幕，等待下次捕获信号');
            return;
          }
          console.log('[VocabRadar][video-controller] 重拉成功: ' + subs2.length + ' 条 → 自动填充');
          if (!sup.videoSidebar) {
            await updateSubtitles(subs2);
            _subOk = true;
          } else {
            // overlay-only（侧栏被停）：无字幕时 overlay 未启动，此处首启（startOverlay 自带清场重启，重复调用安全）
            startOverlay(video, subs2, {
              rankThreshold: settings.rankThreshold,
              rankThresholdMax: settings.rankThresholdMax,
              myWords: settings.myWords,
              enabled: true,
              annotateRepeat: settings.annotateRepeat === true
            });
            _subOk = true;
          }
          // 第574次：上屏后同步轨道下拉——初始列表为空/backend 占位时，重拉拿到
          //   新列表（原生轨或"原生轨+追加 backend 轨"）应刷新，防"下拉与面板内容
          //   脱节"。手选/ASR/OCR 选中态由 setTracks 内部保护恢复；面板已有字幕时
          //   其自动加载链首轮即空转（_subtitles.length>0 直接 return）。
          if (result2 && Array.isArray(result2.tracks) && result2.tracks.length
              && Number.isInteger(result2.pickedIndex) && result2.pickedIndex >= 0) {
            setTracks(result2.tracks, result2.pickedIndex,
              (vcState.currentPlatform === PLATFORM.BILIBILI) ? fetchBilibiliTrack : fetchYouTubeTrack);
          }
          _repullTimers.forEach(clearTimeout);
          _repullTimers = [];
        } catch (e) {
          console.warn('[VocabRadar][video-controller] timedtext 重拉异常:', e);
        }
      };
      const ttHandler = () => { doRepull('timedtext 捕获信号'); };
      _ttLastHandler = ttHandler;
      window.addEventListener('vr-timedtext-captured', ttHandler);
      console.log('[VocabRadar][video-controller] timedtext 捕获监听已注册（点开 CC 自动发现字幕）');
      // 20261031 用户裁定「就绪后重拉+定时兜底」：视频已就绪（waitForVideoReady 已
      //   await 过）立即重拉一次，未果 10s/25s 再试——与捕获信号共享 3 次上限与
      //   _subOk/isASRActive 守卫。防重入：兜底句柄已在即短路（多终态调度点幂等）。
      scheduleAutoRepull = () => {
        if (myRequestId !== _requestId || _subOk || isASRActive()) return;
        if (_repullTimers.length) return;
        doRepull('初始失败自动重拉(就绪后)');
        _repullTimers.push(setTimeout(() => doRepull('定时兜底+10s'), 10000));
        _repullTimers.push(setTimeout(() => doRepull('定时兜底+25s'), 25000));
      };
    } else {
      // B站镜像（20261018 用户批"要"：补齐 B站字幕捕获重试）：page-fetch.js 捕获
      // 播放器自己的 wbi/v2 / 字幕 JSON（bilibili-fetcher 广播 vr-bili-subtitle-captured）。
      // 未点开 CC 时自动链直拉列表为空 → 走 ASR/云端兜底后永不再试；用户点开 CC
      // 播放器请求字幕被捕获 → 事件驱动重拉（重拉内部回查页面缓存，cues 直用）。
      // 防风暴/换集/已在手 口径与 YouTube 完全一致
      if (_ttLastHandler) {
        try { window.removeEventListener('vr-bili-subtitle-captured', _ttLastHandler); } catch (_) { /* ignore */ }
      }
      const biliHandler = async () => {
        try {
          if (myRequestId !== _requestId) return;
          if (_subOk || isASRActive()) return;
          if (_ttRetryCount >= 3) return;
          _ttRetryCount += 1;
          console.log('[VocabRadar][video-controller] B站字幕捕获信号 → 重拉轨道（第 ' + _ttRetryCount + '/3 次）');
          const result2 = await getBilibiliSubtitles(settings.learnLanguage);
          if (myRequestId !== _requestId) return;
          const subs2 = result2 ? (Array.isArray(result2) ? result2 : (result2.subtitles || [])) : [];
          if (!subs2.length) {
            console.log('[VocabRadar][video-controller] B站重拉仍无字幕，等待下次捕获信号');
            return;
          }
          console.log('[VocabRadar][video-controller] B站重拉成功: ' + subs2.length + ' 条 → 自动填充');
          if (!sup.videoSidebar) {
            await updateSubtitles(subs2);
            _subOk = true;
          } else {
            startOverlay(video, subs2, {
              rankThreshold: settings.rankThreshold,
              rankThresholdMax: settings.rankThresholdMax,
              myWords: settings.myWords,
              enabled: true,
              annotateRepeat: settings.annotateRepeat === true
            });
            _subOk = true;
          }
          // 第574次：同 YouTube doRepull——上屏后同步轨道下拉，防下拉与面板脱节
          if (result2 && Array.isArray(result2.tracks) && result2.tracks.length
              && Number.isInteger(result2.pickedIndex) && result2.pickedIndex >= 0) {
            setTracks(result2.tracks, result2.pickedIndex, fetchBilibiliTrack);
          }
        } catch (e) {
          console.warn('[VocabRadar][video-controller] B站重拉异常:', e);
        }
      };
      _ttLastHandler = biliHandler;
      window.addEventListener('vr-bili-subtitle-captured', biliHandler);
      console.log('[VocabRadar][video-controller] B站字幕捕获监听已注册（点开 CC 自动发现字幕）');
    }

    // waitForVideoReady 与字幕获取并行：字幕获取不依赖 video.duration
    // 超时降级：video 未就绪仍继续取字幕（overlay 跳转可能延迟，但 sidebar 字幕可显示）
    // 默认选轨仅 learn 层（20261029 裁定：语言对最高优先）：两平台同参对齐
    const subtitlesPromise = (platform === PLATFORM.BILIBILI)
      ? getBilibiliSubtitles(settings.learnLanguage)
      : getYouTubeSubtitles(settings.learnLanguage);

    try {
      await waitForVideoReady(video);
    } catch (e) {
      console.warn('[VocabRadar][video-controller] video 未就绪, 降级继续取字幕:', e.message);
    }

    // 获取字幕（已与 waitForVideoReady 并行）
    // 用户反馈"一直转圈圈加载"：subtitlesPromise 抛异常时被外层 try-catch 捕获但只
    // console.error，未调 showNoSubtitle()，侧栏永远停在加载态。单独 try-catch 包裹
    // subtitlesPromise，异常时调用 showNoSubtitle() 清除加载态。
    let result;
    try {
      result = await subtitlesPromise;
    } catch (e) {
      console.error('[VocabRadar][video-controller] 字幕获取失败:', e);
      // 过期请求的错误也丢弃，避免覆盖新请求的 loading 态
      if (myRequestId !== _requestId) {
        console.log('[VocabRadar][video-controller] 过期请求(换集)，丢弃字幕获取失败');
        return;
      }
      // overlay-only（侧栏被停）——无侧栏可显示错误/ASR 兜底，直接放弃；被停用才到此分支
      if (sup.videoSidebar) {
        console.log('[VocabRadar][video-controller] overlay-only：字幕获取失败，调度自动重拉');
        if (scheduleAutoRepull) scheduleAutoRepull();
        return;
      }
      // 用户反馈"语音识别为啥一直选中，哪怕是刷新网页"：此前无字幕时自动启动 ASR
      // （autoStartASR），每次刷新都自动选中语音识别按钮。现不自动启动 ASR，显示
      // "无字幕"提示，用户可手动点击 🎤 按钮启动；无字幕时先尝试加载 ASR 缓存（若有），
      // 无缓存才显示提示。
      if (await loadASRCacheIfAny()) {
        _subOk = true;   // ASR 缓存已上屏，timedtext 重拉不再触发
      } else {
        showNoSubtitle();
      }
      // 20261031 自动重拉：缓存未命中/无字幕终态后调度兜底（缓存命中时 _subOk 已短路）
      if (scheduleAutoRepull) scheduleAutoRepull();
      return;
    }

    // 换集竞态保护：旧请求的字幕到达时，若已换集（ID 不匹配），直接丢弃，
    // 绝不调 updateSubtitles 覆盖新视频的字幕。
    if (myRequestId !== _requestId) {
      console.log('[VocabRadar][video-controller] 字幕到达但已换集，丢弃过期字幕:', result?.length || 0, '条');
      return;
    }

    if (!result) {
      console.warn('[VocabRadar][video-controller] 该视频无字幕');
      // overlay-only（侧栏被停）——无字幕即无叠加内容，不触侧栏 ASR 兜底；被停用才到此分支
      if (sup.videoSidebar) {
        console.log('[VocabRadar][video-controller] overlay-only：该视频无字幕，调度自动重拉');
        if (scheduleAutoRepull) scheduleAutoRepull();
        return;
      }
      // 不自动全量启动 ASR，避免每次刷新都自动识别；但缓存命中须与主路径同口径：
      // 加载缓存 + 覆盖率不足自动续识别（20261029 修复：旧 loadASRCacheIfAny 只加载
      // 不续识别，字幕停在缓存末尾，后半视频无字幕行，生词扫描"扫到一半就不扫了"）。
      try {
        const asrResult = await loadASRCacheWithCoverage();
        if (asrResult.loaded) {
          console.log('[VocabRadar][video-controller] ASR 缓存命中(无字幕视频), 优先加载 (coverage=' + asrResult.coverage.toFixed(2) + ')');
          selectASRTrackAndContinue(asrResult.coverage);
          _subOk = true;   // ASR 缓存已上屏，timedtext 重拉不再触发
        } else {
          showNoSubtitle();
        }
      } catch (e) {
        console.error('[VocabRadar][video-controller] ASR 缓存加载失败:', e);
        showNoSubtitle();
      }
      // 20261031 自动重拉：无字幕终态后调度兜底（缓存命中时 _subOk 已短路）
      if (scheduleAutoRepull) scheduleAutoRepull();
      return;
    }

    // overlay-only 模式（视频侧栏被停、叠加字幕允许）：字幕不进侧栏（无侧栏即无
    // ASR 兜底/轨道选择），直接喂 subtitle-overlay 渲染后返回；被停用
    //（sup.videoSidebar=true）才走 overlay-only 直启
    if (sup.videoSidebar) {
      const subs = Array.isArray(result) ? result : (result.subtitles || []);
      if (!subs.length) {
        console.log('[VocabRadar][video-controller] overlay-only：字幕为空，无叠加内容');
        return;
      }
      try {
        startOverlay(video, subs, {
          rankThreshold: settings.rankThreshold,
          rankThresholdMax: settings.rankThresholdMax,
          myWords: settings.myWords,
          enabled: true,
          annotateRepeat: settings.annotateRepeat === true
        });
        console.log('[VocabRadar][video-controller] overlay-only：叠加字幕已启动（', subs.length, '条）');
        _subOk = true;   // 叠加字幕已在手，timedtext 重拉不再触发
      } catch (e) {
        console.error('[VocabRadar][video-controller] overlay-only 启动失败:', e);
      }
      return;
    }

    // 两平台统一返回 {tracks, subtitles, pickedIndex}（pickedIndex=-1=无 learn 轨不启用）
    let subtitles, tracks = null, pickedIndex = -1;
    if (Array.isArray(result)) {
      subtitles = result;
    } else {
      subtitles = result.subtitles;
      tracks = result.tracks;
      pickedIndex = result.pickedIndex;
    }

    // 用户要求"asr的结果要记住并且应当优先加载"：ASR 缓存 > learn 层选轨字幕 >
    // 选中轨重试 > 空。有 ASR 缓存时优先加载（不完整自动继续识别），
    // 无缓存才回退到普通字幕轨道。
    const fetchFn = (platform === PLATFORM.BILIBILI) ? fetchBilibiliTrack : fetchYouTubeTrack;

    try {
      // 1. 优先检查 ASR 缓存（用户要求"asr的结果要记住并且应当优先加载"）
      console.log('[VocabRadar][video-controller] 检查 ASR 缓存');
      const asrResult = await loadASRCacheWithCoverage();
      if (asrResult.loaded) {
        // 有 ASR 缓存：选 ASR 轨道，若不完整自动继续识别
        console.log('[VocabRadar][video-controller] ASR 缓存命中, 优先加载 (coverage=' + asrResult.coverage.toFixed(2) + ')');
        setTracks(tracks, tracks ? tracks.length : 0, fetchFn);
        selectASRTrackAndContinue(asrResult.coverage);
        _subOk = true;   // ASR 缓存已上屏，timedtext 重拉不再触发
      } else if (subtitles && subtitles.length > 0) {
        // 2. 无 ASR 缓存：直接用选轨（仅 learn 层）结果上屏。
        //    第421次废除本地 learnLanguage 二次匹配；20261029 裁定链收窄为仅
        //    learn 层（语言对最高优先，不是用户选定的语言就不应该注释）。
        console.log('[VocabRadar][video-controller] 使用默认选轨(learn层)字幕:', subtitles.length, '条, pickedIndex=', pickedIndex);
        await updateSubtitles(subtitles);
        _subOk = true;   // 字幕已上屏，timedtext 重拉不再触发
        setTracks(tracks, pickedIndex, fetchFn);
      } else if (tracks && tracks.length > 0 && fetchFn && Number.isInteger(pickedIndex) && pickedIndex >= 0) {
        // 3. 有轨道且链内已选中（pickedIndex>=0）但字幕为空：重试拉选中轨一次
        console.log('[VocabRadar][video-controller] 字幕为空, 重试 fetch 选中轨道 #' + pickedIndex);
        try {
          const newSubs = await fetchFn(tracks[pickedIndex]);
          if (newSubs && newSubs.length > 0) {
            await updateSubtitles(newSubs);
            _subOk = true;   // 字幕已上屏，timedtext 重拉不再触发
            setTracks(tracks, pickedIndex, fetchFn);
          } else {
            showNoSubtitle();
          }
        } catch (e) {
          console.error('[VocabRadar][video-controller] fetch 选中轨道失败:', e);
          showNoSubtitle();
        }
        // 20261031 自动重拉：选中轨字幕仍空/重试失败后调度兜底（成功上屏时 _subOk 已短路）
        if (scheduleAutoRepull) scheduleAutoRepull();
      } else if (tracks && tracks.length > 0) {
        // 4. pickedIndex=-1（无 learn 轨，20261029 裁定）：默认字幕不启用——
        //    不再 fetch 第一条（旧兜底违背"不是用户选定的语言就不应该注释"）。
        //    轨道列表仍进下拉（选中态空白）供手选，显示"无字幕"提示。
        console.log('[VocabRadar][video-controller] 无学习语言轨道, 不启用默认字幕（可下拉手选）');
        setTracks(tracks, -1, fetchFn);
        showNoSubtitle();
      } else {
        // 5. 啥都没有
        showNoSubtitle();
      }
    } catch (e) {
      console.error('[VocabRadar][video-controller] sidebar 填充失败:', e);
      // 用户反馈"有的视频你一直转转转还不自知"：此前 catch 只 console.error，未清
      // loading 态，侧栏永远停在转圈。现调用 showNoSubtitle 清除 loading 并显示错误提示。
      showNoSubtitle(t('vc.renderFail') + (e && e.message ? e.message : String(e)));
    }

    // observeVideoChange() 已在函数开头注册（幂等），此处不再重复
  } catch (e) {
    console.error('[VocabRadar][video-controller] 启动失败:', e);
    // 外层 catch 同样需清 loading，避免任何未预期异常导致永转
    try { showNoSubtitle(t('vc.startFail') + (e && e.message ? e.message : String(e))); } catch (_) { /* ignore */ }
  }
}
