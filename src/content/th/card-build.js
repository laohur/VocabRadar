// =============================================================================
// 卡片公共构建（第561次自 panel.js 拆出，src/content/th/card-build.js）
// 职责：悬浮提示 / 右键面板 / 侧栏内嵌查询卡共用的卡片静态构建——
//   buildPanelCss（唯一样式定义）、buildPanelHTML（header 卡）、
//   buildCardInnerHTML（卡体，悬浮/面板/内嵌三处复用）。
// 与 panel.js 的关系：panel.js 门面 re-export 本文件导出符号，既有引用方
//   （tooltip.js / ws/ui.js / vs/actions.js）import 路径不变。
// 第597次：词形还原功能移除——原形行/同族词汇组渲染（renderLemmaInto/
//   fillFamilyGroup）与相关样式、DOM 行一并删除。
// =============================================================================

import { t } from '../../lib/i18n.js';
// 用户裁定（"图示字符显示不出来，换成小图标"）：品牌行内联 SVG 小图标由
//   sidebar-topbar.js 唯一定义。
import { brandIconSVG } from '../../lib/sidebar-topbar.js';

// === 卡片样式与结构（原 panel.js 段整体平移） ===

/**
 * 查询卡片样式（唯一定义处）：
 * 右键浮动面板、悬浮提示与侧栏 query 标签的内嵌卡片共用同一份 CSS。
 * @returns {string} CSS 文本（不含 <style> 标签）
 */
export function buildPanelCss() {
  return `
      * { box-sizing: border-box; margin: 0; padding: 0; }
      .panel-header { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 10px 14px; background: #f5f8f3; border-radius: 16px 16px 0 0; }
      .panel-header .title { font-size: inherit; color: #1a1f1a; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
      /* 品牌小图标（内联 SVG，替代无字形的 🦫）。本面板是 Shadow DOM，
         顶行样式表（sidebar-topbar.js）不会穿透进来，故此处须自带一份尺寸规则。 */
      .panel-header .title .beaver-brand-icon { width: 16px; height: 16px; flex: 0 0 auto; display: block; color: inherit; }
      .panel-header .title > span { overflow: hidden; text-overflow: ellipsis; min-width: 0; }
      .panel-header .header-stage { display: inline-block; padding: 2px 8px; background: #2e6b43; color: #ffffff; border-radius: 8px; font-size: 12px; white-space: nowrap; flex-shrink: 0; }
      .panel-content { padding: 12px 14px; max-height: var(--panel-max-h, 80vh); overflow-y: auto; }
      .word-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 6px; }
      .word { font-size: 16px; color: #1a1f1a; font-weight: 600; }
      /* 词阶 header 卡只在 header 右侧显示一次（不挤生词），正文重复的 .stage 隐藏——
         作用域收窄到 .panel-content（第561次二轮）：侧栏内嵌查询卡无 header，此前被
         本规则连带隐藏＝"词频序不见了"，现内嵌卡 .stage 在词行右侧可见 */
      .panel-content .word-row .stage { display: none; }
      .stage { display: inline-block; padding: 2px 8px; background: #2e6b43; color: #ffffff; border-radius: 8px; font-size: 12px; white-space: nowrap; }
      .phonetic-row { font-size: 13px; color: #424942; margin-bottom: 6px;
        /* 用户反馈"注音用的啥字体，咋看不懂"：注音 span 未指定字体时 Shadow DOM 内
           继承宿主页面字体，缺 IPA 扩展区字形即显示豆腐块。统一指定系统字体栈
           （扩展装不到字体文件，只能用系统栈；Segoe UI 是 Win10 默认且 IPA/变音符号
           覆盖最好，其余为回退）。无结果时隐藏整行（"注音有结果才显示"；
           加载中占位符 … 非空故仍显示）。 */
        font-family: "Segoe UI", "Microsoft YaHei", "Noto Sans", "Charis SIL", "Doulos SIL", "Arial Unicode MS", Arial, sans-serif; }
      .phonetic-row:empty { display: none; }
      /* 第561次三轮（用户裁定"字段多，都改键值对格式：左侧字段名、右侧字段内容"）：
         .kv-table 统一两列网格，行 display:contents 铺进网格——所有 .kv-label 落左列、
         .kv-value 落右列，两列边界逐行对齐（不画线，三轮复批：分割线撤除）；
         行的显示/隐藏由 JS 切 style.display（none / '' 回落 contents） */
      .kv-table { display: grid; grid-template-columns: minmax(76px, auto) 1fr; }
      .kv-row { display: contents; }
      .kv-label { font-size: 12px; color: #5a6b5e; padding: 3px 12px 3px 0; display: flex; align-items: flex-start; justify-content: space-between; gap: 4px; }
      .kv-value { padding: 3px 0 3px 10px; font-size: 13px; color: #1a1f1a; line-height: 1.7; word-break: break-word; min-width: 0; }
      .kv-value b { color: #1a1f1a; font-weight: 500; }
      /* My Words 标记按钮（🏁=生词/✓=熟词）。默认低调半透明，
         hover 浅绿底；active（该词已在对应表）浅绿底＋描边常亮，一眼可辨当前归属。
         第561次二轮：侧栏内嵌查询卡不再渲染此二按钮（buildCardInnerHTML
         markButtons:false）——侧栏自有 🎯 学词流，卡片标记收敛到悬浮/右键卡 */
      .mark-fresh, .mark-known { border: 0; background: transparent; cursor: pointer; font-size: 13px; line-height: 1; padding: 2px 6px; border-radius: 6px; opacity: 0.8; }
      .mark-fresh:hover, .mark-known:hover { background: #e4efe6; opacity: 1; }
      .mark-fresh.active, .mark-known.active { background: #d1e8d8; opacity: 1; box-shadow: inset 0 0 0 1px rgba(13,32,20,.22); }
      .trans-row { color: #1a1f1a; line-height: 1.7;
        /* 用户反馈"文本侧栏的字号正常，查询窗口可以参考"：trans-row 未指定字号时
           Shadow DOM 内继承宿主页面字号（网页正文字号多大释义就多大）；对齐文本侧栏
           sidebar.css 正文 16px 写死方案，查询卡不再随网页缩放。 */
        font-size: 16px; }
      .trans-row div { margin-bottom: 6px; }
      .tags-row { display: flex; flex-wrap: wrap; gap: 4px; }
      /* 词表标签浅色底（用户："词表标签用浅色底，就跟侧栏中那样"）——对齐侧栏
         beaver-w-tags/beaver-ann-tags（sidebar.css --beaver-secondary-container
         #d1e8d8 / on #0d2014），不用深绿底白字 */
      /* 用户报障"词表标签……现在直接消失了"：加 1px 深绿描边增强 chip 与浅底的对比
         （防"浅底淹没在卡片底色里"的视觉消失），渲染处另有 console 诊断日志 */
      .tag { display: inline-block; padding: 3px 10px; background: #d1e8d8; color: #0d2014; border: 1px solid rgba(13,32,20,.22); border-radius: 8px; font-size: 12px; }
      .footer { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding-top: 8px; border-top: 1px solid #e9eee7; margin-top: 6px; }
      .speak { padding: 8px 16px; background: #2e6b43; color: #fff; border: 0; border-radius: 8px; cursor: pointer; font-size: inherit; white-space: nowrap; }
      .speak:hover { filter: brightness(1.1); }
      /* footer 右侧 chat 按钮（与朗读按钮同视觉，footer 为 space-between 故左右分列） */
      .chat { padding: 8px 16px; background: #2e6b43; color: #fff; border: 0; border-radius: 8px; cursor: pointer; font-size: inherit; white-space: nowrap; }
      .chat:hover { filter: brightness(1.1); }
      /* 用户要求"底部中间增加按钮 show in page，将释义插入页面"：footer 三按钮
         space-between 自动左中右分布。用户裁定"所有查询表面一律绑定插入并显示按钮" */
      .show-page { padding: 8px 16px; background: #2e6b43; color: #fff; border: 0; border-radius: 8px; cursor: pointer; font-size: inherit; white-space: nowrap; }
      .show-page:hover { filter: brightness(1.1); }
      .dots { display: inline-flex; gap: 4px; align-items: center; padding: 4px 0; }
      .dots i { width: 5px; height: 5px; border-radius: 50%; background: #424942; opacity: 0.25; animation: beaver-dots 1.2s infinite ease-in-out; }
      .dots i:nth-child(2) { animation-delay: 0.2s; }
      .dots i:nth-child(3) { animation-delay: 0.4s; }
      @keyframes beaver-dots { 0%, 60%, 100% { opacity: 0.25; transform: translateY(0); } 30% { opacity: 1; transform: translateY(-2px); } }
    `;
}

