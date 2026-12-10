"""ASR 引擎属主：单引擎（transcribe.cpp，卡片驱动）+ 生命周期（2026-10-29
用户裁定统一，移除 faster-whisper）。

- 引擎（config <asr>.engine，唯一启用 transcribe-cpp）：卡片驱动三内置模型
  （asr.cards，字段见 core/asr_tc.normalize_card）：whisper-large-v3-turbo
  （默认）/ qwen3asr-1.7B / moss。当前卡由 asr.model 指针选择（失效回落
  首卡）。旧多引擎（faster-whisper / qwen3-asr / moss 独立适配器 /
  whisper-cpp）已整体移除——旧 config 键静默废弃（_migrate_asr 内存归一
  engine，档位键残留无害不再读）。
- 模型获取：卡 gguf 落 backend/models/（.gitignore 已盖），缺失自动补拉
  （hf → hf-mirror 双源 + 坏源记忆，asr_tc._download_gguf）；silero VAD
  gguf 是引擎组件不设卡（asr.vad_model_path 显式路径只查找不代下）。
- 生命周期：resident 启动即后台预加载；on-demand 首请求加载、空闲超时
  卸载（进程内 Model）。加载互斥同 llm_engine _starting 防护。已加载判定
  比卡名（换卡不热切，下次启动/卸载后生效——第517次口径）。
- 缓存读写归 api 层（api/asr.py / asr_job.py）；缓存条目引擎标签 =
  engine_tag(cfg)（transcribe-cpp/卡名——换卡自然失效旧缓存）。
"""

import gc
import logging
import os
import re
import threading
import time

import config
from core import asr_tc

log = logging.getLogger(__name__)

ASR_CACHE_DIR = os.path.join(config.CACHE_DIR, "asr")

# 合法引擎（api 层校验 + 管理页同源）。2026-10-29 起单值：统一 transcribe.cpp
# （faster-whisper/qwen3-asr/moss/whisper-cpp 多引擎时代结束，旧引擎适配器
# 文件已删；config 旧值由 _migrate_asr 静默归一）。
ASR_ENGINES = ("transcribe-cpp",)


def engine_tag(cfg):
    """缓存条目引擎标签（transcribe-cpp/卡名）：同音频换卡结果不同，不复用。
    official（官方字幕直出）条目按 asr_job 侧语义另行放行。卡列表异常时
    保底标签仍可用（加载时会再报具体错，此处不遮蔽也不炸缓存路径）。"""
    try:
        return f"transcribe-cpp/{asr_tc.current_card(cfg)['name']}"
    except Exception:
        return "transcribe-cpp/-"


