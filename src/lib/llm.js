/**
 * llm.js —— 对话（Chat）大模型配置：来源预置表 + 配置解析
 *
 * 本文件只负责"配置数据与解析"，不含网络请求，使 引导页(src/guide/guide.js) 与
 *   后台(src/background/sw/llm.js) 共用同一份来源表，避免两处各写一份导致地址/模型名不一致。
 *
 * format 维度决定请求分支（分支实现在 sw/llm.js 的 handleLlmChat，本文件只声明 format）：
 *     - 'openai'    ：POST {baseUrl}/chat/completions，Authorization: Bearer <key>，取 choices[0].message.content
 *     - 'anthropic' ：POST {baseUrl}/v1/messages，x-api-key + anthropic-version 头，max_tokens 必填，取 content[0].text
 *
 * 「河狸后端」组：local-backend（本地后端 http://127.0.0.1:7777/v1，OpenAI 格式，免 Key；
 *   预置地址即默认 7777，用户在 Endpoint 填空填完整地址即指向自定义端口，形制与其他
 *   LLM API 一致）与 official-backend（官方后端，阶段三上线，先占位域名）。format 仍为
 *   'openai'：请求形状复用既有 openai 分支，无 Key 时不带 Authorization 头，与本地后端
 *   （CORS/Host 已放行）天然兼容。group 字段供引导页下拉单独分组，noKey 字段标记免 Key。
 *
 * 免费直连（free）组已裁撤（对话 LLM 与 ASR/OCR 同口径）：免注册公开端点限流不可靠，
 *   开箱即用改由 local-backend（免 Key）/ official-backend（登录态）承担。
 *
 * 注意：新增来源域名必须同时写入 data/manifest.json 的
 *   content_security_policy.extension_pages 的 connect-src，否则后台 fetch 会被 CSP 拦截。
 */

// API 格式的分组显示名：引导页下拉用 <optgroup> 按此分组，让"要不要账号"一眼可辨
// （backend 组的 provider 以 group 字段归入，format 仍是 'openai'）
export const LLM_FORMAT_GROUPS = [
  { format: 'backend', label: { en: 'VocabRadar backend', zh: '河狸后端' } },
  { format: 'openai', label: { en: 'OpenAI Chat Completion Style', zh: 'OpenAI Chat Completion 格式' } },
  { format: 'anthropic', label: { en: 'Anthropic Messages Style', zh: 'Anthropic Messages 格式' } }
];

// 来源预置表：id / format / 显示名（中英）/ 接口地址 / 默认模型。
// 不内置任何他人的 Key（既不合法也会失效），需要账号的来源只预置
//   "地址 + 模型名"两件麻烦事，用户只粘贴 Key 即可用。
export const LLM_PROVIDERS = [
  {
    // 本地后端 —— backend 目录的 Flask 网关（默认对外 7777，llama-server 内部 7788），
    //   /v1/chat/completions 为 OpenAI 格式。本地使用免 Key：无 Key 时 openai 分支
    //   不带 Authorization 头，与后端 CORS/Host 校验兼容。
    id: 'local-backend',
    format: 'openai',
    group: 'backend',
    noKey: true,
    label: { en: 'Local', zh: '本地' },
    baseUrl: 'http://127.0.0.1:7777/v1',
    model: 'qwen3.5-0.8b'
  },
  {
    // 官方后端：api.vocabradar.com，openai 格式。鉴权走官网登录态——请求带
    //   Authorization: Bearer <accessToken>（SW 侧 getValidAccessToken 自动续签，
    //   同 subs-share 口径），不靠 API Key（20261027 用户裁定"官方后端靠登录不靠
    //   key"，OCR 默认此源；label 去掉未上线标注）。authLogin 标记供引导页
    //   Key 框占位与服务检测分流（登录态探测）。
    id: 'official-backend',
    format: 'openai',
    group: 'backend',
    authLogin: true,
    label: { en: 'Official', zh: '官方' },
    baseUrl: 'https://api.vocabradar.com/v1',
    model: 'qwen3.5-0.8b'
  },
  {
    id: 'groq',
    format: 'openai',
    label: { en: 'Groq', zh: 'Groq' },
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile'
  },
  {
    id: 'openrouter',
    format: 'openai',
    label: { en: 'OpenRouter', zh: 'OpenRouter' },
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'google/gemma-3-27b-it:free'
  },
  {
    id: 'gemini',
    format: 'openai',
    label: { en: 'Google Gemini', zh: 'Google Gemini' },
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash'
  },
  {
    // OpenAI 官方即 openai 格式的"原型"，放在本组首位更符合直觉。
    id: 'openai',
    format: 'openai',
    label: { en: 'OpenAI', zh: 'OpenAI' },
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini'
  },
  {
    id: 'deepseek',
    format: 'openai',
    label: { en: 'DeepSeek', zh: 'DeepSeek' },
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat'
  },
  {
    // 自定义 ①：任意 OpenAI 格式兼容服务（本地 Ollama / vLLM / 中转站均可），地址与模型名由用户填
    id: 'custom-openai',
    format: 'openai',
    label: { en: 'Custom', zh: '自定义' },
    baseUrl: '',
    model: ''
  },
  {
    // Anthropic 官方：与 OpenAI 格式不兼容（路径、鉴权头、响应结构、max_tokens 均不同）
    id: 'anthropic',
    format: 'anthropic',
    label: { en: 'Anthropic Claude', zh: 'Anthropic Claude' },
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-3-5-haiku-latest'
  },
  {
    // 自定义 ②：任意 Anthropic 格式兼容服务（自建代理 / 企业网关）
    id: 'custom-anthropic',
    format: 'anthropic',
    label: { en: 'Custom', zh: '自定义' },
    baseUrl: '',
    model: ''
  }
];

