# -*- coding: utf-8 -*-
"""实时 ASR 流式会话（P2-A）：双模式——原生 delay-token 流 / 固定 10s 硬切。

模式选择（第650次）：卡 family 属 asr_tc._STREAM_FAMILIES（当前仅 voxtral）
且 config.asr.stream.native_stream 未关 → **原生流模式**：边收边喂
transcribe.cpp Stream，committed 文本增量定稿上屏、tentative 进 tail；
其余卡维持第648次裁定口径的**固定 10s 硬切块**（[0,10)…整块定稿）。
- 原生流：delay_token=6（80ms/token=480ms，Mistral 推荐低延迟档；合法集
  {1..15,30}，上游校验）；无时间戳，段时间用引擎 audio_committed_ms 与已收
  音频估计；committed 只追加，按标点断句成段（句内硬上限 90 字）。
- 硬切：块长 min(config.asr.stream.window_max_sec, 卡 max_window_sec)，
  不滚动不重叠、无 VAD/句末定稿/满载兜底，finish 时不足一块尾巴单独解。
- 两模式共用 HTTP 形状（create/append/poll/finish/close + snapshot 字段），
  前端无需区分：segments 只追加、tail 每次整体替换。
- 通用反幻觉过滤（asr_job._looks_hallucinated）两模式都保留。

线程模型：HTTP 线程只 append/poll；每会话一个后台 worker 消费缓冲。
硬切模式每块占一次 asr.job_slots 槽位；原生流持句柄锁（同卡批式转写
排队），并经 AsrEngine.stream_acquire/release 防止空闲卸载/手动停机打断。
"""

import logging
import os
import threading
import time
import uuid

import numpy as np

import config
from core import asr_job, asr_tc

SR = 16000
log = logging.getLogger(__name__)

_DEFAULTS = {
    "max_sessions": 2,
    # 第648次：固定块硬切。块长 10s；first_sec/step_min_sec 为 API 兼容字段，
    # 在 _cfg 里一并对齐块长（create 返回形状不变，前端无需改）。
    "window_max_sec": 10.0,
    "first_sec": 10.0,
    "step_min_sec": 10.0,
    # 真流式（第650次）：支持原生流的卡（voxtral）实时路走 delay-token 原生
    # 流；关闭则回落固定块硬切。delay_tokens=6（80ms/token，合法 1..15/30）。
    "native_stream": True,
    "delay_tokens": 6,
    "feed_chunk_sec": 0.5,       # 原生流每次喂音频的最小粒度（ latency/开销平衡）
    # 第656次（用户报"一秒一行，不自然"）：原生流增量按句聚合。引擎大约每
    # 1s 吐一小段 committed（"And she talks a lot" / "about that" / ".You"），
    # 逐段定稿会把一句话切成很多 1s 行。改为在 _pending_text 里累积，遇到
    # 句末标点、或长度/时长触顶才落成一条字幕；未落定的部分仍以 tail（弱化
    # 实时行）继续上屏，所以既有即时反馈、又不会把句子切碎。
    "line_max_sec": 8.0,         # 无标点时单条字幕最长音频时长（秒）
    "line_max_chars": 90,        # 单条字幕最长字符数（与 _emit 硬切一致）
    "max_backlog_sec": 120.0,
    # 旧会话自动结束口径（第651次）：前端异常退出会留下 streaming 会话，
    # janitor 按静默时长回收；新会话开到「音频闲置 > takeover_idle_sec」的
    # 陈旧原生会话时直接接管关闭，不再让用户撞 409 stream_busy。
    "idle_poll_sec": 45.0,
    "idle_audio_sec": 60.0,
    "takeover_idle_sec": 20.0,
    "finish_wait_sec": 15.0,
}


class StreamError(Exception):
    """带 HTTP 语义的会话错误（api/asr_stream.py 统一转 JSON）。"""

    def __init__(self, code, message="", status=400):
        super().__init__(message or code)
        self.code = code
        self.message = message or code
        self.status = status


