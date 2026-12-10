// =============================================================================
// vs/bind-events.js —— 侧栏事件接线子模块
// -----------------------------------------------------------------------------
// 职责：bindEvents(options)——tab 切换、注释/详略/词单/设定浮层（引导/停用/
//       诊断菜单）、同步滚动开关、重置布局、底部按钮（复制/OCR/评论/learn/聊天）、
//       query 标签、语言浮层三语下拉、✕ 关闭、折叠、形态切换、视频叠加字幕开关、
//       ASR 开关、轨道选择、点击捕获诊断、喇叭/生词折叠事件委托。
// 状态接驳：_activeTab/_syncEnabled/_overlayRuleSup/_overlayEnabled 仍属门面，
//       经 setActiveTab/setSyncEnabled/getOverlayRuleSup/setOverlayEnabled 读写；
//       _asrActive 经 isASRActive() 读。
// 关系：依赖 ./build.js、./subtitle-renderer.js、./ocr.js、./asr-flow.js、
//       ./tracks.js、./actions.js、./sidebar-layout.js、./logger.js、
//       ../subtitle-overlay.js、../diag-window.js、../../lib/deactivate.js、
//       ../../lib/i18n.js；经受控循环 import 对门面——本模块顶层仅 import 与
//       函数声明，门面绑定调用仅在 bindEvents 函数体内发生（运行时安全）。
//       等价改写：函数顶 `const _root = getRoot();` 捕获本次接线的根（监听器
//       附着于该根的元素，根销毁即随元素卸载，事件不可再达，读取时点等价）。
// =============================================================================

import { getLang, setLang, t, UI_LANGS, LANG_NAMES } from '../../lib/i18n.js';
// 2026-10-29 三档语言列表：目标/释义语言下拉按 langListTier 档位渲染
//   （与引导页 guide.js / popup.js / ws/ui.js 同模式；中/大档经 SW WF_LANGS 运行时加载）
import { SMALL_LANGS, WF_TIERS, DEFAULT_WF_TIER } from '../../lib/langlists.js';

// WF_LANGS 成功结果缓存与在途请求去重（与 guide.js/popup.js/ws/ui.js 同模式；
//   content script 生命周期常驻，侧栏重建复用，失败清空允许重试）
let _wfTiers = null;
let _wfTiersPromise = null;
function tierLangMap(tier) {
  if (_wfTiers && _wfTiers[tier] && Object.keys(_wfTiers[tier]).length) return _wfTiers[tier];
  return (tier === DEFAULT_WF_TIER) ? SMALL_LANGS : null;   // 中/大档未加载返回 null
}
function requestWfTiers() {
  if (_wfTiersPromise) return _wfTiersPromise;
  _wfTiersPromise = new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: 'WF_LANGS' }, (r) => {
        if (chrome.runtime.lastError || !r || !r.ok || !r.tiers) { _wfTiersPromise = null; resolve(null); return; }
        _wfTiers = r.tiers;
        resolve(r.tiers);
      });
    } catch (e) { _wfTiersPromise = null; resolve(null); }
  });
  return _wfTiersPromise;
}
import { upsertDeactivateRule } from '../../lib/deactivate.js';
import { openDiagCenter } from '../diag-window.js';
import { setOverlayEnabled as overlaySetEnabled, setOverlayBilingual } from '../subtitle-overlay.js';
import { log } from './logger.js';
import { closeAllPopups } from './build.js';
import {
  setNoAnnotation, rerenderPanelOnly, setDetailMode, getDetailMode,
  rerenderSlotsFromCache, onWordListToggle, onCopy, onCommentClick,
  onChatClickVs
} from './subtitle-renderer.js';
import { onOcrClick } from './ocr.js';
import { toast } from './toast.js';
import { makeVideoKey } from './dom-utils.js';
import { toggleASR, stopASRInternal } from './asr-flow.js';
import { onTrackSelect } from './tracks.js';
import { speakWordVideo, runVideoQuery, onLearnClickVs } from './actions.js';
import {
  toggleSidebarCollapse, armAutoExpand, resetSidebarLayout,
  setSidebarCollapsedFlag, setHiddenByFormSwitch
} from './sidebar-layout.js';
import {
  getRoot, getActiveTab, setActiveTab, setSyncEnabled,
  getOverlayRuleSup, setOverlayEnabled, isASRActive
} from '../video-sidebar.js';

