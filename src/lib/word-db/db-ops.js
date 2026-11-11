// ============================================================
// 文件职责：IndexedDB 打开/事务/游标读写原语（src/lib/word-db/db-ops.js）
// 来源：拆分自 src/lib/word-db.js（ES Modules 模块化拆分）
// 拆分日期：2026-08-28
// 含：库/表常量（beaver-dict：words 旧表 + 五张属性分表 + meta + dictCache）、
//   IDB 连接单例 _dbPromise（与 getDB 同模块，唯一属主，绝不复制两份）、
//   全部 idbXxx 底层读写（含 idbGetLangProjection 投影整表扫描与 dictCache
//   读-合并-写 idbDictGet/idbDictMerge）。仅 SW 上下文实际执行（getDB 内
//   isSW 守卫拒绝 CS 调用）；CS 侧经 sw-channel.js 消息路由到这些函数。
//   键构造/还原统一走 key-utils.js 的 makeKey/splitKey（唯一实例）。
// ============================================================

import { isSW } from './env.js';
import { makeKey, splitKey } from './key-utils.js';

const DB_NAME = 'beaver-dict';
// 第一百一十九次（用户裁定）：统一词典改分拆词典--每类属性一张小表，天然可整体
// 序列化/按需装载；words 旧表保留只读（一次性迁移数据到分表后不再写入）。
// 第515次：DB_VERSION 4（用户裁定"词频表中的装入内存，找不到的找索引"方案）--新增
//   d_lform 词形还原行存储——词频表命中的词形驻内存热集，未命中走本表索引，
//   不再整表进内存（diverse-lemmas 约 13.9 万词级，fi/pl 达 350 万词级）。
// 第561次：DB_VERSION 5--①d_rel 相关词汇行（WordEmbedding 向量近邻计算结果，
//   词频重建后可重算的派生字段，故并入 SPLIT_STORES 随 clearByLang 一并清）；
//   ②rawfiles 原始文件库（站点翻译包/近邻表下载原件，
//   带下载时间戳供 30 天过期校验，可复取缓存）；③d_trans 增 by-lang-tlang 复合
//   索引（翻译包按语言对计数，meaningLanguage 切换后按对新语言对判缺回填）。
// 第570次：DB_VERSION 6--s_sent 句翻译缓存（非单词翻译：字幕整句/右键多词选区，
//   单条 30 天过期，键自带语言对；管理方 sw/translate.js handleSentTrans*）。
// 第584次：DB_VERSION 7--sub_cache 字幕缓存库（ASR/OCR 字幕轨道按 videoKey 持久化，
//   键 `asr|<videoKey>`/`ocr|<videoKey>`，记录 {k,kind,vid,v,ts}；30 天过期 + 条数
//   上限淘汰，管理方 sw/sub-cache.js）。迁出 chrome.storage.local（第584次用户日志诊断：
//   asr_cache_*/ocr_cache_* 无淘汰塞满 10MB 配额，quota 写失败 + 单键读取 44s 病态化）。
const DB_VERSION = 7;
const STORE_NAME = 'words'; // 旧统一表：仅迁移读取用
// 分拆存储：k=`${lang}|${word_lower}`，均带 by-lang 索引
const S_RANK = 'd_rank';
const S_TAGS = 'd_tags';
const S_LEMMA = 'd_lemma';
const S_TRANS = 'd_trans';
const S_PHON = 'd_phon';
// 第561次：相关词汇行（WordEmbedding 向量近邻，v="w1,w2,w3,w4,w5" 逗号定稿串）。
//   派生字段（可由向量包重算），随 clearByLang 清、重建后按需重算。
const S_REL = 'd_rel';
const S_META = 'meta'; // keyPath 'lang'：{lang, built:true} 构建完成标记
const SPLIT_STORES = [S_RANK, S_TAGS, S_LEMMA, S_TRANS, S_PHON, S_REL];
// 词形还原行存储（DB_VERSION 4 新增）：{k:`${lang}|${form_lower}`, lang, v:lemma小写}
//   - by-lang：分语言计数/清库；
//   - by-lang-v 复合索引 ['lang','v']：同族反查（有哪些词形还原到该 lemma）。
//   注意：与 d_lemma（词典词条的 lemma 字段，投影用）是两回事，绝不合并。
const S_LFORM = 'd_lform';
// 原始文件库（DB_VERSION 5 新增）：站点/数据集下载原件（可复取缓存，非词典字段）
//   key=`wt|<learn>_<meaning>`（WordTranslation jsonl.gz）/ `emb|<lang>`（WordEmbedding
//   词表+向量）。记录 = {k, kind:'wt'|'emb', gz?|vec?|words?, sha256, bytes, ts(下载时间戳，
//   30 天过期校验基线)}。不在 SPLIT_STORES：不随 clearByLang 清（跨词典重建复用），
//   仅 idbClearAll 全清。管理引擎在 trans-pack.js / embeddings-engine.js。
const S_RAW = 'rawfiles';
// 句翻译缓存（DB_VERSION 6 新增）：非单词翻译（字幕整句/右键多词选区）持久缓存。
//   key=`${src}|${tgt}|${原文}`，记录={k, src, tgt, v(译文), ts(写入时间戳，30 天过期基线)}。
//   不在 SPLIT_STORES：不随 clearByLang 清（语言对在键内自然隔离，换语言对旧条目
//   自然过期），仅 idbClearAll 全清 + 读侧判废 + SW 会话清扫（管理方 sw/translate.js
//   handleSentTransGet/put，第570次用户裁定"非单词翻译也应当缓存，30天过期"）。
const S_SENT = 's_sent';
// 字幕缓存（DB_VERSION 7 新增）：ASR/OCR 字幕轨道按 videoKey 的持久缓存（原
//   chrome.storage.local 键 asr_cache_*/ocr_cache_* 迁入，第584次用户日志诊断见 DB_VERSION 注）。
//   key=`${kind}|${videoKey}`（kind='asr'|'ocr'），记录={k, kind, vid, v(原缓存载荷),
//   ts(写入时间戳，30 天过期 + 条数上限淘汰基线)}。不在 SPLIT_STORES：不随 clearByLang
//   清（videoKey 自隔离），仅 idbClearAll 全清；管理方 sw/sub-cache.js（淘汰上限
//   SUB_MAX_ENTRIES、读侧判废+惰性删+延后分批清扫，同 s_sent 口径）。
const S_SUB = 'sub_cache';

