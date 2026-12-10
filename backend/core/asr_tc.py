# -*- coding: utf-8 -*-
"""transcribe.cpp 统一 ASR 适配器（2026-10-29 用户裁定：后端统一 transcribe.cpp，
卡片驱动四模型，移除 faster-whisper）。

- 四内置卡（config.asr.cards，builtin 只读，方案 docs/plan-transcribe-cpp统一ASR.md）：
  whisper-large-v3-turbo（默认；段级时间戳；vad=on，窗上限 60s）/
  qwen3asr-1.7B（无时间戳——窗界即字幕时间轴；vad=on，窗上限 30s：韩语
  >30s 末尾幻觉为模型已知问题，如实透出不遮蔽）/ moss（段级时间戳 + 唯一
  说话人分离；vad=off 整段直送原生 framing；diarize=on）/ voxtral-realtime-4b
  （Mistral Voxtral-Mini-4B-Realtime，Apache-2.0；无时间戳——窗界即字幕
  时间轴；vad=on，窗上限 30s；13 语（离线 run 不返回检测语言，language 为空）；
  引擎侧 supports_streaming，
  但本扩展实时路是第648次裁定的固定 10s 硬切，卡片只按窗转写接入）。
- 运行时：pip `transcribe-cpp` + `transcribe-cpp-native`（两包版本须一致）。
  backend="auto" 自动择优（Vulkan/Metal/CPU）。0.x 限制：一个 Model 同时仅
  一个 run 在飞 → TcHandle 卡级串行锁；VAD Model 引擎级常驻 + 模块级锁
  （run 毫秒级，竞争可忽略）。
- 组件（交互路 api/asr.py 与 job 路 core/asr_job.py 共用）：
  decode_audio_16k   wave 快路径 + PyAV 兜底（替代 faster_whisper.audio.decode_audio）
  vad_coverage       silero VAD 覆盖区间（替代 faster_whisper.vad.get_speech_timestamps）
  split_windows      覆盖区间 → 转写窗（原 asr_job._split_windows 移入，引擎中立：
                     相邻合并摊薄窗数 + 超长区间能量谷二分）
  TcHandle           按卡句柄：transcribe_window / transcribe_full
  transcribe_file    交互路同步全量转写（vad=on 卡走 VAD+切窗；vad=off 整段）
  资产               ensure_card_gguf / download_card_gguf / ensure_vad_gguf
                     （hf → hf-mirror 双源 + 坏源记忆，落 backend/models/，
                     .gitignore 已盖；显式配置路径只查找不代下）
- qwen3/voxtral 无时间戳（capabilities.max_timestamp_kind='none'）：识别
  返回段不具可信时间轴，逐窗拼一段 {start=窗起, end=窗终, text}——VAD 切窗
  的窗界即其字幕时间轴（与裁定「其他模型默认 VAD 切分」互为因果）。
- 说话人：仅 moss 卡 diarize="on"，段带 speaker（int ≥0；-1/缺失不透出，
  下游按可选字段语义兼容）。diarize 参数按卡上 diarize_capable 快照决定
  是否下发（快照由 _FAMILY_DIARIZE_CTL 按 family 强制写入——仅 moss 真值；
  whisper/qwen3/voxtral 不支持该开关不下发，2026-10-29 用户裁定：模型能力
  静态已知，不做运行时 supports 探测）。
- VAD gguf 是引擎组件不设卡（handy-computer/silero-vad-v6.2-gguf，1.2MB，
  以 VAD role 加载；注意 VAD 角色模型读 capabilities 抛 UnsupportedRole，
  属预期，须容错）。缺省参数取 native（Silero get_speech_timestamps）口径；
  内置卡 vad_params 显式给 fw 同口径 2000/400（asr_job 第564次
  _WINDOW_MERGE_GAP=3.0 的参数依据，行为零回归）。
"""

import logging
import os
import re
import threading

import config

log = logging.getLogger(__name__)

_HF_MIRROR = "https://hf-mirror.com"
# 坏源结论进程内记住（None=未试 / True=可用 / False=已判死），同源不重复付
# 连接超时（hf 官方在大陆网络常态不可达）
_ENDPOINT_STATE = {"hf": None}

# silero VAD gguf（引擎组件，不设卡）：asr.vad_model_path 空时落此默认名
VAD_GGUF_NAME = "silero-vad-v6.2-F32.gguf"
_VAD_REPO = "handy-computer/silero-vad-v6.2-gguf"

# 卡 family 合法集（normalize_card 校验）
CARD_FAMILIES = ("whisper", "qwen3", "moss", "voxtral")
# 无时间戳 family（native max_timestamp_kind='none'）：必须显式 timestamps="none"，
# 否则 transcribe_run 报 unsupported timestamp granularity（status 12）；
# 段输出退化为整窗一段（见 TcHandle._collect）。
_NO_TS_FAMILIES = ("qwen3", "voxtral")

