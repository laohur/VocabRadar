// =============================================================================
// SW OCR（OCR 路由：本地后端专门 OCR / LLM 视觉）
// 职责：图片入口统一缩放（handleOcrRecognize，全部 OCR 调用的收口）+ 引擎分流：
//   - provider=local-backend → 后端专门 OCR 端点 POST /api/ocr（引擎 rapidocr/VLM
//     由后端管理页 #ocr 设定决定，扩展不传 engine 不越权——20261101 用户裁定
//     "他设定的是啥就是啥"；"扩展端不再保留 OCR 模型"的旧裁定不变）；
//   - 其余 provider → LLM 视觉单次请求（llmVisionOnce，镜像 llmChatOnce 的
//     URL/头/解析）；provider 默认 official-backend（官网登录态鉴权，
//     20261027 用户裁定"默认 ocr 用官方后端"）。
// =============================================================================
import { downscaleImageDataUrl } from '../../lib/image-downscale.js';
import { _ts, log } from './log.js';
import { resolveLlmEngineCfg } from './llm.js';
import { getValidAccessToken } from './auth.js';
import { BACKEND_BASE_DEFAULT } from './backend.js';
// 引导类错误（API Key/Base URL/模型名未配置）随 UI 语言（20261014）；
//   纯技术类错误按第二百三十九次裁定固定英文。
import { t, initLang } from '../../lib/i18n.js';

// === OCR 的 LLM 引擎（视觉识别）===
// 与 handleLlmChat 同一套 llm* 配置与三类格式分流；图片走 dataURL，
//   openai/free 形态用 image_url，anthropic 形态用 base64 source 块。
// 提示词要求逐字提取可见文本（保持原语言与换行），供侧栏注释/生词流程直接消费。
const OCR_LLM_PROMPT = 'Extract ALL visible text from this image verbatim. '
  + 'Keep the original language, line breaks and reading order. '
  + 'Output ONLY the extracted text, with no commentary.';

export async function handleOcrRecognize(imageDataUrl, lang) {
  // 用户裁定"图片短边最长1280"：入口统一等比缩放——本函数是全部图片 OCR 的收口
  //   （右键/侧栏/引导页 OCR 栏与 Parser 栏/网站 Creator），在此缩放一次全部生效；
  //   缩放失败原样放行不阻断。引导页/网站侧发送前已各自缩放的，此处短边未超限
  //   会原样返回（零开销直通）。
  const ds = await downscaleImageDataUrl(imageDataUrl, 1280);
  if (ds.scaled) {
    log('[VocabRadar][sw][' + _ts() + '] OCR 图片已缩放: ' + ds.origWidth + 'x' + ds.origHeight
      + ' → ' + ds.width + 'x' + ds.height + ', ' + (ds.origBytes / 1024).toFixed(0) + 'KB → '
      + (ds.bytes / 1024).toFixed(0) + 'KB');
  } else if (ds.error) {
    log('[VocabRadar][sw][' + _ts() + '] OCR 图片缩放跳过（原图直送）: ' + ds.error);
  }
  imageDataUrl = ds.dataUrl;
  // 引擎分流（20261101 用户裁定）：local-backend 走后端专门 OCR（管理页 #ocr
  //   设定是啥就是啥），其余走 LLM 视觉。cfg 只为分流读一次，复用下方各路径。
  const cfg = await resolveLlmEngineCfg('ocr');
  if (cfg.provider === 'local-backend') {
    return handleOcrByBackend(imageDataUrl);
  }
  return handleOcrByLlm(imageDataUrl, lang);
}

// 本地后端专门 OCR：POST {BACKEND_BASE_DEFAULT}/api/ocr {image: dataURL} → {ok, text}。
// 引擎（rapidocr / VLM）由后端管理页 #ocr 的设定（cfg.ocr.engine）决定，请求**不带**
//   engine 字段（扩展不越权）；后端错误 message 如实透传（如"LLM 引擎已手动停机，
//   请到管理页…"——用户到管理页处理即可，无需本端翻译转述）。
async function handleOcrByBackend(imageDataUrl) {
  try {
    const resp = await fetch(BACKEND_BASE_DEFAULT + '/api/ocr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'omit',
      cache: 'no-store',
      body: JSON.stringify({ image: imageDataUrl })
    });
    const raw = await resp.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { /* 非 JSON 走下方 HTTP 错误分支 */ }
    if (!resp.ok || !data || data.ok !== true) {
      const msg = (data && (data.message || data.error))
        || ('HTTP ' + resp.status + ' ' + raw.slice(0, 300));
      log('[VocabRadar][sw][' + _ts() + '] OCR(backend) 失败: ' + msg);
      return { ok: false, error: 'OCR(backend): ' + msg };
    }
    // 无文字也是合法结果（text=""）：上层按"未识别到文字"提示，不算失败
    return { ok: true, text: String(data.text || '') };
  } catch (e) {
    // 网络层失败如实报因（同 llmVisionOnce 口径）：本地后端没启动时 Chrome 抛
    //   TypeError("Failed to fetch")，不点名用户无从下手
    await initLang();
    const msg = String((e && e.message) || e);
    const cause = e && e.cause ? String((e.cause && e.cause.message) || e.cause) : '';
    if (msg.includes('Failed to fetch')) {
      return { ok: false, error: t('sw.ocrBackendDown', { reason: cause || 'connection refused' }) };
    }
    return { ok: false, error: cause ? msg + ' (' + cause + ')' : msg };
  }
}

