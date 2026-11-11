// ============================================================
// 文件职责：词频/词表源文件装载函数（src/lib/dictionary/word-loader.js）
// 来源：拆分自 src/lib/dictionary.js（ES Modules 模块化拆分）
// 拆分日期：2026-08-28
// 装载函数（loadWordfreq/loadWordlists）与词典无关--仅在初始化或词典数据
//   缺失/不全时启用（由 projection.js 的 _rebuildFromSources 调用），装载完成
//   经 bulkWriteDictionary 送入词典（word-db.js）后不再读取（readme 权威设计）。
// 含：fetchWfViaBackground（2026-09-08 HF dataset 中转，SW 返回 base64 字符串）——
//   （2026-09-08 第二百四十次反思：chrome.runtime 消息默认 JSON 序列化，官方博客
//   实锤 structured clone 仅 Chrome 148+ manifest 可选项，ArrayBuffer 直传变 {}，
//   故 SW 端 base64 编码回传，页面端 b64ToU8 解码）、
//   loadWordfreq（HF CDN 拉取 + DecompressionStream 解压 + msgpack/cBpack 解码 ->
//   Map<word, rank>；2026-09-09（用户裁定）解码后比对 SW 随包回传的远程 meta.json
//   kept 词数基准，不匹配即弃包）、loadWordlists（JSONL {标签:[单词]} 逐行解析 ->
//   反转组装 Map<word, tags>；2026-09-18 存储结构改标签-单词列表）、
//   loadBuiltinEnZh（内置英中翻译包 JSONL -> Map<word, translation定稿字符串>）。
// 仅使用 state.js 的 _ts() 时间戳辅助，无共享状态写入（产物 Map 由调用方消费）。
// ============================================================

import { _ts, dictState } from './state.js';
import { b64ToU8 } from '../b64.js';
import { decode as msgpackDecode } from '../vendor/msgpack-lite.js';

/**
 * 通过 background Service Worker 拉词频数据文件（2026-09-08 HF dataset CDN 化）
 * 背景：词频 data_<tier>/<tier>_<码>.msgpack.gz 不随包，改由 HF dataset 按需拉取
 *   （2026-10-26 换源 vocabradar/VocabFreq；2026-10-29 升级三档数据集，档位取
 *   storage.langListTier，默认 small）。
 *   content script 受宿主页面 CSP connect-src 约束（B站/YouTube 等不放行
 *   huggingface.co），须由 SW 代理 fetch（含 files.json SHA-256 校验，见
 *   service-worker.js handleWfFetch；SW 恒为 secure context，crypto.subtle 可用）。
 * 2026-09-09（用户实测 0.3.1 upload 包日志）：SW 冷启动窗口——onInstalled 清库日志已出
 *   但 ESM 模块图仍在装载、runtime.onMessage 未注册——页面 sendMessage 立即得
 *   "Could not establish connection. Receiving end does not exist."（首装/版本变更
 *   场景页面消息恒早于监听器就绪，首次词频拉取必败）。修复：识别该错误延迟 500ms
 *   重试（最多 3 次发送，SW 通常数百 ms 内就绪）；其余错误不重试。
 *   失败日志一律带 HF 完整 URL（用户裁定："网络失败要说是啥链接连不上"）。
 * @param {string} file 相对路径（data_<tier>/<tier>_<码>.msgpack.gz，SW 端正则白名单，防借道 SSRF）
 * @returns {Promise<{ok:true,b64:string,sha256:string,bytes:number,kept:number=}|null>} 成功返回
 *   {ok,b64(base64 字符串，页面端 b64ToU8 解码),sha256,bytes,kept(远程 meta.json 词数
 *   基准 tiers.data_<tier>.languages[lang].kept，SW 端 sha256 校验后顺手取得；meta 不可得时缺省)}，失败返回 null
 */
// HF 数据源 URL（仅日志指路：值恒为 HF 主源，**不代表本次实际请求地址**——实际
//   fetch 在 SW 端双源回退（huggingface.co → hf-mirror.com，wf.js WF_SOURCES），
//   页面端无从得知 SW 选了哪个源，故日志中一律标注"指路 URL"）
// 源沿革（2026-10-26）：vocabradar/wordfreq（42 语）→ vocabradar/VocabFreq（111 语，
//   自建管线）；布局/编码/files.json 结构不变，语言码沿用扩展口径（fil 等，无需映射）。
const WF_HF_URL = 'https://huggingface.co/datasets/vocabradar/VocabFreq/resolve/main/';