# 真流式 family（引擎原生 delay-token stream；实时会话走 native 路，非窗转写）。
_STREAM_FAMILIES = ("voxtral",)
# transcribe.cpp 对 num_delay_tokens 的合法集（实测黑盒）：1..15 与 30；
# 16–29、32+ 上游直接 InvalidArgument，不静默钳制。
_DELAY_TOKENS_CHOICES = tuple(range(1, 16)) + (30,)
# VAD 参数白名单（VadSession.run 六参，越界键丢弃）
VAD_PARAM_KEYS = ("threshold", "neg_threshold", "min_speech_ms",
                  "min_silence_ms", "speech_pad_ms", "max_speech_ms")
# family 缺省（用户裁定：moss 不用 VAD，其余默认 VAD）
_FAMILY_VAD = {"whisper": "on", "qwen3": "on", "moss": "off", "voxtral": "on"}
# family 缺省窗上限：qwen3 30s（韩语 >30s 末尾幻觉，模型已知问题）；
# voxtral 30s（自回归音频 LLM，窗大解码慢且无段内时间戳，收益仅少切几刀）；
# whisper 60s；moss vad=off 不切窗（整段直送），仅当自定义 vad=on 时适用
_FAMILY_WINDOW = {"whisper": 60, "qwen3": 30, "moss": 60, "voxtral": 30}

# family 静态能力（2026-10-29 用户裁定：能力已知，不做运行时 supports
# 探测）：transcribe.cpp 的 diarization 控制仅 moss 支持——
# whisper/qwen3 传 diarize 会被 native 层忽略且每次 run 打一条 does not
# support 提示。此表是能力唯一事实源；卡上 diarize_capable 为其快照
# （normalize_card 按 family 强制写入，用户声明无效），运行时读卡快照、
# 缺键（手改 config 绕过 normalize）查表兜底。
_FAMILY_DIARIZE_CTL = {"moss": True, "whisper": False, "qwen3": False,
                       "voxtral": False}

# 第564次窗口合并（自 asr_job 移入）：相邻覆盖间隔 < 此值且合并后 ≤max_sec
# 先并入同窗。VAD min_silence 默认 2s + 两端 speech_pad 400ms，残留间隔
# ≥1.2s；取 3s 可并掉停顿 ≤3.8s 的相邻 utterance。
_WINDOW_MERGE_GAP = 3.0

_vad_model = None  # VAD Model 进程内单实例（懒加载，1.2MB 常驻）
_vad_lock = threading.Lock()


def _tc():
    """transcribe_cpp import 门（缺失报可读文案，不裸抛 ImportError）。"""
    try:
        import transcribe_cpp
    except ImportError as e:
        raise RuntimeError(
            "ASR 依赖未安装：pip install transcribe-cpp transcribe-cpp-native"
            "（requirements 已含，两包版本须一致；CUDA 档另装 "
            "transcribe-cpp-native-cu12）") from e
    return transcribe_cpp


def backend_devices():
    """设备枚举（status 用）：[{name, kind, device_type, memory_total}]，
    transcribe_cpp 未装/枚举异常返回空表（不阻塞调用方）。"""
    out = []
    try:
        tc = _tc()
        for d in (tc.backends() or []):
            out.append({
                "name": (getattr(d, "name", "") or "")[:80],
                "kind": getattr(d, "kind", "") or "",
                "device_type": getattr(d, "device_type", "") or "",
                "memory_total": int(getattr(d, "memory_total", 0) or 0),
            })
    except Exception as e:
        log.warning("transcribe.cpp 设备枚举失败：%s", e)
    return out


def has_gpu_backend():
    """存在任一非 CPU 设备（vulkan/cuda/metal…均算——backend=auto 自会择优，
    这里只判「有没有得用」）。"""
    return any(d.get("device_type") not in ("", "cpu")
               for d in backend_devices())


# ---- 卡片 ----