class AsrEngine:
    """ASR 引擎属主（挂 app.extensions["engines"]["asr"]）。

    单引擎 transcribe.cpp + 卡片驱动；加载互斥，on-demand 空闲超时自动
    卸载；VAD Model 引擎级常驻（跨卡共享，asr_tc.release_vad 随停机释放）。
    """

    def __init__(self, cfg):
        self.cfg = cfg or {}
        self.mode = self.cfg.get("mode", "resident")
        self._handle = None            # TcHandle（当前卡句柄）
        self._loaded_card = None       # 已加载卡名（换卡重载判定）
        self._lock = threading.Lock()
        self._starting = False         # 三层防重入标志（同 llm_engine）
        # 手动停机标志，置位期间懒加载被拒绝；从 config <asr>.stopped 恢复：
        # 默认 False（默认随用随拉，20261101 裁定），仅管理页显式关停持久化 true 拦截
        self._manual_stop = bool(self.cfg.get("stopped"))
        self._load_note = ""           # 最近一次加载失败说明（status 透出）
        self._last_used = 0.0
        self._streams = 0              # 实时原生流占用数（非 0 时禁卸载/停机）
        self._pending_release = False   # 流结束后补卸载（手动停机时流仍在飞）
        if self.mode == "on-demand":
            threading.Thread(target=self._idle_watch, daemon=True).start()

    # ---- 引擎名/当前卡 ----

    @property
    def engine_name(self):
        """当前配置引擎（锁定 transcribe-cpp；config 旧值已由 _migrate_asr
        归一，此处兜底防手改）。"""
        eng = (self.cfg.get("engine") or "").strip()
        return eng if eng == "transcribe-cpp" else "transcribe-cpp"

    @property
    def card(self):
        """当前卡（asr_tc.current_card：指针失效回落首卡 + log 提醒）。"""
        return asr_tc.current_card(self.cfg)

    # ---- 生命周期 ----

    def ensure_loaded(self, force=False):
        """确保当前卡就绪（懒加载）；返回 (handle, engine_name)。线程安全。

        已加载判定比卡名：换卡不热切（下次启动/卸载后生效）。force=True
        （管理页启动按钮）解除手动停机；普通调用在手动停机期间拒绝加载
        （停了就是停了，不被业务请求悄悄拉回）。加载失败原因记 _load_note
        （status 透出，管理页可见）后原样上抛——不遮蔽。"""
        with self._lock:
            if force:
                self._manual_stop = False
                config.set_engine_stopped("asr", False)  # 解除持久化关停（移除键回落默认随用随拉）
            elif self._manual_stop:
                raise RuntimeError("ASR 引擎已手动停机，请到管理页重新启动")
            card = self.card
            if card is None:
                raise RuntimeError(
                    "ASR 卡列表为空（config.asr.cards），请到管理页恢复内置卡")
            if self._handle is not None and self._loaded_card == card["name"]:
                self._last_used = time.time()
                return self._handle, self.engine_name
            if self._starting:
                raise RuntimeError("ASR 引擎正在加载中，请稍候重试")
            self._starting = True
            try:
                self._handle = asr_tc.load_handle(card)
                self._loaded_card = card["name"]
                self._load_note = ""
                self._last_used = time.time()
                return self._handle, self.engine_name
            except Exception as e:
                self._load_note = f"{type(e).__name__}: {e}"
                raise
            finally:
                self._starting = False

    def stream_acquire(self):
        """实时原生流占用登记（防止 on-demand 空闲卸载/手动停机打断会话）。"""
        with self._lock:
            self._streams += 1
            self._last_used = time.time()

    def stream_release(self):
        """实时原生流释放；若已请求停机则补卸载。"""
        with self._lock:
            self._streams = max(0, self._streams - 1)
            if self._streams == 0 and self._pending_release and self._handle is not None:
                self._pending_release = False
                self._release_locked()

    def _release_locked(self):
        """释放当前句柄（调用方持 self._lock）。"""
        handle, self._handle, self._loaded_card = self._handle, None, None
        self._load_note = ""
        if handle is not None:
            try:
                handle.close()
            except Exception as e:
                log.warning("ASR 句柄关闭异常：%s", e)
        gc.collect()

    def stop(self):
        """手动卸载模型（管理页关停按钮；on-demand 之外显式入口）。线程安全。

        置位手动停机标志，业务请求不再自动重新加载；VAD 常驻实例一并释放；
        持久化到 config（写 stopped:true，进程重启后仍拦截自动拉起）。"""
        with self._lock:
            if self._starting:
                raise RuntimeError("ASR 引擎正在加载中，请稍候再关停")
            self._manual_stop = True
            if self._streams:
                self._pending_release = True   # 流结束后再卸载
            else:
                self._release_locked()
            asr_tc.release_vad()
        config.set_engine_stopped("asr", True)  # 持久化主动关停

    def _idle_watch(self):
        timeout = self.cfg.get("idle_timeout", 600)
        while True:
            time.sleep(30)
            with self._lock:
                if (self._handle is not None and not self._starting
                        and self._streams == 0
                        and time.time() - self._last_used > timeout):
                    self._release_locked()

    def status(self):
        """/api/asr/status 与 /api/status 用。"""
        card = self.card
        return {
            "engine": self.engine_name,
            "mode": self.mode,
            "loaded": self._handle is not None,
            "loading": self._starting,
            "loaded_card": self._loaded_card,  # 已加载卡名（换卡未重载可对比）
            "manual_stop": self._manual_stop,  # 手动停机中（懒加载被抑制）
            "model": card["name"] if card else "",
            "card": card,                      # 当前卡全字段（管理页展示）
            "load_note": self._load_note,      # 最近加载失败原因（空=正常）
            "devices": asr_tc.backend_devices(),   # 设备枚举（cpu/gpu/igpu/accel）
            "gpu": {"available": asr_tc.has_gpu_backend()},
            "vad_ready": os.path.isfile(asr_tc.vad_model_path()),
            "vad_path": asr_tc.vad_model_path(),
        }

    # ---- 推理 ----

    def transcribe(self, audio_path, engine=None, language=None):
        """整文件转写（交互路径 /api/asr/transcribe）→ {text, segments, language}。

        engine 参数作签名兼容（api 层已校验合法值），实际引擎恒 transcribe.cpp；
        卡 vad=on 走 VAD+切窗逐窗，vad=off 整段直送（asr_tc.transcribe_file）。"""
        handle, _eng = self.ensure_loaded()
        return asr_tc.transcribe_file(handle, audio_path,
                                      language=language or None)

    # ---- api/cards.py 通用卡片流程（listing/download）所需适配 ----

    def card_installed(self, card):
        """卡 gguf 是否已就绪（管理页卡片列表 installed 徽标）。坏卡如实 False。"""
        try:
            return os.path.isfile(asr_tc.card_gguf_path(asr_tc.normalize_card(card)))
        except ValueError:
            return False

    def download_state(self, name):
        """单卡手动预下载状态（无则 None；api/cards.listing 的 download 字段源）。"""
        st = _DOWNLOADS.get(f"transcribe-cpp:{name}")
        return dict(st) if st else None

    def start_card_download(self, card):
        """触发卡预下载（api/cards.download 入口；卡名取自卡片对象）。"""
        return start_download("transcribe-cpp", card["name"])


