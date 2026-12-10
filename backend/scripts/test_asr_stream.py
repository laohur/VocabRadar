# -*- coding: utf-8 -*-
"""实时 ASR 流式 API 集成测试（不需要前端/浏览器）。

用真实音视频按实时节奏切片，走 HTTP 全链路：
  POST /api/asr/streams → audio×N → GET 轮询 → finish → 最终拼稿
最后把流式最终稿与同段音频的离线稿比 CER，并检查段序/覆盖/tail 清空。

用法（仓库根目录）：
  python backend/scripts/test_asr_stream.py --audio backend/media/x.mp4 --seconds 20
"""

import argparse
import json
import sys
import time
import unicodedata
from pathlib import Path

import numpy as np

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))

import config  # noqa: E402
from app import create_app  # noqa: E402
from core import asr_tc  # noqa: E402

SR = 16000


def _norm(s):
    s = unicodedata.normalize("NFKC", str(s or "")).lower()
    return "".join(ch for ch in s
                   if not ch.isspace()
                   and not unicodedata.category(ch).startswith(("P", "S")))


def _cer(ref, hyp):
    a, b = _norm(ref), _norm(hyp)
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(cur[-1] + 1, prev[j] + 1,
                           prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1] / max(1, len(a))


def _text(segs):
    return " ".join(str(s.get("text") or "").strip() for s in segs
                    if str(s.get("text") or "").strip())


def main():
    import logging
    logging.basicConfig(level=logging.INFO,
                        format="%(levelname)s %(name)s: %(message)s")
    ap = argparse.ArgumentParser()
    ap.add_argument("--audio", required=True)
    ap.add_argument("--start", type=float, default=0.0)
    ap.add_argument("--seconds", type=float, default=20.0)
    ap.add_argument("--chunk", type=float, default=0.25)
    ap.add_argument("--speed", type=float, default=1.0,
                    help="推进倍速：1=实时，4=4 倍速（用于快速回归）")
    ap.add_argument("--language", default="auto")
    ap.add_argument("--poll-every", type=int, default=4)
    args = ap.parse_args()

    pcm = asr_tc.decode_audio_16k(str(args.audio))
    lo = int(args.start * SR)
    hi = min(len(pcm), lo + int(args.seconds * SR))
    pcm = np.asarray(pcm[lo:hi], dtype=np.float32)
    dur = len(pcm) / SR

    cfg = config.load()
    app = create_app(cfg)
    c = app.test_client()
    H = {"Host": f"127.0.0.1:{cfg['port']}"}
    lang = None if args.language.lower() in ("auto", "", "none") else args.language

    r = c.post("/api/asr/streams", headers=H,
               json={"url": str(args.audio), "language": lang})
    if r.status_code != 201:
        raise SystemExit(f"open failed {r.status_code}: {r.get_data(as_text=True)}")
    sid = r.get_json()["id"]
    print(f"[stream] id={sid} duration={dur:.2f}s chunk={args.chunk}s")

    n = max(1, int(args.chunk * SR))
    seq = 0
    dupe_checked = False
    t0 = time.time()
    next_t = t0
    first_tail_wall = None
    first_tail_audio = None
    for pos in range(0, len(pcm), n):
        seq += 1
        body = (np.clip(pcm[pos:pos + n], -1.0, 1.0) * 32767.0
                ).astype("<i2").tobytes()
        rr = c.post(f"/api/asr/streams/{sid}/audio?seq={seq}", data=body,
                    headers=H)
        if rr.status_code != 200:
            raise SystemExit(f"append failed {rr.status_code}: {rr.get_data(as_text=True)}")
        info = rr.get_json()
        if not dupe_checked and seq == 4:
            again = c.post(f"/api/asr/streams/{sid}/audio?seq={seq}", data=body,
                           headers=H)
            assert again.get_json()["buffered_sec"] == info["buffered_sec"], \
                "重复 seq 不应重复入缓冲"
            dupe_checked = True
        if seq % args.poll_every == 0:
            snap = c.get(f"/api/asr/streams/{sid}?after=0", headers=H).get_json()
            if snap["tail"]:
                if first_tail_wall is None:
                    first_tail_wall = time.time() - t0
                    first_tail_audio = max(float(s["end"])
                                           for s in snap["tail"])
        next_t += args.chunk / max(0.1, args.speed)
        delay = next_t - time.time()
        if delay > 0:
            time.sleep(delay)

    fin = c.post(f"/api/asr/streams/{sid}/finish?wait=40", headers=H)
    snap = fin.get_json()
    if not snap.get("ok"):
        raise SystemExit(f"finish failed: {snap}")
    final_segs = sorted(snap["segments"], key=lambda s: s["start"])
    final_text = _text(final_segs)

    # 离线基线：同一段音频整段一次（模型仍由引擎持有，不额外加载）
    handle, _ = app.extensions["engines"]["asr"].ensure_loaded()
    off = handle.transcribe_window(pcm, SR, 0.0, dur, language=lang)
    off_text = _text(off)
    cer = _cer(off_text, final_text)

    ordered = all(float(a["end"]) <= float(b["start"]) + 0.05
                  for a, b in zip(final_segs, final_segs[1:]))
    out = {
        "id": sid,
        "status": snap["status"],
        "duration_sec": round(dur, 3),
        "committed_segments": len(final_segs),
        "tail_after_finish": len(snap["tail"]),
        "coverage": snap["coverage"],
        "last_step_sec": snap["step_sec"],
        "steps": snap["steps"],
        "first_tail_wall_sec": (round(first_tail_wall, 3)
                                if first_tail_wall is not None else None),
        "first_tail_audio_sec": (round(first_tail_audio, 3)
                                 if first_tail_audio is not None else None),
        "backlog_sec": snap["backlog_sec"],
        "ordered": ordered,
        "cer_vs_offline": round(cer, 4),
        "final_text": final_text,
        "offline_text": off_text,
        "json": "backend/logs/asr-bench/stream-test.json",
    }
    out_path = Path(r"backend/logs/asr-bench/stream-test.json")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(out, ensure_ascii=False, indent=2),
                        encoding="utf-8")
    print(json.dumps(out, ensure_ascii=False, indent=2))
    c.delete(f"/api/asr/streams/{sid}", headers=H)

    bad = []
    if snap["status"] != "completed":
        bad.append(f"status={snap['status']}")
    if snap["tail"]:
        bad.append("tail 未清空")
    if not ordered:
        bad.append("段重叠/乱序")
    if cer > 0.20:
        bad.append(f"CER {cer:.1%} 过高")
    if bad:
        raise SystemExit("FAIL: " + "；".join(bad))
    print("PASS")


if __name__ == "__main__":
    main()