function fetchWfViaBackground(file) {
  const url = WF_HF_URL + file;
  // 日志口径（名实相符）：本函数只发消息，不直接发 HTTP 请求。失败分两类，日志必须区分：
  //   1) 消息通道失败（lastError）——SW 未回话，本次零网络请求，SW 端双源回退
  //      （huggingface.co → hf-mirror.com）未启动；
  //   2) SW 端回话失败（response.ok=false）——双源回退已在 SW 内执行完，error 内含各源原因。
  //   页面无从得知 SW 实际选了哪个源，故 URL 一律标"指路"（写死的 HF 主源常量）。
  return new Promise((resolve) => {
    let attempts = 0;
    const send = () => {
      attempts++;
      try {
        chrome.runtime.sendMessage({ type: 'WF_FETCH', file }, (response) => {
          if (chrome.runtime.lastError) {
            const msg = String(chrome.runtime.lastError.message || '');
            // 消息通道错误（SW 监听器未就绪 / 通道被关）：延迟重试；其余错误（扩展上下文失效等）不重试。
            // 第三百七十二次（方案B）：正则补 "message channel closed"——MV3 SW 在异步响应
            //   挂起期间被 Chrome 杀掉时，lastError 是 "A listener indicated an asynchronous
            //   response by returning true, but the message channel closed before a response
            //   was received"，旧正则不匹配 -> 不重试直接空 Map -> rank 全 null 假就绪（用户
            //   2026-10-12 实测 67s 拉取失败即此形态）。sendMessage 重试会重新唤醒 SW。
            if (/Receiving end does not exist|message port closed|message channel closed/i.test(msg)) {
              if (attempts < 3) {
                console.warn(`[VocabRadar][dictionary] wordfreq 消息通道错误（第 ${attempts}/3 次发送）: ${msg}——未获 SW 响应，本次无网络请求，500ms 后重试`);
                setTimeout(send, 500);
                return;
              }
              console.warn(`[VocabRadar][dictionary] wordfreq 消息通道错误（第 ${attempts}/3 次发送，重试用尽）: ${msg}——始终未获 SW 响应，未发出任何网络请求，SW 端双源回退未启动；指路 URL（页面常量，非本次实际请求地址）: ${url}`);
              resolve(null);
              return;
            }
            console.warn(`[VocabRadar][dictionary] wordfreq 后台拉取消息错误（第 ${attempts} 次发送）: ${msg}；指路 URL（非实际请求地址）: ${url}`);
            resolve(null);
            return;
          }
          if (response && response.ok && response.b64) {
            resolve(response);
          } else {
            console.warn(`[VocabRadar][dictionary] wordfreq 后台拉取失败（SW 已回话，双源回退已在 SW 端执行完）: ${(response && response.error) || '空响应'}；指路 URL（HF 主源，实际源由 SW 选择）: ${url}`);
            resolve(null);
          }
        });
      } catch (e) {
        console.warn(`[VocabRadar][dictionary] wordfreq 后台拉取消息发送失败: ${e}；指路 URL（非实际请求地址）: ${url}`);
        resolve(null);
      }
    };
    send();
  });
}

/**
 * 加载 wordfreq 数据文件（装载函数，与词典无关--仅初始化或词典数据缺失/不全时启用）
 * 流程：SW 经 HF dataset 拉 .gz（SHA-256 已校验）-> DecompressionStream 解压（或 SW 回退）-> msgpack 解码 -> 构建 Map<word, rank>
 * 反思（2026-08-20 第八十五次）：词频不是独立缓存，而是词典字段（words store 记录 rank 字段）。
 *   装载完成由 _loadDict 送入词典（bulkWriteDictionary），此后页面加载只从词典投影读，
 *   本函数仅在词典缺少该语言数据时执行（用户："词频、词形等都是扩展刚安装初始化一次性读取，
 *   读完之后存入词典，之后不再读取"）。不再读写 dictCache。
 * @param {string} lang 语言代码（如 en, zh, ja）
 * @returns {Promise<Map<string, number>>} Map<word_lower, rank>
 */