// 词典整表缓存 store：key=lang，值={lang, version, words:[按频率降序], time}
// 反思（2026-08-13 第五十一次）：用户要求"刷新页面后应从词典加载，只有词典之外的单词才需要重新构建"。
//   wordfreq 每次页面刷新都重新 fetch+解压+msgpack+构建 Map（英文 5 万+ 词），
//   将解码后的单词数组缓存到 IDB，刷新后直接构建 Map（rank=index+1）。
const DICT_CACHE_STORE = 'dictCache';

// === IDB 操作（仅 SW 使用）===
let _dbPromise = null;

/**
 * 打开/创建 IndexedDB（仅 SW 调用）
 * 反思：CS 中 indexedDB 指向页面源（按站点隔离），不能用于扩展级共享。
 *   故仅 SW 中打开 IDB；CS 通过消息请求 SW 代为操作。
 * @returns {Promise<IDBDatabase>}
 */
function getDB() {
  if (!isSW) return Promise.reject(new Error('getDB() only callable in SW'));
  if (!_dbPromise) {
    _dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
          store.createIndex('by-lang', 'lang', { unique: false });
        }
        // 词典整表缓存 store（DB_VERSION 2 新增；旧库升级时创建）
        if (!db.objectStoreNames.contains(DICT_CACHE_STORE)) {
          db.createObjectStore(DICT_CACHE_STORE, { keyPath: 'lang' });
        }
        // 第一百一十九次：DB_VERSION 3--分拆词典五张属性表 + meta 构建标记
        for (const s of SPLIT_STORES) {
          if (!db.objectStoreNames.contains(s)) {
            const st = db.createObjectStore(s, { keyPath: 'k' });
            st.createIndex('by-lang', 'lang', { unique: false });
          }
        }
        if (!db.objectStoreNames.contains(S_META)) {
          db.createObjectStore(S_META, { keyPath: 'lang' });
        }
        // DB_VERSION 4：词形还原行存储 d_lform（旧库升级时创建）
        if (!db.objectStoreNames.contains(S_LFORM)) {
          const lf = db.createObjectStore(S_LFORM, { keyPath: 'k' });
          lf.createIndex('by-lang', 'lang', { unique: false });
          lf.createIndex('by-lang-v', ['lang', 'v'], { unique: false });
        }
        // DB_VERSION 5：相关词汇行 d_rel（SPLIT_STORES 循环已建表+by-lang）；
        //   rawfiles 原始文件库；d_trans 增 by-lang-tlang 复合索引（旧库升级时补建）。
        if (!db.objectStoreNames.contains(S_RAW)) {
          db.createObjectStore(S_RAW, { keyPath: 'k' });
        }
        // DB_VERSION 6：句翻译缓存 s_sent（旧库升级时创建）
        if (!db.objectStoreNames.contains(S_SENT)) {
          db.createObjectStore(S_SENT, { keyPath: 'k' });
        }
        // DB_VERSION 7：字幕缓存 sub_cache（旧库升级时创建）；by-ts 索引供条数上限
        //   淘汰（游标只走键不读值，PUT 逐条 60s 一发不可整表 getAll）与过期清扫。
        if (!db.objectStoreNames.contains(S_SUB)) {
          const sc = db.createObjectStore(S_SUB, { keyPath: 'k' });
          sc.createIndex('by-ts', 'ts', { unique: false });
        }
        try {
          // onupgradeneeded 事务内直接取 d_trans store（v5 全新库已在 SPLIT_STORES
          //   循环建表；v4→v5 升级路径 d_trans 已存在）——只补 by-lang-tlang 索引。
          const tx = e.target.transaction;
          const stT = tx.objectStore(S_TRANS);
          if (!stT.indexNames.contains('by-lang-tlang')) {
            stT.createIndex('by-lang-tlang', ['lang', 'tlang'], { unique: false });
          }
        } catch (ie) {
          console.error('[VocabRadar][word-db] d_trans by-lang-tlang 索引补建失败:', ie);
        }
      };
    });
    // 反思：IDB 打开失败不应缓存 rejected Promise，否则后续重试仍失败
    _dbPromise.catch(() => { _dbPromise = null; });
  }
  return _dbPromise;
}

/** 单事务读六张分表并组装旧版记录形状（字段缺失语义与旧版一致：存在才带出） */
export async function idbGet(key) {
  const db = await getDB();
  const p = splitKey(key);
  if (!p) return null;
  const k = key;
  const out = await new Promise((resolve, reject) => {
    const tx = db.transaction(SPLIT_STORES, 'readonly');
    const g = (s) => tx.objectStore(s).get(k);
    const rqR = g(S_RANK), rqT = g(S_TAGS), rqL = g(S_LEMMA), rqTr = g(S_TRANS), rqP = g(S_PHON), rqRel = g(S_REL);
    let done = 0;
    const rec = { key, lang: p.lang, word: p.word };
    const finish = () => {
      if (rqR.result && typeof rqR.result.v === 'number') rec.rank = rqR.result.v;
      if (rqT.result && Array.isArray(rqT.result.v)) rec.tags = rqT.result.v;
      if (rqL.result && typeof rqL.result.v === 'string') rec.lemma = rqL.result.v;
      if (rqTr.result && typeof rqTr.result.v === 'string') {
        rec.translation = rqTr.result.v;
        rec.translationLang = rqTr.result.tlang || null;
      }
      if (rqP.result && typeof rqP.result.v === 'string') rec.phonetic = rqP.result.v;
      if (rqRel.result && typeof rqRel.result.v === 'string') rec.related = rqRel.result.v;
      resolve(rec);
    };
    [rqR, rqT, rqL, rqTr, rqP, rqRel].forEach((rq) => {
      rq.onsuccess = () => { if (++done === 6) finish(); };
      rq.onerror = () => reject(rq.error);
    });
  });
  // 无任何属性：视为不存在（与旧语义一致）
  const hasAny = ('rank' in out) || ('tags' in out) || ('lemma' in out) || ('translation' in out) || ('phonetic' in out) || ('related' in out);
  return hasAny ? out : null;
}