// 默认来源：免 Key 的本地后端 —— 免费直连（free）组裁撤后的开箱即用承担者（与 ASR
//   默认同口径）；本地后端未启动时请求失败如实报错，引导页检测按钮可排查。已配置过的
//   用户 storage 里存着自己的 llmProvider，不受影响。
export const LLM_DEFAULT_PROVIDER = 'local-backend';
// 默认对话提示词拆成两套：
//   1. 单词类查询（右键查询、悬浮提示里点开的单词）—— 讨论对象是一个词/一小段选区，
//      故模板带 {text} 占位（{text} = 该词/选区，{lang} = 释义语言）；
//   2. 侧栏（文本侧栏正文、视频侧栏字幕）—— 讨论对象是整篇正文，正文另由面板顶部
//      「The context is」上下文区承载，提问语只需指向"上面的文本"，故模板不含 {text}。
// 20261022 优化（调研 kiss-translator / openai-translator / chatGPTBox 的同类提示词）：
//   · 单词模板给模型一个紧凑输出契约（词性/核心释义/例句），并利用单词入口默认携带的
//     网页正文上下文消歧义——语境义优先（kiss-translator "Context first" 同思路）；
//     上下文被用户关掉时，条件句自动退化为普通释义，不致跑偏；
//   · 摘要模板限定"只总结要点、不解读不添加"（openai-translator "summarize, don't
//     interpret"），防弱模型（默认免费源多为 7B 级）跑题加戏；
//   · 第568次：摘要输出格式美化——主要观点逐条列出（每行一条 "- " 起头）。聊天面板
//     .msg 为 white-space:pre-wrap 纯文本渲染（chat.js），不解析 markdown，故用平文本
//     列表而非 markdown 语法；同步生效于 config.json chatSidebarPrompt 出厂值（第一
//     优先，只改此处不生效——见 chat.js 第357次三级取数注释）；
//   · 第583次（用户裁定"出观点前加上时间而不是-"）：视频模板改为每条观点以出处字幕
//     行的时间戳起头——视频侧栏对话上下文行本就由 formatTime 起头（m:ss / h:mm:ss，
//     buildSubtitleBody，subtitle-renderer.js），模型照抄行首时间即可回视频定位；
//     文本侧栏正文无时间戳概念，CHAT_TEXT_SIDEBAR_PROMPT 仍 "- " 起头不动。
//   · 两条模板都保持两句话内的短度：它们会原样预填进输入框给用户看和改，
//     复杂的输出格式契约（词典卡、JSON 之类）应放 system 位而非此处。
export const CHAT_WORD_PROMPT = 'Explain "{text}" in {lang} as a dictionary entry: part of speech, core meanings, and one example sentence with a {lang} translation. If the context above shows how it is used, give that meaning first.';
// 2026-11-02 说话人提示词回退（用户裁定："后端总结中区分说话人效果不好，提示词取消区分，
//   只是提醒模型可能多人混说"）：原模板要求按说话人分开、不得归一、归属不明必点明，
//   总结模型（尤其本地小模型）做不好轮次归属，反而产出错标/加戏；故取消一切区分、
//   映射、点名归属的指令，只留一句"可能多人混说"的提醒。
//   网页正文天然无说话人概念，故两套模板仍分开放（chatTextSidebarPrompt 不作此提醒）。
//   子类型由调用方在 kind 参数里区分：'video-sidebar' 与 'text-sidebar'。
//   二者在 config.json 各有独立 key（chatVideoSubtitlePrompt / chatTextSidebarPrompt），
//   引导页各一个 textarea；旧键 chatSidebarPrompt 留作迁移源（已存则复制给两个新 key 后等价失效）。
export const CHAT_VIDEO_SIDEBAR_PROMPT = 'Summarize the video subtitles above in {lang} as a bullet list: one line per main point, each starting with the timestamp of the subtitle line it comes from (e.g. "1:23 "). Only the key points, concise and faithful. Do not interpret or add anything. Note: the subtitles may mix several speakers, so different points may come from different people.';
export const CHAT_TEXT_SIDEBAR_PROMPT = 'Summarize the text above in {lang} as a bullet list: one line per main point, starting with "- ". Only the key points, concise and faithful to the original. Do not interpret or add anything.';
// 保留别名作兜底（仅 guide.js 默认值合并用；chat.js 已按子类型精确取值）
export const CHAT_SIDEBAR_PROMPT = CHAT_TEXT_SIDEBAR_PROMPT;
// 翻译提示词兜底模板：正常走 config.json 出厂值 > storage > 此常量 三级优先，
//   由 translator/index.js 组装（{text} = 选中文本，{lang} = 释义语言名），SW 端只做哑管道直发。
//   约束句式防 LLM 输出解释/引号等冗余内容。
export const LLM_TRANSLATE_PROMPT = 'Translate "{text}" into {lang}. Output only the translation: no explanations, no quotes.';

