// =============================================================================
// lib/live-asr-client.js —— 实时字幕链路（P2 流式会话）
// -----------------------------------------------------------------------------
// 职责：把 live-capture.js 的 PCM 帧直接推给 backend `/api/asr/streams`
//       会话（经 SW 代理），轮询已定稿段 + 未定稿尾段，按锚点回映到媒体时间。
//
// 与 P1（10s 块 + /api/asr/transcribe）的区别：
//   - 后端保持 30s 滚动窗口、首段 4s、步长自适应 min 1s 不封顶（第639/640次实测）；
//   - 每帧即时上传，不再攒 10s；VAD/30s 满载由后端定稿；
//   - `segments` = 已定稿（只追加），`tail` = 未定稿（每次轮询整体替换），
//     前端用 onText/onTail 分开渲染，tail 不写缓存。
//
// 时间轴（docs/plan-实时字幕.md §3.3）：
//   - 采集音频被时间拉伸：媒体秒 = 音频秒 × playbackRate；
//   - backend 的 start/end 是**会话内音频秒**；每帧带 audioStart/mediaStart/rate
//     锚点，媒体时间 = anchor.media + (audio秒 - anchor.audio) × anchor.rate；
//   - 倍速/暂停只更新锚点，不换会话；跳转（seeking）关闭旧会话，按新位置重开，
//     避免一个 30s 窗里混两个媒体位置。
//
// 关系：依赖 ./i18n.js（t）、./b64.js（u8ToB64）、./live-capture.js；
//       被 content/vs/asr-flow.js 调用（直播直接实时；点播先采音缓存，下载失败即 flush）。
// =============================================================================

import { t } from './i18n.js';
import { u8ToB64 } from './b64.js';
import { startLiveCapture } from './live-capture.js';

const SAMPLE_RATE = 16000;
const POLL_MS = 1000;
const MSG_TIMEOUT_MS = 30000;
const FINISH_TIMEOUT_MS = 25000;
const MAX_ANCHORS = 300;
const MAX_DEFER_SEC = 30;        // 等整片下载确认最多 30s，到点即转实时

let _running = false;
let _fatal = false;
let _cap = null;
let _video = null;
let _videoKey = '';
let _title = '';
let _onText = null;
let _onTail = null;
let _onStatus = null;
let _onError = null;
let _onDeferFull = null;

let _language = '';
let _gen = 0;                    // 会话代际：停止/跳转时 +1，旧异步结果一律丢弃
let _sid = '';
let _sidBaseAudio = 0;           // 本会话第 1 个采样对应的全局音频秒
let _after = 0;                  // 已取到的 committed 段数
let _seq = 0;
let _anchors = [];               // [{audio, media, rate}] 全局音频秒锚点
let _activeEpoch = 0;
let _seekPending = false;

let _sendChain = Promise.resolve();
let _opening = null;
let _pollTimer = null;
let _pollBusy = false;
let _failStreak = 0;
let _recovering = false;

let _sentFrames = 0;
let _recvSegs = 0;
let _tailSegs = 0;
let _lastBacklog = 0;
let _lastStatusWall = 0;

// 延迟模式：点击 ASR 先采音缓存，等整片下载确认失败再一次性送后端；
// 下载成功则丢弃缓存。音频从点击瞬间开始，不丢开头。
let _defer = false;
let _deferFrames = [];           // [{i16, audioStart, mediaStart, rate, epoch}]
let _deferSamples = 0;
let _deferTimer = null;

function _status(stage, info) {
  if (!_onStatus) return;
  try { _onStatus({ status: 'stage', stage, info: info || '' }); } catch (e) { /* ignore */ }
}

function _fatalError(err) {
  if (_fatal) return;
  _fatal = true;
  const cb = _onError;
  _hardStop();
  if (cb) { try { cb(err); } catch (e) { /* ignore */ } }
}