def normalize_card(raw):
    """卡字段校验 + 补全（config 内置卡与 api/cards.py 用户卡共用）。

    必填 name/family/gguf（gguf 为文件名，落 backend/models/，拒绝绝对
    路径与路径穿越成分）；hf_repo 可空（空=只查找不补拉）；vad on|off
    缺省按 family（用户裁定：moss 不用 VAD，其余默认 VAD）；vad_params
    白名单过滤（VAD_PARAM_KEYS 六键，数值化）；max_window_sec 正数缺省按
    family（qwen3 30s）；diarize on|off 缺省 off；diarize_capable 为
    family 能力快照（按 _FAMILY_DIARIZE_CTL 强制重算，输入声明无效——
    能力是模型物理属性不是用户配置）；desc/desc_en 可选文本。
    非法值抛 ValueError（不静默遮蔽）。"""
    raw = raw or {}
    name = str(raw.get("name") or "").strip()
    if not name:
        raise ValueError("ASR 卡缺少 name")
    family = str(raw.get("family") or "").strip().lower()
    if family not in CARD_FAMILIES:
        raise ValueError(f"ASR 卡 {name} family 非法：{family}！"
                         f"（可选 {'/'.join(CARD_FAMILIES)}）")
    gguf = str(raw.get("gguf") or "").strip().replace("\\", "/")
    parts = [p for p in gguf.split("/") if p not in ("", ".")]
    if not gguf or len(parts) != 1 or parts[0] != gguf \
            or any(p == ".." for p in gguf.split("/")):
        raise ValueError(f"ASR 卡 {name} gguf 非法：{gguf}！"
                         f"（应为文件名，模型统一落 backend/models/）")
    hf_repo = str(raw.get("hf_repo") or "").strip()
    vad = str(raw.get("vad") or "").strip().lower() or _FAMILY_VAD[family]
    if vad not in ("on", "off"):
        raise ValueError(f"ASR 卡 {name} vad 非法：{vad}！（on/off）")
    params_in = raw.get("vad_params") or {}
    if not isinstance(params_in, dict):
        raise ValueError(f"ASR 卡 {name} vad_params 须为对象")
    vad_params = {}
    for k in VAD_PARAM_KEYS:
        if params_in.get(k) is not None:
            try:
                vad_params[k] = float(params_in[k]) if k in (
                    "threshold", "neg_threshold") else int(params_in[k])
            except (TypeError, ValueError):
                raise ValueError(f"ASR 卡 {name} vad_params.{k} 非数值："
                                 f"{params_in[k]}")
    try:
        max_window = float(raw.get("max_window_sec")
                           or _FAMILY_WINDOW[family])
    except (TypeError, ValueError):
        raise ValueError(f"ASR 卡 {name} max_window_sec 非数值："
                         f"{raw.get('max_window_sec')}")
    if max_window <= 0:
        raise ValueError(f"ASR 卡 {name} max_window_sec 须为正数")
    diarize = str(raw.get("diarize") or "").strip().lower() or "off"
    if diarize not in ("on", "off"):
        raise ValueError(f"ASR 卡 {name} diarize 非法：{diarize}！（on/off）")
    return {
        "name": name,
        "family": family,
        "gguf": parts[0],
        "hf_repo": hf_repo,
        "vad": vad,
        "vad_params": vad_params,
        "max_window_sec": max_window,
        "diarize": diarize,
        "diarize_capable": bool(_FAMILY_DIARIZE_CTL.get(family, False)),
        "desc": str(raw.get("desc") or "").strip(),
        "desc_en": str(raw.get("desc_en") or "").strip(),
    }


def find_card(cfg, name):
    """按名取卡（cfg.asr.cards 内查找，含 builtin；找不到 None）。"""
    for c in (cfg.get("cards") or []):
        if (c.get("name") or "").strip() == (name or "").strip():
            return normalize_card(c)
    return None


def current_card(cfg):
    """当前选中卡（asr.model 指针；失效回落首卡，不遮蔽——log 提醒）。"""
    cards = cfg.get("cards") or []
    name = (cfg.get("model") or "").strip()
    card = find_card(cfg, name)
    if card is None:
        first = normalize_card(cards[0]) if cards else None
        if name:
            log.warning("ASR 卡 %r 不在 cards 中，回落首卡 %s", name,
                        first["name"] if first else "（无卡）")
        return first
    return card


# ---- 资产（gguf 补拉，hf → hf-mirror 双源 + 坏源记忆） ----


def models_dir():
    return os.path.join(config.BASE_DIR, "models")


def vad_model_path():
    """VAD gguf 路径：asr.vad_model_path 显式配置优先（只查找不代下），
    否则 backend/models/ 固定名。"""
    explicit = ((config.load().get("asr") or {}).get("vad_model_path")
                or "").strip()
    return explicit or os.path.join(models_dir(), VAD_GGUF_NAME)


def card_gguf_path(card):
    return os.path.join(models_dir(), card["gguf"])


def ensure_card_gguf(card):
    """确保卡 gguf 就绪，返回路径；缺失自动补拉（hf_repo 空的卡只查找，
    不代下——报错给放置指引，不遮蔽）。"""
    path = card_gguf_path(card)
    if os.path.isfile(path):
        return path
    if not card["hf_repo"]:
        raise RuntimeError(
            f"ASR 卡 {card['name']} 模型未就绪：{path} 不存在，且卡片未配 "
            f"hf_repo（不自动下载）。请手动放置 gguf 或补配 hf_repo")
    return _download_gguf(card["hf_repo"], card["gguf"], card["name"])