export async function loadWordfreq(lang) {
  // 2026-09-08（用户批复"删包内 42 语 .bin"+ HF dataset）：词频包不再随扩展分发，
  //   改经 SW 从 HF dataset 按需拉取（files.json SHA-256 校验在 SW 端）。
  //   2026-10-26 换源 vocabradar/VocabFreq（111 语，自建管线）；数据集语言码与扩展
  //   口径一致（上游已统一用 fil，无需映射），wfInstalled 基线键即数据集码。
  //   2026-10-29 升级三档数据集（small 43/middle 347/large 1000 语）。
  // 三档档位（用户裁定"形式不变内容变"单档位键）：langListTier 同时决定语言下拉
  //   列表与词频文件档位；此处读档位拼 data_<tier>/<tier>_<码> 路径（state.js 监听
  //   该键变化失效词典 → _rebuildFromSources 重走本函数拉新档文件）。非法值回退
  //   small（与 DEFAULT_WF_TIER 口径一致，不猜其他值）。
  const { langListTier } = await chrome.storage.local.get('langListTier');
  const tier = (langListTier === 'middle' || langListTier === 'large') ? langListTier : 'small';
  const file = `data_${tier}/${tier}_${lang}.msgpack.gz`;
  // 第二百四十七次（用户"后台多次拉取词频文件。应当打印地址链接"）：拉取日志带上完整
  //   下载地址（WF_HF_URL+file，与失败日志同口径——网络失败要说明白是啥链接连不上；
  //   本次为启动日志同样指路）。实际 fetch 在 SW 端三源回退（镜像→站点→HF，wf.js
  //   WF_FILE_SOURCES），此处链接为 HF 主源。
  console.log(`[VocabRadar][dictionary][${_ts()}] 词典缺少 ${lang} 数据，经后台拉取词频源文件: ${file}（指路 URL：${WF_HF_URL + file}，实际源由 SW 端三源回退 镜像/站点/HF 选择）`);
  // 反思（2026-08-05 修正）：拉取可能抛异常（扩展更新后页面未刷新、网络失败等），
  //   未包 try/catch 会导致 loadDictionary reject -> text-hint startHint 中断 -> 文本提示不出现。
  //   修正：失败返回空 Map（所有词按表外处理，不阻塞功能）——fetchWfViaBackground
  //   内部已兜底为 resolve(null)，永不 reject。
  const r = await fetchWfViaBackground(file);
  if (!r) {
    // 失败原因分两类，以上方 fetchWfViaBackground 日志为准：消息通道错误=零网络请求
    //   （未到换源环节）；SW 回话 ok:false=三源回退已跑完（error 内含各源链接原因）。
    console.warn(`[VocabRadar][dictionary][${_ts()}] wordfreq 拉取失败（${file}，失败类型与原因见上方后台拉取日志；指路 URL：${WF_HF_URL + file}），返回空 Map`);
    return new Map();
  }

  // 1. gzip 解压（DecompressionStream 单路径：Chrome 80+, Firefox 113+）。
  // 2026-09-08（用户批复）：删旧"回退 SW 代解压"分支——直传改造后该分支已无触发
  //   条件（SW 从未实现 DECOMPRESS_GZIP handler，sendMessage 恒得 lastError，纯死路）。
  //   解压失败即返回空 Map（所有词按表外处理），不阻塞功能。
  const compressed = b64ToU8(r.b64); // 2026-09-08 第二百四十次：base64 解码（JSON 消息通道，直传 ArrayBuffer 会变 {}）
  console.log(`[VocabRadar][dictionary][${_ts()}] wordfreq[${lang}] 压缩大小: ${(compressed.byteLength / 1024).toFixed(1)} KB`);
  let decompressedBuf;
  try {
    const decompressedStream = new Response(compressed).body
      .pipeThrough(new DecompressionStream('gzip'));
    decompressedBuf = await new Response(decompressedStream).arrayBuffer();
    console.log(`[VocabRadar][dictionary][${_ts()}] wordfreq[${lang}] DecompressionStream 解压成功: ${(decompressedBuf.byteLength / 1024).toFixed(1)} KB`);
  } catch (e) {
    console.error(`[VocabRadar][dictionary][${_ts()}] wordfreq[${lang}] gzip 解压失败:`, e);
    return new Map();
  }

  // 2. msgpack 解码：得到数组或对象
  // 反思（2026-08-11 第二十三次）：msgpack-lite.js 已重写，用逐字节复制防御 Firefox Xray
  // 反思（2026-08-02 修正）：
  //   旧版假设数据恒为 {word: freq} 对象，但实际 wordfreq-3.0.2 的 small_*.msgpack.gz
  //   是**数组格式** [word1, word2, ...]（按频率降序排列，rank=index+1）。
  //   旧版用 Object.entries(array) 把数组索引当 key ->
  //   map.set("0", 1) / map.set("1", 2) ... 而 lookup("the")=undefined ->
  //   所有真实单词判为表外词，rank=null 无词阶，词形还原后查 wordfreq 仍失败。
  //   日志特征：前3个示例为 ["0","1","2"]（数组索引）而非真实单词。
  //   修正：检测 Array.isArray 分支处理，数组元素即单词字符串；
  //         对象格式（large_*.msgpack.gz 可能为 {word:freq}）仍走排序分支。
  let freqObj;
  try {
    freqObj = msgpackDecode(decompressedBuf);
  } catch (e) {
    console.error(`[VocabRadar][dictionary][${_ts()}] wordfreq[${lang}] msgpack 解码失败:`, e);
    return new Map();
  }
  if (!freqObj || typeof freqObj !== 'object') {
    console.warn(`[VocabRadar][dictionary][${_ts()}] wordfreq 解码失败: 数据非对象, type=${typeof freqObj}`);
    return new Map();
  }

  const map = new Map();

  // === cBpack 格式检测 ===
  // 反思（2026-08-02 修正）：wordfreq 3.0.2 的 small_*.msgpack.gz 使用 cBpack 格式，
  //   不是简单的 {word:freq} 字典或 [word1,word2,...] 数组。
  //   cBpack 结构（换源 VocabFreq 后编码不变，桶数 600→700，header 多 lang/sources 字段）：
  //     [header, bucket1, bucket2, ..., bucketN]
  //   - header = {format:'cB', version:1, ...}
  //   - bucket[index] = 该频率等级的单词列表（按字母序）
  //   - index 对应 -cB（centibels），freq = 10^(-index/100)
  //   - 桶数是 header+桶，不是词数！总词数 = 所有桶内单词数之和（遍历按数组实际长度，
  //     不写死桶数——600/700 两代数据同一循环兼容）。
  if (Array.isArray(freqObj) && freqObj.length > 0 &&
      freqObj[0] && typeof freqObj[0] === 'object' &&
      String(freqObj[0].format) === 'cB') {
    // cBpack 格式：跳过 header，按 index 升序遍历 bucket 赋 rank
    // index 小 = 频率高 = rank 小（1=最高频）
    // 反思（2026-08-03 修正）：原条件 freqObj[0].format === 'cB' && version === 1
    //   version 用 === 严格比较，msgpack-lite 可能解码为 string "1" 导致不命中。
    //   改为 String() 宽松比较 format，version 不作为检测条件（格式名已足够）。
    console.log(`[VocabRadar][dictionary][${_ts()}] wordfreq[${lang}] cBpack 格式: ${freqObj.length - 1} buckets, header:`, freqObj[0]);
    let rank = 1;
    const sampleWords = [];
    for (let i = 1; i < freqObj.length; i++) {
      const bucket = freqObj[i];
      if (Array.isArray(bucket)) {
        for (const word of bucket) {
          const w = String(word).toLowerCase();
          if (w) {
            map.set(w, rank++);
            if (sampleWords.length < 5) sampleWords.push(w);
          }
        }
      }
    }
    console.log(`[VocabRadar][dictionary][${_ts()}] wordfreq[${lang}] cBpack 构建完成: ${map.size} 词, 前5:`, sampleWords);
  } else if (Array.isArray(freqObj)) {
    // 普通数组格式：[word1, word2, ...] 按频率降序，rank = index + 1
    console.log(`[VocabRadar][dictionary][${_ts()}] wordfreq[${lang}] 数组格式: ${freqObj.length} 词, 前3:`, freqObj.slice(0, 3));
    for (let i = 0; i < freqObj.length; i++) {
      const word = String(freqObj[i]).toLowerCase();
      if (word) map.set(word, i + 1);
    }
  } else {
    // 对象格式：{word: freq}（large_*.msgpack.gz 等）
    const objKeys = Object.keys(freqObj);
    console.log(`[VocabRadar][dictionary][${_ts()}] wordfreq[${lang}] 对象格式: ${objKeys.length} 条, 前3:`, objKeys.slice(0, 3));
    const entries = Object.entries(freqObj);
    entries.sort((a, b) => (b[1] || 0) - (a[1] || 0));
    for (let i = 0; i < entries.length; i++) {
      map.set(entries[i][0].toLowerCase(), i + 1);
    }
  }
  console.log(`[VocabRadar][dictionary][${_ts()}] wordfreq[${lang}] 构建完成: ${map.size} 词`);
  // 2026-09-09（用户裁定："先校验sha256算文件，再读取后校验词数。从远程的meta拉取的
  //   词数才是正确的"）：sha256 在 SW 端验文件，词数在解码后比对 SW 随包回传的远程
  //   meta.json kept（tiers.data_<tier>.languages[lang].kept，随库演进不写死）。不匹配=数据发布事故，
  //   弃包返回空 Map 且**不写** wfInstalled 基线（坏 sha 不进基线，等下次对账/更新重拉）。
  //   kept 缺省（SW 端 meta 拉取失败）只告警不阻塞——sha256 已保文件完整性。
  if (r.kept != null) {
    if (map.size !== r.kept) {
      console.error(`[VocabRadar][dictionary][${_ts()}] wordfreq[${lang}] 词数校验失败: 解码 ${map.size} ≠ 远程 meta.json kept ${r.kept}，弃包返回空 Map`);
      return new Map();
    }
    console.log(`[VocabRadar][dictionary][${_ts()}] wordfreq[${lang}] 词数校验通过: ${map.size} = meta.json kept ${r.kept}`);
  } else {
    console.warn(`[VocabRadar][dictionary][${_ts()}] wordfreq[${lang}] 无 kept 词数基准（meta.json 不可得），词数校验跳过`);
  }
  // 2026-09-08（用户批复"HF 数据更新自动重建"）：成功拉取并解码后，把 SW 校验过的
  //   sha256/bytes 写入 storage.wfInstalled[lang]（SW checkWfUpdates 每 7 天轮询比对
  //   的基线），并清除 wfUpdates[lang] 待处理标记。失败路径（返回空 Map）不写——保持
  //   旧基线，等下次更新检测或重装触发重拉。
  // 2026-10-27：基线补记安装来源 src（mirror/site/hf，源自洽裁定"哪个源出来的用
  //   哪个源的校验"）——checkWfUpdates 按同源清单对账，避免站点/HF 清单各自演进时
  //   跨源比对假报更新。
  // 2026-10-29：基线补记文件路径 file（data_<tier>/<tier>_<码>）——三档升级后更新
  //   对账按基线 file 查同源清单条目；旧基线无 file 由 checkWfUpdates 标记迁移重建。
  try {
    if (r && r.sha256) {
      const { wfInstalled = {}, wfUpdates = {} } = await chrome.storage.local.get(['wfInstalled', 'wfUpdates']);
      wfInstalled[lang] = { file, sha256: r.sha256, bytes: r.bytes || 0, ts: Date.now(), src: r.src || 'mirror' };
      delete wfUpdates[lang];
      await chrome.storage.local.set({ wfInstalled, wfUpdates });
      console.log(`[VocabRadar][dictionary][${_ts()}] wordfreq[${lang}] 已记录源版本 sha256=${String(r.sha256).slice(0, 8)}…（源 ${r.src || 'mirror'}，更新轮询基线）`);
    }
  } catch (e) {
    console.warn(`[VocabRadar][dictionary][${_ts()}] wordfreq[${lang}] 记录源版本失败（不影响装载）:`, e);
  }
  // 反思（2026-08-20 第八十五次）：词频是词典字段，不再写 dictCache。
  //   送入词典（rank 字段 + __built__ 标记）由 _loadDict 的 bulkWriteDictionary 统一完成。
  // 词频表上界 = 该语言 wordfreq 词数（rank 连续 1..N 编号，N=map.size），供词频范围
  //   上界默认值（词典未就绪前为 0，引导页据此回退到词频表上界）。
  dictState.maxRank = map.size;
  return map;
}