/** 发消息到 SW（扩展上下文失效/无响应统一返回 null） */
function _sendMessage(msg, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve({ ok: false, error: 'timeout ' + (timeoutMs || MSG_TIMEOUT_MS) + 'ms' });
    }, timeoutMs || MSG_TIMEOUT_MS);
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v); };
    try {
      if (!chrome.runtime?.id) {
        finish({ ok: false, error: t('asr.ctxInvalidated'), code: 'CONTEXT_INVALIDATED' });
        return;
      }
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) {
          console.warn('[VocabRadar][live-asr] 消息失败:', chrome.runtime.lastError.message);
          finish(null);
          return;
        }
        finish(resp);
      });
    } catch (e) {
      console.warn('[VocabRadar][live-asr] sendMessage 异常:', e);
      finish(null);
    }
  });
}

function _toInt16(pcm) {
  const out = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const v = Math.max(-1, Math.min(1, pcm[i]));
    out[i] = Math.round(v < 0 ? v * 0x8000 : v * 0x7fff);
  }
  return out;
}

// ---- 时间轴锚点 ----

function _rememberAnchor(frame) {
  const a = Number(frame.audioStart) || 0;
  const m = Number(frame.mediaStart) || 0;
  const r = (Number(frame.rate) > 0) ? Number(frame.rate) : 1;
  const last = _anchors[_anchors.length - 1];
  if (last && Math.abs(last.audio - a) < 0.01 && Math.abs(last.media - m) < 0.01) {
    last.rate = r;
    return;
  }
  _anchors.push({ audio: a, media: m, rate: r });
  if (_anchors.length > MAX_ANCHORS) _anchors.splice(0, _anchors.length - MAX_ANCHORS);
}

function _mapSec(audioSec) {
  if (!_anchors.length) return null;
  const g = _sidBaseAudio + (Number(audioSec) || 0);
  for (let i = _anchors.length - 1; i >= 0; i--) {
    const a = _anchors[i];
    if (a.audio <= g + 1e-6) return a.media + (g - a.audio) * a.rate;
  }
  const a = _anchors[0];
  return a.media + (g - a.audio) * a.rate;
}

function _mapSegs(list) {
  const out = [];
  for (const seg of (Array.isArray(list) ? list : [])) {
    const text = String(seg && seg.text || '').trim();
    if (!text) continue;
    const s0 = _mapSec(seg.start);
    const s1 = _mapSec(seg.end);
    if (s0 == null) continue;
    const start = Math.max(0, s0);
    const end = Math.max(start + 0.2, (s1 == null) ? (start + 1) : s1);
    const item = { start, end, text };
    if (typeof seg.speaker === 'number' && seg.speaker >= 0) item.speaker = seg.speaker;
    out.push(item);
  }
  out.sort((a, b) => (a.start - b.start));
  return out;
}

// ---- 会话 ----

function _closeSession(sid) {
  if (!sid) return;
  _sendMessage({ type: 'ASR_LIVE_CLOSE', id: sid }, 5000).catch(() => {});
}

function _resetForSeek() {
  const old = _sid;
  _sid = '';
  _sidBaseAudio = 0;
  _after = 0;
  _seq = 0;
  _anchors = [];
  _tailSegs = 0;
  _gen++;                       // 作废旧会话在途的 open/audio/poll 回调
  if (_onTail) { try { _onTail([]); } catch (e) { /* ignore */ } }
  _closeSession(old);
}

async function _ensureSession(frame) {
  if (_sid) return _sid;
  if (_opening) return _opening;
  const gen = _gen;
  _opening = (async () => {
    const resp = await _sendMessage({
      type: 'ASR_LIVE_OPEN',
      url: _videoKey,
      language: _language || undefined,
      title: _title || undefined
    }, 15000);
    if (gen !== _gen) {
      if (resp && resp.ok && resp.id) _closeSession(resp.id);
      return null;
    }
    if (!resp || !resp.ok) {
      throw new Error((resp && (resp.message || resp.error)) || 'open failed');
    }
    _sid = resp.id;
    _sidBaseAudio = Number(frame.audioStart) || 0;
    _after = 0;
    _seq = 0;
    _failStreak = 0;
    return _sid;
  })();
  try {
    return await _opening;
  } finally {
    _opening = null;
  }
}