def ensure_vad_gguf():
    """确保 VAD gguf 就绪，返回路径（缺失自动补拉；显式 vad_model_path
    只查找不代下）。"""
    path = vad_model_path()
    if os.path.isfile(path):
        return path
    if path != os.path.join(models_dir(), VAD_GGUF_NAME):
        raise RuntimeError(f"silero VAD 模型未就绪：{path} 不存在。"
                           f"vad_model_path 显式路径只查找不自动下载；"
                           f"若想自动补拉请留空该配置")
    return _download_gguf(_VAD_REPO, VAD_GGUF_NAME, "silero VAD")


def _sibling_size(s):
    """repo 文件条目字节数（新版 RepoSibling 属性 / 旧版 dict 双形态兼容）。"""
    v = getattr(s, "size", None)
    if v is None and isinstance(s, dict):
        v = s.get("size")
    return int(v or 0)


def _dir_bytes(root):
    """目录现有字节量（递归 lstat，不存在=0）——下载进度观测用。"""
    total = 0
    for dirpath, _dirs, files in os.walk(root):
        for f in files:
            try:
                total += os.lstat(os.path.join(dirpath, f)).st_size
            except OSError:
                continue
    return total


def download_card_gguf(card, on_source=None, on_progress=None):
    """卡 gguf 预下载（齐备秒过）。on_source(src) 记实际选中源；
    on_progress(frac) 按落地字节增量报（期望字节取自源元数据，不可得就不
    报中间进度，不编造百分比）。返回落地路径。"""
    path = card_gguf_path(card)
    if os.path.isfile(path):
        return path
    if not card["hf_repo"]:
        raise RuntimeError(f"ASR 卡 {card['name']} 未配 hf_repo，无法自动下载")
    return _download_gguf(card["hf_repo"], card["gguf"], card["name"],
                          on_source=on_source, on_progress=on_progress)


def _download_gguf(repo, filename, label, on_source=None, on_progress=None):
    """hf_hub_download 单文件补拉：hf 官方 → hf-mirror 双源（官方失败转
    镜像，坏源进程内记忆），落 backend/models/（.gitignore 已盖，不入
    git）；huggingface_hub 自管断点续传/并发锁/完整性。全败抛 RuntimeError
    ——文案带已验证的手动直链与放置目录（不遮蔽）。"""
    from huggingface_hub import HfApi
    dest = models_dir()
    expected = 0
    for endpoint in (None, _HF_MIRROR):  # 期望字节：任一源元数据可得即用
        try:
            info = HfApi(endpoint=endpoint).model_info(repo, files_metadata=True)
            for s in (info.siblings or []):
                nm = (s.get("rfilename") if isinstance(s, dict)
                      else getattr(s, "rfilename", None))
                if nm == filename:
                    expected = _sibling_size(s)
                    break
            if expected:
                break
        except Exception:
            continue
    stop = threading.Event()
    if expected > 0 and on_progress:
        def _watch():
            baseline = _dir_bytes(dest)
            while not stop.wait(1.0):
                got = _dir_bytes(dest) - baseline
                on_progress(max(0.0, min(1.0, got / expected)))
        threading.Thread(target=_watch, daemon=True).start()
    last = None
    try:
        for name, endpoint in (("hf", None), ("hf-mirror", _HF_MIRROR)):
            if name == "hf" and _ENDPOINT_STATE["hf"] is False:
                continue  # 本进程已判死：跳过直连
            try:
                if on_source:
                    on_source(name)
                log.info("%s gguf 补拉：%s（源 %s，落 %s）", label, filename,
                         name, dest)
                api = HfApi(endpoint=endpoint) if endpoint else HfApi()
                out = api.hf_hub_download(repo_id=repo, filename=filename,
                                          local_dir=dest)
                if name == "hf":
                    _ENDPOINT_STATE["hf"] = True
                log.info("%s gguf 就绪：%s", label, out)
                return out
            except Exception as e:
                last = e
                log.warning("%s gguf 源 %s 失败：%s", label, name, str(e)[:200])
                if name == "hf":
                    _ENDPOINT_STATE["hf"] = False
    finally:
        stop.set()
    raise RuntimeError(
        f"{label} 模型 {filename} 自动下载失败（hf 与 hf-mirror 均不可达，"
        f"请检查网络后重试）。也可手动下载（直链）："
        f"https://hf-mirror.com/{repo}/resolve/main/{filename} 放到 {dest}。"
        f"原因：{str(last)[:200]}")


# ---- 音频解码 / VAD / 切窗 ----


