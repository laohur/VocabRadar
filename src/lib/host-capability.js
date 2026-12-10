// =============================================================================
// host-capability.js —— 站点整片下载能力结论缓存（第645次）
// -----------------------------------------------------------------------------
// 职责：按 host 记住“这个站点能不能整片下载/转写”。点播点 ASR 时先读结论：
//   ok      → 直接提交整片 job（不再预采音等待）；
//   bad     → 不再提交 job，直接进实时采音（省掉最多 30s 的等待）；
//   unknown → 沿用原口径：点击即预采音，job 确认可用则丢弃缓存、失败则立即转实时。
// 结论来源是**真实 job 的结局**（下载阶段是否走通），不是另开一次探测请求：
//   同一 URL 的 yt-dlp 解析本来就由 job 完成，另发探测只会多花一次取流时间。
// 判定口径：
//   - 只有 job 进入 transcribing（= 下载/取流已完成）才算 ok，成功一次即记；
//   - 下载阶段失败要**连续两次**才记 bad（一次失败可能只是网络/限流/临时失效）；
//   - ok/bad 都有有效期（ok 30 天、bad 7 天），站点改了支持情况能自然过期重试。
// 关系：被 src/content/vs/asr-flow.js 调用；只用 chrome.storage.local，无后端依赖。
// =============================================================================

const KEY = 'asrHostCap';
const OK_TTL_MS = 30 * 86400000;
const BAD_TTL_MS = 7 * 86400000;
const BAD_STRIKES = 2;

function _ts() {
  const d = new Date();
  return d.toLocaleTimeString('en-GB', { hour12: false }) + '.' +
    String(d.getMilliseconds()).padStart(3, '0');
}

function _log(...a) { try { console.log('[VocabRadar][hostcap][' + _ts() + ']', ...a); } catch (e) { /* ignore */ } }

/** URL → 站点键（去 www./m. 前缀，只认 host）。非法 URL 返回 ''（不缓存）。 */
export function hostOf(url) {
  try {
    const h = String(new URL(url || location.href).hostname || '').toLowerCase();
    return h.replace(/^(www\d*|m|mobile)\./, '');
  } catch (e) {
    return '';
  }
}

function _getStore() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get({ [KEY]: null }, (obj) => {
        const v = obj && obj[KEY];
        resolve(v && v.v === 1 && v.hosts ? v : { v: 1, hosts: {} });
      });
    } catch (e) {
      resolve({ v: 1, hosts: {} });
    }
  });
}

function _putStore(store) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.set({ [KEY]: store }, () => resolve(true));
    } catch (e) {
      resolve(false);
    }
  });
}

function _fresh(rec, now) {
  if (!rec || !rec.s) return null;
  const ttl = rec.s === 'ok' ? OK_TTL_MS : BAD_TTL_MS;
  if (!rec.ts || now - rec.ts > ttl) return null;
  return rec;
}

/** 读结论：'ok' | 'bad' | 'unknown'。 */
export async function getHostVerdict(url) {
  const host = hostOf(url);
  if (!host) return 'unknown';
  const store = await _getStore();
  const rec = _fresh(store.hosts[host], Date.now());
  return rec ? rec.s : 'unknown';
}

/**
 * 记录真实结局。
 * @param {string} url 页面 URL（取 host）
 * @param {boolean} ok 下载/取流是否走通（job 进入 transcribing 即算走通）
 * @param {string} [detail] 诊断信息（失败原因）
 * @returns {Promise<string>} 记录后的结论
 */
export async function noteHostOutcome(url, ok, detail) {
  const host = hostOf(url);
  if (!host) return 'unknown';
  const store = await _getStore();
  const now = Date.now();
  const prev = _fresh(store.hosts[host], now);
  let rec;
  if (ok) {
    rec = { s: 'ok', n: 0, ts: now };
  } else {
    // 连续失败计数：达 BAD_STRIKES 才翻 bad，否则保持原状态（unknown 或 ok）。
    const n = (prev ? (prev.n || 0) : 0) + 1;
    const state = prev && prev.s ? prev.s : 'unknown';
    rec = n >= BAD_STRIKES
      ? { s: 'bad', n, ts: now }
      : { s: state === 'ok' ? 'ok' : 'unknown', n, ts: prev && prev.ts ? prev.ts : now };
  }
  store.hosts[host] = rec;
  // 只留最近 200 个站点，防长期使用把 storage 撑大（object 键序即插入序）。
  const keys = Object.keys(store.hosts);
  if (keys.length > 200) {
    for (const k of keys.slice(0, keys.length - 200)) delete store.hosts[k];
  }
  await _putStore(store);
  _log(host, ok ? 'ok' : 'fail', '→', rec.s, rec.n > 1 ? ('n=' + rec.n) : '',
    detail ? ('· ' + String(detail).slice(0, 120)) : '');
  return rec.s;
}

/** 清掉某站点结论（调试/站点改版后手动重试）。 */
export async function clearHostVerdict(url) {
  const host = hostOf(url);
  if (!host) return false;
  const store = await _getStore();
  if (!store.hosts[host]) return false;
  delete store.hosts[host];
  await _putStore(store);
  return true;
}