function _enqueueFrame(frame) {
  _enqueueI16(_toInt16(frame.pcm), frame);
}

function _enqueueI16(i16, frame, force) {
  const gen = _gen;
  _sendChain = _sendChain.then(async () => {
    if (!_running || gen !== _gen) return;
    if (!force && frame.epoch !== _activeEpoch) return;   // 跳转前的残余帧
    const sid = await _ensureSession(frame);
    if (!sid || gen !== _gen) return;
    const seq = ++_seq;
    _sentFrames++;
    const resp = await _sendMessage({
      type: 'ASR_LIVE_AUDIO',
      id: sid,
      seq,
      audioB64: u8ToB64(new Uint8Array(i16.buffer))
    });
    if (gen !== _gen) return;
    if (!resp || !resp.ok) {
      _onSendFail(resp);
      return;
    }
    _failStreak = 0;
    if (typeof resp.backlog_sec === 'number') _lastBacklog = resp.backlog_sec;
    _statusLagThrottled();
  }).catch((e) => {
    if (gen === _gen) _onSendFail({ error: String((e && e.message) || e) });
  });
}

function _onSendFail(resp) {
  if (!_running) return;
  _failStreak++;
  const reason = (resp && (resp.message || resp.error)) || 'no response';
  console.warn('[VocabRadar][live-asr] 音频帧失败(' + _failStreak + '):', reason);
  if (resp && (resp.error === 'backlog_full' || resp.status === 429)) {
    _fatalError(Object.assign(new Error(t('asr.backendUnavailable', { reason })), { code: 'BACKLOG_FULL' }));
    return;
  }
  // 会话级拒绝（409：单路原生流被占/会话状态不符；404：backend 重启丢了会话）：
  // 不是「后端没跑」，重试无益——清掉残留会话后重开一次，再不行就如实报原因。
  if (resp && resp.status >= 400 && !resp.net) {
    console.warn('[VocabRadar][live-asr] 会话错误', resp.status, reason);
    _recoverSession(reason);
    return;
  }
  if (_failStreak >= 3) {
    _fatalError(Object.assign(new Error(t('asr.backendUnavailable', { reason })), { code: 'BACKEND_UNAVAILABLE' }));
    return;
  }
  _status('live-chunk-fail', reason + ' (' + _failStreak + '/3)');
}

/** 会话残留恢复：向后端列活跃会话，逐个 DELETE，然后重开一次。 */
async function _recoverSession(reason) {
  if (_recovering) return;
  _recovering = true;
  try {
    const list = await _sendMessage({ type: 'ASR_LIVE_LIST' });
    const ids = (list && Array.isArray(list.sessions))
      ? list.sessions.map((s) => s && s.id).filter(Boolean) : [];
    for (const id of ids) {
      try { await _sendMessage({ type: 'ASR_LIVE_CLOSE', id }); } catch (e) { /* ignore */ }
    }
    if (ids.length && _sid) {
      console.info('[VocabRadar][live-asr] 已清理残留会话：', ids.join(','));
      _sid = null;
      _opening = null;   // 下一帧重新 open（陈旧会话后端亦会接管）
      _failStreak = 0;
      _recovering = false;
      return;
    }
  } catch (e) {
    /* 列表失败按原错误上报 */
  }
  _recovering = false;
  _fatalError(Object.assign(new Error(reason), { code: 'SESSION_ERROR' }));
}

function _statusLagThrottled() {
  const now = Date.now();
  if (now - _lastStatusWall < 30000) return;
  if (_lastBacklog > 6) {
    _lastStatusWall = now;
    _status('live-lag', _lastBacklog.toFixed(1));
  }
}

// ---- 轮询 ----

