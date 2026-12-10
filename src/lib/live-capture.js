// =============================================================================
// lib/live-capture.js —— 实时字幕采音（P1 验证件）
// -----------------------------------------------------------------------------
// 职责：从页面 <video> 取音频，重采样到 16kHz 单声道，按 ~1 秒一帧交给上层
//       （lib/live-asr-client.js），帧带媒体时间锚点，供后端段回映到视频时间轴。
//
// 背景（docs/plan-实时字幕.md §三）：
//   - B站/YouTube 都是 MSE `blob:` 源，`video.captureStream()` 可采；
//   - 跨域直链（无 crossorigin）Chrome 直接抛 SecurityError——调用方据此回退；
//   - 音量/静音可能影响采集：实测存在「captureStream 中途变数字静音」的环境，
//     故有持续静音守卫（下方常量）；倍速播放时采集音频被时间拉伸，映射必须乘
//     playbackRate；
//   - 暂停时 onaudioprocess 仍出静音帧，本模块跳过不送；
//   - 换源（src/srcObject）时 capture 轨道结束，本模块报 SOURCE_CHANGED。
//
// P0 实测（2026-12-09，OpenCode 内置 Chromium）：
//   ScriptProcessorNode 在 B站点播/直播、YouTube 全部出波形；AudioWorklet
//   `addModule` 在该浏览器一律挂起（blob/data/同源 HTTP 均无网络请求），
//   故 P1 默认 ScriptProcessor，worklet 只留后续可选位（不在此实现）。
//
// 关系：无依赖（纯 DOM/WebAudio）；被 lib/live-asr-client.js 调用。
// =============================================================================

const TARGET_RATE = 16000;
const SCRIPT_BUFFER = 4096;   // 256ms @16k
const DEFAULT_CHUNK_SEC = 1;  // 帧粒度（不是后端请求粒度）
// 第653次：数字静音守卫。页面 captureStream 偶发中途变静音（标签页/元素被静音、
// 输出设备/空间音效限制、MSE 周期切换等），不拦就只会一直喂静音、backlog 空涨。
const SILENT_ABORT_MS = 15000;   // 已听到过声音后，持续静音多久判死
const NO_SOUND_ABORT_SEC = 20;   // 从始至终未闻人声多少秒判死

/** 线性插值重采样（仅浏览器不支持 16k AudioContext 时使用；语音可接受）
 *  第655次：16k 直通分支也**必须拷贝**——ScriptProcessorNode 复用 inputBuffer
 *  底层内存，直接把 getChannelData(0) 的视图塞进 pending，攒帧拼接时前几块
 *  已被后续回调覆盖，上传 PCM 变成同一段 256ms 音频反复复制（落盘 wav 里
 *  4096 样本块大量逐字节重复，用户听感「一顿一顿的」，ASR 三个模型全军覆没）。
 *  WebAudio 采集的标准做法：回调内立即复制样本，再交给异步链路。 */
function _resample(input, srcRate) {
  if (srcRate === TARGET_RATE) return new Float32Array(input);
  const ratio = TARGET_RATE / srcRate;
  const n = Math.max(1, Math.round(input.length * ratio));
  const out = new Float32Array(n);
  const last = input.length - 1;
  for (let i = 0; i < n; i++) {
    const x = i / ratio;
    const i0 = Math.min(last, Math.floor(x));
    const i1 = Math.min(last, i0 + 1);
    const f = x - i0;
    out[i] = input[i0] * (1 - f) + input[i1] * f;
  }
  return out;
}