/**
 * 释义语言词表装载（第581次，用户裁定"扫描生词的时候，剔除释义语言表"）
 * 用途：学习语言文本里的词若在释义语言词表里也存在（中日同形汉字词/同源词等），
 *   用户本就认识 → 扫描生词时直接剔除。词表复用 loadWordfreq(lang) 同源链路
 *   （SW 代理三源回退 + SHA-256 校验 + cBpack 解码），仅取成员构建 Set，
 *   不写词典（与"装载函数产物送入词典"不同——本词表不是词典字段，是扫描过滤器）。
 * 副作用回收：loadWordfreq 成功尾部会写 dictState.maxRank（学习语言词频上界口径），
 *   此处装载前后保存/还原，避免释义语言词数覆盖学习语言上界。
 * 单例与冷却：同语言在途复用（_lang 标记防旧轮误碰）；失败（空包/异常）记
 *   meaningFailAt 60s 冷却，防每个生词判定都触发重拉风暴；语言/档位变更由
 *   state.js 监听清状态后自然重装。
 * @param {string} lang 释义语言代码
 * @returns {Promise<Set<string>|null>} 成功返回词表 Set；失败/冷却中返回 null
 */
export function ensureMeaningWords(lang) {
  if (dictState.meaningWordsLang === lang && dictState.meaningWords) {
    return Promise.resolve(dictState.meaningWords);
  }
  if (dictState.meaningWordsPromise && dictState.meaningWordsPromise._lang === lang) {
    return dictState.meaningWordsPromise;
  }
  if (Date.now() - (dictState.meaningFailAt || 0) < 60000) {
    return Promise.resolve(null);
  }
  const p = (async () => {
    const savedMaxRank = dictState.maxRank;
    try {
      console.log(`[VocabRadar][dictionary][${_ts()}] 释义语言词表[${lang}] 开始装载（生词扫描剔除用，源链路与词频一致）`);
      const map = await loadWordfreq(lang);
      if (!map.size) {
        dictState.meaningFailAt = Date.now();
        console.warn(`[VocabRadar][dictionary][${_ts()}] 释义语言词表[${lang}] 装载失败（空包，原因见上方 wordfreq 日志），剔除规则暂不启用，60s 后可重试`);
        return null;
      }
      const set = new Set(map.keys());
      dictState.meaningWords = set;
      dictState.meaningWordsLang = lang;
      console.log(`[VocabRadar][dictionary][${_ts()}] 释义语言词表[${lang}] 就绪: ${set.size} 词（扫描时命中即剔除，不算生词）`);
      return set;
    } catch (e) {
      dictState.meaningFailAt = Date.now();
      console.warn(`[VocabRadar][dictionary][${_ts()}] 释义语言词表[${lang}] 装载异常: ${e}，剔除规则暂不启用，60s 后可重试`);
      return null;
    } finally {
      dictState.maxRank = savedMaxRank;
    }
  })();
  p._lang = lang;
  dictState.meaningWordsPromise = p;
  // 失败后清在途单例（冷却期满可重试）；成功不动（meaningWordsLang 已标记就绪）
  p.then((r) => { if (!r && dictState.meaningWordsPromise === p) dictState.meaningWordsPromise = null; });
  return p;
}