export async function idbGetBatch(keys) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SPLIT_STORES, 'readonly');
    const stores = SPLIT_STORES.map((s) => tx.objectStore(s));
    const results = new Array(keys.length).fill(null);
    let pending = keys.length;
    if (pending === 0) { resolve(results); return; }
    keys.forEach((key, i) => {
      const p = splitKey(key);
      if (!p) { if (--pending === 0) resolve(results); return; }
      const rec = { key, lang: p.lang, word: p.word };
      let got = 0;
      const reqs = stores.map((st) => st.get(key));
      reqs.forEach((rq, si) => {
        rq.onsuccess = () => {
          const r = rq.result;
          if (r) {
            if (si === 0 && typeof r.v === 'number') rec.rank = r.v;
            if (si === 1 && Array.isArray(r.v)) rec.tags = r.v;
            if (si === 2 && typeof r.v === 'string') rec.lemma = r.v;
            if (si === 3 && typeof r.v === 'string') { rec.translation = r.v; rec.translationLang = r.tlang || null; }
            if (si === 4 && typeof r.v === 'string') rec.phonetic = r.v;
            if (si === 5 && typeof r.v === 'string') rec.related = r.v;   // 第561次：d_rel 相关词汇（SPLIT_STORES 末位）
          }
          if (++got === SPLIT_STORES.length && --pending === 0) {
            for (const o of results) {
              if (o && !('rank' in o) && !('tags' in o) && !('lemma' in o) && !('translation' in o) && !('phonetic' in o) && !('related' in o)) {
                // 全空：置 null（不存在）
                results[results.indexOf(o)] = null;
              }
            }
            resolve(results);
          }
        };
        rq.onerror = () => reject(rq.error);
      });
    });
  });
}

export async function idbPut(record) {
  const db = await getDB();
  const p = splitKey(record.key);
  if (!p) return;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SPLIT_STORES, 'readwrite');
    const w = (s, v, extra) => { if (v !== undefined) tx.objectStore(s).put(Object.assign({ k: record.key, lang: p.lang, v }, extra || {})); };
    if (typeof record.rank === 'number') w(S_RANK, record.rank);
    if (Array.isArray(record.tags)) w(S_TAGS, record.tags);
    if (typeof record.lemma === 'string') w(S_LEMMA, record.lemma);
    if (typeof record.translation === 'string') w(S_TRANS, record.translation, { tlang: record.translationLang || null });
    if (typeof record.phonetic === 'string') w(S_PHON, record.phonetic);
    if (typeof record.related === 'string') w(S_REL, record.related);   // 第561次：相关词汇定稿串
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function idbUpdate(key, patch) {
  const db = await getDB();
  const p = splitKey(key);
  if (!p || !patch) return;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SPLIT_STORES, 'readwrite');
    const w = (s, v, extra) => { if (v !== undefined) tx.objectStore(s).put(Object.assign({ k: key, lang: p.lang, v }, extra || {})); };
    if ('rank' in patch) w(S_RANK, typeof patch.rank === 'number' ? patch.rank : undefined);
    if ('tags' in patch) w(S_TAGS, Array.isArray(patch.tags) ? patch.tags : undefined);
    if ('lemma' in patch) w(S_LEMMA, typeof patch.lemma === 'string' ? patch.lemma : undefined);
    if ('translation' in patch) w(S_TRANS, typeof patch.translation === 'string' ? patch.translation : undefined, { tlang: patch.translationLang || null });
    if ('phonetic' in patch) w(S_PHON, typeof patch.phonetic === 'string' ? patch.phonetic : undefined);
    if ('related' in patch) w(S_REL, typeof patch.related === 'string' ? patch.related : undefined);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function idbClearByLang(lang) {
  const db = await getDB();
  let cleared = 0;
  for (const s of SPLIT_STORES) {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(s, 'readwrite');
      const idx = tx.objectStore(s).index('by-lang');
      const req = idx.openCursor(IDBKeyRange.only(lang));
      req.onerror = () => reject(req.error);
      req.onsuccess = (e) => {
        const cur = e.target.result;
        if (cur) { cur.delete(); cleared++; cur.continue(); } else resolve();
      };
    });
  }
  try {
    const tx = db.transaction(S_META, 'readwrite');
    tx.objectStore(S_META).delete(lang);
  } catch (e) { /* ignore */ }
  return cleared;
}

export async function idbClearAll() {
  const db = await getDB();
  // 第367次：清理范围补全——原仅清 [分表+meta]，漏两处可复取缓存：
  //   1. DICT_CACHE_STORE：词频整表 + diverse-lemmas 词形还原数据（53次并入本 store，
  //      vendor storage.js 的独立 'diverse-lemmas' 库在扩展中从未使用，清这里即彻底）；
  //   2. STORE_NAME（旧 words 统一表）：第119次拆表后只读迁移残留，一并清空。
  //   均为可复取缓存（版本变更后重拉重建）；用户数据（My Words/设定）在 storage.local，不受影响。
  //   d_lform（词形行，DB_VERSION 4）一并纳入：同样是可复取缓存。
  //   rawfiles（HF 数据集原始文件，DB_VERSION 5）一并纳入：同样是可复取缓存（30 天
  //   过期语义由下载时间戳保证，清后下次使用自然重拉）。
  //   s_sent（句翻译缓存，DB_VERSION 6）一并纳入：可复取缓存，清后翻译自然重建。
  //   反向注意：idbClearByLang 不清 d_lform/rawfiles/s_sent——词形数据与原始文件属词典
  //   源数据，词典按语言重建后仍需保留（与 dictCache.lemmas 今日行为一致）；句翻译
  //   键自带语言对，跨语言重建互不干扰。
  for (const s of [...SPLIT_STORES, S_META, DICT_CACHE_STORE, STORE_NAME, S_LFORM, S_RAW, S_SENT]) {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(s, 'readwrite');
      const rq = tx.objectStore(s).clear();
      rq.onsuccess = () => resolve();
      rq.onerror = () => reject(rq.error);
    });
  }
}

