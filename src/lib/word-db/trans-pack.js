// =============================================================================
// 翻译包引擎（第561次起；第563次改站点源；第569次修落库顺序/解码分流；第570次三源链；
//   第588次曾删站点支路，第589次用户定序纠正：hf → hf-mirror → 站点 三源全保留）
// 职责：把离线翻译包下载、校验、解码后批量写入词典 d_trans 分表（translationLang=
//   meaning）——此后 translator 首层词典缓存即命中（getWordCached 按 translationLang
//   校验语言对）。泛化内置英中翻译包（loadBuiltinEnZh，本地 en→zh）到全语言对。
// 权威源口径（分轮裁定）：
//   en→zh 用内置包（第561次五轮"英中翻译包用之前的"，本引擎对该语言对直接跳过）；
//   其余语言对在线包覆盖写为权威（"新增的放 CDN，之前文件依旧在"）。
// 源链（第589次用户定序"数据源顺序是hf，hf-mirror, 站点"：①HF 直连 ②镜像 ③站点；
//   第588次误删站点支路已恢复，第570次"先找hf"语义落实为直连优先，结构与 sw/wf.js 同构）：
//   ①huggingface.co 直连——HF 数据集 vocabradar/WordTranslation（data/<src>_<dst>.jsonl.gz，
//     files.json bytes+SHA-256 校验；官方源优先）；
//   ②hf-mirror——同数据集镜像（国内可达稳定）；
//   ③站点——siteUrl()/data/<src>/translations_<dst>.json.gz + manifest.json
//     （第563次形态，totalEntries 校验，静态直链）。
//   逐源失败如实日志（URL+原因）后落下一源，不熔断；成功源随 rec.src 记档，
//   30 天对账回同源（"对账按安装来源回同源"，wf 同口径）。
//   释义语言门控（原 PACK_DST en/zh）撤销：HF 两源全量 162 对覆盖 42 语双向，
//   任意合法语言对都尝试拉包（内置 en→zh 仍优先跳过）；站点仅备 en/zh，
//   其余语言对站点 404 即如实落下一源。
//   旧版站点原件兼容：已入库的 site 原件在 30 天内照常按站点格式解码使用；
//     过期对账回站点源比对 generatedAt（第589次站点支路恢复，原路对账）。
// 校验（用户裁定"哪个源出来的用哪个源的校验"，wf 同款）：
//   HF 源 = files.json bytes+SHA-256 双比对（截断/篡改即弃，清单与文件同源）；
//   站点源（仅存量原件解码用）= manifest.totalEntries 与解包键数严格相等；
//   外加 gzip/magic 与 JSON 结构校验。
// 第569次修复（站点 Content-Encoding: gzip 事故，实测根因）：站点静态服务 .gz 带
//   CE:gzip 时浏览器 fetch 强制自动解压，fetchBuf 到手的是明文 JSON——旧码把它当
//   gzip 原件先 idbRawPut 落库再解码，DecompressionStream 对明文 JSON 报裸
//   "TypeError: Failed to fetch"（Chromium 对消费出错流的固定文案，伪装成网络错误），
//   且坏原件已入库，30 天内快路每次秒炸。三点根治：
//   ① decodeText 按 gzip magic（1f8b）分流：gzip 走 gunzip，否则按明文读（两种
//     服务形态都兼容），解包全程包错误（带 file/字节数/magic 上下文）；
//   ② 校验先于落库：下载件经解包+结构+条目数校验全过才 idbRawPut（对齐本文件
//     "校验失败不覆盖旧原件"的既有承诺），校验不过零落库；
//   ③ 坏包自愈：既有原件解码失败＝坏包，删 rawfile（idbRawDelete）走源链重拉。
// 三态（每语言对一个 state，_inflight 去重）：
//   ① d_trans 该语言对计数达标 + rawfiles 原件在手且未过期 → 快速返回（零网络）；
//   ② 原件在手（计数不足）→ 按来源格式解码回填（无网络；坏包自愈走③）；
//   ③ 全无/上游更新/坏包 → 源链逐源拉取校验解码回填。
// 30 天过期（用户裁定"原始文件过期时间设定为30天"）：原件 ts 超 30 天时回同源
//   对账——基线未变仅续期时间戳，变了重拉重填；对账失败保守保留旧包（下轮再对账，
//   不遮蔽：日志明示）。
// 仅 SW 上下文实际执行（db-ops getDB 的 isSW 守卫拒绝 CS 调用）；
//   CS 经 sw-channel WORD_DB_TRANS_PACK 消息路由到 ensureTransPack。
// =============================================================================
import {
  idbRawGet, idbRawPut, idbRawDelete, idbBulkTrans, idbCountTransPair
} from './db-ops.js';
import { isSW } from './env.js';

