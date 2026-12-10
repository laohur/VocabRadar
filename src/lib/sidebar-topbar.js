// VocabRadar 统一侧栏顶行构建器
//
// 用户裁定："侧栏顶部用一个代码文件。"——视频侧栏（video-sidebar.js）与文本侧栏
// （web-sidebar-impl.js）的顶行结构、按钮顺序、样式全部由本文件唯一定义；
// 两形态顶行从此不可能长歪。
//
// 顶行结构（统称"侧栏"，内容照旧）：
//   [◎ VocabRadar] ······ [切换形态][🌐][⋯][◀]
//   - 左端 ◎ 为小图标（brandIconSVG），SVG 本体存 data/radar.svg，构建期注入
//     （本文件只留 __RADAR_SVG__ 占位符）
//   - 切换形态：视频形态显示 📄（切去文本），文本形态显示 🎬（切回视频）
//   - 折叠态约定：视频侧栏折叠=仅剩本顶行；文本侧栏折叠=悬浮球
//   - 顶行不再放独立 ✕（2026-10-27 用户"文本侧栏顶行多个关闭按钮"）：
//     ◀ 折叠是顶行唯一常驻出口，彻底关闭统一走 ⋯ 菜单「关闭」项。
//
// 尺寸口径（2026-10-27 用户"侧栏松垮垮、按钮大小夸张"）：对齐文本侧栏定稿
//   空隙规格（左右≈4px、上下≈2px）——顶行 padding 4px 8px、按钮间隙 4px、
//   图标按钮 24px 见方（padding 2px 6px / 14px 字号），整行约 32px 高，
//   与浏览器侧面板/VS Code 紧凑工具行同档。
//
// 样式以 <style> 注入（ensureTopbarCss，幂等），选择器同时覆盖两个根：
//   #beaver-sidebar（视频）与 #beaver-web-sidebar（文本）
// 各侧栏原有语言/设定浮层不属顶行本体，仍留各自文件（内部 select 数据绑定不同）。

/** 表单形态常量 */
export const TOPBAR_FORM = { VIDEO: 'video', TEXT: 'text' };

/**
 * 品牌小图标（内联 SVG）
 * 不用 🦫 emoji：Windows 10 的 Segoe UI Emoji 无 U+1F9AB 字形，渲染成豆腐块
 *   （用户报"显示不出来"），故改 SVG。
 * 为何用内联 SVG 而不是 <img src=chrome.runtime.getURL(icon16.png)>：
 *   1) 不依赖 web_accessible_resources 与网络/协议加载，任何宿主页面都必现；
 *   2) 无 <img> 的原生拖拽行为（ws/ui.js 曾因此踩坑，见该文件注释）；
 *   3) stroke 用 currentColor，随标题颜色/主题自动变化，不会在深色页面糊成一团。
 * 图形取"雷达"意象（同心圆 + 中心点 + 扫描线），与产品名 VocabRadar 对应。
 * 导出原因：图片翻译面板（th/panel.js）等扩展自身界面同样需要这枚图标，
 *   由本文件唯一定义，避免各处各画一版。
 * SVG 本体存 data/radar.svg 作为唯一图标源（搜索栏 ws/ui.js 与文本侧栏顶行/
 *   图片翻译面板全部调用本函数，同源无差异）：本函数返回 __RADAR_SVG__ 占位符，
 *   构建期由 scripts/build.mjs 注入 SVG 文本（仿 __BUILD_STAMP__ 模式，
 *   运行时零 fetch/零异步/WAR 依赖，保留上方三大好处）。
 * @returns {string} SVG 字符串（构建后为 data/radar.svg 的内容）
 */
const RADAR_SVG = '__RADAR_SVG__';
// 未构建（直接加载 src / 旧包）时占位符不会被替换，绝不能把 __RADAR_SVG__
// 当文本显示到页面（用户实测部分页面顶栏出现字面量）。给一个同形内置兜底图标；
// 构建后 RADAR_SVG 已是完整 SVG，indexOf 不命中，返回真图标。
const RADAR_SVG_FALLBACK = '<svg xmlns="http://www.w3.org/2000/svg" class="beaver-brand-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"></circle><circle cx="12" cy="12" r="4.5"></circle><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none"></circle></svg>';