// 第613次：主动查询（悬浮/点击/右键/侧栏查询）的结构化词典提示词。
// 参考同类产品（LobeChat English Words Helper、chatGPTBox 词典模式、常见「GPT 词典」
// 提示词）的共性：音标 + 词性 + 精简释义、语境义优先、多音/多义按常用度列前几条；
// 区别是输出严格 JSON，便于卡片直接拆音标行与释义行，且明确 IPA 口径（英语 r=ɹ，
// 不用常见词典的宽式 r），与 VocabPhoneticMap 数据集一致。
// 占位：{text}=单词、{lang}=学习语言名、{meaning}=释义语言名、{context}=可选上下文。
// 三级取数：config.json llmLookupPrompt ＞ storage llmLookupPrompt ＞ 本常量。
export const LLM_LOOKUP_PROMPT = [
  'You are a concise bilingual dictionary for a vocabulary-learning browser extension.',
  'Word: "{text}"',
  'Learning language: {lang}',
  'Explain in: {meaning}',
  '',
  'Output exactly ONE JSON object, no markdown, no code fences:',
  '{"phonetic":"...","senses":[{"pos":"n.","meaning":"..."},{"pos":"v.","meaning":"..."}]}',
  '',
  'Rules:',
  '1. phonetic: strict IPA without surrounding slashes. English r is ɹ (not r); r-colored vowels are ɚ/ɝ. Chinese: pinyin with tone marks. Japanese: katakana. Korean: romanization. If the word has several common pronunciations, list up to 3 joined by " / ", most common first.',
  '2. senses: at most 3 common senses, each meaning concise (about 12 Chinese characters or the equivalent in {meaning}) and prefixed with a standard part-of-speech abbreviation. No examples, etymology, synonyms, or extra text.',
  '3. If context is provided, put the sense used in the context first, but still list the other common senses.',
  '4. If the input is not a single word, return {"phonetic":"","senses":[]}.',
  'Context (may be empty): {context}'
].join('\n');

// 结构化词典请求的 system 位：只负责压住"别解释、别加 markdown"，具体契约在用户提示词。
export const LLM_LOOKUP_SYSTEM = 'You are a dictionary API inside a browser extension. '
  + 'Reply with exactly one JSON object and nothing else. Do not add explanations, markdown, or code fences.';

/**
 * 按 id 取预置来源；未知 id 回退到默认来源（避免 storage 残留旧 id 导致取不到）
 * @param {string} id 来源 id
 * @returns {object} 预置来源对象
 */
export function getProvider(id) {
  return LLM_PROVIDERS.find((p) => p.id === id)
    || LLM_PROVIDERS.find((p) => p.id === LLM_DEFAULT_PROVIDER);
}

/**
 * 把 storage 里的设置解析为一次请求所需的最终配置
 * 规则：用户显式填写的 baseUrl/model 优先，留空则回退到所选来源的预置值。
 * @param {object} res chrome.storage.local 读出的设置对象
 * @returns {{provider:string, format:string, noKey:boolean, baseUrl:string, model:string,
 *   apiKey:string, userBaseUrl:boolean, userModel:boolean}}
 *   userBaseUrl/userModel 标记"是否为用户手填"，后台据此判断能否用轮替替换地址与模型；
 *   noKey 标记来源是否免 Key（本地后端）——后台 llmVisionOnce 据此豁免 Key 强校验，
 *   llmTranscribeBlob 鉴权头逻辑本就兼容无需改
 */
export function resolveLlmConfig(res) {
  const p = getProvider(res && res.llmProvider);
  const rawBase = String((res && res.llmBaseUrl) || '').trim().replace(/\/+$/, '');
  const rawModel = String((res && res.llmModel) || '').trim();
  const baseUrl = rawBase || String(p.baseUrl || '').trim().replace(/\/+$/, '');
  const model = rawModel || String(p.model || '').trim();
  const apiKey = String((res && res.llmApiKey) || '').trim();
  // format 随来源走：三类请求分支据此选择路径/鉴权头/响应解析
  return {
    provider: p.id,
    format: p.format || 'openai',
    noKey: !!p.noKey,
    baseUrl,
    model,
    apiKey,
    userBaseUrl: !!rawBase,
    userModel: !!rawModel
  };
}
