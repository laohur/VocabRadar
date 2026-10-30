// popup 逻辑：界面语言切换、选项联动、登录态检测、Translator API 状态、按钮触发
//
// 反思（2026-07-03）：用户反馈"点击工具栏图标无设定菜单弹出"。
// 排查：manifest.json action.default_popup 配置正常，最可能原因是 init() 抛异常
// 导致 popup 白屏，被误判为"没弹"。加固：init 包 try/catch，异常 + 全局未捕获错误
// 一律显示在 #popupError 红色横幅，便于用户截图反馈根因。
//
// 反思（2026-07-08）：用户再次反馈"工具栏点击图标不能弹出菜单"。
// 加固升级：1) init 各阶段独立 try/catch，单点失败不阻塞整体 UI；
//   2) 各阶段加 console.log 便于 popup 右键"检查"时诊断；
//   3) loadSettings/detectTranslator/checkBilibiliLogin 失败时降级显示，不抛错；
//   4) init 完成后显式移除 #popupLoading 提示，避免误判"没弹"。

import { initLang, getLang, setLang, onLangChange, t, UI_LANGS } from '../lib/i18n.js';
// 2026-10-29 三档语言列表：目标/释义语言下拉按 langListTier 档位渲染
//   （小档内置 SMALL_LANGS 43 语，中/大档经 SW WF_LANGS 从 VocabFreq README.md 运行时加载）
import { SMALL_LANGS, WF_TIERS, DEFAULT_WF_TIER } from '../lib/langlists.js';

// 在 popup 顶部显示错误横幅（避免白屏无法诊断）
function showPopupError(err) {
  const el = document.getElementById('popupError');
  if (!el) return;
  const msg = String(err && err.message ? err.message : err);
  el.style.display = 'block';
  el.textContent = '⚠ ' + msg;
  console.error('[VocabRadar][popup]', err);
}

// 隐藏"加载中"提示（init 完成或失败后都调用）
function hideLoading() {
  const el = document.getElementById('popupLoading');
  if (el) el.style.display = 'none';
}

// 反思（2026-08-06）：侧邻提示开关变化时提示用户刷新页面后生效
//   旧版开关变化时直接操作 DOM 导致"文本提示消失"，改为提示刷新
function showReloadHint() {
  let el = document.getElementById('beaverReloadHint');
  if (!el) {
    el = document.createElement('div');
    el.id = 'beaverReloadHint';
    el.style.cssText = 'position:fixed;bottom:8px;left:50%;transform:translateX(-50%);background:#2e6b43;color:#fff;padding:8px 16px;border-radius:8px;font-size:13px;z-index:9999;box-shadow:0 2px 8px rgba(0,0,0,.2);';
    document.body.appendChild(el);
  }
  el.textContent = t('popup.refreshToApply');
  el.style.display = 'block';
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.style.display = 'none'; }, 3000);
}

// 反思（2026-07-10 #91）：用户反馈「浏览器工具栏点开不显示VocabRadar，有时候能弹出来有时候不能」。
//   根因：init() 各阶段 await 无超时，特别是 checkBilibiliLogin 的 chrome.cookies.get
//   可能因浏览器内部状态卡住，导致 init 永不完成，hideLoading 不被调用，popup 卡在"加载中"白屏。
//   修正：新增 withTimeout 辅助函数，各阶段加超时保护，超时后降级继续（各阶段已有 try/catch）。
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(t('popup.timeout', { label, ms }))), ms))
  ]);
}

// 全局未捕获错误兜底（async 内 throw、Promise reject 等）
window.addEventListener('error', (e) => showPopupError(e.error || e.message));
window.addEventListener('unhandledrejection', (e) => showPopupError(e.reason));

/**
 * 填充目标语言/释义语言下拉菜单选项
 * 反思（2026-08-02 修正）：初版硬编码10种语言，用户要求"目标和释义语言有几十种"。
 *   后改为 i18n.js TRANSLATE_LANGS 常量渲染。
 * 2026-10-29 三档数据集（用户裁定"形式不变内容变""只记住小档，其他靠加载"）：
 *   改按 langListTier 档位渲染——小档同步 SMALL_LANGS；中/大档经 SW WF_LANGS
 *   异步加载，未到达前以小档列表过渡（不写 storage），到达后按当前档重填充。
 */