function _applySnapshot(resp, gen) {
  if (gen !== _gen || !resp || !resp.ok) return;
  if (Array.isArray(resp.segments) && resp.segments.length) {
    for (const item of _mapSegs(resp.segments)) {
      _recvSegs++;
      if (_onText) { try { _onText(item); } catch (e) { /* ignore */ } }
    }
  }
  if (typeof resp.segments_total === 'number') _after = resp.segments_total;
  const tail = _mapSegs(resp.tail || []);
  _tailSegs = tail.length;
  if (_onTail) { try { _onTail(tail); } catch (e) { /* ignore */ } }
  if (typeof resp.backlog_sec === 'number') _lastBacklog = resp.backlog_sec;
  _statusLagThrottled();
  if (resp.stall_warn && Number(resp.stall_sec || 0) >= 45) {
    _status('live-stall',
            `识别引擎已 ${Math.round(resp.stall_sec)}s 无输出（音频正常）——可能该音轨内容或语言不受模型支持；建议改用整片下载离线识别`);
  }
  if (resp.status === 'failed') {
    _fatalError(new Error(resp.error || 'live stream failed'));
  } else if (resp.status === 'completed') {
    _running = false;
    if (_pollTimer) { clearInterval(_pollTimer); _pollTimer = null; }
  }
}

async function _poll() {
  if (!_running || !_sid || _pollBusy) return;
  _pollBusy = true;
  const gen = _gen;
  const sid = _sid;
  try {
    const resp = await _sendMessage({ type: 'ASR_LIVE_POLL', id: sid, after: _after }, 15000);
    if (gen !== _gen) return;
    if (!resp || !resp.ok) {
      if (resp && (resp.status === 404 || resp.error === 'not_found')) {
        // backend 重启/会话被回收：丢弃旧会话，下一个音频帧自动重开。
        _resetForSeek();
      }
      return;
    }
    _applySnapshot(resp, gen);
  } finally {
    _pollBusy = false;
  }
}

function _startPolling() {
  if (_pollTimer) clearInterval(_pollTimer);
  _pollTimer = setInterval(_poll, POLL_MS);
}

// ---- 采音 ----

function _onFrame(frame) {
  if (!_running || !frame || !frame.pcm || !frame.pcm.length) return;
  if (_seekPending) {
    _seekPending = false;
    if (_defer) {
      // 延迟模式跳转：旧位置音频不再需要（整片下载覆盖全片），从新位置重新缓存。
      _deferFrames = [];
      _deferSamples = 0;
      _anchors = [];
    } else {
      _resetForSeek();
    }
  }
  _activeEpoch = frame.epoch;
  if (_defer) {
    const i16 = _toInt16(frame.pcm);
    _deferFrames.push({
      i16,
      audioStart: Number(frame.audioStart) || 0,
      mediaStart: Number(frame.mediaStart) || 0,
      rate: (Number(frame.rate) > 0) ? Number(frame.rate) : 1,
      epoch: frame.epoch
    });
    _deferSamples += i16.length;
    if (_deferSamples >= MAX_DEFER_SEC * SAMPLE_RATE) _autoFlushDefer();
    return;
  }
  _rememberAnchor(frame);
  _enqueueFrame(frame);
}

function _autoFlushDefer() {
  if (!_defer) return;
  if (_deferTimer) { clearTimeout(_deferTimer); _deferTimer = null; }
  flushLiveASR();
  if (_onDeferFull) { try { _onDeferFull(); } catch (e) { /* ignore */ } }
}

/** 结束延迟缓存并立即把从点击起缓存的所有音频送后端（下载确认失败时调用）。 */
export function flushLiveASR() {
  if (!_running || !_defer) return false;
  if (_deferTimer) { clearTimeout(_deferTimer); _deferTimer = null; }
  _defer = false;
  const frames = _deferFrames;
  _deferFrames = [];
  _deferSamples = 0;
  _startPolling();
  // 批量上传：30s 缓存按 5s 一包送（时间轴锚点仍逐帧保留）。
  let batch = [], batchLen = 0, first = null;
  const sendBatch = () => {
    if (!first) return;
    let pcm = batch[0];
    if (batch.length > 1) {
      pcm = new Int16Array(batchLen);
      let off = 0;
      for (const b of batch) { pcm.set(b, off); off += b.length; }
    }
    _activeEpoch = first.epoch;
    _enqueueI16(pcm, first, true);
    batch = []; batchLen = 0; first = null;
  };
  for (const f of frames) {
    if (first && f.epoch !== first.epoch) sendBatch();
    if (!first) first = f;
    _rememberAnchor(f);
    batch.push(f.i16);
    batchLen += f.i16.length;
    if (batchLen >= 5 * SAMPLE_RATE) sendBatch();
  }
  sendBatch();
  _status('live-start', 'lang=' + (_language || 'auto'));
  return true;
}

