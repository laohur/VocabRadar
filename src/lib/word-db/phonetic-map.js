// =============================================================================
// 注音映射表引擎（VocabPhoneticMap，2026-12-09 第613次）
// 契约：HF dataset `vocabradar/VocabPhoneticMap` —— data/<lang>.tsv.gz，gzip 压缩
//   UTF-8 TSV，三列 word<TAB>value[,variant2,variant3]<TAB>src：
//   - word：与 VocabFreq data_small 词表一致（小写；德语名词大小写不敏感）
//   - value：IPA（多数语言）/ 拼音（zh）/ 片假名（ja）/ 罗马字（ko），
//     多读音逗号分隔、最多 3 条、长在前；用户裁定"全列"——解析后按 ' / ' 连接
//     全部读音（不再只取第一条）。
//   - src：c=CMUdict / i=ipa-dict / w=WikiPron / p=pinyin-pro / k=kuroshiro / r=koroman
// 源链（用户裁定 2026-12-09）：hf-mirror → huggingface.co。每源先取 files.json 清单，
//   按 data/<lang>.tsv.gz 查 entry，bytes+SHA-256 双校验；同源 meta.json 的
//   languages[<lang>].entries 作为条目数基准（meta 不可得只告警不阻塞）。
// 缓存：gzip 原件落 IDB rawfiles（k='ph|<lang>'，30 天过期对账；过期重拉失败时
//   沿用旧原件，保可用性）；解压后的 Map 仅 SW 会话内常驻（最多 MAX_MAPS 个语言，
//   LRU 淘汰），SW 休眠后由 rawfiles 重新解压，不再触网。
// 职责边界：本文件仅 SW 执行实际 IO/解析（isSW 守卫）；CS 经 word-db 门面的
//   phoneticLookup → WORD_DB_PHONETIC 消息路由（router.js 的 WORD_DB_ 前缀天然覆盖）。
// =============================================================================
import { idbRawGet, idbRawPut } from './db-ops.js';
import { isSW } from './env.js';

const PH_BASE = 'datasets/vocabradar/VocabPhoneticMap/resolve/main/';
// 源链（与词频同序）：hf-mirror 国内可达稳定，huggingface.co 直连常不可达殿后。
const PH_SOURCES = [
  { key: 'mirror', base: 'https://hf-mirror.com/' + PH_BASE },
  { key: 'hf', base: 'https://huggingface.co/' + PH_BASE },
];
// 数据集当前 43 语，语言码均为 2-3 位小写字母（含 fil）；白名单同时防借道 SSRF。
const PH_LANG_RE = /^[a-z]{2,3}$/;
const RAW_TTL_MS = 30 * 24 * 60 * 60 * 1000;  // 原始文件 30 天过期（与翻译包/近邻表同口径）
const FETCH_TIMEOUT_MS = 30000;               // 单文件最大 551KB gz，30s 足够
const JSON_TIMEOUT_MS = 10000;                // files.json / meta.json 小文件
const FAIL_BACKOFF_MS = 10 * 60 * 1000;       // 网络/校验失败退避，避免逐词重试打爆源站
const MAX_MAPS = 4;                           // SW 会话内常驻语言数上限（LRU）

// 清单/meta 逐源常驻（数据集级元数据）；失败删键允许下次重试。
const _filesCache = new Map();   // srcKey -> Promise<files.json|null>
const _metaCache = new Map();    // srcKey -> Promise<meta.json|null>
// 已解压 Map：lang -> Map<word, value>（LRU：delete+set 移到末尾）
const _maps = new Map();
const _inflight = new Map();     // lang -> Promise<Map|null>
const _failUntil = new Map();    // lang -> 退避截止时间戳（网络/校验失败）
const _unavailable = new Set();  // 数据集未收录该语（本次 SW 会话内不再重试）

function withTimeout(ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return { ctrl, done: () => clearTimeout(timer) };
}