// WF_LANGS 成功结果缓存 {small:{码:自称},middle:…,large:…}（常驻）与在途请求去重（与 guide.js 同模式）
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
function populateTranslateLangOptions(tier, curLearn, curMeaning) {
  let map = tierLangMap(tier);
  if (!map) {
    console.log(`[VocabRadar][popup] 档位 ${tier} 语言列表未加载，先以小档过渡，WF_LANGS 到达后重填充`);
    requestWfTiers().then((tiers) => {
      if (!tiers) return;
      // 重填充前重读 storage：档位若已变则交给新的填充流程，选中值取最新已存设置
      chrome.storage.local.get(['langListTier', 'learnLanguage', 'meaningLanguage'], (s) => {
        const nowTier = WF_TIERS.includes(s.langListTier) ? s.langListTier : DEFAULT_WF_TIER;
        if (nowTier === tier) populateTranslateLangOptions(tier, s.learnLanguage, s.meaningLanguage);
      });
    });
    map = SMALL_LANGS;
  }
  const cur = { learnLanguage: curLearn, meaningLanguage: curMeaning };
  let count = 0;
  for (const id of Object.keys(cur)) {
    const sel = document.getElementById(id);
    if (!sel) continue;
    sel.innerHTML = '';
    // 20260930（用户："你的释义语言全是英文全称，纠正"）：自称名前加两位代码+空格，
    //   与引导页 renderLangSelect 同口径；未命中语言兜底显示码
    for (const lang of Object.keys(map)) {
      const opt = document.createElement('option');
      opt.value = lang;
      opt.textContent = map[lang] ? `${lang} ${map[lang]}` : lang;
      sel.appendChild(opt);
      count++;
    }
    // 已存值不在当前档列表（如从其他档切来）：追加纯码项，保证选中不丢
    const val = cur[id];
    if (val && !map[val]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = val;
      sel.appendChild(opt);
    }
    if (val) sel.value = val;
  }
  console.log(`[VocabRadar][popup] 档位 ${tier} 填充 ${count / 2} 种目标/释义语言选项`);
}

const DEFAULTS = {
  learnLanguage: 'en',
  meaningLanguage: 'zh',
  // 2026-10-29 三档数据集：语言列表档位（small/middle/large），默认小档（用户裁定），
  //   决定目标/释义语言下拉列表内容与词频文件档位（与 settings.js DEFAULT_SETTINGS 对齐）
  langListTier: DEFAULT_WF_TIER,
  // 反思（2026-08-14 第五十四次修正）：用户裁定"调整词频就能凸显，不应更改默认值"。
  //   恢复默认 5000，撤销第五十二次误改的 0。
  //   2026-09-29（用户："默认提示4000-5000词频"）：默认曾改 4000（配 rankThresholdMax=5000 词频带）；
  //   同日（用户："改回原来的5000-∞"）：撤销词频带，恢复 下界5000/上界不限制。
  rankThreshold: 5000,
  // 反思（2026-07-10 #88）：用户反馈「字幕提示可选的按钮丢了」，指整个侧栏的开关。
  //   加回 sidebarEnabled 控制侧栏显隐，默认 true（侧栏默认显示）。
  sidebarEnabled: true,
  webSidebarEnabled: true,  // 网页悬浮球（2026-08-07）：全站网页侧栏开关
  textHintEnabled: true,
  // 文本提示配色：首次/后续 各自 开关+背景+前景
  // 反思（2026-07-08 MD3 重构）：默认背景色改为 MD3 primary 马卡龙深绿 #2e6b43
  //   （原 #5a8a6a 河狸棕绿），与 sidebar.css --beaver-primary 一致。
  hintFirstEnabled: true,
  // 反思（2026-08-18 第七十三次修正）：默认配色曾是单词绿底白字，注释白底绿字。
  // 304次（用户"默认无底色"）：以下仅为取色器初始 paint（取色器放不下 transparent），
  //   不再代表产品默认——产品默认透明底绿字；且 popup 不再自动派生保存（见 updateSample）。
  hintFirstBg: '#2e6b43',   // 取色器初始值（显式选择后才写入 storage）
  hintFirstFg: '#ffffff',   // 取色器初始值
  // 反思（2026-08-05 修正）：用户要求"生词多次出现 复选框 默认空"。
  hintLaterEnabled: false,
  hintLaterBg: '#2e6b43',   // 后续出现复用生词配色
  hintLaterFg: '#ffffff',   // 后续出现复用生词配色
  // 侧邻注释（2026-08-05 修正）：用户要求"侧邻提示 复选框 默认空"。
  //   反思（2026-08-18 第七十三次修正）：注释=白底绿字（用户明确）
  hintSideAnnotation: false,       // 侧邻注释开关，默认空
  hintAnnotationBg: '#ffffff',     // 注释底色（白底）
  hintAnnotationFg: '#2e6b43',     // 注释字色（绿字）
  // 反思（2026-08-14 第五十四次修正）：设置键改名 localTranslateEnabled → annotateOov。
  //   原键名"本地翻译"与实际功能（是否注释表外单词，rank=null 兜底翻译）无关。
  //   默认 false（注释表外词默认不选）。
  annotateOov: false,           // 是否注释表外词（词频词典之外的单词），默认不选
  uiLanguage: 'en'              // 界面语言，默认英文
  // 第一百七十次：asrModelSize 已迁至引导页「模型」分组，popup 不再读写该键
};