def decode_audio_16k(path):
    """音频文件 → 16kHz mono float32 PCM。16k wav 走 wave 直读快路径
    （backend 自产临时 wav 常态）；其余容器（webm/m4a/mp3…）落 PyAV 解码
    重采样。空音频返回空数组；解码失败抛 ValueError（api 层转 400）。"""
    import wave
    import numpy as np
    try:
        with wave.open(path) as w:
            if w.getframerate() == 16000:
                raw = w.readframes(w.getnframes())
                data = np.frombuffer(raw, dtype="<i2")
                if w.getnchannels() > 1:
                    data = data.reshape(-1, w.getnchannels()).mean(axis=1)
                return data.astype("float32") / 32768.0
    except Exception:
        pass  # 非 wav / 损坏头 / 非 16k：落 PyAV
    import av
    try:
        container = av.open(path)
    except Exception as e:
        raise ValueError(f"音频解码失败（无法打开 {os.path.basename(path)}）"
                         f"：{e}") from e
    try:
        if not container.streams.audio:
            raise ValueError(f"音频解码失败：{os.path.basename(path)} 无音轨")
        resampler = av.AudioResampler(format="fltp", layout="mono", rate=16000)
        chunks = []
        for frame in container.decode(container.streams.audio[0]):
            for rf in resampler.resample(frame):
                arr = rf.to_ndarray()
                chunks.append(arr.ravel())
        if not chunks:
            raise ValueError(f"音频解码失败：{os.path.basename(path)} 音轨为空")
        return np.concatenate(chunks).astype("float32")
    except ValueError:
        raise
    except Exception as e:
        raise ValueError(f"音频解码失败：{e}") from e
    finally:
        container.close()


def _ensure_vad_model():
    """VAD Model 进程内单实例（懒加载常驻；1.2MB gguf 开销可忽略）。"""
    global _vad_model
    if _vad_model is not None:
        return _vad_model
    tc = _tc()
    path = ensure_vad_gguf()
    log.info("silero VAD 加载：%s", path)
    _vad_model = tc.Model(path, backend="auto")
    return _vad_model


def release_vad():
    """释放 VAD 常驻实例（引擎手动停机入口调用；下次用重新加载）。"""
    global _vad_model
    _vad_model = None


def vad_coverage(pcm, params=None, sr=16000):
    """silero VAD 覆盖区间（秒）→ [[start_sec, end_sec]]（升序不重叠）。

    list 口径：覆盖数组会与 asr_job 补洞区间混排 sorted，且按 JSON 形状
    进缓存/快照——统一 list 防元组混比 TypeError。params 白名单六键透传
    VadSession.run（越界键丢弃，None 取 native 默认：threshold 0.5 /
    neg_threshold threshold-0.15 / min_speech_ms 250 / min_silence_ms 100 /
    speech_pad_ms 30 / max_speech_ms 0 无限）。VAD run 模块级锁（单 Model
    单飞行）。全程无人声返回空表。"""
    tc = _tc()
    kw = {}
    for k in VAD_PARAM_KEYS:
        v = (params or {}).get(k)
        if v is not None:
            kw[k] = v
    model = _ensure_vad_model()
    with _vad_lock:
        session = model.vad_session()
        result = session.run(pcm, **kw)
    out = []
    for s in (getattr(result, "segments", None) or []):
        a = getattr(s, "start_sample", None)
        b = getattr(s, "end_sample", None)
        if a is None or b is None or b <= a:
            continue
        out.append([round(a / sr, 3), round(b / sr, 3)])
    return out


def split_windows(coverage, audio, sr=16000, max_sec=60.0):
    """覆盖区间 → 转写窗口：相邻间隔 < _WINDOW_MERGE_GAP 且合并后 ≤max_sec
    先并入同窗（摊薄每窗一拉的模型开销）；≤max_sec 的区间原样；超长区间
    按能量谷二分（silero utterance 级区间通常 <30s，罕见超长如长段连续
    讲话——切在中部附近最安静处，避免切在词中间）。"""
    import numpy as np
    rms = None
    win = sr // 10
    if len(audio) >= win:
        n = len(audio) // win
        rms = np.sqrt((audio[:n * win].reshape(n, win) ** 2).mean(axis=1))
    cov = []
    for a, b in coverage or []:
        if cov and a - cov[-1][1] < _WINDOW_MERGE_GAP \
                and b - cov[-1][0] <= max_sec:
            cov[-1] = (cov[-1][0], b)
        else:
            cov.append((a, b))
    out = []
    for a, b in cov:
        if b - a <= max_sec:
            out.append((a, b))
            continue
        # 贪心切分：目标窗 max_sec，落点在前 0.7–1.0 倍目标窗内取能量谷
        pos = a
        while b - pos > max_sec:
            target = pos + max_sec
            lo_f, hi_f = int((pos + max_sec * 0.7) * 10), int(target * 10)
            cut = target
            if rms is not None and hi_f > lo_f:
                lo_f = min(max(lo_f, 0), len(rms) - 1)
                hi_f = min(max(hi_f, lo_f + 1), len(rms))
                cut = (lo_f + int(np.argmin(rms[lo_f:hi_f]))) / 10.0
            out.append((pos, cut))
            pos = cut
        if b - pos > 0.01:
            out.append((pos, b))
    return out