// 原始文件过期时长（用户裁定 30 天）
export const RAW_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// 语言对回填判缺阈值（对齐内置英中包补装口径 <1000）：包为 2.8万~6.5万词级，
//   在线缓存一般数百——低于阈值即视为该语言对缺数据。
const TRANS_FILL_MIN = 1000;
// d_trans 单事务写入分片（对齐 sw-channel bulkWriteTranslations CHUNK 1200 量级）
const TRANS_CHUNK = 2000;
// 失败退避：下载/解码失败后 10 分钟内快速失败（防页面反复触发重试风暴）
const FAIL_BACKOFF_MS = 10 * 60 * 1000;
// 数据文件超时（翻译包 0.4~1MB gz，30s 足够；弱网也够）
const PACK_FETCH_TIMEOUT_MS = 30000;
// manifest/files.json 小文件超时（10s，同 wf.js 的小 json 口径）
const MANIFEST_TIMEOUT_MS = 10000;
// 站点只发布 en/zh 两种释义语言的翻译包（契约 §7.1 数据集边界）；
//   第588次 PACK_DST 门控撤销后不再按释义语言跳过：HF 两源全量覆盖在前，
//   站点殿后，其余语言对在站点 404 即落下一源（无包语言对不误伤）。

// 第570次：HF 数据集 vocabradar/WordTranslation（第589次定序直连→镜像→站点）
//   文件 data/<src>_<dst>.jsonl.gz（files.json 清单 162 包，语言码 2-3 位小写字母）
const WT_BASE = 'datasets/vocabradar/WordTranslation/resolve/main/';
const WT_FILE_RE = /^data\/([a-z]{2,3})_([a-z]{2,3})\.jsonl\.gz$/;
const HF_MIRROR_BASE = 'https://hf-mirror.com/' + WT_BASE;
const HF_DIRECT_BASE = 'https://huggingface.co/' + WT_BASE;
// 源链（第589次用户定序）：①HF 直连 ②镜像 ③站点
const TRANS_FILE_SOURCES = [
  { key: 'hf', base: HF_DIRECT_BASE },
  { key: 'mirror', base: HF_MIRROR_BASE },
  { key: 'site', site: true },
];
// files.json 双域（清单逐源缓存时在镜像/直连间回退；数据文件本身走源链 base）
const HF_HOSTS = ['https://hf-mirror.com/', 'https://huggingface.co/'];

// 站点数据源判定（与 embeddings-engine.js / content/ws/draft-export.js 同一推导，
//   三处常量需同步）：商店安装（manifest 带 update_url）→ 线上站；本地开发 → 本地站。
const SITE_URL_LOCAL = 'https://localhost:3001';
const SITE_URL_ONLINE = 'https://vocabradar.com';
function siteUrl() {
  try {
    const m = chrome.runtime.getManifest();
    return (m && m.update_url) ? SITE_URL_ONLINE : SITE_URL_LOCAL;
  } catch (_) { return SITE_URL_LOCAL; }
}

// 会话级状态：pair -> Promise 去重；成功完成 pair 集合；pair -> 失败冷却截止
const _inflight = new Map();
const _done = new Set();
const _failUntil = new Map();