/** 下载成功、不需要实时：丢弃缓存并停止采音。 */
export function cancelLiveASR() {
  const wasDefer = _defer;
  _defer = false;
  _deferFrames = [];
  _deferSamples = 0;
  if (_deferTimer) { clearTimeout(_deferTimer); _deferTimer = null; }
  if (!wasDefer && !_running) { _onDeferFull = null; return; }
  _running = false;
  _gen++;
  if (_pollTimer) { clearInterval(_pollTimer); _pollTimer = null; }
  if (_cap) { try { _cap.stop(); } catch (e) { /* ignore */ } _cap = null; }
  _sid = '';
  _anchors = [];
  _onText = _onTail = _onStatus = _onError = null;
  _onDeferFull = null;
}

/**
 * 启动实时字幕。
 * @param {{videoKey?:string, videoElement:HTMLVideoElement,
 *          onText?:(seg:{start:number,end:number,text:string})=>void,
 *          onTail?:(segs:Array<{start:number,end:number,text:string}>)=>void,
 *          onStatus?:(s:object)=>void, onError?:(err:Error)=>void}} opts
 * @returns {Promise<() => void>} 停止函数
 */
export async function startLiveASR(opts) {
  if (_running) stopLiveASR();
  const video = opts && opts.videoElement;
  if (!video) throw new Error('startLiveASR: videoElement is required');

  let cfg = {};
  try {
    cfg = await new Promise((r) => chrome.storage.local.get({ asrLiveLanguage: '' }, r));
  } catch (e) { cfg = {}; }
  // 不锁定 learnLanguage：给定 en 会把中文/俄语等强行按英语解码（用户实测语言判断错误）。
  // 默认空 = 交给 backend 自动检测；只有显式 asrLiveLanguage 才锁定。
  _language = String(cfg.asrLiveLanguage || '').trim();

  _video = video;
  _videoKey = opts.videoKey || '';
  _title = document.title || '';
  _onText = typeof opts.onText === 'function' ? opts.onText : null;
  _onTail = typeof opts.onTail === 'function' ? opts.onTail : null;
  _onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : null;
  _onError = typeof opts.onError === 'function' ? opts.onError : null;
  _onDeferFull = typeof opts.onDeferredFull === 'function' ? opts.onDeferredFull : null;

  _gen++;
  _sid = '';
  _sidBaseAudio = 0;
  _after = 0;
  _seq = 0;
  _anchors = [];
  _activeEpoch = 0;
  _seekPending = false;
  _sendChain = Promise.resolve();
  _failStreak = 0;
  _sentFrames = 0;
  _recvSegs = 0;
  _tailSegs = 0;
  _lastBacklog = 0;
  _lastStatusWall = 0;
  _fatal = false;
  _defer = opts.defer === true;
  _deferFrames = [];
  _deferSamples = 0;
  if (_deferTimer) { clearTimeout(_deferTimer); _deferTimer = null; }
  _running = true;

  try {
    _cap = startLiveCapture({
      video,
      chunkSec: 1,
      onFrame: _onFrame,
      onStatus: (s) => {
        const stage = s && s.stage;
        if (stage === 'live-seek') _seekPending = true;
        _status(stage || 'live', s && s.info);
      },
      onError: (err) => _fatalError(err)
    });
    if (!_running) {
      const e = new Error('live capture failed at startup');
      e.code = 'LIVE_START_FAILED';
      e.silent = true;
      throw e;
    }
  } catch (e) {
    _running = false;
    _defer = false;
    _deferFrames = [];
    _onText = _onTail = _onStatus = _onError = null;
    _onDeferFull = null;
    throw e;
  }

  if (!_defer) _startPolling();
  if (_defer) {
    _deferTimer = setTimeout(() => {
      _deferTimer = null;
      _autoFlushDefer();
    }, MAX_DEFER_SEC * 1000);
  }
  console.log('[VocabRadar][live-asr] 启动(' + (_defer ? 'defer' : 'stream') + '): videoKey='
    + _videoKey + ' lang=' + (_language || 'auto'));
  _status(_defer ? 'live-buffering' : 'live-start', 'lang=' + (_language || 'auto'));

  return () => stopLiveASR();
}