# ---- 按卡句柄 ----


def card_stream_capable(card):
    """卡 family 是否支持引擎原生实时流（静态能力表，同 diarize 口径）。"""
    return (bool(card)
            and str((card or {}).get("family") or "") in _STREAM_FAMILIES)


class NativeStream:
    """TcHandle 上的原生实时流包装（transcribe.cpp Stream 薄封装）。

    持有句柄 `_lock` 直到 reset：流式期间独占该卡，同卡批式转写排队等待，
    避开原生「一个 Model 同时一个流在飞」的 Busy。调用方在结束/异常时 reset。"""

    def __init__(self, handle, raw, delay_tokens, min_decode_interval_ms):
        self.handle = handle
        self.raw = raw
        self.delay_tokens = int(delay_tokens)
        self.min_decode_interval_ms = min_decode_interval_ms

    def feed(self, pcm):
        return self.raw.feed(pcm)

    def finalize(self):
        return self.raw.finalize()

    def text(self):
        return self.raw.text()

    def reset(self):
        try:
            self.raw.reset()
        finally:
            self.handle._lock.release()


class TcHandle:
    """按卡加载的 transcribe.cpp 句柄（AsrEngine 属主持有，job/api 路共用）。

    0.x 一个 Model 同时仅一个 run 在飞 → _lock 串行本卡转写；VAD Model
    引擎级共享（vad_coverage 自带锁）。段输出绝对秒 {start,end,text[,
    speaker]}——扩展端契约不变。原生实时流（open_native_stream）持同一
    _lock 至 reset，故流式期间批式转写排队而不撞原生单飞限制。"""

    def __init__(self, card, model):
        self.card = card
        self.model = model
        self.last_language = None  # 最近一次 run 的检测语言（"" = 未检测）
        # diarize 能力读卡上快照（normalize_card 按 family 表写入）；缺键
        # 兜底查表——能力裁决不信任卡声明（防手改 config 绕过 normalize）。
        cap = card.get("diarize_capable")
        if cap is None:
            cap = _FAMILY_DIARIZE_CTL.get(card["family"], False)
        self.diarize_capable = bool(cap)
        if card.get("diarize") == "on" and not self.diarize_capable:
            log.warning("ASR 卡 %s（%s）diarize=on 但 %s 模型不支持说话人分离"
                        "控制：参数不下发，走模型默认（无 speaker）",
                        card["name"], card["family"], card["family"])
        self._tc = _tc()
        self._lock = threading.Lock()

    @property
    def name(self):
        return self.card["name"]

    def close(self):
        """释放 Model（on-demand 空闲卸载/手动停机入口；VAD 常驻不受影响）。"""
        self.model = None
        self._tc = None

    def _run_options(self):
        """卡 → transcribe 运行参数：qwen3/voxtral 无时间戳显式 timestamps="none"
        （其余段级）；diarize 仅对支持的 family 下发（静态能力表，仅
        moss）——whisper/qwen3/voxtral 不传（native 层不支持该开关，连 off
        都每次打提示），不传即模型默认行为。"""
        opts = {
            "timestamps": ("none" if self.card["family"] in _NO_TS_FAMILIES
                           else "segment"),
        }
        if self.diarize_capable:
            opts["diarize"] = self.card["diarize"]
        return opts

    def _collect(self, result, offset, window=None, on_segment=None):
        """Result → 段列表（绝对轴）。无时间戳 family（qwen3/voxtral）：整窗
        拼一段 {start=窗起, end=窗终}；其余卡段级时间戳平移回绝对轴。moss 卡
        diarize=on 段带 speaker（int ≥0；-1/缺失不透出）。"""
        no_ts = self.card["family"] in _NO_TS_FAMILIES
        out = []
        for seg in (getattr(result, "segments", None) or []):
            text = (getattr(seg, "text", "") or "").strip()
            if not text:
                continue
            if no_ts:
                item = {"start": round(window[0], 3), "end": round(window[1], 3)}
            else:
                t0 = (getattr(seg, "t0_ms", 0) or 0) / 1000.0
                t1 = (getattr(seg, "t1_ms", 0) or 0) / 1000.0
                item = {"start": round(offset + t0, 3),
                        "end": round(offset + t1, 3)}
            item["text"] = text
            if self.card["diarize"] == "on":
                sid = getattr(seg, "speaker_id", None)
                if isinstance(sid, int) and sid >= 0:
                    item["speaker"] = sid
            out.append(item)
            if on_segment:
                on_segment(item)
        return out

    def _run_transcribe(self, pcm, language, label):
        """单次 transcribe.cpp run（卡级串行锁内）。

        第647次：LLM 系卡（qwen3/moss 自回归解码）在特定音频上会在 EOS 前
        撞到生成上限，native 报 OutputTruncated（status 18；OutputRepetition
        是其子类）。库契约把部分转写挂在异常 partial_result 上、明确属可恢复
        状态（errors.py:125 / __init__.py:1571）——此处按契约降级取部分转写，
        不让一窗触顶废掉整条实时会话/整片 job。不遮蔽：warning 记卡/位置/异常
        类型/部分字数；仅当 partial 缺失（库未兑现契约）返回 None 交由调用方
        按空段处理。其余异常原样上抛，留调用方既有重试/失败语义。"""
        opts = self._run_options()
        truncated = None
        r = None
        with self._lock:
            try:
                r = self._tc.transcribe(self.model, pcm, language=language, **opts)
            except self._tc.OutputTruncated as e:
                truncated = e
                r = getattr(e, "partial_result", None)
        if truncated is not None:
            n = len(getattr(r, "text", "") or "") if r is not None else 0
            log.warning("ASR 卡 %s %s 解码触顶（%s），取部分转写 %d 字继续"
                        "（尾部可能不完整）：%s", self.name, label,
                        type(truncated).__name__, n, str(truncated)[:160])
        if r is None:
            return None
        self.last_language = (getattr(r, "language", "") or "")
        return r

    def transcribe_window(self, audio, sr, start, end, language=None, base=0.0):
        """窗转写：audio 为 16k float32 缓冲区，切 [start,end) 送识别，段绝对
        时间轴返回。base = audio[0] 对应的绝对秒（实时流式只保留尾段缓冲时为
        非 0；离线整片传 0）。窗内单次 run（卡级串行锁内）；OutputTruncated
        取部分转写降级（见 _run_transcribe），其余失败异常上抛（job 路单窗
        失败不废任务由调用方兜）。"""
        if sr != 16000:
            raise ValueError(f"transcribe.cpp 引擎要求 16kHz 音频，收到 {sr}")
        lo = int(max(0.0, float(start) - float(base)) * sr)
        hi = min(int(max(0.0, float(end) - float(base)) * sr), len(audio))
        pcm = audio[lo:hi]
        if pcm.size == 0:
            return []
        r = self._run_transcribe(
            pcm, language, f"窗 {float(start):.1f}-{float(end):.1f}s")
        if r is None:
            return []
        return self._collect(r, float(start), window=(float(start), float(end)))

    def open_native_stream(self, *, delay_tokens=6,
                           min_decode_interval_ms=None, language=None):
        """开启原生实时流（当前仅 voxtral family，delay-token）。

        持句柄 `_lock` 至 NativeStream.reset：流式期间独占该卡，同卡批式
        转写排队（避开原生「一个 Model 同时一个流在飞」的 Busy）。
        delay_tokens 合法集 {1..15,30}（80ms/token；6=480ms 为 Mistral
        推荐低延迟档），非法值直接 ValueError，不静默钳制。
        min_decode_interval_ms None = 引擎默认。"""
        if not card_stream_capable(self.card):
            raise RuntimeError(
                f"卡 {self.name}（{self.card['family']}）不支持原生实时流")
        # 前端把「自动」显示成 "auto"，可能真传上来；transcribe.cpp 的
        # stream_begin 只认真 ISO 码，"auto" 直接 unsupported language(10)。
        if language and str(language).strip().lower() in ("auto", "none", ""):
            language = None
        d = 6 if delay_tokens is None else int(delay_tokens)
        if d not in _DELAY_TOKENS_CHOICES:
            raise ValueError(
                f"num_delay_tokens={d} 非法（合法 {_DELAY_TOKENS_CHOICES}）")
        fam = str(getattr(self.model, "arch", "") or "").lower()
        if fam != "voxtral_realtime":
            raise RuntimeError(f"模型 family={fam!r} 无对应 stream 扩展参数")
        kw = {"num_delay_tokens": d}
        if min_decode_interval_ms is not None:
            kw["min_decode_interval_ms"] = int(min_decode_interval_ms)
        opts = _tc().VoxtralRealtimeStreamOptions(**kw)
        self._lock.acquire()
        try:
            sess = self.model.session()
            raw = sess.stream(family=opts, language=language or None,
                              timestamps="none")
        except Exception:
            self._lock.release()
            raise
        return NativeStream(self, raw, d, kw.get("min_decode_interval_ms"))

    def transcribe_full(self, audio, sr, language=None, on_segment=None):
        """单次 run 整段直送原语（无切分）。仅限短音频（≤~800s 实测安全，
        1592s Vulkan OOM）；产线两路（job/sync）一律按卡 max_window_sec 切窗，
        不经此方法。"""
        if sr != 16000:
            raise ValueError(f"transcribe.cpp 引擎要求 16kHz 音频，收到 {sr}")
        if audio.size == 0:
            return []
        r = self._run_transcribe(audio, language, "整段")
        if r is None:
            return []
        return self._collect(r, 0.0, window=(0.0, len(audio) / sr),
                             on_segment=on_segment)