function _concat(chunks, total) {
  if (chunks.length === 1) return chunks[0];
  const out = new Float32Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

function _err(code, msg) {
  const e = new Error(msg || code);
  e.code = code;
  return e;
}

/**
 * 启动采音。
 * @param {{
 *   video: HTMLVideoElement,
 *   chunkSec?: number,
 *   onFrame: (frame: {pcm:Float32Array, audioStart:number, audioEnd:number,
 *                      mediaStart:number, mediaEnd:number, rate:number,
 *                      epoch:number, wall:number}) => void,
 *   onStatus?: (s: {stage:string, info:string}) => void,
 *   onError?: (err: Error) => void
 * }} opts
 * @returns {{stop: () => void, getStats: () => object}}
 */
export function startLiveCapture(opts) {
  const video = opts && opts.video;
  if (!video) throw _err('NO_VIDEO', 'live capture: video element required');
  const onFrame = (typeof opts.onFrame === 'function') ? opts.onFrame : () => {};
  const onStatus = (typeof opts.onStatus === 'function') ? opts.onStatus : () => {};
  const onError = (typeof opts.onError === 'function') ? opts.onError : () => {};
  const chunkSec = Math.min(2, Math.max(0.25, Number(opts.chunkSec) || DEFAULT_CHUNK_SEC));

  let stopped = false;
  let ctx = null, srcNode = null, procNode = null, gainNode = null, stream = null;
  let pending = [], pendingLen = 0;
  let pendingMediaStart = 0;   // 当前帧第 1 个采样对应的媒体时间（帧起锚）
  let pendingRate = Number(video.playbackRate) || 1;  // 当前帧采集时的倍速
  let sentSamples = 0;
  let epoch = 1;
  let rate = Number(video.playbackRate) || 1;
  let lastSrc = video.currentSrc || video.src || '';
  let rmsN = 0, rmsSum = 0, rmsDone = false;
  let audibleSeen = false;   // 第653次：是否听到过非静音（防片头音乐误杀）
  let silentSince = 0;       // 最近一次由有声转入静音的时刻（performance.now）
  let frames = 0;
  const listeners = [];

  function listen(target, type, fn, opt) {
    if (!target || !target.addEventListener) return;
    target.addEventListener(type, fn, opt);
    listeners.push(() => { try { target.removeEventListener(type, fn, opt); } catch (e) { /* ignore */ } });
  }

  function pushStatus(stage, info) {
    try { onStatus({ stage, info: info || '' }); } catch (e) { /* ignore */ }
  }

  function cleanup() {
    for (const off of listeners.splice(0)) off();
    if (procNode) { try { procNode.onaudioprocess = null; procNode.disconnect(); } catch (e) { /* ignore */ } }
    if (srcNode) { try { srcNode.disconnect(); } catch (e) { /* ignore */ } }
    if (gainNode) { try { gainNode.disconnect(); } catch (e) { /* ignore */ } }
    if (ctx) { try { ctx.close(); } catch (e) { /* ignore */ } }
    if (stream) {
      for (const t of stream.getTracks()) { try { t.stop(); } catch (e) { /* ignore */ } }
    }
    ctx = null; srcNode = null; procNode = null; gainNode = null; stream = null;
  }

  function fatal(code, msg) {
    if (stopped) return;
    stopped = true;
    cleanup();
    try { onError(_err(code, msg)); } catch (e) { /* ignore */ }
  }

  // 把积攒的 PCM 作为一帧发出；rateOverride 用于 ratechange 前的老速率
  function flushPending(rateOverride) {
    if (!pendingLen) return;
    const pcm = _concat(pending, pendingLen);
    pending = []; pendingLen = 0;
    const useRate = (typeof rateOverride === 'number' && rateOverride > 0) ? rateOverride : pendingRate;
    const audioStart = sentSamples / TARGET_RATE;
    sentSamples += pcm.length;
    const audioEnd = sentSamples / TARGET_RATE;
    const dur = pcm.length / TARGET_RATE;
    // 帧起锚（P1 修正）：媒体起点取该帧第 1 个采样到达时的 currentTime，
    //   终点按 音频时长 × 倍速 推算——不再用“冲刷时刻的 currentTime - 时长”，
    //   后者在倍速切换/音频输出缓冲下会把起点算早 1–2 秒（P1 探针实测）。
    const mediaStart = (isFinite(pendingMediaStart) && pendingMediaStart > 0) ? pendingMediaStart : 0;
    const mediaEnd = mediaStart + dur * useRate;
    frames++;
    try {
      onFrame({ pcm, audioStart, audioEnd, mediaStart, mediaEnd, rate: useRate, epoch, wall: performance.now() });
    } catch (e) { /* 上层异常不毁采集 */ }
  }

  function pushSamples(input) {
    if (stopped || !input || !input.length) return;
    const pcm = _resample(input, ctx ? ctx.sampleRate : TARGET_RATE);
    // 帧起锚：pending 为空时记录当前媒体时间与倍速（该帧第一个采样）
    if (pendingLen === 0) {
      const ct = Number(video.currentTime);
      pendingMediaStart = (isFinite(ct) && ct > 0) ? ct : 0;
      pendingRate = rate;
    }
    // 前 3 秒 RMS 诊断（数字静音 ≈ 0；不据此中止，避免片头静音误判）
    if (!rmsDone) {
      for (let i = 0; i < pcm.length; i++) { const x = pcm[i]; rmsSum += x * x; rmsN++; }
      if (rmsN >= TARGET_RATE * 3) {
        rmsDone = true;
        const rms = Math.sqrt(rmsSum / rmsN);
        pushStatus('live-rms', 'rms=' + rms.toFixed(6));
        if (rms < 1e-6) pushStatus('live-silent', 'first 3s is digital silence');
      }
    }
    // 持续静音守卫（第653次）：收到帧就算本帧 RMS；有声即复位。
    let ss = 0;
    for (let i = 0; i < pcm.length; i++) { const x = pcm[i]; ss += x * x; }
    const rms = pcm.length ? Math.sqrt(ss / pcm.length) : 0;
    const nowMs = performance.now();
    if (rms > 1e-5) {
      audibleSeen = true;
      silentSince = 0;
    } else if (audibleSeen && !silentSince) {
      silentSince = nowMs;
    }
    const sentSec = sentSamples / TARGET_RATE;
    if (silentSince && nowMs - silentSince >= SILENT_ABORT_MS) {
      fatal('LIVE_SILENT',
            '页面音频持续数字静音（标签页可能被静音、音量为 0，或输出设备受限）；请取消静音后重试，或改用整片下载离线识别');
      return;
    }
    if (!audibleSeen && sentSec >= NO_SOUND_ABORT_SEC) {
      fatal('LIVE_NO_SOUND',
            '全程未采集到人声（数字静音）；请确认标签页未静音且视频音量 > 0，或改用整片下载离线识别');
      return;
    }
    pending.push(pcm);
    pendingLen += pcm.length;
    if (pendingLen >= Math.round(chunkSec * TARGET_RATE)) flushPending();
  }

  function initAudio() {
    if (stopped) return;
    const tracks = stream.getAudioTracks();
    if (!tracks.length) {
      fatal('NO_AUDIO_TRACK', 'capture stream has no audio track');
      return;
    }
    const track = tracks[0];
    track.addEventListener('ended', () => {
      if (!stopped) fatal('TRACK_ENDED', 'capture audio track ended (source changed?)');
    });
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      try { ctx = new AC({ sampleRate: TARGET_RATE }); } catch (e) { ctx = new AC(); }
      if (ctx.state === 'suspended') { try { ctx.resume(); } catch (e) { /* ignore */ } }
      srcNode = ctx.createMediaStreamSource(stream);
      // P1 默认 ScriptProcessor：P0 实测 worklet 在部分环境不可用，且它不依赖
      //   audioWorklet.addModule 的 CSP/加载路径；256ms 一帧足够语音。
      procNode = ctx.createScriptProcessor(SCRIPT_BUFFER, 1, 1);
      procNode.onaudioprocess = (ev) => {
        if (stopped) return;
        if (video.paused || video.ended) return;   // 暂停/结束的静音帧不送
        pushSamples(ev.inputBuffer.getChannelData(0));
      };
      gainNode = ctx.createGain();
      gainNode.gain.value = 0;                     // 静音回放：ScriptProcessor 需连到 destination 才跑
      srcNode.connect(procNode);
      procNode.connect(gainNode);
      gainNode.connect(ctx.destination);
      pushStatus('live-capture', 'rate=' + ctx.sampleRate + ' chunk=' + chunkSec + 's');
    } catch (e) {
      fatal('AUDIO_GRAPH_FAIL', 'create audio graph failed: ' + String(e.message || e));
    }
  }

  // --- 取流 ---
  try {
    if (typeof video.captureStream === 'function') stream = video.captureStream();
    else if (typeof video.mozCaptureStream === 'function') stream = video.mozCaptureStream();
    else throw _err('NO_CAPTURE_API', 'captureStream not supported');
  } catch (e) {
    // Chrome 对跨域直链抛 SecurityError（P0 实测），不是静音
    const code = (e && e.name === 'SecurityError') ? 'CROSS_ORIGIN' : 'CAPTURE_FAILED';
    throw _err(code, String((e && e.message) || e));
  }

  // --- 媒体事件：暂停/速率/跳转/换源 ---
  listen(video, 'pause', () => {
    // 暂停：先发掉已积攒的音频，再切纪元——防止恢复后把暂停前的音频与
    //   恢复后的媒体时间拼进同一块（媒体时间在暂停期间没有前进）
    flushPending(rate);
    epoch++;
    pushStatus('live-pause', 'epoch=' + epoch);
  });
  listen(video, 'ratechange', () => {
    // 先按老速率把已积攒的音频发掉，再切新速率/新纪元
    flushPending(rate);
    rate = Number(video.playbackRate) || 1;
    epoch++;
    pushStatus('live-rate', 'rate=' + rate + ' epoch=' + epoch);
  });
  listen(video, 'seeking', () => {
    flushPending(rate);
    epoch++;
    pending = []; pendingLen = 0;   // 跳转瞬间的残余音频不再拼进新位置
    pushStatus('live-seek', 'epoch=' + epoch);
  });
  listen(video, 'loadedmetadata', () => {
    const cur = video.currentSrc || video.src || '';
    if (lastSrc && cur && cur !== lastSrc) {
      fatal('SOURCE_CHANGED', 'video source changed, live session stopped');
    }
  });
  listen(video, 'ended', () => { flushPending(); pushStatus('live-ended', ''); });

  // 轨道可能尚未出现（metadata 未就绪）：等 addtrack，最多 3 秒
  if (stream.getAudioTracks().length > 0) {
    initAudio();
  } else {
    let timer = setTimeout(() => {
      if (!stopped) fatal('NO_AUDIO_TRACK', 'capture stream has no audio track (timeout)');
    }, 3000);
    const onAdd = () => {
      if (stopped) return;
      if (stream.getAudioTracks().length > 0) {
        clearTimeout(timer);
        stream.removeEventListener('addtrack', onAdd);
        initAudio();
      }
    };
    stream.addEventListener('addtrack', onAdd);
    listeners.push(() => { clearTimeout(timer); try { stream.removeEventListener('addtrack', onAdd); } catch (e) { /* ignore */ } });
  }

  pushStatus('live-start', 'epoch=' + epoch + ' rate=' + rate);

  return {
    stop() {
      if (stopped) return;
      flushPending();
      stopped = true;
      cleanup();
    },
    getStats() {
      return { frames, sentSec: sentSamples / TARGET_RATE, epoch, rate, pending: pendingLen };
    }
  };
}