/** 带超时 fetch → ArrayBuffer（错误信息带 URL，失败不遮蔽；同 embeddings-engine 口径） */
async function fetchBuf(url, timeoutMs, what) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { credentials: 'omit', cache: 'no-store', signal: ctrl.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = await res.arrayBuffer();
    if (!buf || buf.byteLength === 0) throw new Error('empty response');
    return buf;
  } catch (e) {
    const why = (e && e.name === 'AbortError') ? ('超时 ' + timeoutMs + 'ms') : ((e && e.message) || String(e));
    throw new Error(what + ' 拉取失败: ' + why + '（' + url + '）');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 原件字节 → 文本（第569次：按 gzip magic 分流）。
 * gzip 原件（正常形态）走 gunzip；非 gzip（站点带 Content-Encoding: gzip 时浏览器
 * 已代为解压）按明文读——HTML 兜底页等垃圾由上层 JSON 解析如实报错（带上下文），
 * 绝不裸抛 Chromium 的 "Failed to fetch"。
 */
async function decodeText(gzBuf, file) {
  const u8 = new Uint8Array(gzBuf);
  const magic = u8.length >= 2 ? ((u8[0] << 8) | u8[1]) : 0;
  if (magic === 0x1f8b) {
    try {
      const stream = new Response(u8).body.pipeThrough(new DecompressionStream('gzip'));
      return await new Response(stream).text();
    } catch (e) {
      throw new Error('翻译包 gunzip 失败（' + file + '，' + u8.byteLength + 'B）: ' + ((e && e.message) || e));
    }
  }
  return new TextDecoder().decode(u8);
}

/**
 * 拉取站点翻译包清单（明文 JSON，供条目数校验与 30 天对账）
 * @returns {Promise<{totalEntries:number, generatedAt:number}>}
 */
async function fetchPackManifest(src, dst) {
  const url = siteUrl() + '/data/' + src + '/translations_' + dst + '.manifest.json';
  const buf = await fetchBuf(url, MANIFEST_TIMEOUT_MS, src + '→' + dst + ' manifest');
  let j;
  try {
    j = JSON.parse(new TextDecoder().decode(new Uint8Array(buf)));
  } catch (e) {
    throw new Error('manifest 非 JSON（' + url + '）: ' + ((e && e.message) || e));
  }
  const total = j && Number.isFinite(j.totalEntries) ? j.totalEntries : -1;
  if (total < 0) throw new Error('manifest 缺 totalEntries（' + url + '）');
  if (j.pair && String(j.pair).toLowerCase() !== (src + '_' + dst)) {
    throw new Error('manifest 语言对不符（' + j.pair + ' ≠ ' + src + '_' + dst + '，' + url + '）');
  }
  return { totalEntries: total, generatedAt: Number.isFinite(j.generatedAt) ? j.generatedAt : 0 };
}

/** 词目/释义归一（对齐 loadBuiltinEnZh）：word 小写去空白；释义去重取前 5
 *   join(' | ')（splitTransLines 按词性段拆行渲染）；无有效释义计坏行。 */
function normalizeWordEntries(rawMap) {
  const entries = [];
  let bad = 0;
  for (const rawWord in rawMap) {
    const w = String(rawWord).trim().toLowerCase();
    const trs = Array.isArray(rawMap[rawWord]) ? rawMap[rawWord] : null;
    if (!w || !trs) { bad += 1; continue; }
    const items = [];
    for (const t of trs) {
      if (typeof t !== 'string') continue;
      const v = t.trim();
      if (v && items.indexOf(v) === -1) items.push(v);
      if (items.length >= 5) break;
    }
    if (items.length > 0) entries.push({ word: w, translation: items.join(' | ') });
    else bad += 1;
  }
  return { entries, bad, keys: Object.keys(rawMap).length };
}

/**
 * 站点源解码：明文 JSON 对象 {word:[defs]}（第563次形态；gzip/明文经 decodeText 分流）。
 * 完整性闸门：解包键数与 manifest.totalEntries 严格相等（截断/换包即拒）。
 */
async function decodeSitePack(gzBuf, totalEntries, file) {
  const text = await decodeText(gzBuf, file);
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    const u8 = new Uint8Array(gzBuf);
    const magic = u8.length >= 2 ? ((u8[0] << 8) | u8[1]) : 0;
    throw new Error('翻译包解压后非 JSON（' + file + '，' + u8.byteLength + 'B，magic 0x' + magic.toString(16) + '）: ' + ((e && e.message) || e));
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('翻译包结构异常（应为 {word:[defs]} 对象，' + file + '）');
  }
  const keys = Object.keys(obj);
  if (keys.length !== totalEntries) {
    throw new Error('翻译包条目数不符: 解包 ' + keys.length + ' ≠ manifest ' + totalEntries + '（截断/换包？' + file + '）');
  }
  const { entries, bad } = normalizeWordEntries(obj);
  return { entries, bad, keys: keys.length };
}