export function brandIconSVG() {
  return RADAR_SVG.indexOf('RADAR_SVG') >= 0 ? RADAR_SVG_FALLBACK : RADAR_SVG;
}

/**
 * 构建顶行 HTML。
 * 通过 ids 映射保留各侧栏既有元素 id——事件绑定代码零改动。
 * @param {{form:'video'|'text', title?:string, ids?:Object<string,string>, titles?:Object<string,string>}} opts
 *   form:       当前形态（决定切换形态按钮图标指向另一形态）
 *   title:      标题文本（默认 VocabRadar；左侧小图标由本文件统一加，调用方不必传）
 *   ids:        {form,lang,settings,collapse} 元素 id 覆盖（缺省用通用 id）
 * @returns {string} HTML 字符串
 */
export function buildTopbarHTML(opts) {
  const form = (opts && opts.form === 'text') ? 'text' : 'video';
  const title = (opts && opts.title) || 'VocabRadar';
  const ids = (opts && opts.ids) || {};
  const idOf = (key, dflt) => (ids[key] || dflt);
  // 标题文案可由调用方按界面语言传入（缺省英文兜底；data-i18n-title 供有
  // applyI18n 的侧栏（视频）在语言切换时自动刷新）
  const tt = (opts && opts.titles) || {};
  const T = {
    form: tt.form || (form === 'video' ? 'Text Sidebar' : 'Video Sidebar'),
    settings: tt.settings || 'Settings',
    collapse: tt.collapse || 'Collapse'
  };
  // 切换形态按钮：图标指向"另一个形态"
  const formBtnId = form === 'video'
    ? idOf('form', 'beaver-form-btn')
    : idOf('form', 'beaver-web-video-btn');
  const formIcon = form === 'video' ? '📄' : '🎬';
  const formKey = form === 'video' ? 'ws.textSidebar' : 'ws.videoSidebar';
  // settings 按钮视频侧栏历史上无 id（按类查询）——id 为空时省略属性
  const settingsId = idOf('settings', form === 'video' ? '' : 'beaver-web-settings-btn');
  const settingsAttr = settingsId ? ` id="${settingsId}"` : '';
  return `
    <div class="beaver-header">
      <span class="beaver-title">${brandIconSVG()}<span class="beaver-title-text">${title}</span></span>
      <div class="beaver-header-actions">
        <button class="beaver-form-btn" id="${formBtnId}" data-i18n-title="${formKey}" title="${T.form}">${formIcon}</button>
        <button class="beaver-lang-btn" id="${idOf('lang', form === 'video' ? 'beaver-lang-btn' : 'beaver-web-lang-btn')}" title="🌐">🌐</button>
        <button class="beaver-settings-btn"${settingsAttr} data-i18n-title="btn.settings" title="${T.settings}">⋯</button>
        <button class="beaver-collapse-btn" id="${idOf('collapse', form === 'video' ? 'beaver-sidebar-collapse' : 'beaver-web-collapse-btn')}" title="${T.collapse}">◀</button>
      </div>
    </div>`;
}

/**
 * 注入顶行统一样式（幂等：重复调用只更新同一 <style> 内容）。
 * 选择器双根并列，特异性高于各侧栏旧规则；末位注入天然覆盖同优先级旧样式。
 */