export function buildPanelHTML() {
  return `
    <style>${buildPanelCss()}</style>
    <div class="panel-header">
      <div class="title">${brandIconSVG()}<span>${t('th.brand')}</span></div>
      <div class="header-stage"></div>
    </div>
    <div class="panel-content">
      ${buildCardInnerHTML()}
    </div>
  `;
}

/**
 * 公共内容结构（面板/悬浮提示/侧栏内嵌查询卡共用）
 * @param {{markButtons?: boolean}} [opts] markButtons=false 时不渲染 🏁/✓
 *   My Words 标记按钮（第561次二轮，用户裁定"多了一个添加生词按钮"：侧栏内嵌
 *   查询卡不再带标记按钮——侧栏自有生词管理，标记收敛到悬浮/右键卡；
 *   缺省渲染，右键面板与悬浮提示不受影响）
 * @returns {string}
 */
export function buildCardInnerHTML(opts) {
  const mark = !(opts && opts.markButtons === false);
  return `
    <div class="word-row">
      <span class="word"></span>
      <span class="stage"></span>
      ${mark ? `<button type="button" class="mark-fresh" title="${t('th.markFresh')}">🏁</button>` : ''}
    </div>
    <div class="phonetic-row"></div>
    <!-- 第561次三轮（用户裁定"字段多，都改键值对格式"）：字段名左列（.kv-label）、
         内容右列（.kv-value），label 右描边为对齐分割线；行显隐由各渲染方切 display -->
    <div class="kv-table">
      <div class="kv-row related-row" style="display:none">
        <div class="kv-label">${t('th.relatedWords')}</div>
        <div class="kv-value"></div>
      </div>
      <div class="kv-row trans-section">
        <div class="kv-label">${t('th.definition')}${mark ? `<button type="button" class="mark-known" title="${t('th.markKnown')}">✓</button>` : ''}</div>
        <div class="kv-value"><div class="trans-row"></div></div>
      </div>
      <div class="kv-row tags-section" style="display:none">
        <div class="kv-label">${t('th.tags')}</div>
        <div class="kv-value"><div class="tags-row"></div></div>
      </div>
    </div>
    <div class="footer">
      <button class="speak">🔊</button>
      <!-- footer 中部 show in page。用户裁定"按钮应当是便签图标🗒️。图标不需要翻译"：emoji 图标，语义进 title -->
      <button class="show-page" title="${t('btn.showInPage')}">🗒️</button>
      <button class="chat" title="${t('btn.chat')}">💬</button>
    </div>
  `;
}
