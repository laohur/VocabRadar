// 自动生成：node scripts/gen-langlists.mjs（勿手改）
// 来源：VocabFreq README.md 三档语言表（第 1 列=码、第 3 列=自称名）。
// 用户裁定"只记住小档，其他靠加载"（2026-10-29）：仅内置 small 档；middle/large
// 档运行时经 SW 从数据集 README.md 拉取解析（wf.js WF_LANGS）。

// 三档档位键（与数据集目录 data_<tier>/ 一致）
export const WF_TIERS = ['small', 'middle', 'large'];
// 默认档位（用户裁定 2026-10-29）
export const DEFAULT_WF_TIER = 'small';

// small 档 43 语（README 排序，code → 自称名）
export const SMALL_LANGS = {
  "ur": "اردو",
  "ms": "bahasa Malaysia",
  "vi": "Tiếng Việt",
  "fil": "Filipino",
  "ca": "català",
  "pt": "português",
  "fa": "فارسی",
  "sv": "svenska",
  "nb": "norsk bokmål",
  "fr": "français",
  "mk": "македонски",
  "id": "bahasa Indonesia",
  "it": "italiano",
  "es": "español",
  "en": "English",
  "nl": "Nederlands",
  "bn": "বাংলা",
  "hi": "हिन्दी",
  "da": "dansk",
  "lv": "latviešu",
  "ro": "română",
  "pl": "polski",
  "is": "íslenska",
  "ja": "日本語",
  "bg": "български",
  "zh": "中文",
  "sl": "slovenščina",
  "he": "עברית",
  "de": "Deutsch",
  "ar": "العربية",
  "ko": "한국어",
  "uk": "українська",
  "cs": "čeština",
  "el": "Ελληνικά",
  "sk": "slovenčina",
  "sh": "srpski (latinica)",
  "fi": "suomi",
  "hu": "magyar",
  "lt": "lietuvių",
  "ru": "русский",
  "tr": "Türkçe",
  "ta": "தமிழ்",
  "th": "ไทย",
};
