// 界面语言 i18n 模块（门面）
// 存储 key: uiLanguage，默认 'en'。
//
// 语言词条文件拆分（2026-11-21）：DICT 各语言段拆为 src/lib/i18n/<code>.js
//   （本文件原 1108 行，十语全覆盖后超 1000 行上限；en/zh 机械拆出，其余 8 语
//   全量翻译，各 ~340 行）。本文件只留聚合与逻辑。
//
// === UI 语言列表：十二语（2026-11-22 第595次用户令：改为 ar/de/en/es/fr/hi/it/ja/ko/pt/ru/zh） ===
// 第594次十语（中/日/韩/俄/英/法/西/葡/德/阿）基础上递补意语(it)与印地语(hi)，
// 顺序按两位语言码字母序（ws/vs 端下拉 [..UI_LANGS].sort() 与引导页原序展示自此一致）。
// popup.html 硬编码 option 需与此同步。词条覆盖：十二语均含全部 334 键（en 基准，
// zh 332 键缺 toast.noVideo/th.brand 回退 en）；it/hi 全量翻译于 src/lib/i18n/{it,hi}.js。
export const UI_LANGS = ['ar', 'de', 'en', 'es', 'fr', 'hi', 'it', 'ja', 'ko', 'pt', 'ru', 'zh'];

// 语言词条聚合：各语言文件位于 src/lib/i18n/<code>.js
import { DICT as DICT_AR } from './i18n/ar.js';
import { DICT as DICT_DE } from './i18n/de.js';
import { DICT as DICT_EN } from './i18n/en.js';
import { DICT as DICT_ES } from './i18n/es.js';
import { DICT as DICT_FR } from './i18n/fr.js';
import { DICT as DICT_HI } from './i18n/hi.js';
import { DICT as DICT_IT } from './i18n/it.js';
import { DICT as DICT_JA } from './i18n/ja.js';
import { DICT as DICT_KO } from './i18n/ko.js';
import { DICT as DICT_PT } from './i18n/pt.js';
import { DICT as DICT_RU } from './i18n/ru.js';
import { DICT as DICT_ZH } from './i18n/zh.js';

const DICT = {
  ar: DICT_AR,
  de: DICT_DE,
  en: DICT_EN,
  es: DICT_ES,
  fr: DICT_FR,
  hi: DICT_HI,
  it: DICT_IT,
  ja: DICT_JA,
  ko: DICT_KO,
  pt: DICT_PT,
  ru: DICT_RU,
  zh: DICT_ZH
};