def _cfg(asr_cfg):
    """asr.stream 配置 + 当前卡窗口上限（取更小者）。

    第648次：硬切块长取 min(配置, 卡 max_window_sec)；first_sec/step_min_sec
    强制对齐块长，API 兼容字段不再有「首条更短/滑窗步长」的独立语义。"""
    raw = dict(_DEFAULTS)
    raw.update((asr_cfg or {}).get("stream") or {})
    card = asr_tc.current_card(asr_cfg) or {}
    try:
        card_max = float(card.get("max_window_sec") or raw["window_max_sec"])
    except (TypeError, ValueError):
        card_max = raw["window_max_sec"]
    raw["window_max_sec"] = min(float(raw["window_max_sec"]), card_max)
    raw["first_sec"] = raw["window_max_sec"]
    raw["step_min_sec"] = raw["window_max_sec"]
    raw["max_sessions"] = max(1, int(raw["max_sessions"]))
    raw["native_stream"] = bool(raw.get("native_stream", True))
    try:
        raw["delay_tokens"] = int(raw.get("delay_tokens") or 6)
    except (TypeError, ValueError):
        raw["delay_tokens"] = 6
    try:
        raw["feed_chunk_sec"] = min(
            2.0, max(0.05, float(raw.get("feed_chunk_sec") or 0.5)))
    except (TypeError, ValueError):
        raw["feed_chunk_sec"] = 0.5
    try:
        raw["takeover_idle_sec"] = max(1.0, float(raw["takeover_idle_sec"]))
    except (TypeError, ValueError):
        raw["takeover_idle_sec"] = 20.0
    try:
        raw["line_max_sec"] = min(
            30.0, max(1.0, float(raw.get("line_max_sec") or 8.0)))
    except (TypeError, ValueError):
        raw["line_max_sec"] = 8.0
    try:
        raw["line_max_chars"] = max(20, int(raw.get("line_max_chars") or 90))
    except (TypeError, ValueError):
        raw["line_max_chars"] = 90
    return raw


# ---------------------------------------------------------------------------
# 单会话
# ---------------------------------------------------------------------------