export async function idbBulkWrite(lang, entries, expected, dataVersion) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([S_RANK, S_TAGS, S_META], 'readwrite');
    const stR = tx.objectStore(S_RANK);
    const stT = tx.objectStore(S_TAGS);
    const stM = tx.objectStore(S_META);
    for (const e of entries) {
      if (e.word === '__built__') {
        // 第一百四十次（用户裁定）：meta 记录**实际值** expected（本次构建的真实词条数）
        // --完整性校验用它，不用任何拍脑袋阈值。
        // 2026-09-03 源头过滤：meta 记录 dataVersion（= manifest.version，预处理数据的
        // 数据格式版本）--projection.js 比对不一致即判旧数据，清库全量重建
        //（upsert 不清库，过滤后旧词典脏词永远清不掉，必须版本比对触发显式清库）。
        stM.put(Object.assign({ lang, built: true },
          Number.isFinite(expected) ? { expected: Math.round(expected) } : {},
          Number.isFinite(dataVersion) ? { dataVersion: Math.round(dataVersion) } : {}));
        continue;
      }
      const k = makeKey(lang, e.word);
      if (e.rank !== undefined) stR.put({ k, lang, v: e.rank });
      if (e.tags !== undefined) stT.put({ k, lang, v: e.tags });
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * 批量写入释义（内置翻译包装载用，与 idbBulkWrite 同型：单事务逐块写）
 * 反思（2026-09-04）：小程序内置英中翻译包（VocabRadar/preprocess 产出，ECDICT+LLM）
 *   接入扩展——不走内存直查（违反"业务只从词典读"），而由装载函数经本函数一次性
 *   写入 d_trans 分表（translationLang='zh' 存 tlang 字段），之后 translator 首层
 *   词典缓存即命中。失败只抛错不打标记（调用方 bulkWriteTranslations 负责中止语义）。
 * @param {string} lang 源语言（如 'en'）
 * @param {Array<{word:string,translation:string}>} entries 释义条目（translation 已是定稿字符串）
 * @param {string} [translationLang] 释义语言（存 tlang，供 translator 按语言对校验）
 */
export async function idbBulkTrans(lang, entries, translationLang) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([S_TRANS], 'readwrite');
    const st = tx.objectStore(S_TRANS);
    for (const e of (entries || [])) {
      if (!e || !e.word || typeof e.translation !== 'string' || !e.translation) continue;
      st.put({ k: makeKey(lang, e.word), lang, v: e.translation, tlang: translationLang || null });
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// 第三百三十九次（用户："各个字段分别统计"）：引导页就绪行要分项显示各字段词典规模，
//   其中翻译字段（d_trans 分表）页侧无现成计数——内置翻译包 40261 词经 idbBulkTrans
//   直接写表、不进内存投影（projection.js 设计如此），dictMap 数不出翻译数。此处新增
//   by-lang 索引 count：一条索引计数即得该语言全部翻译词条数（含运行时 setWordCached
//   写入的在线翻译缓存，属真实状态，如实显示）。仅 SW 执行，CS 经 sw-channel 调用。
export async function idbCountTrans(lang) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([S_TRANS], 'readonly');
    const req = tx.objectStore(S_TRANS).index('by-lang').count(IDBKeyRange.only(lang));
    req.onsuccess = () => resolve(req.result || 0);
    req.onerror = () => reject(req.error);
  });
}

// 第561次：翻译分表按语言对计数（by-lang-tlang 复合索引）——站点翻译包
//   回填判缺用（meaningLanguage 切换后旧目标语言的行不计入，按对新语言对判定是否回填）。
//   tlang 为 null 的行（历史脏数据/无目标语言标记）不落入任何具体语言对区间，天然排除。
export async function idbCountTransPair(lang, translationLang) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([S_TRANS], 'readonly');
    const req = tx.objectStore(S_TRANS).index('by-lang-tlang')
      .count(IDBKeyRange.only([lang, translationLang || null]));
    req.onsuccess = () => resolve(req.result || 0);
    req.onerror = () => reject(req.error);
  });
}

/**
 * 清空相关词汇行（d_rel 整表）——派生缓存（可由向量包重算），related 算法
 * 版本升级时整表清空按需重算（embeddings-engine RELATED_ALGO_VER 对账）。
 */
export async function idbRelClearAll() {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_REL, 'readwrite');
    const rq = tx.objectStore(S_REL).clear();
    rq.onsuccess = () => resolve();
    rq.onerror = () => reject(rq.error);
  });
}

// === 原始文件库 rawfiles（DB_VERSION 5） ===
// 站点/数据集下载原件（翻译包 translations_*.json.gz / 近邻表 related.bin），仅 SW 使用。
// 记录 = {k, kind, ...载荷, sha256, bytes, ts}；ts=下载/校验通过时间戳（30 天过期基线）。

/**
 * 读原始文件记录
 * @param {string} k 如 'wt|en_zh' / 'emb|en'
 * @returns {Promise<object|null>}
 */
export async function idbRawGet(k) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_RAW, 'readonly');
    const rq = tx.objectStore(S_RAW).get(k);
    rq.onsuccess = () => resolve(rq.result || null);
    rq.onerror = () => reject(rq.error);
  });
}

/**
 * 写原始文件记录（整条覆盖；载荷含 ArrayBuffer/string，structured clone 直存）
 * @param {object} rec 完整记录（含 k）
 */
export async function idbRawPut(rec) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_RAW, 'readwrite');
    tx.objectStore(S_RAW).put(rec);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// 第569次：删除原始文件记录——坏包自愈用。原件落库前校验（trans-pack）已堵住新坏包，
//   但历史上误存的原件（如站点 Content-Encoding: gzip 时代被浏览器解压后误存的明文 JSON）
//   会让"原件在手"快路永远秒炸，必须能删掉重拉。
export async function idbRawDelete(k) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_RAW, 'readwrite');
    tx.objectStore(S_RAW).delete(k);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// === 句翻译缓存 s_sent（DB_VERSION 6） ===