# ---- 缓存目录管理（读写逻辑在 api 层，此处供管理界面列表/清空） ----


def _safe_key(key):
    # 通用站 key 前缀是裸 host（含点，如 example.com-…），白名单
    #   放行单个 `.` 保落盘文件名可读；连续 `.`（`..` 路径穿越成分）归 `_`。
    return re.sub(r"\.{2,}", "_", re.sub(r"[^A-Za-z0-9_.-]", "_", key))[:120]


def cache_list():
    out = []
    if not os.path.isdir(ASR_CACHE_DIR):
        return out
    for name in os.listdir(ASR_CACHE_DIR):
        if not name.endswith(".json"):
            continue
        path = os.path.join(ASR_CACHE_DIR, name)
        try:
            import json
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            out.append({
                "key": data.get("key", name[:-5]),
                "video_id": data.get("video_id"),
                "engine": data.get("engine"),
                "language": data.get("language"),
                "duration": data.get("duration"),
                # 20261017：覆盖区间真值随清单透出——扩展导入时按此拦无人声条目
                "coverage": data.get("coverage"),
                # 条目不存 text，preview 从 segments 拼（字段名保持）。
                "preview": " ".join(
                    (s.get("text") or "").strip()
                    for s in (data.get("segments") or []))[:80],
                "size": os.path.getsize(path),
                "ts": data.get("ts"),
            })
        except (OSError, ValueError):
            continue
    out.sort(key=lambda x: x.get("ts") or 0, reverse=True)
    return out


def cache_clear():
    if not os.path.isdir(ASR_CACHE_DIR):
        return 0
    n = 0
    for name in os.listdir(ASR_CACHE_DIR):
        if name.endswith(".json"):
            os.remove(os.path.join(ASR_CACHE_DIR, name))
            n += 1
    return n


# ---- 手动预下载（管理页模型卡「下载」按钮）：提前拉齐卡 gguf，首次转写
#      不再等下载。单文件补拉（hf → hf-mirror 双源 + 坏源记忆 + 字节观测
#      进度，asr_tc.download_card_gguf）；VAD gguf 属引擎组件不在卡列（就绪
#      态由 status.vad_ready 透出，缺失首次转写自动补拉）。状态进 _DOWNLOADS，
#      api 层 /api/asr/downloads 查询、/api/asr/download 触发。 ----

_DOWNLOADS = {}  # "transcribe-cpp:<卡名>" -> {state, progress, source, error}
_DL_LOCK = threading.Lock()


def _card_cached(card):
    return os.path.isfile(asr_tc.card_gguf_path(card))


def downloads_status():
    """GET 视图：各卡 {cached}，叠加活跃/最近一次手动下载状态。键 =
    f"transcribe-cpp:<卡名>"（api/UI 同源；旧 faster-whisper:<tier> 键随
    引擎退役自然消失）。手改坏卡跳过不阻塞清单（加载时如实报错）。"""
    out = {}
    cfg = config.load().get("asr") or {}
    for raw in (cfg.get("cards") or []):
        try:
            card = asr_tc.normalize_card(raw)
        except ValueError:
            continue
        key = f"transcribe-cpp:{card['name']}"
        st = _DOWNLOADS.get(key)
        out[key] = {"cached": _card_cached(card), **(dict(st) if st else {})}
    return out


def start_download(engine, name):
    """触发卡预下载（后台线程，立即返回状态快照）。engine 恒 transcribe-cpp；
    name=卡名。进行中重复触发幂等返回现状；非法抛 ValueError（api 层转 400）。"""
    if (engine or "").strip() != "transcribe-cpp":
        raise ValueError(f"引擎 {engine} 不存在，仅 transcribe-cpp 可用")
    cfg = config.load().get("asr") or {}
    card = asr_tc.find_card(cfg, name)
    if card is None:
        raise ValueError(f"未知 ASR 卡：{name}")
    key = f"transcribe-cpp:{card['name']}"
    with _DL_LOCK:
        cur = _DOWNLOADS.get(key)
        if cur and cur.get("state") == "running":
            return dict(cur)
        state = {"state": "running", "progress": 0, "source": "", "error": ""}
        _DOWNLOADS[key] = state
    threading.Thread(target=_download_worker, args=(key, card, state),
                     daemon=True).start()
    return dict(state)


def _download_worker(key, card, state):
    """下载线程体：失败如实写 state 不抛出（管理页轮询可见）。"""
    try:
        def _prog(frac):
            state["progress"] = min(99, max(0, round(float(frac or 0) * 100)))

        asr_tc.download_card_gguf(
            card, on_source=lambda s: state.__setitem__("source", s),
            on_progress=_prog)
        state.update(state="done", progress=100)
        log.info("ASR 预下载完成：%s", key)
    except Exception as e:
        state.update(state="failed", error=str(e)[:300])
        log.warning("ASR 预下载失败 %s —— %s", key, str(e)[:300])