/**
 * HF 源解码：JSONL 每行 {"word":"de","translations":[...]}（wiktextract+PanLex+
 * 本地模型补缺包）。完整性由 files.json bytes+SHA-256 在下载时把关（同源清单），
 * 此处只做结构解析（坏行计数，空包如实抛）。
 */
async function decodeHfPack(gzBuf, file) {
  const text = await decodeText(gzBuf, file);
  const rawMap = {};
  let bad = 0, lines = 0;
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    lines += 1;
    try {
      const j = JSON.parse(s);
      if (j && typeof j.word === 'string' && j.word && Array.isArray(j.translations)) {
        rawMap[j.word] = j.translations;
      } else {
        bad += 1;
      }
    } catch (_) { bad += 1; }
  }
  if (lines === 0) throw new Error('翻译包 JSONL 为空（' + file + '）');
  const norm = normalizeWordEntries(rawMap);
  return { entries: norm.entries, bad: bad + norm.bad, keys: norm.keys };
}

// files.json 清单缓存（每数据集一份；失败不缓存允许重试——wf.getWfFilesJson 同语义）
const _hfFilesCache = new Map(); // pathBase -> Promise<manifest|null>

function getHfFilesJson(base) {
  // base 兼容两种形态：全 URL（源链 HF_MIRROR_BASE/HF_DIRECT_BASE）或纯路径（WT_BASE）。
  //   清单按纯路径归一后逐 host 回退拼接——此前直接 host+base 会拼出
  //   "https://huggingface.co/https://huggingface.co/..." 双前缀 404（实测事故）。
  //   同一数据集两域 files.json 内容一致，按纯路径共享缓存。
  const pathBase = String(base).replace(/^https?:\/\/[^/]+\//, '');
  if (!_hfFilesCache.has(pathBase)) {
    const p = (async () => {
      for (const host of HF_HOSTS) {
        try {
          const buf = await fetchBuf(host + pathBase + 'files.json', MANIFEST_TIMEOUT_MS, 'HF files.json');
          const j = JSON.parse(new TextDecoder().decode(new Uint8Array(buf)));
          if (j && Array.isArray(j.files) && j.files.length) return j;
        } catch (e) {
          console.warn('[VocabRadar][word-db] HF files.json 拉取失败 ' + host + pathBase + 'files.json: ' + ((e && e.message) || e));
        }
      }
      return null;
    })().then((j) => {
      if (!j) _hfFilesCache.delete(pathBase); // 失败不缓存，允许下次重试
      return j;
    });
    _hfFilesCache.set(pathBase, p);
  }
  return _hfFilesCache.get(pathBase);
}

/** SW 恒 secure context 可用 crypto.subtle；CS 误直调（非安全上下文）时如实报错 */
async function sha256Hex(buf) {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('crypto.subtle 不可用（非安全上下文？）');
  }
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.prototype.map.call(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** HF 数据集文件拉取（files.json bytes+SHA-256 双校验；白名单限定 data/<src>_<dst>.jsonl.gz） */
async function fetchHfPackFile(src, dst, base, pair) {
  const file = 'data/' + src + '_' + dst + '.jsonl.gz';
  if (!WT_FILE_RE.test(file)) throw new Error('HF 文件名非白名单: ' + file);
  const manifest = await getHfFilesJson(base);
  if (!manifest) throw new Error('HF files.json 不可得（' + base + 'files.json）');
  const entry = manifest.files.find((f) => f.file === file);
  if (!entry || !entry.sha256) throw new Error('HF files.json 无该文件 entry: ' + file);
  const buf = await fetchBuf(base + file, PACK_FETCH_TIMEOUT_MS, pair + ' 翻译包(HF)');
  if (entry.bytes && buf.byteLength !== entry.bytes) {
    throw new Error('HF 包字节数不符: ' + buf.byteLength + ' ≠ files.json ' + entry.bytes + '（' + file + '）');
  }
  const hex = await sha256Hex(buf);
  if (hex !== String(entry.sha256).toLowerCase()) {
    throw new Error('HF 包 SHA-256 不符（截断/篡改？' + file + '）');
  }
  return { buf, file, bytes: buf.byteLength, sha256: hex };
}

/** 分片写 d_trans（块间让出事件循环，SW 保持可响应；对齐 sw-channel 批量节奏） */
async function fillTrans(learn, entries, meaning) {
  let written = 0;
  for (let i = 0; i < entries.length; i += TRANS_CHUNK) {
    await idbBulkTrans(learn, entries.slice(i, i + TRANS_CHUNK), meaning);
    written += Math.min(TRANS_CHUNK, entries.length - i);
    if (i + TRANS_CHUNK < entries.length) await new Promise((r) => setTimeout(r, 25));
  }
  return written;
}

// 第570次：源链逐源拉取——每源"清单+文件+校验+解码"全同源，逐源失败如实日志后
//   落下一源；全败抛出（错误含各源 URL 与原因）。校验全过才落 rawfiles（第569次
//   "校验先于落库"沿用），成功源记 rec.src 供 30 天对账回同源。
async function fetchPackFromChain(src, dst, pair, rawKey) {
  const siteFile = 'data/' + src + '/translations_' + dst + '.json.gz';
  const siteBase = siteUrl();
  const errs = [];
  for (const source of TRANS_FILE_SOURCES) {
    const where = source.site ? ('站点 ' + siteBase + '/' + siteFile) : (source.key + ' ' + source.base);
    try {
      let rec, decoded;
      if (source.site) {
        const mf = await fetchPackManifest(src, dst);
        const buf = await fetchBuf(siteBase + '/' + siteFile, PACK_FETCH_TIMEOUT_MS, pair + ' 翻译包(站点)');
        decoded = await decodeSitePack(buf, mf.totalEntries, siteFile);
        rec = { k: rawKey, kind: 'wts', src: 'site', file: siteFile, gz: buf, bytes: buf.byteLength, generatedAt: mf.generatedAt, totalEntries: mf.totalEntries, ts: Date.now() };
        console.log('[VocabRadar][word-db] transPack ' + pair + ' ← 站点 ' + siteBase + '/' + siteFile + '（条目数校验通过）');
      } else {
        const hf = await fetchHfPackFile(src, dst, source.base, pair);
        decoded = await decodeHfPack(hf.buf, hf.file);
        rec = { k: rawKey, kind: 'wts', src: source.key, file: hf.file, gz: hf.buf, bytes: hf.bytes, sha256: hf.sha256, totalEntries: decoded.keys, ts: Date.now() };
        console.log('[VocabRadar][word-db] transPack ' + pair + ' ← ' + source.base + hf.file + '（SHA-256 校验通过）');
      }
      await idbRawPut(rec);
      return { rec, decoded };
    } catch (e) {
      errs.push(where + ' -> ' + ((e && e.message) || e));
      console.warn('[VocabRadar][word-db] transPack ' + pair + ' 源失败，落下一源 ' + where + ': ' + ((e && e.message) || e));
    }
  }
  throw new Error('transPack 全源失败: ' + errs.join(' | '));
}

// 30 天过期对账（回同源：第561~569 次无 src 旧记录按站点源对账——第589次站点
//   支路恢复，原路对账可行）。
//   @returns {Promise<{unchanged:boolean}>} 对账网络失败向上抛（调用方保守保留旧包）。
async function reconcilePack(rec, src, dst, pair) {
  if ((rec.src === 'mirror' || rec.src === 'hf') && WT_FILE_RE.test(rec.file || '')) {
    const base = rec.src === 'mirror' ? HF_MIRROR_BASE : HF_DIRECT_BASE;
    const manifest = await getHfFilesJson(base);
    if (!manifest) throw new Error('HF files.json 不可得（对账）');
    const entry = manifest.files.find((f) => f.file === rec.file);
    if (!entry || !entry.sha256) throw new Error('HF files.json 无基线文件（对账）: ' + rec.file);
    const unchanged = String(entry.sha256).toLowerCase() === String(rec.sha256 || '').toLowerCase();
    console.log('[VocabRadar][word-db] transPack ' + pair + ' 30天对账(' + rec.src + '): ' + (unchanged ? 'SHA-256 基线未变，续期' : '上游已更新，重拉'));
    return { unchanged };
  }
  const mf = await fetchPackManifest(src, dst);
  const unchanged = !!(mf.generatedAt && rec.generatedAt && mf.generatedAt === rec.generatedAt);
  console.log('[VocabRadar][word-db] transPack ' + pair + ' 30天对账(site): ' + (unchanged ? 'generatedAt 未变，续期' : 'generatedAt 已变，重拉'));
  return { unchanged };
}

// 既有原件解码（按安装来源选格式；第561~569 次无 src 旧记录一律按站点源处理）
async function decodeStoredPack(rec, pair) {
  const file = rec.file || ('rawfiles ' + rec.k);
  if ((rec.src === 'mirror' || rec.src === 'hf') && WT_FILE_RE.test(rec.file || '')) {
    return await decodeHfPack(rec.gz, file);
  }
  if (!Number.isFinite(rec.totalEntries)) {
    throw new Error('transPack 原件缺条目数基准（' + rec.k + '），无法完整性校验，拒绝回填');
  }
  return await decodeSitePack(rec.gz, rec.totalEntries, file);
}

/**
 * 确保翻译包就绪（下载/回填/过期对账/坏包自愈），详见文件头三态与源链。
 * @param {string} learn 源语言（学习语言）
 * @param {string} meaning 释义语言（目标语言）
 * @returns {Promise<{ok:boolean, filled?:boolean, cached?:boolean, skipped?:string,
 *                    words?:number, error?:string}>}
 */
export async function ensureTransPack(learn, meaning) {
  const src = String(learn || '').toLowerCase();
  const dst = String(meaning || '').toLowerCase();
  if (!/^[a-z]{2,3}$/.test(src) || !/^[a-z]{2,3}$/.test(dst)) {
    return { ok: false, error: 'transPack: bad lang pair: ' + src + '->' + dst };
  }
  if (src === dst) return { ok: true, skipped: 'same-lang' };
  // 第561次五轮（用户裁定"英中翻译包用之前的"）：en→zh 恢复内置 ECDICT+LLM 定稿包
  //   （src/data/en/translations_zh.jsonl 随包，projection.js 装载），在线包不再
  //   下载/覆盖该语言对；其余语言对（含 zh→en）照旧走源链。
  if (src === 'en' && dst === 'zh') return { ok: true, skipped: 'builtin-en-zh' };
  if (!isSW) return { ok: false, error: 'transPack: SW only' };
  const pair = src + '_' + dst;
  if (_done.has(pair)) {
    // 第561次：完成标记可能因 clearByLang（词频源更新/词典重建）清掉 d_trans 而失效，
    //   同会话内直接返回会留下“标记在、数据没了”的空窗——按当前语言对实际计数复核，
    //   计数不足即撤回标记走正常回填（索引计数毫秒级，每轮词典装载至多一两次）。
    const cnt = await idbCountTransPair(src, dst);
    if (cnt >= TRANS_FILL_MIN) return { ok: true, filled: true, cached: true, words: cnt };
    _done.delete(pair);
  }
  if (_inflight.has(pair)) return _inflight.get(pair);
  if (Date.now() < (_failUntil.get(pair) || 0)) {
    return { ok: false, error: 'transPack: 近期失败退避中（' + Math.ceil(((_failUntil.get(pair) || 0) - Date.now()) / 1000) + 's）' };
  }
  const p = (async () => {
    // 新键前缀 wts|（第563次起）：旧版 HF 原件 wt| 不再命中；坏原件由自愈路删除
    //   （idbRawDelete），正常原件永久保留。
    const rawKey = 'wts|' + pair;
    let rec = await idbRawGet(rawKey);
    let decoded = null;
    if (rec && rec.gz) {
      // ① 快路：d_trans 该语言对已满 + 原件未过期 → 零网络返回
      const expired = !rec.ts || (Date.now() - rec.ts > RAW_TTL_MS);
      if (!expired) {
        const cnt = await idbCountTransPair(src, dst);
        if (cnt >= TRANS_FILL_MIN) {
          _done.add(pair);
          return { ok: true, filled: true, cached: true, words: cnt };
        }
      } else {
        // 30 天过期对账（用户裁定）：回同源比对基线——未变仅续期；变了重拉重填；
        //   对账失败保守保留旧包继续用（下轮再对账，不遮蔽：日志明示）。
        try {
          const r = await reconcilePack(rec, src, dst, pair);
          if (r.unchanged) {
            await idbRawPut(Object.assign({}, rec, { ts: Date.now() }));
            const cnt = await idbCountTransPair(src, dst);
            if (cnt >= TRANS_FILL_MIN) {
              _done.add(pair);
              return { ok: true, filled: true, cached: true, words: cnt, renewed: true };
            }
          } else {
            rec = null; // 上游已更新，废弃旧原件走③源链重拉
          }
        } catch (e) {
          console.warn('[VocabRadar][word-db] transPack ' + pair + ' 30天对账失败（保留旧包）: ' + ((e && e.message) || e));
        }
      }
    } else {
      rec = null;
    }
    // ③ 全无/上游更新：源链逐源拉取（校验全过才落 rawfiles）
    if (!rec) {
      ({ rec, decoded } = await fetchPackFromChain(src, dst, pair, rawKey));
    }
    // ② 解码回填 d_trans（覆盖写：在线包为翻译权威源，用户裁定"翻译采用此"）。
    //   下载路已解码则直接用；既有原件按其来源格式解码，失败即坏包——第569次自愈：
    //   删 rawfile 走③源链重拉重校验，不再让坏包毒化快路。
    if (!decoded) {
      try {
        decoded = await decodeStoredPack(rec, pair);
      } catch (e) {
        console.warn('[VocabRadar][word-db] transPack ' + pair + ' 既有原件解码失败，判坏包删除重拉: ' + ((e && e.message) || e));
        try { await idbRawDelete(rawKey); } catch (_) { /* 删除失败不影响重拉（落库会覆盖） */ }
        ({ rec, decoded } = await fetchPackFromChain(src, dst, pair, rawKey));
      }
    }
    if (decoded.entries.length === 0) throw new Error('transPack 解码为空（' + (rec.file || rawKey) + '，键 ' + decoded.keys + '，坏行 ' + decoded.bad + '）');
    const written = await fillTrans(src, decoded.entries, dst);
    _done.add(pair);
    console.log('[VocabRadar][word-db] transPack ' + pair + ' 回填完成: ' + written + ' 词（源 ' + (rec.src || 'hf') + ' ' + (rec.file || '') + '，键 ' + decoded.keys + '，坏行 ' + decoded.bad + '，d_trans tlang=' + dst + '），翻译缓存即席命中，在线只补缺词');
    return { ok: true, filled: true, words: written };
  })();
  _inflight.set(pair, p);
  try {
    return await p;
  } catch (e) {
    _failUntil.set(pair, Date.now() + FAIL_BACKOFF_MS);
    console.warn('[VocabRadar][word-db] transPack ' + pair + ' 失败（10min 退避，期间词典缓存/在线渠道照常）: ' + ((e && e.message) || e));
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    _inflight.delete(pair);
  }
}