// 非单词翻译持久缓存（字幕整句/右键多词选区），仅 SW 使用；管理方 sw/translate.js。
// 记录 = {k:`src|tgt|原文`, src, tgt, v, ts}；ts=写入时间戳（30 天过期基线，
// 读侧判废 + 会话清扫，均由管理方执行——本层只做哑 KV）。

/** 批量读句翻译（返回数组与 keys 等长对齐，缺行/过期由管理方判定） */
export async function idbSentGetMany(keys) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_SENT, 'readonly');
    const st = tx.objectStore(S_SENT);
    const out = new Array(keys.length);
    let done = 0;
    keys.forEach((k, i) => {
      const rq = st.get(k);
      rq.onsuccess = () => { out[i] = rq.result || null; if (++done === keys.length) resolve(out); };
      rq.onerror = () => reject(rq.error);
    });
    if (!keys.length) resolve(out);
    tx.onerror = () => reject(tx.error);
  });
}

/** 批量写句翻译（整条覆盖，ts 由管理方给出） */
export async function idbSentPutMany(recs) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_SENT, 'readwrite');
    const st = tx.objectStore(S_SENT);
    for (const r of recs) st.put(r);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** 批量删句翻译（读侧过期行惰性删除用） */
export async function idbSentDelMany(keys) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_SENT, 'readwrite');
    const st = tx.objectStore(S_SENT);
    for (const k of keys) st.delete(k);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * 过期清扫（分批）：扫描至多 maxScan 行，删除 ts 早于 cutoff 的行。
 * 为什么分批：s_sent 与词典同库，整表游标若在一条 readwrite 事务里跑到底，
 *   同 store 的后续读事务只能排在它后面（双语字幕冷启动首屏批量读被整表清扫堵住）。
 *   分批 + 上层让位可把单次锁窗压到几百行。
 * @param {number} cutoff 过期时间基线（ts <= cutoff 即过期）
 * @param {number} maxScan 单次最多扫描行数
 * @returns {Promise<{deleted:number, hasMore:boolean}>} hasMore=本批打满，可能仍有剩余
 */
export async function idbSentSweepChunk(cutoff, maxScan = 500) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_SENT, 'readwrite');
    const rq = tx.objectStore(S_SENT).openCursor();
    let deleted = 0;
    let scanned = 0;
    let more = false;
    rq.onsuccess = () => {
      const cur = rq.result;
      if (!cur) return;                    // 游标走完：事务自然收尾
      scanned++;
      const rec = cur.value;
      if (!rec || !(rec.ts > cutoff)) { cur.delete(); deleted++; }
      if (scanned >= maxScan) { more = true; return; }   // 打满即停，事务尽快收尾
      cur.continue();
    };
    tx.oncomplete = () => resolve({ deleted, hasMore: more });
    tx.onerror = () => reject(tx.error);
  });
}

// === 字幕缓存 sub_cache 原语（DB_VERSION 7，管理方 sw/sub-cache.js）===

/** 单键读（命中返回记录 {k,kind,vid,v,ts}，未命中 null） */
export async function idbSubGet(k) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_SUB, 'readonly');
    const rq = tx.objectStore(S_SUB).get(k);
    rq.onsuccess = () => resolve(rq.result || null);
    rq.onerror = () => reject(rq.error);
    tx.onerror = () => reject(tx.error);
  });
}

/** 批量写/覆盖（recs=[{k,kind,vid,v,ts}]） */
export async function idbSubPutMany(recs) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_SUB, 'readwrite');
    const st = tx.objectStore(S_SUB);
    for (const r of recs) st.put(r);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** 批量删键 */
export async function idbSubDelMany(keys) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_SUB, 'readwrite');
    const st = tx.objectStore(S_SUB);
    for (const k of keys) st.delete(k);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** 行数（条数上限淘汰的触发判据，count() 只走键开销极低） */
export async function idbSubCount() {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_SUB, 'readonly');
    const rq = tx.objectStore(S_SUB).count();
    rq.onsuccess = () => resolve(rq.result || 0);
    rq.onerror = () => reject(rq.error);
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * 条数上限淘汰：删最旧 n 行（按 by-ts 索引升序游标，只碰键不读值——
 *   字幕缓存单条可达 MB 级，整表 getAll 取 ts 排序会把每次 PUT 拖成全值扫描）。
 */
export async function idbSubEvictOldest(n) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_SUB, 'readwrite');
    const rq = tx.objectStore(S_SUB).index('by-ts').openCursor();
    let deleted = 0;
    rq.onsuccess = () => {
      const cur = rq.result;
      if (!cur || deleted >= n) return;    // 游标走完/删够：事务自然收尾
      cur.delete();
      deleted++;
      cur.continue();
    };
    tx.oncomplete = () => resolve(deleted);
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * 过期清扫（分批，同 idbSentSweepChunk 口径）：按 by-ts 索引升序游标扫描至多
 *   maxScan 行，删除 ts 早于 cutoff 的行。字幕缓存行少但值大，走索引键游标
 *   避免整表值读取；分批让位防同库读事务被长事务堵住（s_sent 教训照搬）。
 */
export async function idbSubSweepChunk(cutoff, maxScan = 100) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_SUB, 'readwrite');
    const rq = tx.objectStore(S_SUB).index('by-ts').openCursor();
    let deleted = 0;
    let scanned = 0;
    let more = false;
    rq.onsuccess = () => {
      const cur = rq.result;
      if (!cur) return;                    // 游标走完：事务自然收尾
      scanned++;
      const rec = cur.value;
      if (!rec || !(rec.ts > cutoff)) { cur.delete(); deleted++; }
      if (scanned >= maxScan) { more = true; return; }   // 打满即停，事务尽快收尾
      cur.continue();
    };
    tx.oncomplete = () => resolve({ deleted, hasMore: more });
    tx.onerror = () => reject(tx.error);
  });
}