def load_handle(card):
    """按卡加载 TcHandle（gguf 缺失自动补拉；加载互斥由 AsrEngine 层管）。"""
    tc = _tc()
    path = ensure_card_gguf(card)
    log.info("ASR 卡 %s（%s）加载：%s（backend=auto）", card["name"],
             card["family"], path)
    model = tc.Model(path, backend="auto")
    return TcHandle(card, model)


# ---- 连续重复段治理（第573次：ASR 有时连续重复短句乃至单词） ----
# 先例：stable-ts remove_repetition（折叠连续重复 + 时长归并）、沉浸式翻译
# #3642 教训（合并必须限定时间相邻，否则真重复被误叠）。相邻容差对齐
# faster-whisper VAD min_silence_duration_ms 默认 2000ms。段内幻觉（单字
# 复读等）仍由 asr_job._looks_hallucinated 判弃，此处只管跨段合并。

_SEG_MERGE_GAP = 2.0

_PUNCT_RE = re.compile(r"[\W_]+", re.UNICODE)


def _norm_seg_text(text):
    """段文本归一：去空白/标点、小写——"Okay."=="okay"；Python \\w 为
    Unicode 口径，中日韩字符按词字符保留。"""
    return _PUNCT_RE.sub("", text or "").lower()


def try_merge_seg(prev, seg, gap_tol=_SEG_MERGE_GAP):
    """连续重复段并入判定：归一文本相同且 seg.start ≤ prev.end + gap_tol
    时把 seg 并入 prev（end 取并集；speaker 标注不一致则弃标防误挂说话人），
    返回 True；否则返回 False 且不动 prev。job 路追加点合并（asr_job）与
    交互路 transcribe_file 出口共用。"""
    a = _norm_seg_text(prev.get("text"))
    if not a or a != _norm_seg_text(seg.get("text")):
        return False
    if float(seg.get("start") or 0.0) > float(prev.get("end") or 0.0) + gap_tol:
        return False
    prev["end"] = max(float(prev.get("end") or 0.0),
                      float(seg.get("end") or 0.0))
    if prev.get("speaker") is not None and prev.get("speaker") != seg.get("speaker"):
        prev.pop("speaker", None)
    return True