export async function handleOcrByLlm(imageDataUrl, lang) {
  const cfg = await resolveLlmEngineCfg('ocr');   // OCR-LLM 独立配置
  const out = await llmVisionOnce(cfg, OCR_LLM_PROMPT, imageDataUrl);
  if (!out.ok) {
    log('[VocabRadar][sw][' + _ts() + '] OCR(LLM) 失败: ' + out.error);
    // code 透传（如 not-connected）：content/guide 端按码分支提示，不靠字符串匹配
    return { ok: false, error: 'OCR(LLM): ' + out.error, code: out.code };
  }
  return { ok: true, text: out.content };
}

/**
 * 单来源 LLM 视觉识别（镜像 llmChatOnce 的 URL/头/解析，消息体为多模态 content 数组）
 * @returns {Promise<{ok:boolean, content?:string, error?:string}>}
 */
async function llmVisionOnce(cfg, prompt, imageDataUrl) {
  // 引导类错误文案随 UI 语言：await initLang（幂等，已初始化即刻返回）
  await initLang();
  // 鉴权分流：官方后端走官网登录态（getValidAccessToken 自动续签/清态），
  //   免 API Key（20261027 用户裁定"官方后端靠登录不靠 key"）；noKey 来源
  //   （本地后端）免 Key 强校验；其余来源无 Key 如实报错。
  const noKey = !!cfg.noKey;
  const isOfficial = cfg.provider === 'official-backend';
  const isAnthropic = cfg.format === 'anthropic';
  let authToken = null;
  if (isOfficial) {
    authToken = await getValidAccessToken();
    if (!authToken) return { ok: false, error: t('sw.ocrNotConnected'), code: 'not-connected' };
  } else if (!noKey && !cfg.apiKey) {
    return { ok: false, error: t('sw.noApiKey') };
  }
  if (!cfg.baseUrl) return { ok: false, error: t('sw.noBaseUrl') };
  if (!cfg.model) return { ok: false, error: t('sw.noModel') };

  // 解析 dataURL：data:image/png;base64,xxxx
  const m = /^data:([^;]+);base64,(.*)$/s.exec(imageDataUrl || '');
  if (!m) return { ok: false, error: 'imageDataUrl is not a base64 dataURL' };
  const mime = m[1];
  const b64 = m[2];

  const url = cfg.baseUrl + (isAnthropic ? '/v1/messages' : '/chat/completions');
  const headers = { 'Content-Type': 'application/json' };
  if (isOfficial) {
    // 官方后端：官网登录态 Bearer（token 已在上方校验非空）
    headers['Authorization'] = 'Bearer ' + authToken;
  } else if (isAnthropic) {
    headers['x-api-key'] = cfg.apiKey;
    headers['anthropic-version'] = '2023-06-01';
    headers['anthropic-dangerous-direct-browser-access'] = 'true';
  } else if (!noKey && cfg.apiKey) {
    headers['Authorization'] = 'Bearer ' + cfg.apiKey;
  }
  let body;
  if (isAnthropic) {
    body = JSON.stringify({
      model: cfg.model,
      max_tokens: 2048,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image', source: { type: 'base64', media_type: mime, data: b64 } }
        ]
      }],
      stream: false
    });
  } else {
    body = JSON.stringify({
      model: cfg.model,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: imageDataUrl } }
        ]
      }],
      stream: false
    });
  }
  log('[VocabRadar][sw][' + _ts() + '] ocrLLM provider=' + cfg.provider + ' format=' + cfg.format + ' model=' + cfg.model);
  try {
    const resp = await fetch(url, { method: 'POST', headers, credentials: 'omit', cache: 'no-store', body });
    const raw = await resp.text();
    if (!resp.ok) {
      console.warn('[VocabRadar][sw][' + _ts() + '] ocrLLM HTTP ' + resp.status + ': ' + raw.slice(0, 300));
      return { ok: false, error: 'HTTP ' + resp.status + ' ' + raw.slice(0, 300) };
    }
    let data = null;
    try { data = JSON.parse(raw); } catch (e) {
      return { ok: false, error: 'Response is not JSON: ' + raw.slice(0, 200) };
    }
    let content = '';
    if (isAnthropic) {
      content = Array.isArray(data && data.content)
        ? data.content.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('')
        : '';
    } else {
      content = data && data.choices && data.choices[0] && data.choices[0].message
        ? String(data.choices[0].message.content || '')
        : '';
    }
    if (!content) return { ok: false, error: 'No content in response: ' + raw.slice(0, 200) };
    return { ok: true, content };
  } catch (e) {
    console.error('[VocabRadar][sw][' + _ts() + '] ocrLLM 异常:', e);
    // 网络层失败如实报因（e.cause 先例见 sw/backend.js handleFetchText）：
    //   本地后端没启动时 Chrome 抛 TypeError("Failed to fetch")，不点名用户无从下手
    const msg = String((e && e.message) || e);
    const cause = e && e.cause ? String((e.cause && e.cause.message) || e.cause) : '';
    if (cfg.provider === 'local-backend' && msg.includes('Failed to fetch')) {
      return { ok: false, error: t('sw.ocrBackendDown', { reason: cause || 'connection refused' }) };
    }
    return { ok: false, error: cause ? msg + ' (' + cause + ')' : msg };
  }
}