export function ensureTopbarCss() {
  const STYLE_ID = 'beaver-topbar-css';
  let el = document.getElementById(STYLE_ID);
  if (!el) {
    el = document.createElement('style');
    el.id = STYLE_ID;
    (document.head || document.documentElement).appendChild(el);
  }
  el.textContent = `
/* === 统一侧栏顶行（sidebar-topbar.js 唯一来源）=== */
#beaver-sidebar .beaver-header,
#beaver-web-sidebar .beaver-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 8px;
  background: var(--beaver-bg-soft, #f5f8f3);
  flex-shrink: 0;
  gap: 4px;
}
/* 产品名：1.34em/700 + 主色深绿——原 1.15em/600 棕色 #6d4c41 在浅绿顶栏底上
   对比度弱、字号不够（用户反馈"文本侧栏顶部的产品名不明显"）。
   标题由 [小图标 + 文字] 两块组成，inline-flex 让图标与文字垂直居中且留 6px 间距；
   省略号只加在文字块上，避免容器过窄时把图标一起截掉。
   注意：本处是顶栏标题样式的唯一来源（id 选择器优先级高于 sidebar.css 的 .beaver-header .beaver-title）。 */
#beaver-sidebar .beaver-title,
#beaver-web-sidebar .beaver-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 1.2em;
  font-weight: 700;
  letter-spacing: 0.3px;
  line-height: 1.25;
  color: var(--beaver-primary-dark, #1c4d32);
  white-space: nowrap;
  overflow: hidden;
}
#beaver-sidebar .beaver-title .beaver-title-text,
#beaver-web-sidebar .beaver-title .beaver-title-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 品牌小图标：不参与压缩（flex-shrink:0），描边用 currentColor 随标题色 */
#beaver-sidebar .beaver-title .beaver-brand-icon,
#beaver-web-sidebar .beaver-title .beaver-brand-icon {
  width: 16px;
  height: 16px;
  flex: 0 0 auto;
  display: block;
  color: inherit;
}
#beaver-sidebar .beaver-header-actions,
#beaver-web-sidebar .beaver-header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
/* 图标按钮 24px 见方（紧凑档：浏览器侧面板/VS Code 工具行同规格）——
 * 旧 4px 10px + min-width 30px 使纯图标按钮又宽又高（用户"按钮大小夸张"） */
#beaver-sidebar .beaver-form-btn,
#beaver-sidebar .beaver-lang-btn,
#beaver-sidebar .beaver-settings-btn,
#beaver-sidebar .beaver-collapse-btn,
#beaver-web-sidebar .beaver-form-btn,
#beaver-web-sidebar .beaver-lang-btn,
#beaver-web-sidebar .beaver-settings-btn,
#beaver-web-sidebar .beaver-collapse-btn {
  background: var(--beaver-btn-bg, #eff3ec);
  border: none;
  border-radius: 6px;
  padding: 2px 6px;
  min-width: 24px;
  min-height: 24px;
  font-size: 14px;
  line-height: 1.3;
  color: var(--beaver-text-soft, #424942);
  cursor: pointer;
  box-shadow: var(--beaver-shadow-1, 0 1px 2px rgba(26,31,26,.10));
  transition: background 0.15s;
}
#beaver-sidebar .beaver-form-btn:hover,
#beaver-sidebar .beaver-lang-btn:hover,
#beaver-sidebar .beaver-settings-btn:hover,
#beaver-sidebar .beaver-collapse-btn:hover,
#beaver-web-sidebar .beaver-form-btn:hover,
#beaver-web-sidebar .beaver-lang-btn:hover,
#beaver-web-sidebar .beaver-settings-btn:hover,
#beaver-web-sidebar .beaver-collapse-btn:hover {
  background: var(--beaver-btn-bg-hover, #e9eee7);
  color: var(--beaver-text, #1a1f1a);
}
#beaver-sidebar .beaver-lang-btn.active,
#beaver-web-sidebar .beaver-lang-btn.active {
  background: var(--beaver-primary-light, #a8e6cf);
  color: var(--beaver-on-primary-container, #0d2014);
}
/* 文本侧栏顶行承担拖动（视频侧栏仅 float 形态可拖，见 sidebar.css） */
#beaver-web-sidebar .beaver-header {
  cursor: grab;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
}
/* 防御性 order——sidebar.css 的无作用域 .beaver-header{order:1}
 * （该文件被文本侧栏在所有页面加载以共用令牌）会把文本面板顶行排到最后。
 * 本规则 ID 特异性 + order:-1 保证文本侧栏顶行永远在最前（视频侧栏各行
 * 由 applyInlineOrder 写内联 style.order，不受影响）。 */
#beaver-web-sidebar .beaver-web-panel > .beaver-header { order: -1; }
`;
}