/**
 * 加载 wordlists.jsonl 词表标签（装载函数，与词典无关--仅初始化或词典数据缺失/不全时启用）
 * 反思（2026-08-20 第八十五次）：词表标签不是独立缓存，而是词典字段（words store 记录 tags 字段）。
 *   装载完成由 _loadDict 送入词典，此后页面加载只从词典投影读，本函数仅词典缺数据时执行。
 * 2026-09-15：translations 和 wordlists 合并到 en 文件夹。
 * 2026-09-18（用户裁定"wordlists 也改 jsonl，存储键值对为标签-单词列表，初始化中
 *   再组装到词典中"）：源文件改 JSONL（每行 {标签: [单词...]}，preprocess.mjs 产出，
 *   以标签为主键——人类可读、词表更新易 diff），此处逐行解析后反转组装为
 *   Map<word_lower, [tags]> 送入词典，逆索引延后到运行时一次性构建。
 * @returns {Promise<Map<string, string[]>>} Map<word_lower, [list_ids]>
 */
export async function loadWordlists() {
  const url = chrome.runtime.getURL('src/data/en/wordlists.jsonl');
  console.log(`[VocabRadar][dictionary][${_ts()}] 词典缺少词表数据，装载词表源文件: ${url}`);
  const res = await fetch(url);
  if (!res.ok) {
    console.warn(`[VocabRadar][dictionary][${_ts()}] wordlists 加载失败: HTTP ${res.status}, 返回空 Map`);
    return new Map();
  }
  const text = await res.text();
  const map = new Map();
  let tagLines = 0;
  let bad = 0;
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    let obj;
    try {
      obj = JSON.parse(s);
    } catch {
      bad += 1;
      continue;
    }
    tagLines += 1;
    for (const tag in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, tag)) continue;
      const words = obj[tag];
      if (!Array.isArray(words)) { bad += 1; continue; }
      // 反转组装：标签 → 单词列表 逐词并入 Map<word, [tags]>（同词跨标签聚合）
      for (const w of words) {
        const lower = String(w).trim().toLowerCase();
        if (!lower) continue;
        const tags = map.get(lower);
        if (tags) {
          if (tags.indexOf(tag) === -1) tags.push(tag);
        } else {
          map.set(lower, [tag]);
        }
      }
    }
  }
  if (bad > 0) {
    console.warn(`[VocabRadar][dictionary][${_ts()}] wordlists.jsonl ${bad} 行无效已跳过（坏行/值非数组）`);
  }
  console.log(`[VocabRadar][dictionary][${_ts()}] wordlists 装载完成: ${map.size} 词（${tagLines} 个标签行）`);
  return map;
}

