// =============================================================================
// vs/ocr-store.js —— OCR 截帧识别结果存储（OCR 字幕轨道的数据源）
// -----------------------------------------------------------------------------
// 职责：OCR 识别段（{start,end,text}，视频相对秒）按 videoKey 持久化（第584次
//       迁出 chrome.storage.local——asr_cache_*/ocr_cache_* 无淘汰塞满 10MB 配额，
//       quota 写失败 + 单键读取 44s 病态化；现经 SW 消息落 beaver-dict sub_cache
//       store，键 `ocr|<videoKey>`，仿 asr-client 同批迁移口径），作为 OCR 独立
//       字幕轨道的唯一真相源——选轨/重进页面全量恢复；上屏只负责选中态的实时追加
//       （appendASRSubtitle）。
// 关系：纯数据存取，不触碰 DOM；调用方 vs/ocr.js（写入+分流）与
//       vs/tracks.js（选轨加载）。CS 的 IDB 按站点隔离，故经 SW 代管（同词典口径）。
// =============================================================================

/** 发 SW 消息（扩展上下文失效等按无应答 resolve null，与旧 storage 失败语义一致） */
function swSend(msg) {
  return new Promise((resolve) => {
    try {
      if (!chrome.runtime?.id) { resolve(null); return; }
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) {
          console.warn('[VocabRadar][ocr-store] 消息失败:', chrome.runtime.lastError.message);
          resolve(null);
          return;
        }
        resolve(resp);
      });
    } catch (_) { resolve(null); }   // 扩展上下文失效等：按无存储处理
  });
}

/** 读整个 OCR 段表（按 start 升序；无存储/异常返回 []） */
export async function loadOCRStore(videoKey) {
  const resp = await swSend({ type: 'SUB_CACHE_GET', kind: 'ocr', vid: videoKey });
  const arr = resp && resp.ok ? resp.v : null;
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((s) => s && typeof s.start === 'number' && isFinite(s.start) && s.text)
    .sort((a, b) => a.start - b.start);
}

/** 追加一段 OCR 结果（同 start+text 去重，防连点重写）；返回更新后的段表 */
export async function saveOCRSegment(videoKey, seg) {
  if (!seg || !seg.text) return loadOCRStore(videoKey);
  const arr = await loadOCRStore(videoKey);
  const dup = arr.some((s) => s.start === seg.start && s.text === seg.text);
  if (!dup) arr.push({ start: seg.start, end: seg.end, text: seg.text });
  arr.sort((a, b) => a.start - b.start);
  const resp = await swSend({ type: 'SUB_CACHE_PUT', kind: 'ocr', vid: videoKey, v: arr });
  if (!resp || !resp.ok) {
    // 不可遮蔽（第584次）：写失败显性 warn（内存段表照常返回，本次仅不落盘）
    console.warn('[VocabRadar][ocr-store] OCR 缓存写入失败:', (resp && resp.error) || 'SW 无响应', '（本次段不落盘）');
  }
  return arr;
}