export async function idbGetLangProjection(lang, tOut) {
  // === 第一百九十次：IDB 投影读取内部细分计时 ===
  // 用户实测：词典装载 4448ms 全在投影读取（startHint→词典就绪 4537ms ≈ 投影 4448+Map 85），
  //   需定位连接打开/各表 getAll/meta 各占多少。查看：window.__beaverIdbTiming（实时引用）。
  // 2026-10-13：SW 无 window，计时改支持 tOut 出参对象（sw-channel 取数链路分段计时用）；
  //   不传时维持写 window.__beaverIdbTiming 的旧行为（CS 直连降级路径）。
  const _it = tOut || { open: 0, ranks: 0, tags: 0, lemmas: 0, meta: 0, rankRows: 0, tagRows: 0, lemmaRows: 0 };
  if (!tOut && typeof window !== 'undefined') window.__beaverIdbTiming = _it;
  let _t0 = performance.now();
  const db = await getDB();
  _it.open = Math.round(performance.now() - _t0);
  const ranks = {};
  const tags = {};
  const lemmas = {};
  let built = false;
  // 第一百八十七次·性能修复（用户实测 learn.microsoft.com：词典就绪 17093ms＝DCL 后 14.9s）。
  //   旧实现两处硬伤：
  //     ① 用 index('by-lang').openCursor 逐条 cur.continue()——英文约 5 万词条即 5 万次
  //        事件循环回调往返，单表就要几百毫秒到一秒（sw-channel.js 注释亦自承 ~0.9s）；
  //     ② d_rank/d_tags/d_lemma 三张表是 await 串行，三次全表扫描时间直接相加。
  //   改为 index('by-lang').getAll(only(lang)) 一次取回该语言全部记录（IDB 内部批量出栈，
  //   无逐条回调），并三表 Promise.all 并行（三个独立 readonly 事务互不冲突）。
  //   返回结构与语义完全不变（仍经 splitKey 从 k 还原 word）。
  // 第三百四十三次·整投影静默异常显性化（用户实测「整投影缺失」×3 而 ranks 三次全成）：
  //   ranks 直扫 built=true 证明 meta('en').built 为真；整投影与 ranks 共用同一 readMetaFor
  //   同一判据，逻辑上不可能一真一假——唯一自洽解释是整投影路径有异常被上层 catch 吞成
  //   null（getLangProjection 的 catch 静默 / handler 外层 catch 只回 ok:false 且页面侧
  //   丢弃 error）。修复分两层：
  //   ① 逐表容错：单表 getAll/事务失败不再炸整投影——该段置空 + _partial 标记 +
  //      console.error 显性打点，ranks+meta 段照常返回。Stage 2 合并照常、341 词表自愈
  //      照常触发，词典不因单表坏而瘫痪；异常真相直接进日志（哪个表、什么错）。
  //   ② _partial 投影由 loadProjCached 禁止落盘 local（坏段不固化），每次装载重扫重打
  //      error——症状持续可见，逼出根因（不掩耳盗铃）。
  let _partial = false;
  const readSplitAll = (store, fn, name) => new Promise((resolve) => {
    const _ts = performance.now();   // 第一百九十次：单表耗时（含 success 回调内的 splitKey 处理）
    try {
      const tx = db.transaction(store, 'readonly');
      const idx = tx.objectStore(store).index('by-lang');
      const req = idx.getAll(IDBKeyRange.only(lang));
      req.onerror = () => {
        _partial = true;
        console.error(`[VocabRadar][word-db] 整投影分表 ${name} getAll 失败（lang=${lang}）:`, req.error);
        resolve();   // 第三百四十三次：单表失败降级为空段，不炸整投影
      };
      req.onsuccess = () => {
        const rows = req.result || [];
        for (let i = 0; i < rows.length; i++) fn(rows[i]);
        _it[name] = Math.round(performance.now() - _ts);
        _it[name + 'Rows'] = rows.length;
        resolve();
      };
    } catch (e) {
      _partial = true;
      console.error(`[VocabRadar][word-db] 整投影分表 ${name} 事务/索引创建失败（lang=${lang}）:`, e);
      resolve();   // 第三百四十三次：同上（表缺失或 index 缺失在此暴露）
    }
  });
  await Promise.all([
    // 第一百三十七次·重大缺陷修复：分表记录字段是 {k,lang,v}（k=lang|word），没有 word 字段！
    // 旧写法 ranks[r.word]=r.v 即 ranks[undefined]=…，全表塌缩成一条 undefined 键--
    // 投影"built:true 但只有 1 个词"，所有真实单词（含 of）全部误判词典外，
    // 直接造成"网页无提示/词汇空"。必须经 splitKey 从 k 还原 word。
    readSplitAll(S_RANK, (r) => {
      const p = splitKey(r.k);
      if (p) ranks[p.word] = r.v;
    }, 'ranks'),
    readSplitAll(S_TAGS, (r) => {
      if (Array.isArray(r.v) && r.v.length > 0) {
        const p = splitKey(r.k);
        if (p) tags[p.word] = r.v;
      }
    }, 'tags'),
    readSplitAll(S_LEMMA, (r) => {
      if (r.v) {
        const p = splitKey(r.k);
        if (p) lemmas[p.word] = r.v;
      }
    }, 'lemmas')
  ]);
  // 第一百四十次：读 meta（built 标记 + expected 实际值）
  _t0 = performance.now();   // 第一百九十次：meta 段计时
  const meta = await readMetaFor(db, lang);
  _it.meta = Math.round(performance.now() - _t0);
  if (meta) built = !!meta.built;
  const metaExpected = (meta && Number.isFinite(meta.expected)) ? meta.expected : 0;
  // 2026-09-03 源头过滤：带出 dataVersion（构建时的预处理数据版本，0=旧版构建未记录）--
  // projection.js 与 manifest.version 比对，不一致 ⇒ 旧词典数据过期，清库全量重建。
  const metaDataVersion = (meta && Number.isFinite(meta.dataVersion)) ? meta.dataVersion : 0;
  // 带出实际值--ranksCount=库内实数，expected=构建时记录的实际词条数。
  // 第三百四十三次：_partial=true 表示有分表读取失败被降级为空段（消费方据此禁落盘缓存）。
  return { built, ranks, tags, lemmas, ranksCount: Object.keys(ranks).length, expected: metaExpected, dataVersion: metaDataVersion, _partial };
}