/**
 * 加载内置英中翻译包（装载函数，与词典无关--仅初始化或词典数据缺失/不全时启用）
 * 反思（2026-09-04）：小程序内置英中翻译包（VocabRadar/preprocess/build_translation_zh.py
 *   产出，ECDICT+LLM）接入扩展——不走内存直查
 *   （违反"业务只从词典读"），而在此装载为 Map<word, translation定稿字符串>，
 *   由 projection._rebuildFromSources 经 bulkWriteTranslations 一次性写入词典 d_trans
 *   分表（translationLang='zh'），之后 translator 首层词典缓存即命中，在线只补真正缺词。
 *   仅 learnLanguage=en 时调用；其它语言对不受影响（translationLang 校验天然隔离）。
 *   释义定稿：数组 join(' | ')，与详细模式 translations.join(' | ') 全列口径一致。
 * 2026-09-15：translations 和 wordlists 合并到 en 文件夹。
 * 2026-09-18：随 preprocess.mjs 管线化改读 translations_zh.jsonl（每行 {word: [defs]}）。
 *   反思：此前读点写的是 translations_zh.json，而磁盘实际文件是 .jsonl（读点错位，
 *   res.json() 恒解析失败走在线兜底，内置包一直未实际装载）——本次顺带修复。
 * @returns {Promise<Map<string, string>>} Map<word_lower, translation>
 */