# ---- 交互路同步全量转写（api/asr.py multipart 共用件） ----


def transcribe_file(handle, audio_path, language=None):
    """同步全量转写（交互路；job 路自持逐窗循环不经过这里）。

    卡 vad=on：VAD 覆盖 → 切窗（≤卡 max_window_sec）逐窗转写；
    卡 vad=off：coverage=全片 [0,duration]（无 VAD 边界），同样按时间窗
    切分逐窗转写——整段单次 run 长音频会 OOM（2026-10-29：1592s 在 Vulkan
    status 7），固定时长切窗是内存防护而非 VAD 切分。
    返回 {text, segments, language}——语言取引擎检测值（moss 不支持检测
    返回空，回落请求语言）。"""
    audio = decode_audio_16k(audio_path)
    if audio.size == 0:
        return {"text": "", "segments": [], "language": language or None}
    segments = []
    if handle.card["vad"] == "on":
        coverage = vad_coverage(audio, handle.card.get("vad_params"))
    else:
        coverage = [[0.0, round(len(audio) / 16000, 3)]]
    if coverage:
        windows = split_windows(coverage, audio,
                                max_sec=handle.card["max_window_sec"])
        for a, b in windows:
            segments.extend(handle.transcribe_window(
                audio, 16000, a, b, language=language))
    # 第573次：连续重复段合并（窗序即时间序，顺序并尾段安全；官方/上传
    #   两源共用本出口，消费方 guide 页/管理页同样受益）
    merged = []
    for s in segments:
        if not (merged and try_merge_seg(merged[-1], s)):
            merged.append(s)
    segments = merged
    text = " ".join(s["text"] for s in segments)
    # 检测语言：引擎 run 顺带结果（moss 不支持检测返回空串，回落请求语言）
    lang = handle.last_language or language or None
    return {"text": text, "segments": segments, "language": lang}
