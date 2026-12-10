# -*- coding: utf-8 -*-
"""ASR 流式效果/速度对照台（仅测试，不接后端 API/前端）。

单引擎（sherpa 路线已取消，相关代码已移除）：
  whisper  现有 transcribe.cpp + whisper-large-v3-turbo，模拟“30s 总长、2s 滑一步、
           首次 4s、结果可更新”的滚动窗口；silero VAD 门控/端点/裁缓冲。
           定稿方式可选：VAD 端点、LA-2 稳定前缀（两轮一致）、两者并用。

共用一个 16k mono 解码、文本归一、CER/WER、JSONL/JSON 输出。

用法示例（在仓库根目录）：
  python backend/scripts/bench_asr_stream.py whisper --audio backend/media/x.mp4 \
      --start 0 --duration 60 --window 30 --step 2 --first 4 --vad gate --language auto
  python backend/scripts/bench_asr_stream.py whisper --audio x.mp4 \
      --step-mode adaptive --min-step 1 --max-step 0        # max=0 不封顶
  python backend/scripts/bench_asr_stream.py whisper --audio x.mp4 \
      --commit-mode la2 --la2-agree 2                       # LA-2 稳定前缀
  python backend/scripts/bench_asr_stream.py compare --ref a.json --hyp b.json

产物默认落 backend/logs/asr-bench/（backend/logs 已 gitignore），不写词典/缓存。
"""

import argparse
import json
import os
import re
import statistics
import sys
import time
import unicodedata
import wave
from pathlib import Path

import numpy as np

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))

import config  # noqa: E402
from core import asr_tc  # noqa: E402

SR = 16000
DEFAULT_OUT_DIR = BASE / "logs" / "asr-bench"
def _utf8_stdio():
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def fmt_ts(sec):
    sec = max(0.0, float(sec))
    m, s = divmod(sec, 60.0)
    return f"{int(m):02d}:{s:06.3f}"


def read_audio(path, start=0.0, duration=None):
    pcm = asr_tc.decode_audio_16k(str(path))
    a = int(max(0.0, float(start)) * SR)
    b = len(pcm) if duration is None else min(len(pcm), a + int(float(duration) * SR))
    return np.asarray(pcm[a:b], dtype=np.float32)


def write_wav(path, pcm):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    data = np.clip(np.asarray(pcm, dtype=np.float32), -1.0, 1.0)
    data = (data * 32767.0).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(data.tobytes())
    return path


_SRT_TIME = re.compile(r"(\d+):(\d+):(\d+)[,.](\d+)")


def _srt_sec(text):
    m = _SRT_TIME.search(text or "")
    if not m:
        return None
    h, mi, s, ms = (int(x) for x in m.groups())
    return h * 3600 + mi * 60 + s + ms / 1000.0


def parse_srt(path, offset=0.0, duration=None):
    """SRT → 纯文本；offset 用于音频从中间截取时把字幕时间平移回 0。"""
    raw = Path(path).read_text(encoding="utf-8-sig", errors="replace")
    blocks = re.split(r"\r?\n\s*\r?\n", raw.strip())
    out = []
    for block in blocks:
        lines = [ln.strip() for ln in block.splitlines() if ln.strip()]
        if not lines:
            continue
        ti = next((i for i, ln in enumerate(lines) if "-->" in ln), None)
        if ti is None:
            continue
        m = re.search(
            r"(\d+:\d+:\d+[,.]\d+)\s*-->\s*(\d+:\d+:\d+[,.]\d+)", lines[ti])
        if not m:
            continue
        a = (_srt_sec(m.group(1)) or 0.0) - float(offset)
        b = (_srt_sec(m.group(2)) or 0.0) - float(offset)
        if duration is not None and (b <= 0 or a >= float(duration)):
            continue
        text = " ".join(lines[ti + 1:])
        text = re.sub(r"<[^>]+>", "", text)
        text = re.sub(r"\{\\[^}]+\}", "", text)
        text = re.sub(r"\s+", " ", text).strip()
        if text:
            out.append(text)
    return " ".join(out)