export function bindEvents(options = {}) {
  const _root = getRoot();
  // tab 切换：字幕 / 生词表 / query
  _root.querySelectorAll('.beaver-tab').forEach((tab) => {
    tab.addEventListener('click', (e) => {
      e.stopPropagation();
      _root.querySelectorAll('.beaver-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      setActiveTab(tab.dataset.tab);
      _root.querySelector('#beaver-subtitle-panel').classList.toggle('hidden', getActiveTab() !== 'subtitle');
      _root.querySelector('#beaver-word-panel').classList.toggle('hidden', getActiveTab() !== 'words');
      // mp 练习页改 query 标签（同文本侧栏：右键搜索卡片）
      _root.querySelector('#beaver-query-panel').classList.toggle('hidden', getActiveTab() !== 'query');
      // 标签页按钮分组：
      //   字母页(subtitle)：注释/详情/字幕样式；词汇页(words)：词表按钮；query 页：无工具栏
      _root.querySelectorAll('[data-tab-toolbar]').forEach((tb) => {
        tb.classList.toggle('hidden', tb.dataset.tabToolbar !== getActiveTab());
      });
    });
  });

  // Annotation 按钮（原 notes）：背景色表示选中（active=显示注释，非 active=不显示注释）
  // 用户要求"复选按钮用背景色改变表示选中而不是复选框"，
  //   "无注释改为注释，默认选中"。逻辑反转：按钮 active = 显示注释 = _noAnnotation=false。
  // 用户要求「notes 改称 Annotation」。仅改名，逻辑不变。
  const annotationBtn = _root.querySelector('#beaver-annotation');
  annotationBtn.addEventListener('click', () => {
    const isActive = annotationBtn.classList.toggle('active');
    setNoAnnotation(!isActive);  // active=显示注释 → _noAnnotation=false
    log('注释:', isActive ? '显示' : '隐藏');
    rerenderPanelOnly();
  });

  // Detail 按钮：详略切换。默认非 active=简略模式（注释跟在生词后不另起一行），
  //   active=详细模式（注释另起一行，老版本格式）。
  // 用户要求「之右是详略切换按钮，默认简略模式」。
  //   简略模式：注释直接跟在字幕正文中的生词后（高亮 span 之后），不另起一行。
  //   详细模式：注释独立成行（老版本格式）。
  // 用户反馈「点击 detail 并没有切换」。
  //   根因：此前 detail 点击调 rerenderPanelOnly，该函数清 _annotationsCache 后调 highlightCurrent，
  //   但 highlightCurrent 不重绘注释，rerenderSlotsFromCache 从已清的缓存取不到 anns，无重绘。
  //   detail 切换不需要清缓存（注释数据不变，仅渲染方式变），直接调 rerenderSlotsFromCache
  //   从现有缓存取 anns 重绘，立即应用新 _detailMode。
  const detailBtn = _root.querySelector('#beaver-detail');
  detailBtn.addEventListener('click', () => {
    setDetailMode(detailBtn.classList.toggle('active'));
    log('详略模式:', getDetailMode() ? '详细' : '简略');
    // 同步到 storage，视频内字幕（subtitle-overlay.js）监听并同步切换注释模式。
    // SSOT（20261029 裁定：一个定义只有一处来源）：场景各自持有唯一 key——
    //   侧栏=videoSidebarAnnMode、视频叠加=videoOverlayAnnMode；
    //   废弃兼容键 subtitleDetailMode 不再写入。
    try {
      chrome.storage.local.set({
        videoSidebarAnnMode: getDetailMode() ? 'detail' : 'side',
        videoOverlayAnnMode: getDetailMode() ? 'detail' : 'side'
      });
    } catch (_) { /* ignore */ }
    rerenderSlotsFromCache();
  });

  // 词单按钮：点击切换词单模式（只剩单词，移走所有注释）
  const exportBtn = _root.querySelector('#beaver-export');
  exportBtn.addEventListener('click', onWordListToggle);

  // 设定浮层
  // 用户："⋯改为下拉，点击选项后再跳转而不是点击...就跳转"——
  //   ⋯ 恢复下拉展开（先关其他浮层再 toggle 自身），
  //   引导页/诊断窗口降级为菜单项，点击选项才执行（诊断窗经 lib/main-text 懒加载，不影响首屏）。
  const settingsBtn = _root.querySelector('.beaver-settings-btn');
  const settingsPop = _root.querySelector('#beaver-settings-pop');
  settingsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const opening = !settingsPop.classList.contains('show');
    closeAllPopups();
    if (opening) settingsPop.classList.add('show');
  });
  // 菜单项：打开引导页（原 ⋯ 直跳行为降级至此）
  _root.querySelector('#beaver-guide-item').addEventListener('click', (e) => {
    e.stopPropagation();
    closeAllPopups();
    try {
      chrome.runtime.sendMessage({ type: 'OPEN_GUIDE' });
      log('⋯菜单 → 打开引导页');
    } catch (err) {
      log('⋯菜单 打开引导页失败：' + String(err && err.message || err));
    }
  });
  // 菜单项：停用本站（默认单停「网页提示」——用户裁定
  //   "设定抑制默认是抑制网页提示，不是所有"）：写当前域 hint 停用规则，规则写入即经
  //   storage.onChanged 撤本页高亮/侧注（视频页上 text-hint 同样在跑）；视频侧栏自身
  //   与其余三项不受影响，随后跳引导页停用栏（地址=当前域名）供改范围与勾选四项。
  _root.querySelector('#beaver-deactivate-item').addEventListener('click', async (e) => {
    e.stopPropagation();
    closeAllPopups();
    const pat = location.hostname;
    try {
      await upsertDeactivateRule(pat, { hint: true });
      log('⋯菜单 → 停用本站网页提示（' + pat + '）规则已写入');
    } catch (err) {
      log('⋯菜单 写停用规则失败：' + String((err && err.message) || err));
    }
    try {
      chrome.runtime.sendMessage({ type: 'OPEN_GUIDE', section: 'deactivate', pattern: pat });
      log('⋯菜单 → 打开引导页停用栏（' + pat + '）');
    } catch (err) {
      log('⋯菜单 打开引导页失败：' + String((err && err.message) || err));
    }
  });
  // 菜单项：诊断中心路由窗（由「正文提取诊断」改名而来）
  _root.querySelector('#beaver-diag-item').addEventListener('click', (e) => {
    e.stopPropagation();
    closeAllPopups();
    openDiagCenter().catch((err) => {
      log('⋯菜单 诊断打开失败：' + String(err && err.message || err));
    });
  });
  settingsPop.addEventListener('click', (e) => e.stopPropagation());
  _root.querySelector('#beaver-sync').addEventListener('change', (e) => {
    setSyncEnabled(e.target.checked);
  });
  // ↺ 重置位置与尺寸（见 buildSidebar 模板注释）
  const resetLayoutBtn = _root.querySelector('#beaver-reset-layout');
  if (resetLayoutBtn) resetLayoutBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    resetSidebarLayout();
    settingsPop.classList.remove('show');
  });

  // 底部按钮：点击即触发
  const btnCopy = _root.querySelector('#beaver-copy');
  const btnOcr = _root.querySelector('#beaver-ocr');
  const btnComment = _root.querySelector('#beaver-comment');
  // 底部 learn 按钮（🎯）——导入视频草稿并跳转网站学习页该卷轴详情页（/learn?id=，20261018 裁定）
  const btnLearn = _root.querySelector('#beaver-learn-btn');
  const btnChat = _root.querySelector('#beaver-chat');
  btnCopy.addEventListener('click', onCopy);
  btnOcr.addEventListener('click', onOcrClick);
  btnComment.addEventListener('click', onCommentClick);
  if (btnLearn) btnLearn.addEventListener('click', onLearnClickVs);
  if (btnChat) btnChat.addEventListener('click', onChatClickVs);

  // P5 评价（20261018 用户定稿）：👍👎 占复制原位（复制挪第二排），点开在 footer
  // 两排间展开评价行——左踩/中五星/右赞，赞=五星、踩=一星（再点取消）。
  // 仅云端共享版本可评：SW cloud-meta 查当前视频的云端行 id（消费落库/缓存的
  // subtitleId）；本地 ASR/官方轨道如实 toast 提示无可评价对象。票态经 SW 投票
  // 代理（subs-vote），响应即服务端计数——无乐观更新
  const btnVote = _root.querySelector('#beaver-vote');
  const voteRow = _root.querySelector('#beaver-vote-row');
  if (btnVote && voteRow) {
    const starsBox = voteRow.querySelector('#beaver-vote-stars');
    const btnUp = voteRow.querySelector('#beaver-vote-up');
    const btnDown = voteRow.querySelector('#beaver-vote-down');
    let voteSubId = null; // 当前视频可评的云端行 id（null=非云端版本）
    let myVote = 0;
    let myStars = 0;

    const sendVote = (payload) => new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'vocabradar:subs-vote', ...payload }, (res) => {
          const err = chrome.runtime.lastError; // 必须读，防未处理 lastError 告警
          resolve(err ? { ok: false, error: err.message } : (res || { ok: false, error: 'no-response' }));
        });
      } catch (e) { resolve({ ok: false, error: String(e && e.message || e) }); }
    });

    const renderStars = () => {
      // ⭐ 彩色 emoji（20261018 用户令"谁让你用 svg 了"——弃 SVG，emoji 本就着色；
      // 未点亮态 grayscale+低透明，点亮全彩）
      starsBox.innerHTML = [1, 2, 3, 4, 5].map((n) =>
        `<span class="beaver-vote-star${n <= myStars ? ' on' : ''}" data-n="${n}">⭐</span>`).join('');
      starsBox.querySelectorAll('.beaver-vote-star').forEach((el) => {
        el.addEventListener('click', () => {
          const n = Number(el.dataset.n);
          castVote({ stars: myStars === n ? 0 : n }); // 点同值清除；赞踩不动
        });
      });
      btnUp.classList.toggle('active', myVote === 1);
      btnDown.classList.toggle('active', myVote === -1);
    };

    const castVote = (ballot) => {
      if (!voteSubId) return;
      sendVote({ id: voteSubId, ...ballot }).then((res) => {
        if (!res || !res.ok) {
          console.warn('[VocabRadar][subs-vote] 投票失败:', res && res.error); // 恒可见（log 受门控）
          return;
        }
        myVote = res.myVote || 0;
        myStars = res.myStars || 0;
        renderStars();
      });
    };

    // 赞=五星/踩=一星（用户裁定映射）：再点同向键取消（票与星一并清）
    btnUp.addEventListener('click', () => castVote(myVote === 1 ? { vote: 0, stars: 0 } : { vote: 1, stars: 5 }));
    btnDown.addEventListener('click', () => castVote(myVote === -1 ? { vote: 0, stars: 0 } : { vote: -1, stars: 1 }));

    btnVote.addEventListener('click', async () => {
      const willShow = !voteRow.classList.contains('show');
      if (!willShow) { voteRow.classList.remove('show'); return; }
      if (!voteSubId) {
        // 首次展开：查当前视频的云端行 id 并预填票态；非云端版本如实提示不展开
        const meta = await new Promise((resolve) => {
          try {
            chrome.runtime.sendMessage({ type: 'vocabradar:subs-cloud-meta', videoKey: makeVideoKey() }, (res) => {
              const err = chrome.runtime.lastError;
              resolve(err ? { ok: false, error: err.message } : (res || { ok: false, error: 'no-response' }));
            });
          } catch (e) { resolve({ ok: false, error: String(e && e.message || e) }); }
        });
        if (!meta || !meta.ok || !meta.subtitleId) {
          toast(t('subsVoteNone'));
          return;
        }
        voteSubId = meta.subtitleId;
        const st = await sendVote({ id: voteSubId }); // 无 ballot=GET 读票态
        if (st && st.ok) {
          myVote = st.myVote || 0;
          myStars = st.myStars || 0;
        }
      }
      renderStars();
      voteRow.classList.add('show');
    });
  }

  // query 标签——查询按钮与 Enter（与文本侧栏 query 标签同构）
  const _vsQRun = _root.querySelector('#beaver-vs-query-run');
  const _vsQInput = _root.querySelector('#beaver-vs-query-input');
  if (_vsQRun) _vsQRun.addEventListener('click', () => {
    runVideoQuery(_vsQInput ? String(_vsQInput.value || '').trim() : '');
  });
  if (_vsQInput) _vsQInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    runVideoQuery(String(_vsQInput.value || '').trim());
  });

  // 语言设置浮层：🌐按钮展开/收起三种语言下拉菜单
  // 用户要求"视频提示应该用符号，展开三种选择"：button#beaver-lang-btn 点击展开面板，
  //   含界面/目标/释义三种语言（此前为 select#beaver-ui-lang 直接显示在 header）。
  // 参照项目约定"右键查询菜单点击别处自动消失"，
  //   语言浮层同样点击外部自动关闭，并同步按钮 .active 状态。
  const langBtn = _root.querySelector('#beaver-lang-btn');
  const langPanel = _root.querySelector('#beaver-lang-panel');
  langBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const willShow = !langPanel.classList.contains('show');
    closeAllPopups();
    langPanel.classList.toggle('show', willShow);
    langBtn.classList.toggle('active', willShow);
  });
  langPanel.addEventListener('click', (e) => e.stopPropagation());

  // 填充三种语言下拉菜单选项
  // 界面语言：UI_LANGS 十二语（2026-11-22 第595次 it/hi 递补，字母码序）
  const uiLangSel = _root.querySelector('#beaver-ui-lang');
  const srcLangSel = _root.querySelector('#beaver-learn-lang');
  const tgtLangSel = _root.querySelector('#beaver-meaning-lang');
  // 第514次（用户"侧栏的语言列表的语言名称参照引导页的"）：三组标签统一
  //   「两位代码 + 空格 + 语言自称」（LANG_NAMES），与引导页 renderLangSelect 同口径；
  //   释义下拉"统一英文名称"（LANG_NAMES_EN）旧决策撤销。
  // 第517次（用户令"侧栏中的语言顺序改为代码顺序"）：展示序与引导页同口径，
  //   按两位代码字典序排——[...].sort() 只排展示副本，i18n.js 原序与默认值不动。
  const langLabel = (lang, name) => (name || LANG_NAMES[lang] ? `${lang} ${name || LANG_NAMES[lang]}` : lang);
  for (const lang of [...UI_LANGS].sort()) {
    const opt = document.createElement('option');
    opt.value = lang;
    opt.textContent = langLabel(lang);
    uiLangSel.appendChild(opt);
  }
  // 填充目标/释义语言选项：原为 TRANSLATE_LANGS 常量，2026-10-29 三档数据集
  //   （用户裁定"形式不变内容变""只记住小档，其他靠加载"）改按 langListTier 档位——
  //   小档同步 SMALL_LANGS；中/大档经 SW WF_LANGS 异步加载，未到达前以小档过渡，
  //   到达后按当前档重填充（重读 storage 保持选中，不写 storage）；展示序保持代码字典序。
  const fillTierLangSelects = (map, learn, meaning) => {
    for (const sel of [srcLangSel, tgtLangSel]) sel.innerHTML = '';
    for (const lang of Object.keys(map).sort()) {
      const label = langLabel(lang, map[lang]);
      const opt1 = document.createElement('option');
      opt1.value = lang;
      opt1.textContent = label;
      srcLangSel.appendChild(opt1);
      const opt2 = document.createElement('option');
      opt2.value = lang;
      opt2.textContent = label;
      tgtLangSel.appendChild(opt2);
    }
    // 已存值不在当前档列表（如从其他档切来）：追加纯码项，保证选中不丢
    for (const [sel, val] of [[srcLangSel, learn], [tgtLangSel, meaning]]) {
      if (val && !map[val]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = val;
        sel.appendChild(opt);
      }
      if (val) sel.value = val;
    }
  };
  // 从 storage 读取当前语言设置并按档位填充
  chrome.storage.local.get({ learnLanguage: 'en', meaningLanguage: 'zh', langListTier: DEFAULT_WF_TIER }, (res) => {
    const tier = WF_TIERS.includes(res.langListTier) ? res.langListTier : DEFAULT_WF_TIER;
    let map = tierLangMap(tier);
    if (!map) {
      log('语言列表档位', tier, '列表未加载，先以小档过渡，WF_LANGS 到达后重填充');
      map = SMALL_LANGS;
      requestWfTiers().then((tiers) => {
        if (!tiers || !srcLangSel.isConnected) return;   // 侧栏重建后不写旧 DOM
        chrome.storage.local.get({ learnLanguage: 'en', meaningLanguage: 'zh', langListTier: DEFAULT_WF_TIER }, (s) => {
          const nowTier = WF_TIERS.includes(s.langListTier) ? s.langListTier : DEFAULT_WF_TIER;
          if (nowTier !== tier) return;   // 档位已变，交给当前绑定的填充流程
          fillTierLangSelects(tierLangMap(nowTier) || SMALL_LANGS, s.learnLanguage, s.meaningLanguage);
        });
      });
    }
    fillTierLangSelects(map, res.learnLanguage || 'en', res.meaningLanguage || 'zh');
  });
  uiLangSel.value = getLang();

  // 界面语言切换
  uiLangSel.addEventListener('change', (e) => {
    e.stopPropagation();
    const lang = e.target.value;
    if (UI_LANGS.includes(lang)) {
      setLang(lang);
    }
  });

  // 目标语言切换
  srcLangSel.addEventListener('change', (e) => {
    e.stopPropagation();
    chrome.storage.local.set({ learnLanguage: e.target.value });
    log('目标语言切换:', e.target.value);
  });

  // 释义语言切换
  tgtLangSel.addEventListener('change', (e) => {
    e.stopPropagation();
    chrome.storage.local.set({ meaningLanguage: e.target.value });
    log('释义语言切换:', e.target.value);
  });

  // 关闭视频提示按钮（仅本次会话生效，刷新页面恢复）
  // 用户反馈会员专属视频无作者，视频提示挤不进去。
  // 解决办法之一：设置弹出有关闭选项，仅单次生效。
  // 关闭按钮隐藏视频提示 DOM，不修改 storage（仅本次会话，不持久化），
  // 刷新页面后视频提示重新出现。
  _root.querySelector('#beaver-close').addEventListener('click', (e) => {
    e.stopPropagation();
    // 用户："扩展侧栏中关闭后，影响并未消失"：✕ 关闭时若 ASR 仍在转录
    //   必须一并停掉——此前只藏 DOM，拾音/网络请求继续跑（影响残留）。
    //   与 destroySidebar 同口径（isASRActive() 判定后才停）。
    if (isASRActive()) { try { stopASRInternal(true); } catch (err) { /* ignore */ } }
    _root.style.display = 'none';
    // 用户状态机：✕ 是显式关闭——打标记后文本悬浮球恢复为唯一入口
    // （syncBallWithVideoSidebar 靠该标记区分"关闭"与"📄切走"，前者放行球、后者不放）。
    try { _root.dataset.userClosed = '1'; } catch (err) { /* ignore */ }
    console.info('[VocabRadar][video-sidebar] ✕ 关闭侧栏（display:none；刷新页面恢复）');
    log('用户关闭视频提示（仅本次会话，刷新恢复；悬浮球已恢复）');
  });

  // 折叠/展开按钮，状态持久化
  const collapseBtn = _root.querySelector('#beaver-sidebar-collapse');
  collapseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleSidebarCollapse();
    // 免调试开关日志（直播“点一下顶栏就消失”取证用，第623次）
    try {
      console.info('[VocabRadar][video-sidebar] 折叠按钮点击 →',
        _root.classList.contains('beaver-collapsed') ? '已折叠（只剩顶条）' : '已展开');
    } catch (err) { /* ignore */ }
  });
  // 用户裁定"侧栏先折叠，有内容了再展开，而不是先展开空着"：启动一律折叠，
  // 不恢复 storage.sidebarCollapsed（此前"先展开 loading/空面板"即源于此）。
  // 首批真实内容到达时由 updateSubtitles/appendASRSubtitle 自动展开一次。
  // 引导页 mount 模式例外：预览容器需要直接可见内容。
  // B站直播例外（第623次）：直播没有官方字幕，autoExpandOnce 等不到内容，
  //   侧栏会长期停在折叠态（只剩顶条），点顶栏又易误触 ◀/📄“消失”。
  //   直播页启动即展开，并隐藏 📄（直播页无正文可切文本形态，误触=整栏消失）。
  const _isLiveHost = /(^|\.)live\.bilibili\.com$/i.test(location.hostname);
  if (_isLiveHost) {
    setSidebarCollapsedFlag(false);
    _root.classList.remove('beaver-collapsed');
    if (collapseBtn) collapseBtn.textContent = '◀';
    const _formBtnLive = _root.querySelector('#beaver-form-btn');
    if (_formBtnLive) _formBtnLive.style.display = 'none';
    console.info('[VocabRadar][video-sidebar] 直播页：侧栏启动即展开，隐藏形态切换按钮');
  } else if (!options.mount) {
    setSidebarCollapsedFlag(true);
    _root.classList.add('beaver-collapsed');
    collapseBtn.textContent = '▶';
    // 折叠态清 height/maxHeight，防空白大块（与 toggleSidebarCollapse 折叠分支一致）
    _root.style.height = 'auto';
    _root.style.maxHeight = 'none';
    armAutoExpand();
  }

  // 📄 切换形态按钮——视频侧栏 → 文本侧栏（统称"侧栏"，内容照旧）。
  // 用户裁定"文本侧栏与视频侧栏选其一"：切换后自身 **display:none
  // 整体隐藏**（不是折叠成顶条——顶条与文本侧栏同屏仍算"同时出现"）。
  // 派发 window 事件给 web-sidebar-impl 在本位置附近展开文本形态；
  // 回程经 beaver-unified-open（球/🎬）恢复显示。
  const formBtn = _root.querySelector('#beaver-form-btn');
  if (formBtn) {
    formBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const r = _root.getBoundingClientRect();
      window.dispatchEvent(new CustomEvent('beaver-toggle-form', {
        detail: { to: 'text', anchor: { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) } }
      }));
      setHiddenByFormSwitch(true);
      _root.style.display = 'none';
      console.info('[VocabRadar][video-sidebar] 📄 切换形态 → 视频侧栏整体隐藏（display:none）');
      log('切换形态 → 文本侧栏（视频侧栏整体隐藏）');
    });
  }

  // 视频叠加字幕开关。
  //   用户要求"视频侧栏的『字幕样式』改为『视频叠加字幕』切换按钮"。
  //   点击切换 overlay 文字层显隐（写 storage.overlayEnabled，全标签同步），
  //   按钮 active class 表示"视频叠加字幕已开启"。
  //   subtitleStyle 样式选择已移到引导页，此处不再提供入口。
  const overlayToggleBtn = _root.querySelector('#beaver-overlay-toggle');
  const applyOverlayToggleBtn = (on) => {
    if (overlayToggleBtn) overlayToggleBtn.classList.toggle('active', !!on);
  };
  overlayToggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    // 默认关（用户裁定"视频叠加字幕默认关"，此前曾默认开）：未设置视为关闭（=== true）
    chrome.storage.local.get({ overlayEnabled: false }, (res) => {
      const next = res.overlayEnabled === true;
      const toggled = !next;
      // 停用规则否决——全局偏好照写 storage，但本页生效值被
      //   「视频叠加字幕」停用规则压制（按钮态按生效值显示，忠实反映现状）
      const effective = toggled && !getOverlayRuleSup();
      setOverlayEnabled(effective);
      overlaySetEnabled(effective);
      applyOverlayToggleBtn(effective);
      try { chrome.storage.local.set({ overlayEnabled: toggled }); } catch (_) { /* ignore */ }
      log('视频叠加字幕:', toggled ? '开启' : '关闭',
        getOverlayRuleSup() ? '（被停用规则压制，本页不生效）' : '');
    });
  });
  // 恢复上次叠加字幕开关（生效值 AND 停用规则否决位）
  // 用户"默认视频叠加字幕关着，但播放时候发现依旧开启"根因实锤：
  //   默认关口径（未设置视为关闭 === true）只改了 toggle/停用规则监听两处，
  //   本处恢复上次开关仍是旧口径 res.overlayEnabled !== false——chrome.storage.local.get
  //   不带默认值对象时，storage 无键返回 undefined，undefined !== false === true → 默认开。
  //   修为 === true（与 guide.js:461 / video-sidebar.js:804/908 同口径）。
  chrome.storage.local.get('overlayEnabled', (res) => {
    const on = res.overlayEnabled === true && !getOverlayRuleSup();
    setOverlayEnabled(on);
    overlaySetEnabled(on);
    applyOverlayToggleBtn(on);
  });

  // 双语字幕开关（叠加字幕子开关，storage.overlayBilingual 默认关）。
  //   第514次（用户"视频叠加字幕的按钮后面增加双语标签按钮，目标语言在上，
  //   释义语言在下。有了双语字幕，自然就不用注释了"）：按钮态持久于 storage；
  //   渲染归 subtitle-overlay.js——直接调用（即时生效）+ 其 storage 监听
  //   （跨标签同步）双通道，与叠加开关同口径。
  const bilingualBtn = _root.querySelector('#beaver-bilingual-toggle');
  const applyBilingualBtn = (on) => {
    if (bilingualBtn) bilingualBtn.classList.toggle('active', !!on);
  };
  if (bilingualBtn) bilingualBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    chrome.storage.local.get({ overlayBilingual: false }, (res) => {
      const toggled = !(res.overlayBilingual === true);
      try { chrome.storage.local.set({ overlayBilingual: toggled }); } catch (_) { /* ignore */ }
      setOverlayBilingual(toggled);
      applyBilingualBtn(toggled);
      log('双语字幕:', toggled ? '开启' : '关闭');
    });
  });
  // 恢复上次双语开关（未设置视为关闭 === true）
  chrome.storage.local.get('overlayBilingual', (res) => {
    const on = res.overlayBilingual === true;
    setOverlayBilingual(on);
    applyBilingualBtn(on);
  });
  // 统一注册：点击任意非浮层区域关闭所有浮层（菜单失焦退回）
  document.addEventListener('click', closeAllPopups);

  // ASR 开关按钮（独立于字幕轨道，不互斥）
  const asrToggleBtn = _root.querySelector('#beaver-asr-toggle');
  asrToggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleASR(e.clientX, e.clientY);
  });

  // 字幕轨道选择器
  const trackSelect = _root.querySelector('#beaver-track-select');
  trackSelect.addEventListener('change', (e) => {
    e.stopPropagation();
    const idx = parseInt(e.target.value, 10);
    // fromUser=true：真实用户手选（onTrackSelect 据此记录手选轨道，自动链/模拟切轨不传）
    onTrackSelect(idx, { fromUser: true });
  });

  // 点击诊断：capture 阶段记录点击是否到达按钮，排查"点不动"
  [_root, btnCopy, btnOcr, btnComment].forEach((el, i) => {
    el.addEventListener('click', (e) => {
      log('click 捕获到:', el.id || el.className, 'target=', e.target.id || e.target.className, 'isTrusted=', e.isTrusted);
    }, true);
  });

  // 喇叭按钮朗读（Web Speech API）。
  //   事件委托：所有 .beaver-w-speak 和 .beaver-ann-speak 按钮统一处理。
  _root.addEventListener('click', (e) => {
    const btn = e.target.closest('.beaver-w-speak, .beaver-ann-speak');
    if (btn) {
      e.stopPropagation();
      e.preventDefault();
      const word = btn.dataset.word;
      if (word) speakWordVideo(word);
    }
  });
}