export async function loadBuiltinEnZh() {
  const url = chrome.runtime.getURL('src/data/en/translations_zh.jsonl');
  console.log(`[VocabRadar][dictionary][${_ts()}] 装载内置英中翻译包: ${url}`);
  let res;
  try {
    res = await fetch(url);
  } catch (e) {
    console.warn(`[VocabRadar][dictionary][${_ts()}] 内置翻译包 fetch 异常: ${e && e.message}, 返回空 Map（释义走在线）`);
    return new Map();
  }
  if (!res.ok) {
    console.warn(`[VocabRadar][dictionary][${_ts()}] 内置翻译包加载失败: HTTP ${res.status}, 返回空 Map（释义走在线）`);
    return new Map();
  }
  let text;
  try {
    text = await res.text();
  } catch (e) {
    console.warn(`[VocabRadar][dictionary][${_ts()}] 内置翻译包读取失败: ${e && e.message}, 返回空 Map（释义走在线）`);
    return new Map();
  }
  const map = new Map();
  let bad = 0;
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    let obj;
    try {
      obj = JSON.parse(s);
    } catch {
      bad += 1;
      continue;
    }
    if (!obj || typeof obj !== 'object') { bad += 1; continue; }
    for (const word in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, word)) continue;
      const v = obj[word];
      const arr = Array.isArray(v) ? v : (typeof v === 'string' ? [v] : null);
      if (!arr) continue;
      const items = [];
      for (const t of arr) {
        if (typeof t !== 'string') continue;
        const s2 = t.trim();
        if (s2 && items.indexOf(s2) === -1) items.push(s2);
        if (items.length >= 5) break;
      }
      if (items.length > 0) map.set(String(word).toLowerCase(), items.join(' | '));
    }
  }
  if (bad > 0) {
    console.warn(`[VocabRadar][dictionary][${_ts()}] 内置翻译包 ${bad} 行无效已跳过（坏行）`);
  }
  console.log(`[VocabRadar][dictionary][${_ts()}] 内置英中翻译包装载完成: ${map.size} 词`);
  return map;
}