// === 各语言英文名称（第二百二十八次，用户："释义语言统一英文名称"） ===
// 释义语言下拉用英文名统一呈现（学习语言/界面语言下拉仍用本地化名 LANG_NAMES）。
// 2026-10-29：TRANSLATE_LANGS 退役后本表保留为名称兜底——语言列表来自档位
// （langlists/WF_LANGS），未命中的语言显示码；英文名取自 VocabFreq README 语言表。
export const LANG_NAMES_EN = {
  en: 'English', zh: 'Chinese', hi: 'Hindi', es: 'Spanish', fr: 'French',
  ar: 'Arabic', bn: 'Bengali', pt: 'Portuguese', ru: 'Russian', ur: 'Urdu',
  id: 'Indonesian', de: 'German', ja: 'Japanese', tr: 'Turkish', fil: 'Filipino',
  vi: 'Vietnamese', ta: 'Tamil', ko: 'Korean', fa: 'Persian', it: 'Italian',
  ms: 'Malay', pl: 'Polish', uk: 'Ukrainian', nl: 'Dutch', ro: 'Romanian',
  sh: 'Serbo-Croatian', el: 'Greek', hu: 'Hungarian', cs: 'Czech', sv: 'Swedish',
  he: 'Hebrew', bg: 'Bulgarian', da: 'Danish', fi: 'Finnish', nb: 'Norwegian Bokmål',
  sk: 'Slovak', ca: 'Catalan', lt: 'Lithuanian', sl: 'Slovenian', mk: 'Macedonian',
  lv: 'Latvian', is: 'Icelandic',
  // VocabFreq 净新增 68 语（英文名，码序与 TRANSLATE_LANGS 追加段一致）
  af: 'Afrikaans', am: 'Amharic', arz: 'Egyptian Arabic', as: 'Assamese',
  ast: 'Asturian', az: 'Azerbaijani', azb: 'South Azerbaijani', ba: 'Bashkir',
  be: 'Belarusian', bew: 'Betawi', bo: 'Tibetan', bs: 'Bosnian',
  ce: 'Chechen', ceb: 'Cebuano', ckb: 'Central Kurdish', cy: 'Welsh',
  dv: 'Dhivehi', eo: 'Esperanto', et: 'Estonian', eu: 'Basque',
  fy: 'West Frisian', ga: 'Irish', gl: 'Galician', gmh: 'Middle High German',
  gu: 'Gujarati', ha: 'Hausa', hr: 'Croatian', hy: 'Armenian',
  ig: 'Igbo', ka: 'Georgian', kk: 'Kazakh', km: 'Khmer',
  kn: 'Kannada', ku: 'Kurdish', ky: 'Kyrgyz', la: 'Latin',
  lb: 'Luxembourgish', lo: 'Lao', mg: 'Malagasy', ml: 'Malayalam',
  mn: 'Mongolian', mr: 'Marathi', mt: 'Maltese', my: 'Myanmar',
  ne: 'Nepali', new: 'Newari', nn: 'Norwegian Nynorsk', no: 'Norwegian',
  nrm: 'Norman', oc: 'Occitan', or: 'Odia', pa: 'Punjabi',
  pnb: 'Western Punjabi', ps: 'Pashto', sd: 'Sindhi', si: 'Sinhala',
  so: 'Somali', sq: 'Albanian', sr: 'Serbian', sw: 'Swahili',
  te: 'Telugu', tg: 'Tajik', th: 'Thai', tt: 'Tatar',
  ug: 'Uyghur', uz: 'Uzbek', war: 'Waray', yi: 'Yiddish'
};

// === 各语言的本地化名称（用于下拉菜单显示） ===
// 反思（2026-08-02）：用户在自己母语中看到的语言名称，便于识别
// 2026-10-29：TRANSLATE_LANGS 退役后本表保留为名称兜底（档位语言列表未命中
// 的语言，下拉显示码或 README 自称名）。
// 自称名取自 vocabradar/VocabFreq README 语言表（native name 列）。
export const LANG_NAMES = {
  // === UI 十二种语言（界面语言下拉用；it/hi 两键在下方大表中，第595次递补） ===
  en: 'English',
  zh: '中文',
  ja: '日本語',
  ko: '한국어',
  ru: 'Русский',
  fr: 'Français',
  es: 'Español',
  pt: 'Português',
  de: 'Deutsch',
  ar: 'العربية',
  // === 其余语言（原 wordfreq 32 种 + VocabFreq 净新增 68 种，均为目标/释义语言可选） ===
  hi: 'हिन्दी',
  bn: 'বাংলা',
  bg: 'Български',
  ca: 'Català',
  cs: 'Čeština',
  da: 'Dansk',
  el: 'Ελληνικά',
  fa: 'فارسی',
  fi: 'Suomi',
  fil: 'Filipino',
  he: 'עברית',
  hu: 'Magyar',
  id: 'Bahasa Indonesia',
  is: 'Íslenska',
  it: 'Italiano',
  lt: 'Lietuvių',
  lv: 'Latviešu',
  mk: 'Македонски',
  ms: 'Bahasa Melayu',
  nb: 'Norsk Bokmål',
  nl: 'Nederlands',
  pl: 'Polski',
  ro: 'Română',
  sh: 'Српскохрватски',
  sk: 'Slovenčina',
  sl: 'Slovenščina',
  sv: 'Svenska',
  ta: 'தமிழ்',
  tr: 'Türkçe',
  uk: 'Українська',
  ur: 'اردو',
  vi: 'Tiếng Việt',
  // VocabFreq 净新增 68 语（自称名，码序与 TRANSLATE_LANGS 追加段一致）
  af: 'Afrikaans',
  am: 'አማርኛ',
  arz: 'مصرى',
  as: 'অসমীয়া',
  ast: 'asturianu',
  az: 'azərbaycan',
  azb: 'تۆرکجه',
  ba: 'башҡортса',
  be: 'беларуская',
  bew: 'Basa Betawi',
  bo: 'བོད་ཡིག',
  bs: 'bosanski',
  ce: 'нохчийн',
  ceb: 'Cebuano',
  ckb: 'کوردی',
  cy: 'Cymraeg',
  dv: 'ދިވެހި',
  eo: 'Esperanto',
  et: 'eesti',
  eu: 'euskara',
  fy: 'Frysk',
  ga: 'Gaeilge',
  gl: 'galego',
  gmh: 'Mittelhochdeutsch',
  gu: 'ગુજરાતી',
  ha: 'Harshen Hausa',
  hr: 'hrvatski',
  hy: 'հայերեն',
  ig: 'Asụsụ Igbo',
  ka: 'ქართული',
  kk: 'қазақша',
  km: 'ខ្មែរ',
  kn: 'ಕನ್ನಡ',
  ku: 'kurdî',
  ky: 'кыргызча',
  la: 'Latina',
  lb: 'Lëtzebuergesch',
  lo: 'ພາສາລາວ',
  mg: 'Malagasy',
  ml: 'മലയാളം',
  mn: 'монгол',
  mr: 'मराठी',
  mt: 'Malti',
  my: 'မြန်မာ',
  ne: 'नेपाली',
  new: 'नेपाल भाषा',
  nn: 'norsk nynorsk',
  no: 'norsk',
  nrm: 'Normaund',
  oc: 'occitan',
  or: 'ଓଡ଼ିଆ',
  pa: 'ਪੰਜਾਬੀ',
  pnb: 'پنجابی',
  ps: 'پښتو',
  sd: 'سنڌي',
  si: 'සිංහල',
  so: 'Soomaaliga',
  sq: 'shqip',
  sr: 'српски',
  sw: 'Kiswahili',
  te: 'తెలుగు',
  tg: 'тоҷикӣ',
  th: 'ไทย',
  tt: 'татарча',
  ug: 'ئۇيغۇرچە',
  uz: 'oʻzbekcha',
  war: 'Winaray',
  yi: 'ייִדיש'
};

