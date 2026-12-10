# -*- coding: utf-8 -*-
"""实时 ASR 流式 API（P2-A）：会话开/追加/轮询/结束/回收。

时间轴：请求/响应里的 start/end/coverage 全部是**音频流秒**（会话内累计），
媒体时间由前端用锚点换算；后端不碰 video.currentTime。

不写 backend ASR 缓存（会话即弃）；前端缓存是实时结果的唯一持久层。
"""

import logging

from flask import Blueprint, current_app, jsonify, request

from core import asr_stream
from core.asr_stream import StreamError

log = logging.getLogger(__name__)
bp = Blueprint("asr_stream", __name__)


def _engine():
    return current_app.extensions["engines"]["asr"]


def _cfg():
    return current_app.config["CFG"].get("asr", {})


def _fail(e):
    return jsonify({"ok": False, "error": e.code, "message": e.message}), e.status


@bp.post("/api/asr/streams")
def open_stream():
    """{url, language?, title?} → {ok, id, model, window_max_sec, …}。"""
    body = request.get_json(silent=True) or {}
    try:
        info = asr_stream.create(
            _engine(), _cfg(),
            url=(body.get("url") or "").strip(),
            language=(body.get("language") or "").strip() or None,
            title=(body.get("title") or "").strip(),
        )
    except StreamError as e:
        return _fail(e)
    return jsonify({"ok": True, **info}), 201


@bp.get("/api/asr/streams")
def list_streams():
    """诊断：当前活跃会话（不含音频/文本）。"""
    return jsonify({"ok": True, "sessions": asr_stream.active()})


@bp.post("/api/asr/streams/<sid>/audio")
def append_audio(sid):
    """body = raw PCM16 LE 16k mono；?seq=N 防重发（同 seq 幂等丢弃）。"""
    seq = request.args.get("seq", type=int)
    try:
        info = asr_stream.append(sid, request.get_data(cache=False), seq=seq)
    except StreamError as e:
        return _fail(e)
    return jsonify({"ok": True, **info})


@bp.get("/api/asr/streams/<sid>")
def poll_stream(sid):
    """?after=N → 增量已定稿段 + 当前尾段（tail 每次整体替换）。"""
    after = request.args.get("after", default=0, type=int) or 0
    try:
        snap = asr_stream.poll(sid, after=after)
    except StreamError as e:
        return _fail(e)
    return jsonify({"ok": True, **snap})


@bp.post("/api/asr/streams/<sid>/finish")
def finish_stream(sid):
    """冲刷尾窗并等待完成（默认最多等 asr.stream.finish_wait_sec 秒）。"""
    wait = request.args.get("wait", type=float)
    try:
        snap = asr_stream.finish(sid, wait_sec=wait)
    except StreamError as e:
        return _fail(e)
    return jsonify({"ok": True, **snap})


@bp.delete("/api/asr/streams/<sid>")
def close_stream(sid):
    try:
        info = asr_stream.close(sid)
    except StreamError as e:
        return _fail(e)
    return jsonify({"ok": True, **info})