/** 带超时 fetch 二进制（失败抛错，由调用方决定落下一源或退避） */
async function fetchBuf(url, timeoutMs) {
  const t = withTimeout(timeoutMs);
  try {
    const res = await fetch(url, { credentials: 'omit', cache: 'no-store', signal: t.ctrl.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = await res.arrayBuffer();
    if (!buf || buf.byteLength === 0) throw new Error('empty response');
    return buf;
  } catch (e) {
    const msg = (e && e.name === 'AbortError') ? ('超时 ' + timeoutMs + 'ms') : String((e && e.message) || e);
    throw new Error(msg + '（' + url + '）');
  } finally {
    t.done();
  }
}

/** 带超时 fetch JSON（失败返回 null，调用方按"该源不可用"处理） */
async function fetchJson(url, timeoutMs) {
  try {
    const buf = await fetchBuf(url, timeoutMs);
    return JSON.parse(new TextDecoder('utf-8').decode(buf));
  } catch (_) { return null; }
}

function getManifest(src) {
  let p = _filesCache.get(src.key);
  if (!p) {
    p = fetchJson(src.base + 'files.json', JSON_TIMEOUT_MS).then((j) => {
      const ok = j && Array.isArray(j.files) && j.files.length;
      if (!ok) _filesCache.delete(src.key); // 失败不缓存，允许重试
      return ok ? j : null;
    });
    _filesCache.set(src.key, p);
  }
  return p;
}

function getMeta(src) {
  let p = _metaCache.get(src.key);
  if (!p) {
    p = fetchJson(src.base + 'meta.json', JSON_TIMEOUT_MS).then((j) => {
      const ok = j && j.languages && typeof j.languages === 'object';
      if (!ok) _metaCache.delete(src.key);
      return ok ? j : null;
    });
    _metaCache.set(src.key, p);
  }
  return p;
}

async function sha256Hex(buf) {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.prototype.map.call(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** gzip → UTF-8 文本（运行时只支持 gzip/deflate 单流，不能读 zip） */
async function gunzipToText(buf) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream 不可用（浏览器版本过低）');
  }
  const stream = new Response(buf).body.pipeThrough(new DecompressionStream('gzip'));
  const out = await new Response(stream).arrayBuffer();
  return new TextDecoder('utf-8').decode(out);
}

/**
 * 解析 TSV 为 Map<word_lower, 全部读音（' / ' 连接，最多 3 条）>。
 * 用户 2026-12-09 裁定"全列"：不再只取第一条（record 首条恰为动词弱读，
 *   与常见词典观感不符）；数据集本身已按"长在前"排好并过滤残片。
 * @returns {{map: Map<string,string>, lines: number}} lines=有效三列行数（条目数基准）
 */
function parseTsv(text) {
  const map = new Map();
  let lines = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    const t1 = line.indexOf('\t');
    if (t1 <= 0) continue;
    const t2 = line.indexOf('\t', t1 + 1);
    const word = line.slice(0, t1).trim().toLowerCase();
    const rawVal = line.slice(t1 + 1, t2 < 0 ? undefined : t2).trim();
    if (!word || !rawVal) continue;
    lines++;
    // 多读音逗号分隔、最多 3 条（数据集口径）；去空/去重后用 ' / ' 连接供单行展示。
    const vals = [];
    for (const v of rawVal.split(',')) {
      const s = v.trim();
      if (s && vals.indexOf(s) === -1) vals.push(s);
      if (vals.length >= 3) break;
    }
    const value = vals.join(' / ');
    // 同词多行保留首行（数据集本应一词一行；防御上游重复）
    if (value && !map.has(word)) map.set(word, value);
  }
  return { map, lines };
}

/**
 * 从单个源下载并校验注音表。
 * @returns {Promise<object|null>} rawfiles 记录；null = 该源清单无此文件（未收录）
 * 抛错 = 该源有此文件但下载/校验/解析失败（调用方落下一源，全败则退避）
 */
async function downloadFrom(src, lang, file) {
  const manifest = await getManifest(src);
  if (!manifest) throw new Error(src.base + 'files.json -> unavailable');
  const entry = manifest.files.find((f) => f.file === file);
  if (!entry || !entry.sha256) return null;
  const buf = await fetchBuf(src.base + file, FETCH_TIMEOUT_MS);
  if (Number.isFinite(entry.bytes) && buf.byteLength !== entry.bytes) {
    throw new Error('bytes mismatch ' + buf.byteLength + '≠' + entry.bytes);
  }
  const hex = await sha256Hex(buf);
  if (hex !== String(entry.sha256).toLowerCase()) throw new Error('sha256 mismatch');
  const text = await gunzipToText(buf);
  const parsed = parseTsv(text);
  if (parsed.lines === 0) throw new Error('empty tsv');
  // 条目数基准（同源 meta.json；不可得只告警不阻塞——sha256 已保文件完整性）
  const meta = await getMeta(src);
  const want = meta && meta.languages && meta.languages[lang] && meta.languages[lang].entries;
  if (Number.isFinite(want) && want !== parsed.lines) {
    throw new Error('entries mismatch ' + parsed.lines + '≠meta ' + want);
  }
  if (!Number.isFinite(want)) {
    console.warn('[VocabRadar][word-db] phon ' + lang + ' 同源 meta.json 条目数不可得，本次跳过条目数校验');
  }
  const rec = {
    k: 'ph|' + lang, kind: 'phon', lang,
    gz: buf, sha256: hex, bytes: buf.byteLength, entries: parsed.lines,
    src: src.key, ts: Date.now()
  };
  await idbRawPut(rec);
  return rec;
}

/** 逐源下载：全部源清单都没有该文件 → null；有文件但全败 → 抛错 */
async function download(lang) {
  const file = 'data/' + lang + '.tsv.gz';
  const errs = [];
  let hadFailure = false;
  for (const src of PH_SOURCES) {
    try {
      const rec = await downloadFrom(src, lang, file);
      if (rec) {
        console.log('[VocabRadar][word-db] phon ' + lang + ' ← ' + src.key + ' ' +
          (rec.bytes / 1024).toFixed(1) + 'KB / ' + rec.entries + ' 条（sha256 校验通过）');
        return rec;
      }
      errs.push(src.base + ' -> no entry: ' + file);
    } catch (e) {
      hadFailure = true;
      errs.push(src.base + file + ' -> ' + String((e && e.message) || e));
    }
  }
  // 清单可取但两源均无此文件 → 数据集未收录；任一源不可用/下载失败 → 抛错退避重试
  if (!hadFailure) return null;
  throw new Error('phon all sources failed: ' + errs.join(' | '));
}

/** 取原始文件记录（30 天过期对账；过期重拉失败沿用旧原件） */
async function loadRaw(lang) {
  let rec = null;
  try { rec = await idbRawGet('ph|' + lang); } catch (_) { rec = null; }
  if (rec && rec.gz && rec.lang === lang) {
    if (Number.isFinite(rec.ts) && Date.now() - rec.ts <= RAW_TTL_MS) return rec;
    try {
      // 过期重拉：上游若已下架该文件（返回 null），仍沿用旧原件
      return (await download(lang)) || rec;
    } catch (e) {
      console.warn('[VocabRadar][word-db] phon ' + lang + ' 超 30 天重拉失败，沿用旧原件: ' + ((e && e.message) || e));
      return rec;
    }
  }
  return download(lang);
}

function setMap(lang, map) {
  _maps.delete(lang);
  _maps.set(lang, map);
  while (_maps.size > MAX_MAPS) {
    const oldest = _maps.keys().next().value;
    if (oldest === lang) break;
    _maps.delete(oldest);
  }
}

/** 确保语言注音 Map 就绪（下载/校验/解压/解析）；未收录返回 null */
async function ensureMap(lang) {
  const hit = _maps.get(lang);
  if (hit) return hit;
  if (_unavailable.has(lang)) return null;
  if (_inflight.has(lang)) return _inflight.get(lang);
  if (Date.now() < (_failUntil.get(lang) || 0)) {
    throw new Error('phon ' + lang + ' 近期失败退避中（' +
      Math.ceil(((_failUntil.get(lang) || 0) - Date.now()) / 1000) + 's 后自动重试）');
  }
  const p = (async () => {
    const rec = await loadRaw(lang);
    if (!rec || !rec.gz) {
      _unavailable.add(lang);
      console.log('[VocabRadar][word-db] phon ' + lang + ' 数据集未收录，本会话不再尝试');
      return null;
    }
    const text = await gunzipToText(rec.gz);
    const { map, lines } = parseTsv(text);
    setMap(lang, map);
    console.log('[VocabRadar][word-db] phon ' + lang + ' 就绪: ' + map.size + '/' + lines + ' 词（' +
      (rec.gz.byteLength / 1024).toFixed(1) + 'KB gz，源 ' + (rec.src || '?') + '）');
    return map;
  })();
  _inflight.set(lang, p);
  try {
    return await p;
  } catch (e) {
    _failUntil.set(lang, Date.now() + FAIL_BACKOFF_MS);
    throw e;
  } finally {
    _inflight.delete(lang);
  }
}

/**
 * 查单词注音（仅 SW 执行）。返回首条读音；未收录/未命中返回空串。
 * @param {string} lang 语言码（2-3 位小写字母）
 * @param {string} word 单词
 * @returns {Promise<{ok:boolean, phonetic:string, unavailable?:boolean, error?:string}>}
 */
export async function swPhoneticValue(lang, word) {
  const key = String(lang || '').toLowerCase();
  const lower = String(word || '').trim().toLowerCase();
  if (!isSW) return { ok: false, phonetic: '', error: 'phoneticMap: SW only' };
  if (!PH_LANG_RE.test(key) || !lower) return { ok: true, phonetic: '' };
  try {
    const map = await ensureMap(key);
    if (!map) return { ok: true, phonetic: '', unavailable: true };
    return { ok: true, phonetic: map.get(lower) || '' };
  } catch (e) {
    return { ok: false, phonetic: '', error: String((e && e.message) || e) };
  }
}

/** 词典清库/资源清空后失效内存 Map（rawfiles 原件保留，30 天对账自管） */
export function invalidatePhoneticMap(lang) {
  if (lang) { _maps.delete(String(lang).toLowerCase()); return; }
  _maps.clear();
  // 整清（WORD_DB_CLEAR_ALL / idbClearAll）时连失败/未收录标记一并复位，
  // 允许用户清库后立即重试下载（rawfiles 已被 idbClearAll 清掉）。
  _failUntil.clear();
  _unavailable.clear();
}