let _lang = 'en';
let _initialized = false;
const _listeners = new Set();

function readStored() {
  return new Promise((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      resolve('en');
      return;
    }
    chrome.storage.local.get({ uiLanguage: 'en' }, (res) => resolve(res.uiLanguage || 'en'));
  });
}

export async function initLang() {
  if (_initialized) return _lang;
  _lang = await readStored();
  // 非法值（如旧版残留或外部修改）回退到 en
  if (!UI_LANGS.includes(_lang)) _lang = 'en';
  _initialized = true;
  // 监听其他上下文的切换
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.uiLanguage && changes.uiLanguage.newValue !== _lang) {
        const newLang = changes.uiLanguage.newValue || 'en';
        _lang = UI_LANGS.includes(newLang) ? newLang : 'en';
        _listeners.forEach((fn) => { try { fn(_lang); } catch (e) { /* ignore */ } });
      }
    });
  }
  return _lang;
}

export function getLang() {
  return _lang;
}

/**
 * 设置界面语言
 * @param {string} lang 语言代码（必须在 UI_LANGS 内）
 */
export function setLang(lang) {
  _lang = UI_LANGS.includes(lang) ? lang : 'en';
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    chrome.storage.local.set({ uiLanguage: _lang });
  }
  _listeners.forEach((fn) => { try { fn(_lang); } catch (e) { /* ignore */ } });
}

/**
 * 切换语言（旧版二选一，保留兼容）
 * 反思（2026-08-02）：toggleLang 已不适用于10种语言切换，
 *   popup/sidebar 改为下拉菜单直接调 setLang。保留此函数仅向后兼容。
 */
export function toggleLang() {
  setLang(_lang === 'en' ? 'zh' : 'en');
}

/** 翻译 key，支持插值 {var}；回退链 当前语言 → en → 返回 key 本身 */
export function t(key, vars) {
  let s = (DICT[_lang] && DICT[_lang][key]) || DICT.en[key];
  if (s === undefined) return key;
  if (vars) {
    for (const k in vars) {
      s = s.split(`{${k}}`).join(vars[k]);
    }
  }
  return s;
}

/** 注册语言变更回调，返回取消订阅函数 */
export function onLangChange(fn) {
  _listeners.add(fn);
  return () => _listeners.delete(fn);
}