class _Session:
    def __init__(self, sid, cfg, asr_engine, url, language, title):
        self.id = sid
        self.cfg = cfg
        self.engine = asr_engine
        self.url = url or ""
        self.title = title or ""
        self.language = (language or "").strip() or None
        card = getattr(asr_engine, "card", None) or {}
        self.model = card.get("name", "")
        # 模式：原生 delay-token 流（仅支持的 family + 配置开关）/ 固定块硬切
        self.mode = ("native"
                     if asr_tc.card_stream_capable(card)
                     and cfg.get("native_stream", True) else "window")
        self.st = None                  # NativeStream（仅 native）
        self.fed = 0.0                  # 已喂入原生流的流内秒
        self._seen_committed = ""      # 已上屏的 committed 前缀
        self._seg_audio_end = 0.0       # 已定稿文本对应的音频秒
        self._pending_text = ""         # 第656次：未满一句的累积文本（不落定稿）
        self._tail_text = ""
        self._finalized = False
        self.last_rms = 0.0             # 最近一帧能量（诊断：区分无声/有信号）
        # 「非静音却长期不产出」告警（第654次）：音频正常但引擎迟迟无定稿时，
        # 让前后端把状态摆到明面，而不是无限 catching up。
        self.last_commit_fed = 0.0      # 上次定稿时的 fed
        self.stall_warn = False
        self._last_stall_warn = 0.0
        self._dbg_pcm = np.zeros(0, dtype=np.float32)  # 尾部音频（疑似不产出时落盘）
        self._dbg_dumped = False

        self.lock = threading.RLock()
        self.cond = threading.Condition(self.lock)
        self.buf = np.zeros(0, dtype=np.float32)  # 只保留 buf_start 之后
        self.buf_start = 0.0                       # 缓冲首样本的流内秒（=下一块起点）
        self.recv = 0.0                            # 已追加到的流内秒
        self.frontier = 0.0                        # 下一块起点（硬切下恒等于 buf_start）
        self.committed = []
        self.committed_end = 0.0
        self.tail = []                             # 硬切无未定稿：恒空（保留字段兼容）
        self.revision = 0
        self.status = "streaming"                  # streaming/finishing/completed/failed
        self.error = None
        self.detected_language = None

        self.steps = 0
        self.last_decode = 0.0
        self.last_poll = time.time()
        self.last_audio = time.time()
        self.last_seq = 0
        self.created = time.time()
        self._closed = False
        self._worker = threading.Thread(
            target=(self._run_native if self.mode == "native" else self._run),
            name=f"asr-stream-{sid}", daemon=True)

    # ---- 生命周期 ----

    def start(self):
        self._worker.start()

    def _run(self):
        try:
            while True:
                with self.cond:
                    while True:
                        if self._closed:
                            return
                        final = self.status == "finishing"
                        win = self._plan_locked(final)
                        if win is not None:
                            break
                        if final:
                            log.info("会话 %s 完成：committed=%d end=%.2f",
                                     self.id, len(self.committed),
                                     self.committed_end)
                            self.status = "completed"
                            self.revision += 1
                            self.cond.notify_all()
                            log.info("实时会话 %s 完成：%d 段", self.id,
                                     len(self.committed))
                            return
                        self.cond.wait(0.5)
                self._process(win, final)
        except Exception as e:  # 引擎/解码异常：如实落 failed，不让线程静默消失
            log.exception("实时 ASR 会话 %s 失败", self.id)
            with self.cond:
                if self.status not in ("completed", "closed"):
                    self.status = "failed"
                    self.error = f"{type(e).__name__}: {e}"[:300]
                self.cond.notify_all()

    # ---- 原生流模式（仅 voxtral：delay-token，committed 增量定稿） ----

    def _run_native(self):
        acquired = False
        try:
            handle, _ = self.engine.ensure_loaded()
            if self._closed:
                return                     # 等待加载期间被接管/关闭：不再开流
            self.engine.stream_acquire()
            acquired = True
            self.st = handle.open_native_stream(
                delay_tokens=self.cfg["delay_tokens"],
                language=self.language)
            log.info("实时会话 %s 原生流就绪：family=%s delay=%d tokens",
                     self.id, handle.card.get("family"), self.st.delay_tokens)
            chunk = max(0.05, float(self.cfg["feed_chunk_sec"]))
            while True:
                with self.cond:
                    while True:
                        if self._closed:
                            return
                        final = self.status == "finishing"
                        avail = self.recv - self.fed
                        need_final = final and not self._finalized
                        if avail >= chunk - 1e-9 or need_final:
                            break
                        self.cond.wait(0.1)
                    lo = int(round((self.fed - self.buf_start) * SR))
                    hi = min(int(round((self.recv - self.buf_start) * SR)),
                             len(self.buf))
                    audio = self.buf[lo:hi]
                    feed_to = self.recv
                    do_final = (self.status == "finishing"
                                and not self._finalized)
                txt = None
                upd = None
                try:
                    if audio.size:
                        upd = self.st.feed(audio)
                    if do_final:
                        upd = self.st.finalize()
                        self._finalized = True
                    txt = self.st.text()
                except Exception as e:
                    log.exception("实时会话 %s 原生流推理失败", self.id)
                    self._fail_locked(f"{type(e).__name__}: {e}"[:300])
                    return
                with self.cond:
                    if audio.size:
                        self.fed = feed_to
                    if txt is not None:
                        self._apply_native_locked(txt)
                    self._trim_fed_locked()
                    self.steps += 1
                    self.revision += 1
                    if self.steps % 20 == 0:
                        log.info("原生流心跳 %s recv=%.1f fed=%.1f segs=%d "
                                 "comm_len=%d tent_len=%d backlog=%.1f rms=%.5f",
                                 self.id, self.recv, self.fed,
                                 len(self.committed),
                                 len(str(getattr(txt, "committed", "") or "")),
                                 len(str(getattr(txt, "tentative", "") or "")),
                                 self.recv - self.committed_end, self.last_rms)
                        no_out = self.fed - self.last_commit_fed
                        if (no_out > 45 and self.last_rms > 1e-6
                                and time.time() - self._last_stall_warn > 30):
                            self._last_stall_warn = time.time()
                            self.stall_warn = True
                            self._dump_debug_locked()
                            log.warning(
                                "原生流 %s 疑似不产出：%.0fs 无定稿但音频非静音"
                                "（rms=%.5f，fed=%.0fs），检查音轨内容/语言",
                                self.id, no_out, self.last_rms, self.fed)
                    if do_final:
                        # 第656次：收尾把未成句的累积文本一并落定，再清 tail
                        self._flush_pending_locked(max(self._seg_audio_end,
                                                       self.fed), force=True)
                        self._tail_text = ""
                        self.tail = []
                        log.info("实时会话 %s 完成：committed=%d end=%.2f",
                                 self.id, len(self.committed),
                                 self.committed_end)
                        self.status = "completed"
                    self.cond.notify_all()
                if do_final:
                    return
        except Exception as e:
            log.exception("实时 ASR 会话 %s 原生流失败", self.id)
            self._fail_locked(f"{type(e).__name__}: {e}"[:300])
        finally:
            self._reset_stream()
            if acquired:
                self.engine.stream_release()
            with self.cond:
                self.cond.notify_all()

    def _fail_locked(self, msg):
        with self.cond:
            if self.status not in ("completed", "closed"):
                self.status = "failed"
                self.error = msg
                self.cond.notify_all()

    def _reset_stream(self):
        st, self.st = self.st, None
        if st is not None:
            try:
                st.reset()
            except Exception as e:
                log.warning("实时会话 %s 原生流重置异常：%s", self.id, e)

    def _apply_native_locked(self, txt):
        """把引擎 StreamText 的增量写进 committed 段与 tail。

        committed 只追加（引擎契约）；无时间戳，段时间用「已喂音频 - delay
        token 对应时长」估计（上游 StreamUpdate 的 *_ms 字段实测只反映尾部
        未完成窗，不随流推进，不可用作绝对时间轴；不用）。tentative 每次
        整体替换进 tail（前端协议），不写 committed。

        第656次：增量先进 _pending_text 累积，满足「句末标点 / 长度触顶 /
        时长触顶」才落成一条字幕（此前每个 ~1s 增量独立定稿，一句话被切成
        很多碎行）。未落定部分与 tentative 一起进 tail，上屏即时性不变。"""
        committed = str(getattr(txt, "committed", "") or "")
        delta = ""
        if committed.startswith(self._seen_committed):
            delta = committed[len(self._seen_committed):]
        elif committed:
            # 非前缀变化（延迟 token 修订/换片）：重齐并仅发新增尾缀，避免重复上屏
            n = 0
            m = min(len(committed), len(self._seen_committed))
            while n < m and committed[n] == self._seen_committed[n]:
                n += 1
            log.warning("实时会话 %s committed 前缀失配 @%d（seen=%d cur=%d）",
                        self.id, n, len(self._seen_committed), len(committed))
            delta = committed[n:]
        if delta:
            self._pending_text += delta
        self._seen_committed = committed
        delay_sec = ((self.st.delay_tokens * 0.08)
                     if self.st is not None else 0.48)
        t_end = max(self._seg_audio_end, self.fed - delay_sec)
        self._flush_pending_locked(t_end, force=False)
        self._refresh_tail_locked(txt)

    def _flush_pending_locked(self, t_end, force=False):
        """把 _pending_text 中「已成一整句」的部分落成字幕。

        切分口径与 _emit_committed_locked 一致（句末标点切），另外：
        - 无标点时，累计字符数达 line_max_chars 或累计时长达 line_max_sec
          即在词边界硬切一段，避免长句一直不落定；
        - force=True（finish）时把剩余全部落定。"""
        text = self._pending_text
        if not text:
            return
        parts = []
        rest = text
        while True:
            cut = -1
            for i, ch in enumerate(rest):
                if ch in "。！？；.!?\n":
                    cut = i + 1
                    break
            if cut < 0:
                break
            parts.append(rest[:cut])
            rest = rest[cut:]
        max_chars = int(self.cfg.get("line_max_chars") or 90)
        max_sec = float(self.cfg.get("line_max_sec") or 8.0)
        span = max(0.0, t_end - self._seg_audio_end)
        if not parts and (force or len(rest) >= max_chars or span >= max_sec):
            # 词边界硬切：尽量不把英文单词劈开
            limit = len(rest) if force else min(len(rest), max_chars)
            space = rest.rfind(" ", 0, limit)
            cut = space + 1 if space > 0 else limit
            parts.append(rest[:cut])
            rest = rest[cut:]
        if parts:
            self._emit_committed_locked("".join(parts), t_end)
        self._pending_text = rest
        if force and rest.strip():
            self._emit_committed_locked(rest, t_end)
            self._pending_text = ""

    def _refresh_tail_locked(self, txt):
        """tail = 未落定的累积文本 + 引擎 tentative（每次整体替换）。"""
        tentative = str(getattr(txt, "tentative", "") or "").strip()
        display = (self._pending_text.strip() + (" " if (
            self._pending_text.strip() and tentative
            and not self._pending_text.rstrip().endswith(" ")) else "")
            + tentative).strip()
        display = " ".join(display.split())
        if display == self._tail_text:
            return
        self._tail_text = display
        if display:
            s0 = round(self._seg_audio_end, 3)
            s1 = round(max(self._seg_audio_end + 0.2, self.recv), 3)
            self.tail = [{"start": s0, "end": s1, "text": display}]
        else:
            self.tail = []
        self.revision += 1


    def _emit_committed_locked(self, delta, t_end):
        """committed 增量断句成段：句末标点切；否则累计 90 字硬切。

        段时间按各片字符占比均分本次 [seg_audio_end, t_end] 区间（无时间戳
        模型的近似口径，仅影响上屏时间轴，不影响文本顺序）。"""
        parts = []
        buf = ""
        for ch in delta:
            buf += ch
            if ch in "。！？；.!?\n" or len(buf) >= 90:
                parts.append(buf)
                buf = ""
        if buf:
            parts.append(buf)
        if not parts:
            return
        t0 = self._seg_audio_end
        span = max(0.0, t_end - t0)
        total = sum(len(p) for p in parts) or 1
        new = []
        acc = 0
        for p in parts:
            n = len(p)
            text = p.strip()
            if text:
                s = t0 + span * (acc / total) if len(parts) > 1 else t0
                e = (t0 + span * ((acc + n) / total)
                     if len(parts) > 1 else t_end)
                e = max(e, s + 0.05)
                if not asr_job._looks_hallucinated(text):
                    new.append({"start": round(s, 3), "end": round(e, 3),
                                "text": text})
            acc += n
        if new:
            self._commit_locked(new, "native")
        ends = [float(x["end"]) for x in new]
        self._seg_audio_end = max([self._seg_audio_end, t_end] + ends)

    def _dump_debug_locked(self):
        """疑似不产出时把尾部采集音频落盘为 wav（仅一次），供离线复现。"""
        if self._dbg_dumped or len(self._dbg_pcm) < SR * 10:
            return
        self._dbg_dumped = True
        try:
            import wave
            os.makedirs(config.CACHE_DIR, exist_ok=True)
            path = os.path.join(config.CACHE_DIR,
                                f"asr-live-debug-{self.id}.wav")
            data = (np.clip(self._dbg_pcm, -1.0, 1.0) * 32767).astype("<i2")
            with wave.open(path, "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(SR)
                w.writeframes(data.tobytes())
            log.warning("原生流 %s 诊断音频已落盘：%s（%.1fs）",
                        self.id, path, len(self._dbg_pcm) / SR)
        except Exception:
            log.exception("原生流 %s 诊断音频落盘失败", self.id)

    def _trim_fed_locked(self):
        """原生流：音频喂入后不再回看，裁掉已喂部分。"""
        keep_from = min(self.fed, self.recv)
        if keep_from <= self.buf_start:
            return
        self.buf_start = keep_from
        drop = int(round((self.buf_start
                          - (self.recv - len(self.buf) / SR)) * SR))
        if drop > 0:
            self.buf = self.buf[drop:]

    def _plan_locked(self, final):
        """固定块硬切：满一块解一块；finish 时把不足一块的尾巴解掉。

        块边界从 0 起按块长严格相邻（[0,10)、[10,20)…），不随定稿/抖动移动。
        非 final 时不足一块就等；final 时只要 frontier 之后还有音频就切掉。"""
        win = self.cfg["window_max_sec"]
        if final:
            if self.recv - self.frontier <= 0.05:
                return None
            return (self.frontier, self.recv)
        if self.recv - self.frontier < win - 1e-6:
            return None
        return (self.frontier, self.frontier + win)

    # ---- HTTP 侧入口（调用方持 self.lock） ----

    def append(self, pcm, seq):
        n = len(pcm)
        with self.cond:
            if self.status != "streaming":
                raise StreamError("not_streaming",
                                  f"会话状态为 {self.status}", 409)
            if seq is not None:
                if seq <= self.last_seq:
                    return self._append_info_locked()  # 重发幂等丢弃
                if seq != self.last_seq + 1:
                    raise StreamError("seq_gap",
                                      f"期望 seq={self.last_seq + 1}，收到 {seq}", 409)
                self.last_seq = seq
            new_recv = self.recv + n / SR
            if new_recv - self.committed_end > self.cfg["max_backlog_sec"]:
                raise StreamError("backlog_full", "积压过久，请结束会话后重开", 429)
            self.buf = np.concatenate((self.buf, pcm))
            self.recv = new_recv
            # 诊断尾部（第654次）：疑似不产出时落盘现场音频供离线复现
            self._dbg_pcm = np.concatenate((self._dbg_pcm, pcm))
            keep = SR * 25
            if len(self._dbg_pcm) > keep:
                self._dbg_pcm = self._dbg_pcm[-keep:]
            self.last_audio = time.time()
            self.last_rms = float(np.abs(pcm).mean()) if n else 0.0
            self.cond.notify_all()
            return self._append_info_locked()

    def _append_info_locked(self):
        return {"buffered_sec": round(self.recv - self.buf_start, 3),
                "backlog_sec": round(self.recv - self.committed_end, 3)}

    def snapshot(self, after=0):
        with self.lock:
            after = max(0, min(int(after), len(self.committed)))
            return {
                "id": self.id,
                "status": self.status,
                "error": self.error,
                "language": self.language,
                "detected_language": self.detected_language,
                "segments": [dict(s) for s in self.committed[after:]],
                "segments_total": len(self.committed),
                "tail": [dict(s) for s in self.tail],  # 硬切为空；原生流为 tentative
                "mode": self.mode,
                "delay_tokens": (self.cfg.get("delay_tokens")
                                  if self.mode == "native" else None),
                "coverage": ([[0.0, round(self.committed_end, 3)]]
                             if self.committed_end > 0 else []),
                "buffered_sec": round(self.recv - self.buf_start, 3),
                "backlog_sec": round(self.recv - self.committed_end, 3),
                "step_sec": round(self.cfg["window_max_sec"], 3),
                "steps": self.steps,
                "last_decode_sec": round(self.last_decode, 3),
                "stall_warn": bool(self.stall_warn),
                "stall_sec": (round(max(0.0, self.fed - self.last_commit_fed), 1)
                              if self.mode == "native" else 0),
                "revision": self.revision,
            }

    # ---- worker 内部 ----

    def _process(self, win, final):
        win_start, win_end = win
        with self.lock:
            lo = int(max(0.0, win_start - self.buf_start) * SR)
            hi = min(int(max(0.0, win_end - self.buf_start) * SR), len(self.buf))
            audio = self.buf[lo:hi]
        if audio.size == 0:
            with self.cond:
                self.frontier = win_end
                self._trim_buffer_locked()
                self.revision += 1
                self.cond.notify_all()
            return

        handle, _ = self.engine.ensure_loaded()
        token = asr_job.hold_sync_slot(self.engine)
        t0 = time.perf_counter()
        try:
            segs = handle.transcribe_window(
                self.buf, SR, win_start, win_end, language=self.language,
                base=self.buf_start)
        finally:
            asr_job.release_sync_slot(token)
            dt = time.perf_counter() - t0

        fixed = []
        for s in segs:
            s = dict(s)
            s0 = max(win_start, min(float(s.get("start") or 0.0), win_end))
            s1 = max(s0 + 0.05, min(float(s.get("end") or 0.0), win_end))
            text = str(s.get("text") or "").strip()
            if not text or asr_job._looks_hallucinated(text):
                continue
            s["start"], s["end"], s["text"] = round(s0, 3), round(s1, 3), text
            fixed.append(s)

        with self.cond:
            self._commit_locked(fixed, "block")
            self.frontier = win_end
            self.steps += 1
            self.last_decode = dt
            lang = getattr(handle, "last_language", "") or ""
            if lang and not self.detected_language:
                self.detected_language = lang
            self._trim_buffer_locked()
            self.revision += 1
            self.cond.notify_all()
        log.debug("实时会话 %s 块 %s-%s（%.1fs，%.2fs）%d 段",
                  self.id, round(win_start, 2), round(win_end, 2),
                  win_end - win_start, dt, len(fixed))

    def _commit_locked(self, items, why=""):
        added = 0
        for s in items:
            if float(s["start"]) < self.committed_end - 0.05:
                continue
            self.committed.append(s)
            self.committed_end = max(self.committed_end, float(s["end"]))
            added += 1
        if added:
            self.last_commit_fed = getattr(self, "fed", None) or self.recv
            self.stall_warn = False
            preview = "".join(str(s.get("text") or "") for s in items)[:300]
            log.info("实时会话 %s 定稿 %s +%d 段 end=%.2f 文本=%s",
                     self.id, why, added, self.committed_end, preview)
        return added

    def _trim_buffer_locked(self):
        """硬切：提交后的音频不再回看，直接裁掉已提交部分。

        块边界严格相邻，committed_end 即下一块起点，无需保留余量或回看窗。"""
        keep_from = min(self.committed_end, self.recv)
        if keep_from <= self.buf_start:
            return
        self.buf_start = keep_from
        drop = int(round((self.buf_start
                          - (self.recv - len(self.buf) / SR)) * SR))
        if drop > 0:
            self.buf = self.buf[drop:]

    def request_finish(self):
        with self.cond:
            if self.status == "streaming":
                self.status = "finishing"
            self.cond.notify_all()
            return self.status

    def close(self):
        with self.cond:
            self._closed = True
            if self.status not in ("completed", "failed"):
                self.status = "closed"
            self.cond.notify_all()


# ---------------------------------------------------------------------------
# 会话管理
# ---------------------------------------------------------------------------

_sessions = {}
_mgr_lock = threading.Lock()
_janitor_started = False


def _janitor():
    while True:
        time.sleep(15)
        now = time.time()
        with _mgr_lock:
            for sid, s in list(_sessions.items()):
                idle_poll = now - s.last_poll
                idle_audio = now - s.last_audio
                if s.status == "completed":
                    if idle_poll > 60:
                        _sessions.pop(sid, None)
                        s.close()
                elif s.status in ("failed", "closed"):
                    _sessions.pop(sid, None)
                elif (idle_poll > s.cfg["idle_poll_sec"]
                      or idle_audio > s.cfg["idle_audio_sec"]):
                    log.info("实时会话 %s 空闲回收（poll=%.0fs audio=%.0fs）",
                             sid, idle_poll, idle_audio)
                    _sessions.pop(sid, None)
                    s.close()


def _ensure_janitor():
    global _janitor_started
    if not _janitor_started:
        _janitor_started = True
        threading.Thread(target=_janitor, name="asr-stream-janitor",
                         daemon=True).start()


def _get(sid):
    with _mgr_lock:
        s = _sessions.get(sid)
    if s is None:
        raise StreamError("not_found", "会话不存在（backend 可能已重启）", 404)
    return s


def create(asr_engine, asr_cfg, url="", language=None, title=""):
    cfg = _cfg(asr_cfg)
    now = time.time()
    with _mgr_lock:
        _ensure_janitor()
        live = [s for s in _sessions.values()
                if s.status in ("streaming", "finishing")]
        if len(live) >= cfg["max_sessions"]:
            raise StreamError("too_many_sessions",
                              f"并发实时会话已达上限 {cfg['max_sessions']}", 429)
        card = asr_engine.card or {}
        native = (asr_tc.card_stream_capable(card)
                  and cfg.get("native_stream", True))
        if native and any(s.mode == "native" for s in live):
            # 引擎同时仅一个原生流（句柄锁串行）。陈旧会话（前端退出未关）
            # 自动结束并接管，不让它一直堵着用户；真在跑的会话仍拒，不抢活。
            stale = [s for s in live if s.mode == "native"
                     and now - s.last_audio > cfg["takeover_idle_sec"]]
            if stale:
                old = stale[0]
                log.warning("实时会话 %s 被新会话接管（音频闲置 %.0fs）",
                            old.id, now - old.last_audio)
                _sessions.pop(old.id, None)
                old.close()
                live = [s for s in live if s is not old]
            else:
                raise StreamError(
                    "stream_busy",
                    "该模型仅支持单路实时原生流，请结束后重开", 409)
        sid = "st-" + uuid.uuid4().hex[:12]
        s = _Session(sid, cfg, asr_engine, url, language, title)
        _sessions[sid] = s
        s.start()
    log.info("实时会话 %s 打开：url=%s lang=%s 模型=%s 模式=%s%s",
             sid, url or "-", language or "auto", s.model, s.mode,
             f" delay={cfg['delay_tokens']}" if s.mode == "native" else "")
    return {"id": sid, "model": s.model, "mode": s.mode,
            "window_max_sec": cfg["window_max_sec"],
            "first_sec": cfg["first_sec"],
            "step_min_sec": cfg["step_min_sec"],
            "delay_tokens": cfg["delay_tokens"]}


def append(sid, data, seq=None):
    if not data:
        raise StreamError("empty_audio", "空音频", 400)
    if len(data) % 2:
        raise StreamError("bad_audio", "PCM16 字节数必须为偶数", 400)
    s = _get(sid)
    pcm = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0
    return s.append(pcm, seq)


def poll(sid, after=0):
    s = _get(sid)
    with s.lock:
        s.last_poll = time.time()
    return s.snapshot(after)


def finish(sid, wait_sec=None):
    s = _get(sid)
    s.request_finish()
    timeout = float(s.cfg["finish_wait_sec"] if wait_sec is None else wait_sec)
    deadline = time.time() + max(0.0, timeout)
    with s.cond:
        while s.status in ("streaming", "finishing"):
            left = deadline - time.time()
            if left <= 0:
                break
            s.cond.wait(min(0.5, left))
    return s.snapshot(0)


def close(sid):
    s = _get(sid)
    with _mgr_lock:
        _sessions.pop(sid, None)
    s.close()
    log.info("实时会话 %s 关闭", sid)
    return {"id": sid}


def active():
    """诊断用：当前会话快照（不含音频）。"""
    with _mgr_lock:
        items = list(_sessions.values())
    out = []
    for s in items:
        with s.lock:
            out.append({"id": s.id, "status": s.status, "mode": s.mode,
                        "buffered_sec": round(s.recv - s.buf_start, 3),
                        "backlog_sec": round(s.recv - s.committed_end, 3),
                        "steps": s.steps,
                        "step_sec": round(s.cfg["window_max_sec"], 3)})
    return out