/** 硬停：不冲刷尾窗（fatal 用） */
function _hardStop() {
  _running = false;
  _defer = false;
  _deferFrames = [];
  _deferSamples = 0;
  if (_deferTimer) { clearTimeout(_deferTimer); _deferTimer = null; }
  _gen++;
  if (_pollTimer) { clearInterval(_pollTimer); _pollTimer = null; }
  if (_cap) { try { _cap.stop(); } catch (e) { /* ignore */ } _cap = null; }
  const sid = _sid;
  _sid = '';
  _anchors = [];
  if (_onTail) { try { _onTail([]); } catch (e) { /* ignore */ } }
  _closeSession(sid);
  _onText = _onTail = _onStatus = _onError = null;
  _onDeferFull = null;
}

/** 停止实时字幕：停采音，尽量冲刷尾窗并收下最后一段定稿，然后关会话。 */
export function stopLiveASR() {
  if (_defer) { cancelLiveASR(); return; }
  if (_deferTimer) { clearTimeout(_deferTimer); _deferTimer = null; }
  if (!_running && !_cap && !_sid) return;
  _running = false;
  if (_pollTimer) { clearInterval(_pollTimer); _pollTimer = null; }
  if (_cap) { try { _cap.stop(); } catch (e) { /* ignore */ } _cap = null; }
  if (_onTail) { try { _onTail([]); } catch (e) { /* ignore */ } }
  _onDeferFull = null;

  const sid = _sid;
  _sid = '';
  _gen++;
  const gen = _gen;               // 之后的 start/seek 会再 +1，作废本次收尾
  const after = _after;
  const ctx = { base: _sidBaseAudio, anchors: _anchors.slice() };
  _anchors = [];
  console.log('[VocabRadar][live-asr] 已停止(stream)');
  if (!sid) {
    _onText = _onTail = _onStatus = _onError = null;
    return;
  }

  const emitFinal = (resp) => {
    if (gen !== _gen || !resp || !resp.ok) return;
    // 末轮定稿：finish 返回的是全量 committed（after=0），只取未收过的尾部。
    const oldBase = _sidBaseAudio;
    const oldAnchors = _anchors;
    _sidBaseAudio = ctx.base;
    _anchors = ctx.anchors;
    try {
      const fresh = (resp.segments || []).slice(Math.max(0, after));
      for (const item of _mapSegs(fresh)) {
        _recvSegs++;
        if (_onText) { try { _onText(item); } catch (e) { /* ignore */ } }
      }
      if (_onTail) { try { _onTail(_mapSegs(resp.tail || [])); } catch (e) { /* ignore */ } }
    } finally {
      _sidBaseAudio = oldBase;
      _anchors = oldAnchors;
    }
  };

  _sendMessage({ type: 'ASR_LIVE_FINISH', id: sid }, FINISH_TIMEOUT_MS)
    .then((resp) => emitFinal(resp))
    .finally(() => {
      _closeSession(sid);
      if (gen === _gen) _onText = _onTail = _onStatus = _onError = null;
    });
}

/** 诊断快照 */
export function getLiveASRStats() {
  return {
    running: _running, language: _language,
    sentFrames: _sentFrames, recvSegs: _recvSegs, tailSegs: _tailSegs,
    backlogSec: _lastBacklog, session: _sid || '', after: _after,
    pendingSend: !!_opening
  };
}