/** 读 meta 表单语言记录（idbGetLangProjection 与 idbGetRanksProjection 共用） */
function readMetaFor(db, lang) {
  return new Promise((res) => {
    try {
      const tx = db.transaction(S_META, 'readonly');
      const rq = tx.objectStore(S_META).get(lang);
      rq.onsuccess = () => res(rq.result || null);
      rq.onerror = () => {
        // 第三百四十四次：meta 读取失败不再静默当"不存在"——error 返回 null 会伪装成
        //   built=false，与"meta 真缺失"无法区分，排障三轮（340-342）都被它带偏。
        console.error(`[VocabRadar][word-db] meta 表读取失败（lang=${lang}）:`, rq.error);
        res(null);
      };
    } catch (e) {
      console.error(`[VocabRadar][word-db] meta 表事务创建失败（lang=${lang}）:`, e);
      res(null);
    }
  });
}

/**
 * 第三百四十五次：读 meta 表导出（跨模块对账用）。
 * 背景（用户诊断脚本实证）：meta 表全空 + d_rank 仅 2263 条（残库），而 chrome.storage.local
 *   里躺着一远古 built=true 投影（expected 28811/dataVersion 0）——ranks FAST PATH 每次被它
 *   劫持（37929 词假象），库残缺真相被掩盖五轮（340-344）。对账判据：**缓存投影声称
 *   built=true 而 meta 无构建记录 = 远古毒投影**（若库真构建过，meta 必有记录）。
 * 第三百四十四次的 idbTouchMetaBuilt（d_rank>0 盲目重打 built）已删除——方向错误：
 *   残库（2263/37915）标成完好只会掩盖问题，修复应走源重建补全数据，由重建末块打标。
 * @param {string} lang
 * @returns {Promise<object|null>} meta 记录（{lang,built,expected,dataVersion}）或 null
 */
export async function idbReadMeta(lang) {
  const db = await getDB();
  return readMetaFor(db, lang);
}

/**
 * 只读 ranks 投影（分阶段投影 Stage 1，首屏高亮只认 rank）
 * 反思（2026-09-04）：整投影含 ranks+tags+lemmas 三表并行扫＋2MB 消息传输，
 *   首屏高亮却只用 rank。拆出 rank-only 快通道：meta＋d_rank 单表一次 getAll，
 *   约整投影 1/3 数据量。tags/lemma 随后走整投影合并。
 * @param {string} lang 语言代码
 * @returns {Promise<{built:boolean,ranks:object,ranksCount:number,expected:number,dataVersion:number}>}
 */
export async function idbGetRanksProjection(lang, tOut) {
  // 2026-10-13：tOut 出参计时（open/ranks/meta/rows）——sw-channel ranks 快道
  //   实测 196s 卡顿需区分 storage.local 与 IDB 各占多少，SW 无 window 可挂。
  const _t = tOut || {};
  let _t0 = performance.now();
  const db = await getDB();
  _t.open = Math.round(performance.now() - _t0);
  const tx = db.transaction(S_RANK, 'readonly');
  const idx = tx.objectStore(S_RANK).index('by-lang');
  _t0 = performance.now();
  const rows = await new Promise((resolve, reject) => {
    try {
      const req = idx.getAll(IDBKeyRange.only(lang));
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result || []);
    } catch (e) { reject(e); }
  });
  _t.ranks = Math.round(performance.now() - _t0);
  _t.rows = rows.length;
  const ranks = {};
  for (let i = 0; i < rows.length; i++) {
    const p = splitKey(rows[i].k);
    if (p) ranks[p.word] = rows[i].v;
  }
  _t0 = performance.now();
  const meta = await readMetaFor(db, lang);
  _t.meta = Math.round(performance.now() - _t0);
  const built = !!(meta && meta.built);
  const expected = (meta && Number.isFinite(meta.expected)) ? meta.expected : 0;
  const dataVersion = (meta && Number.isFinite(meta.dataVersion)) ? meta.dataVersion : 0;
  return { built, ranks, ranksCount: Object.keys(ranks).length, expected, dataVersion };
}

// === 词典整表缓存（dictCache store） ===
// 反思（2026-08-13 第五十一次）：wordfreq 解码结果（按频率降序的单词数组）缓存到 IDB，
//   content script 经消息读写，SW 直接操作。version 用于扩展升级时失效旧缓存。
// 反思（2026-08-13 第五十三次）：统一词典落地--词形还原数据（diverse-lemmas wordDict/
//   ambiguityMap）也并入本 store（同一词典记录的一部分），记录结构扩展为：
//   { lang, version?, words?[], lemmas?{}, ambiguity?, time }
//   - words：wordfreq 单词数组（rank=index+1）
//   - lemmas：词形还原词典 {word: lemma}（139,070 词级，直接 createLemmatizer 用）
//   - ambiguity：歧义候选表（可选）
//   写入改为读-合并-写（idbDictMerge），words 与 lemmas 由不同模块写，互不覆盖。
//   好处：刷新/换站不再从 CDN 重新下载+组装词形还原数据（旧版存在页面源 IDB，按站隔离）。

/**
 * IDB 读取词典整表缓存（仅 SW）
 * @param {string} lang
 * @returns {Promise<{lang:string,version?:string,words?:string[],lemmas?:object,ambiguity?:object|null,time:number}|null>}
 */
export async function idbDictGet(lang) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DICT_CACHE_STORE, 'readonly');
    const req = tx.objectStore(DICT_CACHE_STORE).get(lang);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result || null);
  });
}

/**
 * IDB 读-合并-写词典整表缓存（仅 SW）
 * 反思（2026-08-13 第五十三次）：旧版 setDictCache 整体覆盖 {lang,version,words,time}，
 *   若 lemmas 由 lemmatizer 写入后再写 words 会互相清空。改为读-合并-写，
 *   各模块只更新自己负责的字段（words/lemmas），互不干扰。
 * @param {string} lang
 * @param {object} patch {version?, words?, lemmas?, ambiguity?, time?} 待合并字段
 */