// 易坏参数键名（从 config.json 读取覆盖 DEFAULTS）
// 反思（2026-08-03）：用户要求"易坏的参数放到配置文件中"。
//   这些参数容易在代码改动中被误改（如步长被改回500、模型默认值被改），
//   集中到 config.json 统一管理，DEFAULTS 仅作兜底。
const CONFIG_KEYS = ['rankThreshold', 'rankStep', 'annotateOov'];

/**
 * 从 config.json 读取易坏参数，覆盖 DEFAULTS
 * 失败时用 DEFAULTS 兜底，不影响功能
 */
async function applyConfigDefaults() {
  try {
    const url = chrome.runtime.getURL('src/data/config.json');
    const res = await fetch(url);
    const cfg = await res.json();
    for (const k of CONFIG_KEYS) {
      if (cfg[k] !== undefined) {
        DEFAULTS[k] = cfg[k];
      }
    }
    console.log('[VocabRadar][popup] config.json 易坏参数已应用:', CONFIG_KEYS.reduce((o, k) => (o[k] = DEFAULTS[k], o), {}));
  } catch (e) {
    console.warn('[VocabRadar][popup] 读取 config.json 失败，用 DEFAULTS 兜底:', e);
  }
}

// === 设置读写 ===
function loadSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get(DEFAULTS, (stored) => {
      resolve({ ...DEFAULTS, ...stored });
    });
  });
}

function saveSetting(key, value) {
  chrome.storage.local.set({ [key]: value });
}

// === 应用 i18n 到 popup ===
// 反思（2026-08-02）：旧版 applyPopupI18n 设置 uiLangBtn 文字（"🌐 中文"/"🌐 EN"），
//   新版改为下拉菜单 uiLangSelect，需要同步当前选中项
function applyPopupI18n() {
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    el.innerHTML = t(el.getAttribute('data-i18n'));
  });
  document.documentElement.lang = getLang();
  // 同步界面语言下拉菜单选中项
  const sel = document.getElementById('uiLangSelect');
  if (sel) sel.value = getLang();
}

// === 注释生僻词 ===
// 反思（2026-07-09）：用户反馈「也没有Model ready，现在都用translate.js翻译了」。
//   旧版 popup 有 detectTranslator/tryDownloadModel 在 popup 中检测 Translator API
//   可用性并下载模型，显示"Model ready"状态。现在翻译由 translator.js 多渠道处理
//   （Translator API + 在线渠道），popup 只需保存开关，无需检测/下载模型。
//   已移除 detectTranslator/tryDownloadModel/translatorStatus 元素。

// === B站登录态检测 ===
function checkBilibiliLogin() {
  return new Promise((resolve) => {
    chrome.cookies.get(
      { url: 'https://www.bilibili.com', name: 'bili_jct' },
      (cookie) => resolve(!!cookie)
    );
  });
}