def ref_text_from_args(args, duration, fallback):
    """参考文本优先级：--reference-srt > --reference > 引擎离线稿。"""
    srt = getattr(args, "reference_srt", None)
    if srt:
        return parse_srt(srt, offset=float(getattr(args, "start", 0.0) or 0.0),
                         duration=duration), "srt"
    ref = getattr(args, "reference", None)
    if ref:
        return Path(ref).read_text(encoding="utf-8"), "file"
    return fallback, "whisper_offline"


def _is_punct(ch):
    return unicodedata.category(ch).startswith(("P", "S"))


def norm_cer(s):
    s = unicodedata.normalize("NFKC", str(s or "")).lower()
    return "".join(ch for ch in s if not ch.isspace() and not _is_punct(ch))


def norm_wer(s):
    s = unicodedata.normalize("NFKC", str(s or "")).lower()
    out = []
    for ch in s:
        out.append(" " if (ch.isspace() or _is_punct(ch)) else ch)
    return [w for w in "".join(out).split() if w]


def edit_distance(a, b):
    """Levenshtein，O(min(len)) 内存。a/b 为字符串或列表。"""
    if len(a) < len(b):
        a, b = b, a
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(cur[-1] + 1, prev[j] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def cer(ref, hyp):
    r, h = norm_cer(ref), norm_cer(hyp)
    return edit_distance(r, h) / max(1, len(r))


def wer(ref, hyp):
    r, h = norm_wer(ref), norm_wer(hyp)
    return edit_distance(r, h) / max(1, len(r))


def sim_ratio(ref, hyp):
    import difflib
    # autojunk=False：长文本里重复字符很多，默认启发式会把常见字当 junk，
    # 导致相似度失真（实测 0.0067）。
    return difflib.SequenceMatcher(
        None, norm_cer(ref), norm_cer(hyp), autojunk=False).ratio()


def stats(vals):
    vals = [float(v) for v in vals if v is not None]
    if not vals:
        return {"n": 0}
    s = sorted(vals)
    def p(q):
        return s[min(len(s) - 1, max(0, int(round(q * (len(s) - 1)))))]
    return {
        "n": len(s),
        "mean": statistics.fmean(s),
        "median": statistics.median(s),
        "p95": p(0.95),
        "max": s[-1],
        "sum": sum(s),
    }


def out_paths(engine, audio, out_dir, tag=None):
    out_dir = Path(out_dir or DEFAULT_OUT_DIR)
    out_dir.mkdir(parents=True, exist_ok=True)
    stem = re.sub(r"[^0-9A-Za-z_.-]+", "_", Path(audio).stem)[:48]
    name = f"{engine}-{stem}"
    if tag:
        name += "-" + re.sub(r"[^0-9A-Za-z_.-]+", "_", str(tag))[:24]
    name += "-" + time.strftime("%Y%m%d-%H%M%S")
    return out_dir / (name + ".json"), out_dir / (name + ".jsonl")


def dump_json(path, obj):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")


def merge_segments(segs):
    merged = []
    for s in segs:
        if merged and asr_tc.try_merge_seg(merged[-1], s):
            continue
        merged.append(dict(s))
    return merged


def text_of(segs):
    return " ".join(str(s.get("text") or "").strip() for s in segs
                    if str(s.get("text") or "").strip())


def _norm_positions(text):
    """归一字符在原文里的下标（跳过空白/标点）。"""
    return [i for i, ch in enumerate(text)
            if not ch.isspace() and not _is_punct(ch)]


def trim_leading_norm(text, k):
    """删掉原文开头 k 个归一字符，并清掉紧跟的分隔标点。"""
    pos = _norm_positions(text)
    if k <= 0 or k > len(pos):
        return text
    return text[pos[k - 1] + 1:].lstrip(" ,.;:!?，。；：！？、-—")


def stitch_segments(segs):
    """按时间拼最终稿，并把“重叠段”里重复的前缀裁掉。

    定稿边界可能落在句中，下一次解码从 committed_end - keep_left 起，
    首个段会从半句开始、把已定稿的尾巴再识别一遍；只按时间排序会重复
    上屏（实测 "always trying to do" 重了一次）。这里把最近几段的文本
    拼起来，找“已输出文本的后缀 == 新段前缀”的最长重叠，直接裁新段。
    """
    out = []
    for s in sorted(segs, key=lambda x: (float(x.get("start") or 0),
                                         float(x.get("end") or 0))):
        text = str(s.get("text") or "").strip()
        if not text:
            continue
        s = dict(s)
        s["text"] = text
        if out:
            prev_end = max(float(p["end"]) for p in out[-4:])
            if float(s["start"]) < prev_end - 0.05:
                acc = norm_cer(" ".join(str(p["text"]) for p in out[-4:]))
                cur = norm_cer(text)
                best = 0
                for k in range(min(len(acc), len(cur)), 2, -1):
                    if acc.endswith(cur[:k]):
                        best = k
                        break
                if best >= 3:
                    s["text"] = trim_leading_norm(text, best).strip()
                    if not s["text"]:
                        continue
        out.append(s)
    return out


def live_vad_params(args):
    return {
        "threshold": float(args.vad_threshold),
        "min_speech_ms": int(args.vad_min_speech_ms),
        "min_silence_ms": int(args.vad_silence_ms),
        "speech_pad_ms": int(args.vad_pad_ms),
    }


# ---------------------------------------------------------------------------
# Whisper：滚动窗口模拟
# ---------------------------------------------------------------------------

def _whisper_baseline(handle, card, audio, language):
    """离线对照：沿用后端正常路（卡 VAD + 切窗），但只跑传入的音频切片。"""
    if card["vad"] == "on":
        cov = asr_tc.vad_coverage(audio, card.get("vad_params"))
    else:
        cov = [[0.0, round(len(audio) / SR, 3)]]
    segs = []
    if cov:
        for a, b in asr_tc.split_windows(cov, audio, max_sec=card["max_window_sec"]):
            for s in handle.transcribe_window(audio, SR, a, b, language=language):
                s = dict(s)
                s0 = max(float(a), min(float(s.get("start") or 0.0), float(b)))
                s1 = max(s0 + 0.05, min(float(s.get("end") or 0.0), float(b)))
                if s1 <= s0 + 0.01 or not str(s.get("text") or "").strip():
                    continue
                s["start"], s["end"] = round(s0, 3), round(s1, 3)
                segs.append(s)
    return merge_segments(segs)


def cmd_whisper(args):
    cfg = config.load()
    asr_cfg = cfg.get("asr") or {}
    card = asr_tc.find_card(asr_cfg, args.card) or asr_tc.current_card(asr_cfg)
    if not card:
        raise SystemExit("找不到 ASR 卡，请检查 config.json asr.cards")
    print(f"[whisper] card={card['name']} family={card['family']} "
          f"gpu={asr_tc.has_gpu_backend()}", flush=True)
    handle = asr_tc.load_handle(card)
    audio = read_audio(args.audio, args.start, args.duration)
    total = len(audio) / SR
    if total <= 0.1:
        raise SystemExit("音频为空或过短")
    lang = None if str(args.language).lower() in ("auto", "", "none") else args.language
    live_params = live_vad_params(args)

    print(f"[whisper] audio={Path(args.audio).name} {fmt_ts(total)} "
          f"window={args.window}s step={args.step}s first={args.first}s "
          f"vad={args.vad} language={lang or 'auto'}", flush=True)

    t0 = time.perf_counter()
    base_segs = _whisper_baseline(handle, card, audio, lang)
    base_sec = time.perf_counter() - t0
    base_text = text_of(base_segs)
    print(f"[whisper] baseline {fmt_ts(base_sec)} 段={len(base_segs)} "
          f"字={len(norm_cer(base_text))}", flush=True)

    json_path, jsonl_path = out_paths("whisper", args.audio, args.out_dir, args.tag)
    rows = []
    committed = []
    committed_end = 0.0
    buf_start = 0.0
    last_segs = []
    raw_last_text = ""
    decode_times = []
    rtf_vals = []
    first_any = None
    first_text = None
    first_window = None
    skipped = 0
    steps = 0
    step_now = float(args.step)
    step_vals = []
    prev_t = 0.0
    commits = []
    first_commit = None
    la2_hist = []  # 最近 N-1 轮的未定稿尾段（LA-2 对齐用）
    la2_keep = max(0, int(args.la2_agree) - 1)

    def record(row):
        rows.append(row)
        with jsonl_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    def commit_list(items, why):
        """按顺序定稿给定段；只吃 committed_end 之后的段。"""
        nonlocal committed_end, buf_start, first_commit
        added = 0
        for s in items:
            if float(s["start"]) < committed_end - 0.05:
                continue
            committed.append(s)
            committed_end = max(committed_end, float(s["end"]))
            added += 1
        if added:
            buf_start = max(buf_start, committed_end - float(args.keep_left))
            commits.append({"t": round(t, 3), "why": why, "added": added,
                            "committed_end": round(committed_end, 3)})
            if first_commit is None:
                first_commit = t + (last_dt or 0.0)
            print(f"[whisper] {why} commit {fmt_ts(t)} +{added} 段 "
                  f"end={fmt_ts(committed_end)} buf={fmt_ts(buf_start)}", flush=True)
        return added

    def commit_upto(before, why):
        """把 end <= before 的段定稿；跨界段留给下一轮，防切半句。"""
        return commit_list(
            [s for s in last_segs if float(s["end"]) <= before], why)

    def tail_now():
        """当前解码结果里尚未定稿的尾段（committed_end 之后）。"""
        return [s for s in last_segs if float(s["start"]) >= committed_end - 0.05]

    def same_seg(a, b):
        """LA-2 对齐：起点接近且归一文本一致，视为同一段。"""
        if abs(float(a["start"]) - float(b["start"])) > 0.35:
            return False
        return norm_cer(a.get("text")) == norm_cer(b.get("text"))

    def trim_crossing(items):
        """裁掉跨定稿边界的段里“已定稿”的前半句。

        定稿边界常在句中；下一窗从 committed_end - keep_left 起，首段会把
        已定稿的尾巴再识别一遍。这里用“已定稿文本后缀 == 段前缀”对齐并裁掉，
        同时把起点推到 committed_end，让它重新成为可定稿的尾段（否则跨界的
        内容每轮都被丢掉，实测丢过 "A walk in the woods"）。"""
        out = []
        for s in items:
            s = dict(s)
            if float(s["end"]) <= committed_end + 0.05:
                continue
            if (committed and float(s["start"]) < committed_end - 0.05):
                acc = norm_cer(" ".join(str(p["text"]) for p in committed[-4:]))
                cur = norm_cer(s["text"])
                best = 0
                for k in range(min(len(acc), len(cur)), 2, -1):
                    if acc.endswith(cur[:k]):
                        best = k
                        break
                if best >= 3:
                    s["text"] = trim_leading_norm(s["text"], best)
                s["start"] = round(committed_end, 3)
                if not str(s["text"]).strip():
                    continue
            out.append(s)
        return out

    t = min(float(args.first), total)
    last_win_start = 0.0
    while True:
        t = min(t, total)
        step_start = max(0.0, t - float(args.step))
        # 真正的 30s 上限：定稿裁缓冲后 buf_start 可能更晚，但任何一次解码
        # 都不得超过 window 秒（此前只在 commit 时移动 buf_start，连续讲话
        # 会把窗口涨到 34s+，算力/质量口径都不对）。
        win_start = max(float(buf_start), t - float(args.window))
        step_used = t - prev_t
        speech_new = True
        last_dt = None
        if args.vad == "gate" and t > 0:
            cov_new = asr_tc.vad_coverage(
                audio[int(step_start * SR):int(t * SR)], live_params)
            speech_new = bool(cov_new)

        if speech_new:
            t1 = time.perf_counter()
            try:
                segs = handle.transcribe_window(
                    audio, SR, win_start, t, language=lang)
            except Exception as e:
                print(f"[whisper] decode failed at {fmt_ts(t)}: {e}", flush=True)
                raise
            dt = time.perf_counter() - t1
            last_dt = dt
            # 引擎在混杂语种/音乐段可能吐出越过窗口的时间戳（实测 30s 音频
            # 出现 52.7s 段）；测试台按窗口硬夹，防污染 CER/字幕。
            dec_start = float(win_start)
            fixed = []
            for s in segs:
                s = dict(s)
                s0 = max(dec_start, min(float(s.get("start") or 0.0), t))
                s1 = max(s0 + 0.05, min(float(s.get("end") or 0.0), t))
                if s1 <= s0 + 0.01 or not str(s.get("text") or "").strip():
                    continue
                s["start"], s["end"] = round(s0, 3), round(s1, 3)
                fixed.append(s)
            segs = fixed
            raw_last_text = text_of(segs)
            segs = trim_crossing(segs)
            audio_sec = max(1e-6, t - win_start)
            last_win_start = float(win_start)
            rtf = dt / audio_sec
            steps += 1
            decode_times.append(dt)
            rtf_vals.append(rtf)
            last_segs = merge_segments(segs)
            cur_text = text_of(last_segs)
            if first_any is None:
                first_any = t + dt
            if first_text is None and cur_text.strip():
                first_text = t + dt
            if first_window is None and cur_text.strip():
                first_window = {"start": float(win_start), "end": float(t),
                                "text": cur_text}

            # LA-2 稳定前缀：连续 N 轮解码在同一时间轴给出同一段文本，才定稿。
            # transcribe.cpp 只给段级时间戳，所以对齐粒度是“段”而不是 token；
            # 只吃已完整落在窗口内的段，窗口尾部的截断段留到下一轮。
            if la2_keep and args.commit_mode in ("la2", "both"):
                cur_tail = tail_now()
                limit_end = t - float(args.commit_margin)
                agree = []
                if la2_hist and t >= float(args.la2_after):
                    for i, s in enumerate(cur_tail):
                        if float(s["end"]) > limit_end:
                            break
                        if all(len(h) > i and same_seg(h[i], s)
                               for h in la2_hist):
                            agree.append(s)
                        else:
                            break
                if agree:
                    commit_list(agree, "la2")

            # VAD 端点：尾部静音够了就把“已说完的段”定稿并裁掉旧缓冲。
            # 只提交 end 已落在静音边界前 margin 之外的段；跨界的留给下一轮，
            # 避免把半句切掉（实测 1.5s keep_left 会丢 "Lunch time"）。
            if args.vad == "gate" and args.commit_mode in ("vad", "both"):
                cov = asr_tc.vad_coverage(
                    audio[int(win_start * SR):int(t * SR)], live_params)
                if cov:
                    last_speech = win_start + cov[-1][1]
                    if t - last_speech >= float(args.vad_silence_ms) / 1000.0:
                        commit_upto(last_speech - float(args.commit_margin), "vad")
                else:
                    # 整段缓冲无人声：如果已有定稿，直接裁到尾部，防缓冲顶死
                    if committed_end > 0 and t - committed_end >= float(args.vad_silence_ms) / 1000.0:
                        buf_start = max(buf_start, committed_end - float(args.keep_left))
            # 30s 满载仍没遇到静音（连续讲话/无标点 TTS）：强制定稿前缀，
            # 只留最后 keep_left 秒作 tentative；否则开头会被窗口滑掉。
            if t - win_start >= float(args.window) - 0.05:
                commit_upto(t - float(args.keep_left), "force")
            if la2_keep:
                la2_hist.append(tail_now())
                la2_hist = la2_hist[-la2_keep:]
            print(f"[whisper] {fmt_ts(t)} dec={dt:.3f}s rtf={rtf:.3f} "
                  f"buf={fmt_ts(t - win_start)} segs={len(last_segs)} "
                  f"| {cur_text[-80:]}", flush=True)
            record({
                "engine": "whisper", "t": round(t, 3), "buf_start": round(win_start, 3),
                "audio_sec": round(audio_sec, 3), "decode_sec": round(dt, 4),
                "rtf": round(rtf, 4), "segs": len(last_segs),
                "committed_end": round(committed_end, 3),
                "step": round(step_used, 3),
                "text": cur_text, "skipped": False,
            })
        else:
            skipped += 1
            record({
                "engine": "whisper", "t": round(t, 3), "buf_start": round(win_start, 3),
                "audio_sec": 0, "decode_sec": 0, "rtf": 0, "segs": 0,
                "committed_end": round(committed_end, 3),
                "step": round(step_used, 3), "text": "", "skipped": True,
            })
            print(f"[whisper] {fmt_ts(t)} 静音，跳过解码", flush=True)

        # 自适应步长：只按“上次解码耗时”调下一次间隔，窗口仍是 30s。
        # 解码快 → 步长收敛到 min_step（更频繁更新）；解码慢 → 放大步长。
        # max_step=0 表示不封顶：慢机器上宁可更新稀疏，也不让队列积压
        # （30s 窗口解码 14s 时，封顶 4s 只会越追越远）。
        if args.step_mode == "adaptive" and last_dt is not None:
            cap = float(args.max_step) if float(args.max_step) > 0 else float("inf")
            target = max(float(args.min_step),
                         min(cap, last_dt * float(args.step_safety)))
            step_now = max(float(args.min_step),
                           min(cap, 0.5 * step_now + 0.5 * target))
        step_vals.append(step_used)
        prev_t = t
        if t >= total - 1e-9:
            break
        t = min(total, t + step_now)

    tail = [s for s in last_segs if float(s["end"]) > committed_end + 0.05]
    final_segs = stitch_segments(committed + tail)
    final_text = text_of(final_segs)
    ref_text, ref_kind = ref_text_from_args(args, total, base_text)
    compute_factor = sum(decode_times) / max(1e-6, total)

    def _offline_text(a, b):
        return text_of(_whisper_baseline(
            handle, card, audio[int(a * SR):int(b * SR)], lang))

    # 同窗对照：首次窗口 / 最后窗口 与“同一段音频的离线转写”比，隔离
    # 定稿/裁缓冲带来的边界损失，专门看“30s 窗口本身”的效果。
    window_quality = {}
    if first_window:
        off = _offline_text(first_window["start"], first_window["end"])
        window_quality["first"] = {
            "start": round(first_window["start"], 3), "end": round(first_window["end"], 3),
            "stream_text": first_window["text"], "offline_text": off,
            "cer": round(cer(off, first_window["text"]), 4),
            "wer": round(wer(off, first_window["text"]), 4),
        }
    last_text = raw_last_text
    last_off = _offline_text(last_win_start, total)
    window_quality["last"] = {
        "start": round(last_win_start, 3), "end": round(total, 3),
        "stream_text": last_text, "offline_text": last_off,
        "cer": round(cer(last_off, last_text), 4),
        "wer": round(wer(last_off, last_text), 4),
    }
    # 已定稿部分单独验错：定稿后不再改，若 LA-2/VAD 锁错，这里会暴露
    # （与“同段音频离线稿”比，不看后续覆盖）。
    committed_text = text_of(committed)
    committed_quality = None
    if committed:
        off_prefix = _offline_text(0.0, committed_end)
        committed_quality = {
            "end": round(committed_end, 3),
            "chars": len(norm_cer(committed_text)),
            "offline_text": off_prefix,
            "cer": round(cer(off_prefix, committed_text), 4),
            "wer": round(wer(off_prefix, committed_text), 4),
        }
    by_why = {}
    for c in commits:
        k = c["why"]
        by_why[k] = by_why.get(k, 0) + 1

    summary = {
        "engine": "whisper",
        "audio": str(args.audio),
        "duration_sec": round(total, 3),
        "config": {
            "card": card["name"], "window": args.window, "step": args.step,
            "first": args.first, "vad": args.vad, "language": lang or "auto",
            "vad_params": live_params if args.vad == "gate" else None,
            "keep_left": args.keep_left, "commit_margin": args.commit_margin,
            "step_mode": args.step_mode, "min_step": args.min_step,
            "max_step": args.max_step, "step_safety": args.step_safety,
            "commit_mode": args.commit_mode, "la2_agree": args.la2_agree,
            "la2_after": args.la2_after,
        },
        "gpu": asr_tc.has_gpu_backend(),
        "steps": steps,
        "skipped": skipped,
        "commits": commits,
        "commit_count": len(commits),
        "commit_by_why": by_why,
        "first_commit_latency_sec": (round(first_commit, 3)
                                     if first_commit else None),
        "committed_quality": committed_quality,
        "baseline_sec": round(base_sec, 3),
        "baseline_text": base_text,
        "final_text": final_text,
        "final_segments": final_segs,
        "first_decode_latency_sec": round(first_any, 3) if first_any else None,
        "first_text_latency_sec": round(first_text, 3) if first_text else None,
        "decode_sec": stats(decode_times),
        "rtf": stats(rtf_vals),
        "compute_factor": round(compute_factor, 3),
        "step_stats": stats(step_vals),
        "step_final": round(step_now, 3),
        "window_quality": window_quality,
        "quality_vs_ref": {
            "ref": ref_kind,
            "cer": round(cer(ref_text, final_text), 4),
            "wer": round(wer(ref_text, final_text), 4),
            "similarity": round(sim_ratio(ref_text, final_text), 4),
        },
        "jsonl": str(jsonl_path),
    }
    dump_json(json_path, summary)
    handle.close()
    print("\n=== whisper summary ===", flush=True)
    print(json.dumps({k: summary[k] for k in (
        "duration_sec", "steps", "skipped", "first_text_latency_sec",
        "first_commit_latency_sec", "commit_by_why", "committed_quality",
        "compute_factor", "step_stats", "decode_sec", "rtf",
        "window_quality", "quality_vs_ref")},
        ensure_ascii=False, indent=2), flush=True)
    print(f"json: {json_path}", flush=True)
    return summary


# ---------------------------------------------------------------------------
# 混音 / 比较
# ---------------------------------------------------------------------------

def cmd_mix(args):
    parts = []
    gap = np.zeros(int(float(args.gap) * SR), dtype=np.float32)
    for i, p in enumerate(args.wavs):
        pcm = read_audio(p)
        if i:
            parts.append(gap)
        parts.append(pcm)
        print(f"[mix] +{Path(p).name} {fmt_ts(len(pcm) / SR)}", flush=True)
    out = write_wav(args.out, np.concatenate(parts) if parts else np.zeros(0, dtype=np.float32))
    print(f"[mix] -> {out} {fmt_ts(sum(len(x) for x in parts) / SR)}", flush=True)
    return {"out": str(out)}


def cmd_compare(args):
    def load(p):
        return json.loads(Path(p).read_text(encoding="utf-8"))
    ref = load(args.ref)
    hyp = load(args.hyp)
    r = ref.get(args.ref_field) or ref.get("baseline_text") or ref.get("final_text") or ""
    h = hyp.get(args.hyp_field) or hyp.get("final_text") or ""
    out = {
        "ref": str(args.ref), "ref_field": args.ref_field,
        "hyp": str(args.hyp), "hyp_field": args.hyp_field,
        "ref_chars": len(norm_cer(r)), "hyp_chars": len(norm_cer(h)),
        "cer": round(cer(r, h), 4), "wer": round(wer(r, h), 4),
        "similarity": round(sim_ratio(r, h), 4),
    }
    print(json.dumps(out, ensure_ascii=False, indent=2), flush=True)
    if args.out:
        dump_json(args.out, out)
    return out


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def add_common(p):
    p.add_argument("--audio", required=True, help="音频/视频文件")
    p.add_argument("--start", type=float, default=0.0, help="起始秒")
    p.add_argument("--duration", type=float, default=None, help="截取时长（秒）")
    p.add_argument("--out-dir", default=str(DEFAULT_OUT_DIR), help="JSON/JSONL 输出目录")
    p.add_argument("--tag", default="", help="输出文件名标记")


def main(argv=None):
    _utf8_stdio()
    ap = argparse.ArgumentParser(description="ASR 流式效果/速度对照台（测试用）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    pw = sub.add_parser("whisper", help="Whisper 滚动窗口模拟")
    add_common(pw)
    pw.add_argument("--card", default="whisper-large-v3-turbo")
    pw.add_argument("--window", type=float, default=30.0)
    pw.add_argument("--step", type=float, default=2.0)
    pw.add_argument("--step-mode", choices=["fixed", "adaptive"], default="fixed")
    pw.add_argument("--min-step", type=float, default=1.0)
    pw.add_argument("--max-step", type=float, default=4.0,
                    help="自适应步长上限；0 = 不封顶（慢机器不积压）")
    pw.add_argument("--step-safety", type=float, default=1.5,
                    help="自适应：下次步长 ≥ 上次解码耗时 × 此系数（再夹到 min/max）")
    pw.add_argument("--first", type=float, default=4.0)
    pw.add_argument("--vad", choices=["off", "gate"], default="gate")
    pw.add_argument("--vad-threshold", type=float, default=0.5)
    pw.add_argument("--vad-min-speech-ms", type=int, default=250)
    pw.add_argument("--vad-silence-ms", type=int, default=500)
    pw.add_argument("--vad-pad-ms", type=int, default=120)
    pw.add_argument("--keep-left", type=float, default=2.0)
    pw.add_argument("--commit-margin", type=float, default=0.4,
                    help="只定稿 end 早于静音边界此值的段（防切半句）")
    pw.add_argument("--commit-mode", choices=["vad", "la2", "both"], default="vad",
                    help="定稿触发：VAD 端点 / LA-2 稳定前缀 / 两者并用")
    pw.add_argument("--la2-agree", type=int, default=2,
                    help="LA-2：连续几轮解码文本一致才定稿（默认 2）")
    pw.add_argument("--la2-after", type=float, default=0.0,
                    help="LA-2：音频走到此秒后才允许定稿（中文首窗不稳可设 8-10）")
    pw.add_argument("--language", default="auto")
    pw.add_argument("--reference", default=None, help="参考文本（UTF-8）；缺省用 Whisper 离线全片")
    pw.add_argument("--reference-srt", default=None, help="参考字幕（SRT，优先于 --reference）")
    pw.set_defaults(func=cmd_whisper)

    pm = sub.add_parser("mix", help="把多个 wav 用静音拼成一个测试音频")
    pm.add_argument("--out", required=True)
    pm.add_argument("--wavs", nargs="+", required=True)
    pm.add_argument("--gap", type=float, default=0.6)
    pm.set_defaults(func=cmd_mix)

    pc = sub.add_parser("compare", help="比较两份结果（默认 ref=baseline_text, hyp=final_text）")
    pc.add_argument("--ref", required=True)
    pc.add_argument("--hyp", required=True)
    pc.add_argument("--ref-field", default="baseline_text")
    pc.add_argument("--hyp-field", default="final_text")
    pc.add_argument("--out", default=None)
    pc.set_defaults(func=cmd_compare)

    args = ap.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    main()