export async function idbDictMerge(lang, patch) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DICT_CACHE_STORE, 'readwrite');
    const store = tx.objectStore(DICT_CACHE_STORE);
    const getReq = store.get(lang);
    getReq.onerror = () => reject(getReq.error);
    getReq.onsuccess = () => {
      const existing = getReq.result || {};
      // 合并：existing 为底，patch 覆盖（patch 不含字段不覆盖）
      const merged = Object.assign({}, existing, patch, { lang });
      const putReq = store.put(merged);
      putReq.onerror = () => reject(putReq.error);
      putReq.onsuccess = () => resolve(merged);
    };
  });
}

// === 词形还原行存储（d_lform，DB_VERSION 4） ===
// 设计（用户裁定「词频表中的装入内存，找不到的找索引」）：
//   词形数据常驻形态 = 行（IDB），内存只保留词频表命中的热集与冷词晋升缓存；
//   diverse-lemmas 整表 blob 仅作下载/迁移期续传凭据与后台分行写入的窗口期服务源，
//   行写完即清 blob。行是权威，热集是纯缓存（陈旧只影响命中率不影响正确性）。

/**
 * 分块批量写词形行（后台迁移/首次下载落行用，幂等——重复 put 同 k 覆盖）
 * 单事务上限保护：每块 5000 条（与 sw-channel 批量事务同量级），顺序执行。
 * @param {string} lang
 * @param {Array<{word:string,lemma:string}>} entries lemma 由调用方定稿
 * @returns {Promise<number>} 实际写入条数
 */
export async function idbLformPutBatch(lang, entries) {
  const db = await getDB();
  const CH = 5000;
  let written = 0;
  for (let i = 0; i < entries.length; i += CH) {
    const slice = entries.slice(i, i + CH);
    await new Promise((resolve, reject) => {
      const tx = db.transaction(S_LFORM, 'readwrite');
      const st = tx.objectStore(S_LFORM);
      for (const e of slice) {
        if (!e || !e.word) continue;
        const v = String(e.lemma == null ? '' : e.lemma).toLowerCase();
        st.put({ k: makeKey(lang, e.word), lang, v });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    written += slice.length;
  }
  return written;
}

/**
 * 单条词形还原查询（热集未命中的冷路径）
 * @param {string} lang
 * @param {string} form 原始词形（key 构造内部自行小写）
 * @returns {Promise<string|null>} lemma 或 null
 */
export async function idbLformGet(lang, form) {
  const db = await getDB();
  const k = makeKey(lang, form);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_LFORM, 'readonly');
    const rq = tx.objectStore(S_LFORM).get(k);
    rq.onsuccess = () => resolve(rq.result ? rq.result.v : null);
    rq.onerror = () => reject(rq.error);
  });
}

/**
 * 分语言词形行计数（引导页就绪行分项统计的取数源之一）
 * @param {string} lang
 * @returns {Promise<number>}
 */
export async function idbLformCount(lang) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_LFORM, 'readonly');
    const rq = tx.objectStore(S_LFORM).index('by-lang').count(IDBKeyRange.only(lang));
    rq.onsuccess = () => resolve(rq.result || 0);
    rq.onerror = () => reject(rq.error);
  });
}

/**
 * 同族反查：还原到指定 lemma 的全部词形（复合索引 ['lang','v'] 精确匹配）
 * 行 = 词形全集（热集是行子集），索引查询天然完整，无需扫内存。
 * @param {string} lang
 * @param {string} lemma 目标 lemma（内部小写后匹配，与旧 toLowerCase 比较语义一致）
 * @returns {Promise<Array<string>>} 命中的词形（form）列表
 */
export async function idbLformFamily(lang, lemma) {
  const db = await getDB();
  const target = String(lemma == null ? '' : lemma).toLowerCase();
  const rows = await new Promise((resolve, reject) => {
    const tx = db.transaction(S_LFORM, 'readonly');
    const rq = tx.objectStore(S_LFORM).index('by-lang-v')
      .getAll(IDBKeyRange.only([lang, target]));
    rq.onsuccess = () => resolve(rq.result || []);
    rq.onerror = () => reject(rq.error);
  });
  const out = [];
  for (const r of rows) {
    const p = splitKey(r.k);
    if (p && p.word) out.push(p.word);
  }
  return out;
}

/**
 * 读取某语言全部词形行键（d_rank keys-only 扫描，供热集构建取候选词单）
 * @param {string} lang
 * @returns {Promise<string[]>} key 列表（`lang|word`）
 */
export async function idbRankKeys(lang) {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(S_RANK, 'readonly');
    const rq = tx.objectStore(S_RANK).index('by-lang').getAllKeys(IDBKeyRange.only(lang));
    rq.onsuccess = () => resolve(rq.result || []);
    rq.onerror = () => reject(rq.error);
  });
}

/**
 * 按键批量取词形行（热集构建用：词频表键 ∩ 词形行）。单事务多 get
 * 参照 idbGetBatch；按 4000 键/事务分片，限制单事务内存占用。
 * @param {string[]} keys
 * @returns {Promise<Array<{k:string,v:string}>>} 仅命中的行（未命中不占位）
 */
export async function idbLformGetByKeys(keys) {
  const db = await getDB();
  const hits = [];
  const CH = 4000;
  for (let i = 0; i < keys.length; i += CH) {
    const slice = keys.slice(i, i + CH);
    if (slice.length === 0) continue;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(S_LFORM, 'readonly');
      const st = tx.objectStore(S_LFORM);
      let pending = slice.length;
      slice.forEach((k) => {
        const rq = st.get(k);
        rq.onsuccess = () => {
          if (rq.result) hits.push({ k: rq.result.k, v: rq.result.v });
          if (--pending === 0) resolve();
        };
        rq.onerror = () => reject(rq.error);
      });
      tx.onerror = () => reject(tx.error);
    });
  }
  return hits;
}