// === 初始化 ===
// 反思（2026-07-08）：各阶段独立 try/catch，单点失败不阻塞整体 UI。
//   某阶段失败时在控制台 warn 并继续，确保 popup 至少能显示设置项。
async function init() {
  console.log('[VocabRadar][popup] init 开始');

  // 阶段0：从 config.json 读取易坏参数，覆盖 DEFAULTS
  // 反思（2026-08-03）：必须在 loadSettings 之前执行，否则 storage 为空时用旧 DEFAULTS
  await applyConfigDefaults();
  // 同步 rankThreshold input 的 step（从 config.json 的 rankStep 读取）
  const rankInput = document.getElementById('rankThreshold');
  if (rankInput && DEFAULTS.rankStep) {
    rankInput.step = String(DEFAULTS.rankStep);
  }

  // 阶段1：界面语言
  try {
    await withTimeout(initLang(), 3000, 'initLang');
    applyPopupI18n();
    onLangChange(() => applyPopupI18n());
    // 反思（2026-08-02）：旧版 uiLangBtn 点击切换 en/zh，新版 uiLangSelect 下拉菜单
    //   change 事件直接 setLang(value)，支持10种语言
    const uiLangSelect = document.getElementById('uiLangSelect');
    if (uiLangSelect) {
      uiLangSelect.value = getLang();
      uiLangSelect.addEventListener('change', (e) => {
        const lang = e.target.value;
        if (UI_LANGS.includes(lang)) {
          setLang(lang);
        }
      });
    }
    // 反思（2026-08-13 第五十次）：引导页入口按钮（(16) 打开引导页）
    const openGuideBtn = document.getElementById('openGuideBtn');
    if (openGuideBtn) {
      openGuideBtn.addEventListener('click', () => {
        chrome.tabs.create({ url: chrome.runtime.getURL('src/guide/guide.html') }).catch(() => {});
        window.close();
      });
    }
    console.log('[VocabRadar][popup] 阶段1 i18n 完成');
  } catch (e) {
    console.warn('[VocabRadar][popup] 阶段1 i18n 失败:', e);
  }

  // 阶段2：加载设置并填充表单
  let settings = {};
  try {
    settings = await withTimeout(loadSettings(), 3000, 'loadSettings');
    // 反思（2026-08-02 修正）：先填充目标/释义语言下拉菜单选项，再 setVal，
    //   否则 select 为空 setVal 不生效。
    //   2026-10-29：填充改按 langListTier 档位（settings.langListTier），并由
    //   populateTranslateLangOptions 内部设置选中值（含不在列表时的纯码兜底项）
    const tier = WF_TIERS.includes(settings.langListTier) ? settings.langListTier : DEFAULT_WF_TIER;
    populateTranslateLangOptions(tier, settings.learnLanguage, settings.meaningLanguage);
    const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
    const setChk = (id, val) => { const el = document.getElementById(id); if (el) el.checked = val; };
    setVal('rankThreshold', settings.rankThreshold);
    setChk('textHintEnabled', settings.textHintEnabled);
    setChk('sidebarEnabled', settings.sidebarEnabled);
    setChk('webSidebarEnabled', settings.webSidebarEnabled);
    // 样式设定菜单（2026-08-05 重构）：移除 hintFirstEnabled/hintLaterBg/hintLaterFg 的 UI
    //   生词配色统一用 hintFirstBg/Fg；后续出现复用相同配色（不再独立配置）
    // 第501次（G1）：条目派生后该两键可能为 transparent/'inherit'（color input 非法值），
    //   非 hex 时不回填，保持取色器初始 paint——仅显式 hex 色可上色。
    const hexOr = (v, fb) => (/^#[0-9a-fA-F]{6}$/.test(String(v || '')) ? v : fb);
    setVal('hintFirstBg', hexOr(settings.hintFirstBg, DEFAULTS.hintFirstBg));
    setVal('hintFirstFg', hexOr(settings.hintFirstFg, DEFAULTS.hintFirstFg));
    setChk('hintLaterEnabled', settings.hintLaterEnabled);
    // 侧邻提示 + 注释配色
    setChk('hintSideAnnotation', settings.hintSideAnnotation);
    setVal('hintAnnotationBg', settings.hintAnnotationBg);
    setVal('hintAnnotationFg', settings.hintAnnotationFg);
    setChk('annotateOov', settings.annotateOov);
    console.log('[VocabRadar][popup] 阶段2 设置加载完成', settings);
  } catch (e) {
    console.warn('[VocabRadar][popup] 阶段2 设置加载失败:', e);
  }

  // 阶段3：选项联动绑定
  try {
    bindOptionChanges();
    console.log('[VocabRadar][popup] 阶段3 选项绑定完成');
  } catch (e) {
    console.warn('[VocabRadar][popup] 阶段3 选项绑定失败:', e);
  }

  // 阶段4：B站登录态检测（失败不影响 UI）
  try {
    await withTimeout(checkBilibiliLogin(), 3000, 'checkBilibiliLogin');
    console.log('[VocabRadar][popup] 阶段4 登录态检测完成');
  } catch (e) {
    console.warn('[VocabRadar][popup] 阶段4 登录态检测失败:', e);
  }

  // 阶段5：自动检测并下载 Translator 模型
  // 反思（2026-08-02）：用户要求"尽量自动下载"。
  //   Translator API 模型下载需要用户手势（浏览器安全限制），
  //   popup 打开本身就是用户交互上下文，可在此自动触发下载。
  //   旧版已移除 detectTranslator/tryDownloadModel，现恢复自动下载逻辑。
  //   非阻塞：下载在后台进行，不影响 popup 交互。
  try {
    autoDownloadTranslator(settings);
    console.log('[VocabRadar][popup] 阶段5 Translator 自动下载检测完成');
  } catch (e) {
    console.warn('[VocabRadar][popup] 阶段5 Translator 自动下载失败:', e);
  }

  hideLoading();
  console.log('[VocabRadar][popup] init 完成');
}

/**
 * 自动检测并下载 Translator 模型
 * popup 打开是用户手势上下文，可触发 Translator.create() 自动下载模型。
 * 下载在后台异步进行，不阻塞 popup。
 */
async function autoDownloadTranslator(settings) {
  const src = settings.learnLanguage || 'en';
  const tgt = settings.meaningLanguage || 'zh';
  if (src === tgt) return;  // 同语言无需翻译

  if (typeof Translator === 'undefined') {
    console.log('[VocabRadar][popup] Translator API 不支持（需 Chrome 138+）');
    return;
  }

  try {
    const avail = await Translator.availability({ sourceLanguage: src, targetLanguage: tgt });
    console.log(`[VocabRadar][popup] Translator 可用性: ${avail} (${src}→${tgt})`);

    if (avail === 'downloadable') {
      // 用户手势上下文，触发下载（不 await，后台进行）
      console.log('[VocabRadar][popup] 开始下载 Translator 模型...');
      const t = await Translator.create({ sourceLanguage: src, targetLanguage: tgt });
      console.log('[VocabRadar][popup] Translator 模型下载完成，已就绪');
      // 销毁实例（content script 会自行 create），仅触发下载
      if (t && typeof t.destroy === 'function') t.destroy();
    } else if (avail === 'downloading') {
      console.log('[VocabRadar][popup] Translator 模型下载中...');
    } else if (avail === 'available') {
      console.log('[VocabRadar][popup] Translator 模型已就绪');
    }
  } catch (e) {
    console.warn('[VocabRadar][popup] Translator 检测/下载失败:', e);
  }
}

// 选项联动绑定（从 init 抽出，便于独立 try/catch）
function bindOptionChanges() {
  document.getElementById('learnLanguage').addEventListener('change', (e) => saveSetting('learnLanguage', e.target.value));
  document.getElementById('meaningLanguage').addEventListener('change', (e) => saveSetting('meaningLanguage', e.target.value));
  document.getElementById('rankThreshold').addEventListener('change', (e) => saveSetting('rankThreshold', Number(e.target.value)));
  document.getElementById('textHintEnabled').addEventListener('change', (e) => saveSetting('textHintEnabled', e.target.checked));
  document.getElementById('sidebarEnabled').addEventListener('change', (e) => saveSetting('sidebarEnabled', e.target.checked));
  document.getElementById('webSidebarEnabled').addEventListener('change', (e) => saveSetting('webSidebarEnabled', e.target.checked));
  // 配色：change 事件保存 + 更新样例区
  // 样式设定菜单（2026-08-05 重构）：移除 hintFirstEnabled/hintLaterBg/hintLaterFg 绑定
  //   生词配色统一用 hintFirstBg/Fg；样例区实时预览
  const updateSample = () => {
    const wordEl = document.getElementById('hintSampleWord');
    const annEl = document.getElementById('hintSampleAnn');
    if (!wordEl || !annEl) return;
    const wordBg = document.getElementById('hintFirstBg').value;
    const wordFg = document.getElementById('hintFirstFg').value;
    const sideAnn = document.getElementById('hintSideAnnotation').checked;
    wordEl.style.background = wordBg;
    wordEl.style.color = wordFg;
    wordEl.style.padding = '0 2px';
    wordEl.style.borderRadius = '3px';
    if (sideAnn) {
      annEl.style.display = '';
      // 反思（2026-08-06）：注释配色自动派生自单词配色（前后景互换）——304次作废：
      //   用户裁定"默认无底色"后，自动派生＋保存会把显式白底写进 storage，杀掉透明默认
      //   （打开一次 popup 就回不去）。改样例只读两组输入框各自的值（所见即所存，
      //   不替用户写 storage）；透明之类取色器放不下的值由各消费端回退处理。
      const annBgInput = document.getElementById('hintAnnotationBg');
      const annFgInput = document.getElementById('hintAnnotationFg');
      const annBg = annBgInput ? annBgInput.value : '#ffffff';
      const annFg = annFgInput ? annFgInput.value : '#2e6b43';
      annEl.style.background = annBg;
      annEl.style.color = annFg;
      annEl.style.padding = '0 2px';
      annEl.style.borderRadius = '3px';
      annEl.style.marginLeft = '1px';
    } else {
      annEl.style.display = 'none';
    }
  };
  document.getElementById('hintFirstBg').addEventListener('change', (e) => { saveSetting('hintFirstBg', e.target.value); updateSample(); });
  document.getElementById('hintFirstFg').addEventListener('change', (e) => { saveSetting('hintFirstFg', e.target.value); updateSample(); });
  // 反思（2026-10-30）：本开关在语义上是"注释重复生词"，只是沿用了 hintLaterEnabled 这个旧键名。
  //   引导页对同一复选框是 hintLaterEnabled + annotateRepeat 双写，这里此前只写单键，
  //   导致从 popup 打开开关后：视频侧栏（只读 annotateRepeat）依旧按关处理，而引导页显示已勾选。
  //   两处必须同口径双写，否则同一个"重复"概念在三处机制里分裂。
  document.getElementById('hintLaterEnabled').addEventListener('change', (e) => {
    const v = e.target.checked;
    saveSetting('hintLaterEnabled', v);
    saveSetting('annotateRepeat', v);
  });
  // 反思（2026-08-06）：侧邻提示开关变化时提示用户刷新后生效
  //   旧版开关变化时直接操作 DOM（追加/移除 .beaver-side-ann），反复切换导致"文本提示消失"。
  //   修正：开关变化只写入 storage，不操作已有 DOM。新扫描的词才追加注释，需刷新生效。
  document.getElementById('hintSideAnnotation').addEventListener('change', (e) => {
    saveSetting('hintSideAnnotation', e.target.checked);
    updateSample();
    showReloadHint();
  });
  document.getElementById('hintAnnotationBg').addEventListener('change', (e) => { saveSetting('hintAnnotationBg', e.target.value); updateSample(); });
  document.getElementById('hintAnnotationFg').addEventListener('change', (e) => { saveSetting('hintAnnotationFg', e.target.value); updateSample(); });
  // 初始化样例区
  updateSample();
  // 注释表外词：仅保存开关，翻译由 translator.js 多渠道处理
  document.getElementById('annotateOov').addEventListener('change', (e) => {
    saveSetting('annotateOov', e.target.checked);
  });
  // 第一百七十次：ASR 模型大小的绑定已随控件迁至引导页 guide.js
}

// 启动：try/catch 包裹，异常显示在 popup 顶部横幅，避免白屏被误判为"没弹"
// 反思（2026-07-08）：finally 中确保 hideLoading，即使 init 抛错也移除加载提示
// 反思（2026-07-10 #91）：init 整体加 10 秒超时保护，防止各阶段 withTimeout 之外的
//   异常导致 init 永久卡住、hideLoading 不被调用、popup 白屏。
withTimeout(init(), 10000, 'init').catch((e) => showPopupError(e)).finally(() => hideLoading());
