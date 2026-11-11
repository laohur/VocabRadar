"""ASR 端到端任务：URL → yt-dlp 下载 → transcribe.cpp 卡片转写 → 增量轮询。

设计（第398次，plan-backend 阶段三2，用户裁定）：
- 交互形态：POST 提交 URL 即返回任务 id；客户端定时轮询 GET ?after=N 取新增
  转写段（带 start/end 时间戳）——下载一段、识别一段、返回一段，不等全部
  完成。
- 引擎（2026-10-29 用户裁定统一 transcribe.cpp，卡片驱动）：当前卡取
  asr.model 指针（core/asr_tc.current_card）。卡 vad=on（whisper/qwen3 内置
  口径）走 VAD 覆盖 + 切窗逐窗转写；卡 vad=off（moss 内置口径）coverage=
  全片 [0,duration]，同样按时间窗切分逐窗转写（不跑 VAD——固定时长切窗是
  内存防护而非 VAD 切分，整段单次 run 长音频会 OOM）。两路共用同一转写循环
  （增量语义 after=N 不变，产出节奏逐窗）。复用 AsrEngine.ensure_loaded 拿
  句柄，转写循环自持——asr_tc.transcribe_file 同步全量不满足增量。
- 下载复用 core/ytdl 的 yt-dlp 基础（_ensure_ffmpeg/_base_opts/_extract_info，
  固定 asr 串原生流，PyAV 直解；第442次用户裁定「超过whisper音质的最低音
  质，不知道就最低音质」——worstaudio 取最低码率档，杜绝为转写下大文件）。
  产物落进程临时目录，转写完成即删——音频只是中间产物，缓存只存 JSON 不存
  音频。
- 第438次下载提速：先提取（download=False）拿选中格式直链，走 ytdl
  parallel_download 并行分块下载（B 站 upos 镜像探测择优 + 多线程 Range，
  治「yt-dlp 单连接 + 慢 CDN 节点」）；非直链协议（HLS/DASH 等）或并行
  下载失败时回退 yt-dlp 原生下载老路（_ytdlp_download，语义与原实现一致）。
- 第437次方案A（用户裁定）：下载音频前先查官方字幕（core.ytdl.subtitles），
  有 cues 秒级直出（segments=官方字幕条目，缓存条目 engine=official），无才
  走下载+转写——backend 已拿到现成字幕时不再干等慢速转写。
- 并发：转写槽位池（第560次多槽化，默认 4，asr.job_slots 可配）——URL
  job 与同步 multipart 转写共用同一池，超出者 queued 排队；引擎按模型串行
  （0.x 一个 Model 仅一个 run 在飞），多槽主要是排队与下载并行收益。任务表
  同 core/ytdl：内存态，进程重启即清，无持久化。
- 缓存：读写在本模块（任务生命周期内：创建时查、转写完写；api 层 multipart
  的缓存读写仍归 api/asr.py）。条目格式与现有缓存兼容（ASR_CACHE_DIR，管理
  界面 cache_list 可见）。命中校验引擎标签（transcribe-cpp/卡名）与请求语言
  （同 api 层语义）。
- 第439次缓存 key 归一化（用户裁定 backend 做）：B 站 URL 带毫秒时间戳类
  跟踪参数（trackid/spm_id_from/vd_source），整 URL SHA 作 key 每次都变、
  缓存永不命中。归一化只留视频身份：B 站路径（已含 BV/av/ep/ss 号）+ query
  保留 p/cid（分 P 与合集定位，同 makeVideoKey 语义）；YouTube watch 保留 v
  （youtu.be 短链取路径）；其余站点去 query+fragment 只留 host+path。
- 第439次覆盖与结果两维度（用户铁律：覆盖时间跟识别结果时间是两个维度，
  禁止混用）：覆盖（job["coverage"]）= VAD 判定有人声、实际送转写的音频
  区间秒值数组，独立记录、随轮询快照下发、写入缓存条目；识别结果段
  （segments）仅供字幕渲染。卡 vad=on 按覆盖区间切窗送转写；空洞判定与
  进度推进只看覆盖维度，绝不以结果段反推覆盖。主转写后对覆盖空洞
  （≥ _HOLE_MIN_SEC）补转：强制转写 + 通用反幻觉启发过滤防静音幻觉；
  补转区间并入覆盖。卡 vad=off（moss）：coverage=全片 [0,duration]（不
  宣称无人声裁剪——引擎原生 framing 自管，无 VAD 边界），空洞补转语义
  自然不适用（全片已覆盖）。
- 第440次下载渠道：B 站 URL 优先走 core.bili_api（web API 直取 DASH 音频
  直链，绕过 yt-dlp 页面解析——站方改版即「Unable to extract initial
  state」整链挂死；API 实测无需登录，仅需完整浏览器请求头过 412），失败
  回落 yt-dlp 老路。
- 第440次缓存条目：key 改 site-vid slug（bilibili-BVxx-p2-cidxx /
  youtube-<v> / host-path-sha8），文件名可读、视频号在文件名里可双向反查；
  条目去合并 text（segments 即全量文本，合并冗余），加音频时长 duration。
  缓存 key 在 create() 算一次存 job["cache_key"]（b23.tv 短链只展开一次），
  写缓存不再重算。
- 第441次 key 命名（用户裁定「你过虑了，ytdl有现成方案就用他的命名规则」
  ＋「命名为 f'{ie_key.lower()}-{video_id}'」）：上半场的域名前缀方案作废，
  key 回第440次站点名 slug（bilibili-BVxx[-pN][-cidN] / youtube-<v> /
  host-path-sha8）——与 yt-dlp make_archive_id
  （f'{ie_key.lower()} {video_id}'，B 站即 bilibili BVxx）同规则，仅分隔符
  按文件名场景用 `-`；不另设 site 键（用户裁定「移除site键」）。
- 第441次受理/执行/下载前日志（用户裁定「任务执行前要打印，下载之前要
  打印，包括选定参数」）：create 受理即打 url/key/language 全参数；获执行
  权开跑时再打一条；下载前打选定参数（B 站 API：vid/p/cid/音质档/直链；
  yt-dlp 直链：format/协议/直链；原生回退：格式串）。
- 第444次进度里程碑日志改法（用户裁定「asr结果里程碑日志改为每100条输出
  一条，不再用定时，减轻复杂度」——后第560次落地为按识别 5 分钟音频一条，
  段/窗 end 驱动）：转写循环内驱动，行带 phase/覆盖秒数/进度百分比/
  最近外联动作与 URL（last_net）。
- 第512次进行中任务复用（单飞）：create/create_file 在磁盘缓存未命中时先查
  任务表，同 cache_key+language 且未终态（queued/downloading/transcribing）
  的任务直接复用返回——页面刷新/停止后重提/轮询 404 重提都不再另起新任务
  排队重转写（旧行为：重提各建一个新 job，在单路信号量后串行整段重来）。
  客户端拿到既有 job id 后首轮轮询（after=0）即取到已转写的全部增量段。
  只复用未终态：failed 允许重提重试，completed 走磁盘缓存命中路径。
- 第513次活跃度调度与抢占（取代第398次起的 Semaphore(1) FIFO）：转写槽位
  放行与让位按「前台活跃度」裁决——job["last_poll"] 由 status() 每次轮询
  刷新，谁被前台读谁就是活跃任务。槽位空出时优先放行 _POLL_FRESH_SEC 内
  被轮询过的等待者（全不活跃回退 FIFO）；运行中任务连续 _ABANDON_SEC 无人
  轮询（页面已关/跳走——用户报障：旧视频任务占死转写路，新视频排队 30 分钟+）
  且有活跃等待者 → 置 job["cancel"]，管线在下一响应点（阶段边界/逐窗）中止
  让位；下载等无逐段响应点的长阶段到下一检查点才生效。被抛弃任务若无人
  等待则继续跑完（结果照常落缓存，用户回来即命中）。
- 第560次多槽化（用户裁定「除了下载都改为默认4，可配置」）：槽位池扩为
  N 路（asr.job_slots，默认 4，下限 1；put_config 热更即时生效）。第513次
  活跃度遴选与抢占语义不变，仅作用域从「唯一槽」变为「多槽」：满槽才评估
  抢占，每次评估只抢占一个被抛弃任务；放行一个等待者后若有剩余空槽立即
  notify_all 重新遴选（防多等待者多等一个心跳）。同步 multipart 转写
  （api/asr.py 两共享端点）此前无限并发，本次经 hold_sync_slot 纳入同一
  池排队——同步请求无轮询响应点，标 kind=sync 不参与抢占（占位到完成）。
- 第574次（2026-11-04 OOM 教训，用户裁定「改为双路」+「下载完成之后只有
  要处理时候才加载」）：并行默认 4→2（config.DEFAULT_SLOTS 唯一出处，与
  llm.parallel / translate_llm.parallel 共用）；转写槽仅围转写阶段——URL
  任务官方字幕探测与下载不占槽，下载完成要上场转写时才进池排队（文件源
  与同步 multipart 无下载段，语义不变）。
- 第564次窗口合并：相邻覆盖间隔 < 3s 且合并后 ≤max_window_sec 先并入同窗
  （切窗逻辑在 asr_tc.split_windows，窗口参数按卡）。
"""

import hashlib
import json
import logging
import os
import re
import shutil
import tempfile
import threading
import time
import uuid
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit

import config
from core import bili_api
from core import asr_tc
from core.asr import ASR_CACHE_DIR, _safe_key, engine_tag
from core.ytdl import (_FMT_FORMAT, _HTTP_HEADERS, _base_opts,
                       _ensure_ffmpeg, _extract_info, parallel_download,
                       subtitles as _ytdl_subtitles)

log = logging.getLogger(__name__)

# 第439次空洞补转参数：BGM 误杀的空洞 < 30s 不值得一次转写调用（句间停顿、
#   片头片尾静音常态存在）；补转段过通用反幻觉启发过滤（防静音段幻觉）。
_HOLE_MIN_SEC = 30


def _looks_hallucinated(text):
    """通用反幻觉启发（空洞补转的过滤，评审 2026-10 §1.4）：
    空文本/单字符复读（"啊啊啊啊"）/同字高占比重复串判为幻觉。"""
    t = re.sub(r"\s+", "", text)
    if not t:
        return True
    if len(set(t)) == 1 and len(t) >= 4:
        return True  # 单字符复读 ≥4（"AAAA"）
    if len(t) >= 8:
        # 周期复读检测：长度为 1-4 的子串整除且重复 ≥4 次（"谢谢谢谢谢谢"）
        for p in (1, 2, 3, 4):
            if len(t) % p == 0 and len(t) // p >= 4:
                unit = t[:p]
                if unit * (len(t) // p) == t:
                    return True
    return False

_jobs = {}  # 任务表：模块级内存态（同 core/ytdl）
_lock = threading.Lock()

# 第513次活跃度调度与抢占，第560次多槽化（默认 4，asr.job_slots 可配，
# 取代第398次起的单路信号量；语义见模块头）：转写槽位池——放行与让位按
# 「前台活跃度」裁决。slot 数随配置热更（引擎 cfg 引用由 put_config 同步）。
_slot_cond = threading.Condition()
_active = []        # 当前占用转写槽的任务（list，len ≤ slots；_slot_cond 保护）
_waiters = []        # 等待槽位的任务 FIFO（_slot_cond 保护）
_POLL_FRESH_SEC = 30   # 等待者最近轮询在此窗口内视为活跃（轮询间隔 5s）
_ABANDON_SEC = 180     # 运行中任务无人轮询超过此值视为被抛弃（可抢占；后台
                       #   标签页定时器最稀约 1 次/分，3 分钟宽限不误伤存活页）

# 第512次：进行中任务的终态判定——只复用未终态任务（failed 可重提重试，
#   completed 由磁盘缓存命中路径承接，不入此列）
_LIVE_STATUSES = ("queued", "downloading", "transcribing")


class _JobCancelled(Exception):
    """第513次：任务被取消（抢占让位）——管线在各响应点抛出，统一收场 failed。"""

    def __init__(self):
        super().__init__("cancelled: 长时间无人读取，让位给活跃任务")


def _check_cancel(job):
    if job.get("cancel"):
        raise _JobCancelled()


def _find_live_job(key, language):
    """第512次：按 cache_key+language 找进行中任务（单飞复用）。

    重提场景（页面刷新后重按 ASR/停止后重按/轮询 404 重提）此前一律另建
    新 job，在单路信号量后排到进行中任务之后整段重下重转——前台干等且
    backend 白烧 CPU。现在直接复用既有 job：客户端首轮轮询（after=0）
    即取到已转写的全部增量段，接续而不重来。
    """
    with _lock:
        for job in _jobs.values():
            if (job.get("cache_key") == key
                    and job.get("language") == language
                    and job.get("status") in _LIVE_STATUSES):
                return job
    return None


def create(url, language, asr_engine):
    """提交 URL 任务 → job dict。asr_engine 为请求上下文内取到的 AsrEngine 实例
    （后台线程无 app context，入口一次传入）。缓存命中时建即完成的任务，
    客户端首轮轮询即拿到全量段；已有同 key+language 的进行中任务时复用返回
    （第512次，不另起新任务）。"""
    if not url or not url.startswith(("http://", "https://")):
        raise ValueError("url 必须为 http(s) 链接")
    key = _cache_key(url)  # 第440次：create 算一次（b23.tv 短链在此展开），全程复用
    hit = _cache_get_key(key, language, tag=engine_tag(asr_engine.cfg))
    if not hit:
        live = _find_live_job(key, language)
        if live is not None:
            log.info("ASR 任务复用进行中 %s：key=%s lang=%s status=%s（重提不另起新任务）",
                     live["id"], key, language, live["status"])
            return live
    job = _new_job(language, asr_engine, hit)
    job["url"] = url
    job["cache_key"] = key
    with _lock:
        _jobs[job["id"]] = job
    # 第441次（用户裁定「任务执行前要打印」）：受理即打全参数。
    log.info("ASR 任务受理 %s：url=%s key=%s lang=%s 命中缓存=%s",
             job["id"], url, key, language, bool(hit))
    if not hit:
        threading.Thread(target=_run_url, args=(job, asr_engine), daemon=True).start()
    return job


def create_file(filepath, filename, language, asr_engine, cache_key=None):
    """提交上传文件任务（第409次流式转写）：跳过下载，直接逐段转写。

    filepath 为 api 层落盘的临时文件（任务结束自删）；cache_key 为内容
    SHA-256 前 16 位（复用 ASR 缓存，重复上传同文件命中免转写；同内容任务
    进行中时复用返回，第512次同 create）。
    """
    hit = (_cache_get_key(cache_key, language, tag=engine_tag(asr_engine.cfg))
           if cache_key else None)
    if not hit and cache_key:
        live = _find_live_job(cache_key, language)
        if live is not None:
            os.remove(filepath)  # 复用进行中任务：新上传的临时文件不参与转写，即刻回收
            log.info("ASR 文件任务复用进行中 %s：key=%s lang=%s status=%s（重提不另起新任务）",
                     live["id"], cache_key, language, live["status"])
            return live
    job = _new_job(language, asr_engine, hit)
    job["source"] = "file"
    job["title"] = filename
    job["file_path"] = filepath
    job["cache_key"] = cache_key
    with _lock:
        _jobs[job["id"]] = job
    # 第441次：文件任务同样受理即打（用户裁定「任务执行前要打印」）。
    log.info("ASR 文件任务受理 %s：file=%s key=%s lang=%s 命中缓存=%s",
             job["id"], filename, cache_key, language, bool(hit))
    if not hit:
        threading.Thread(target=_run_file, args=(job, asr_engine), daemon=True).start()
    else:
        os.remove(filepath)  # 命中缓存无需转写，临时文件即刻回收
    return job


def _new_job(language, asr_engine, hit):
    """job 骨架（URL/文件两源共用）。缓存命中时建即完成的任务。"""
    job = {
        "id": uuid.uuid4().hex[:12],
        "url": None,
        "source": "url",
        "language": language,
        "engine": engine_tag(asr_engine.cfg),  # 引擎/档位粒度标签（缓存条目与快照共用）
        "status": "queued",          # queued|downloading|transcribing|completed|failed
        "progress": {"download": 0, "transcribe": 0},
        "title": None,
        "detected_language": None,
        "segments": list(hit["segments"]) if hit else [],
        "coverage": list(hit["coverage"]) if hit and hit.get("coverage") else [],
        # 第440次：命中恢复 duration（条目新字段）；合并 text 已废——segments
        #   即全量文本，扩展端确认不消费 job 顶层 text。
        "duration": (hit or {}).get("duration"),
        "error": None,
        "cached": bool(hit),
        "created_at": int(time.time()),
        "finished_at": None,
        "cache_key": None,
        # 第441次：phase（任务阶段，进度/快照用）、last_net（最近外联动作，
        #   _net 打点整体替换，进度日志与管理页快照共用）。
        "phase": "queued",
        "last_net": None,
        # 第513次：调度活跃度——最后轮询时间（status() 刷新，创建时刻起算）
        "last_poll": time.time(),
        "cancel": False,
    }
    if hit:
        job["status"] = "completed"
        job["finished_at"] = job["created_at"]
    return job


def status(job_id, after=0):
    """单任务增量快照：segments 只回 after 游标之后的段（轮询增量协议）；
    另带 segments_total 供客户端对齐游标。找不到返回 None。
    第513次：每次轮询刷新 last_poll——调度活跃度的依据（谁被前台读谁优先）。"""
    with _lock:
        job = _jobs.get(job_id)
        if not job:
            return None
        job["last_poll"] = time.time()
        segs = job["segments"]
        snap = {k: v for k, v in job.items() if k != "segments"}
    after = after if isinstance(after, int) and after >= 0 else 0
    snap["segments_total"] = len(segs)
    snap["segments"] = segs[after:]
    return snap


def _phase(job, name):
    job["phase"] = name  # 赋值原子，快照并发安全


def _net(job, action, url=None):
    """第441次外联轨迹打点：job["last_net"] 整体替换（赋值原子），进度
    里程碑日志与管理页快照共用。url 截断防日志爆炸。"""
    job["last_net"] = {"t": round(time.time(), 1), "action": action,
                       "url": (url or "")[:150]}


def _slots_limit(asr_engine):
    """转写并发上限：asr.job_slots 配置值（默认 config.DEFAULT_SLOTS=2，
    下限 1）。传引擎实例取 cfg（put_config 热更后引擎 cfg 已指向新配置，
    槽位随保存即时生效）。"""
    try:
        return max(1, int(asr_engine.cfg.get("job_slots", config.DEFAULT_SLOTS)))
    except (AttributeError, TypeError, ValueError):
        return config.DEFAULT_SLOTS


def _acquire_slot(job, asr_engine):
    """占用转写槽（阻塞直到放行）。第560次多槽化：同刻至多 _slots_limit()
    个任务上场；等待期间每 5s 醒来评估抢占（见模块头第513次条目）。槽位
    空出且自己被遴选（活跃优先）即占用。须在任务线程内调用，与
    _release_slot 配对。"""
    with _slot_cond:
        _waiters.append(job)
        while True:
            if (len(_active) < _slots_limit(asr_engine)
                    and _pick_waiter_locked() is job):
                _waiters.remove(job)
                _active.append(job)
                # 多槽下放行自己后可能仍有空槽：唤醒其余等待者立即重新遴选
                # （否则要多等一个 5s 心跳才上场）
                _slot_cond.notify_all()
                return
            _maybe_preempt_locked(asr_engine)
            _slot_cond.wait(timeout=5)


def _release_slot(job):
    """让出转写槽并唤醒全部等待者重新遴选。"""
    with _slot_cond:
        if job in _active:
            _active.remove(job)
        _slot_cond.notify_all()


def _pick_waiter_locked():
    """槽位空闲时的遴选：活跃等待者优先（_POLL_FRESH_SEC 内被轮询过），
    全不活跃回退 FIFO 队首。须持 _slot_cond。"""
    now = time.time()
    for w in _waiters:
        if now - (w.get("last_poll") or 0) <= _POLL_FRESH_SEC:
            return w
    return _waiters[0] if _waiters else None


def _maybe_preempt_locked(asr_engine):
    """第513次抢占评估（第560次多槽化后仅在满槽时有意义）：槽满且存在
    活跃等待者时，运行中任务无人轮询超 _ABANDON_SEC（页面已关/跳走）→
    置其 cancel 位，管线在下一响应点中止让位。被抛弃任务若无人等待则不动
    （跑完落缓存）。须持 _slot_cond。"""
    if len(_active) < _slots_limit(asr_engine):
        return
    now = time.time()
    for a in _active:
        if a.get("cancel") or a.get("kind") == "sync":
            continue  # sync 同步转写无响应点，不可抢占
        if now - (a.get("last_poll") or 0) <= _ABANDON_SEC:
            continue
        for w in _waiters:
            if not w.get("cancel") and now - (w.get("last_poll") or 0) <= _POLL_FRESH_SEC:
                a["cancel"] = True
                log.info("ASR 任务 %s 已 %ds 无人读取，取消让位给活跃任务 %s",
                         a["id"], _ABANDON_SEC, w["id"])
                return  # 每次评估只抢占一个，下次唤醒继续


def _run_url(job, asr_engine):
    # 第574次：占槽移入 _pipeline_url 转写段（下载阶段不占转写槽，见该函数）
    _pipeline_url(job, asr_engine)


def _run_file(job, asr_engine):
    _acquire_slot(job, asr_engine)
    try:
        _pipeline_file(job, asr_engine)
    finally:
        _release_slot(job)


def hold_sync_slot(asr_engine):
    """同步 multipart 转写占槽（api/asr.py 用，第560次纳入同一槽位池）：
    与 URL job 共池排队，超出上限阻塞请求线程等待。同步转写无轮询响应点，
    标记 kind=sync 不参与抢占（占位到转写完成）。返回释放用的令牌 dict。"""
    token = {"id": f"sync-{uuid.uuid4().hex[:8]}", "kind": "sync"}
    _acquire_slot(token, asr_engine)
    return token


def release_sync_slot(token):
    """释放同步转写占槽（与 hold_sync_slot 配对，finally 中调用）。"""
    _release_slot(token)


def _pipeline_url(job, asr_engine):
    # 第441次（用户裁定「任务执行前要打印」）：获执行权开跑时打一条
    #   （第574次起即下载开始标志——转写槽在下载完成后才排队，见下方注释）。
    log.info("ASR 任务 %s 开始执行：url=%s key=%s",
             job["id"], job["url"], job["cache_key"])
    tmpdir = tempfile.mkdtemp(prefix="asrjob_")
    try:
        _check_cancel(job)  # 第513次：排队期间被取消即收场（下同，各阶段边界）
        # 第437次方案A：官方字幕秒级直出（命中则跳过下载+转写，异常不阻塞主线）
        _phase(job, "subtitles")  # 第441次：阶段打点（快照）
        _net(job, "yt-dlp 字幕探测", job["url"])
        if _try_official_subtitles(job):
            return
        _check_cancel(job)
        _ensure_ffmpeg()  # 就绪保障：HLS/分段流站点需要（缺失不阻塞原生流下载）
        job["status"] = "downloading"
        _phase(job, "downloading")
        video_id, audio_path = None, None
        # 第440次：B 站先走 API 直链渠道（yt-dlp 页面解析挂死时仍可用），
        #   失败回落下方 yt-dlp 链路。title/duration 先填 API 元数据，转写
        #   阶段以真实解码时长覆盖。
        if bili_api.is_bili_url(job["url"]):
            _net(job, "B 站 API 取音频直链", job["url"])  # 第441次外联打点
            binfo = _try_bili_api(job, tmpdir)
            if binfo:
                job["title"] = binfo["title"]
                job["duration"] = binfo["duration"]
                video_id = binfo["video_id"]
                audio_path = binfo["audio_path"]
        _check_cancel(job)  # B 站 API 失败回落 yt-dlp 前的响应点（下载中取消到此后生效）
        if audio_path is None:
            # 第438次原链路：先提取（不下载）拿选中格式直链走并行分块下载；
            #   不合适或失败回退 yt-dlp 原生下载老路。opts 构造含 cookiefile
            #   配置校验，放 try 内统一记 job.error；_fresh 由 _extract_info
            #   传（旧缓存 jar 失效重试时强制现取）。
            def make_opts(_fresh=False):
                return _base_opts("asr", fresh_cookie=_fresh)  # 第442次 worstaudio 最低音质档
            info = _extract_info(make_opts, job["url"], download=False)
            if info.get("_type") == "playlist":  # 防御：noplaylist 之外的入口形态
                info = (info.get("entries") or [{}])[0]
            job["title"] = info.get("title")
            job["duration"] = info.get("duration")
            _net(job, "并行分块下载",
                 (info.get("url") or (info.get("requested_formats") or [{}])[0]
                  .get("url") or ""))  # 第441次外联打点（直链/首格式）
            audio_path = _parallel_audio(info, job, tmpdir)
            if audio_path is None:  # 回退 yt-dlp 原生下载，语义与第438次前一致
                info, audio_path = _ytdlp_download(job, tmpdir)
            video_id = info.get("id")
        _check_cancel(job)  # 下载完成 → 转写前的响应点（下载中取消到此后生效）
        # 第574次：转写槽仅在转写阶段占用（用户裁定「下载完成之后只有要处理
        #   时候才加载，不要提前占用」）——官方字幕探测与下载不再占槽，下载完
        #   成、要上场转写时才进槽位池排队。
        _acquire_slot(job, asr_engine)
        try:
            _transcribe(job, asr_engine, audio_path, video_id=video_id)
        finally:
            _release_slot(job)
    except _JobCancelled as e:  # 第513次：抢占让位，info 级日志（非故障）
        job["status"] = "failed"
        job["error"] = str(e)
        log.info("ASR 任务 %s（URL 源 %s）取消让位：%s",
                 job["id"], job["url"], job["error"])
    except Exception as e:  # yt-dlp/模型/解码异常类型庞杂，统一兜底记任务
        job["status"] = "failed"
        job["error"] = str(e)[:300]
        # 第440次：失败日志带 URL（此前只带任务 id，出问题无从对号）
        log.error("ASR 任务 %s（URL 源 %s）失败：%s",
                  job["id"], job["url"], job["error"])
    finally:
        job["finished_at"] = int(time.time())
        shutil.rmtree(tmpdir, ignore_errors=True)


def _try_bili_api(job, tmpdir):
    """第440次 B 站 API 直链渠道（core.bili_api）：成功返回元数据 dict
    （title/duration/video_id/audio_path），任何失败记 warning 后返回 None
    由调用方回落 yt-dlp 链路。"""
    def on_progress(pct):
        job["progress"]["download"] = pct
    try:
        return bili_api.download_audio(
            job["url"], os.path.join(tmpdir, f"{job['id']}.m4a"), on_progress)
    except Exception as e:
        log.warning("ASR 任务 %s B 站 API 直链失败，回落 yt-dlp 链路：%s",
                    job["id"], str(e)[:200])
        return None


def _parallel_audio(info, job, tmpdir):
    """第438次：选中格式直链并行分块下载（B 站提速主路）。

    不适合直链（非 http/https 协议，如 HLS/DASH 分段）或下载失败返回
    None，调用方回退 yt-dlp 原生下载。合流选择（bestaudio 全 miss 落
    best 合流的罕见场景，requested_formats 两项）取音频项；无音频项取
    首项（视频容器 ffmpeg 亦能解出音轨）。
    """
    rf = info.get("requested_formats")
    if rf:
        fmt = next((f for f in rf
                    if f.get("acodec") not in (None, "none")), rf[0])
    else:
        fmt = info
    url = (fmt or {}).get("url")
    proto = (fmt or {}).get("protocol")
    if not url or not url.startswith(("http://", "https://")) \
            or (proto and proto not in ("http", "https")):
        return None
    ext = (fmt or {}).get("ext") or info.get("ext") or "m4a"
    dest = os.path.join(tmpdir, f"{job['id']}.{ext}")
    headers = {**_HTTP_HEADERS, **((fmt or {}).get("http_headers") or {})}
    # 第441次（用户裁定「下载之前要打印，包括选定参数」）：选定格式全打
    #   （format_id/ext/协议/直链截断，mirror host 由 parallel_download 择优）。
    log.info("ASR 任务 %s 直链并行下载：fmt=%s ext=%s proto=%s url=%s",
             job["id"], (fmt or {}).get("format_id"), ext, proto, url[:200])

    def on_progress(pct):
        job["progress"]["download"] = pct

    ok = parallel_download(url, dest, headers, on_progress)
    return dest if ok else None


def _ytdlp_download(job, tmpdir):
    """yt-dlp 原生下载（第438次前的老路，现为直链并行下载的回退）：
    HLS/DASH 等非直链协议、并行下载失败时走这里。返回 (info, audio_path)。
    """
    def make_opts(_fresh=False):
        opts = _base_opts("asr", fresh_cookie=_fresh)  # 第442次 worstaudio 最低音质档
        opts["outtmpl"] = os.path.join(tmpdir, f"{job['id']}.%(ext)s")
        opts["progress_hooks"] = [_download_hook(job)]
        return opts
    _net(job, "yt-dlp 原生下载", job["url"])  # 第441次外联打点（回退路）
    # 第441次（用户裁定「下载之前要打印，包括选定参数」）：回退路打格式串
    #   （第442次起 _base_opts("asr") 恒取 _FMT_FORMAT["asr"] worstaudio 档；
    #   不预构造 opts，防触发 cookie 探测副作用）。
    log.info("ASR 任务 %s yt-dlp 原生下载回退：url=%s fmt=%s",
             job["id"], job["url"], _FMT_FORMAT["asr"])
    info = _extract_info(make_opts, job["url"], download=True)
    if info.get("_type") == "playlist":  # 防御：noplaylist 之外的入口形态
        info = (info.get("entries") or [{}])[0]
    job["title"] = info.get("title")
    job["duration"] = info.get("duration")
    # requested_downloads[0].filepath 是最终产物路径（同 core/ytdl 取法）
    rd = (info.get("requested_downloads") or [{}])[0]
    audio_path = rd.get("filepath") or _find_tmp(tmpdir, job["id"])
    if not audio_path:
        raise RuntimeError("下载产物未定位到文件")
    return info, audio_path


def _try_official_subtitles(job):
    """第437次方案A：下载音频前先查官方字幕，有则秒级直出。

    背景：字幕兜底链路（/api/ytdl/subtitles）与 ASR job 互不相通——backend
    已拿到官方字幕时，扩展侧 ASR 激活期间会丢弃原生字幕覆盖（updateSubtitles
    守卫），只能干等慢速 CPU 转写。官方字幕必须以 job 段形态走轮询直出路径。
    有 cues：按 start 排序填 job、写缓存（engine=official）、completed、返回
    True；查不到（无轨/站点不支持/网络异常）返回 False 落回转写主线，任何
    异常只记日志不阻塞。"""
    try:
        sub = _ytdl_subtitles(job["url"], job["language"])
    except Exception as e:
        log.info("ASR 任务 %s 官方字幕探测未命中（%s），落回转写主线",
                 job["id"], str(e)[:150])
        return False
    cues = (sub or {}).get("cues") or []
    if not cues:
        log.info("ASR 任务 %s 无可用官方字幕轨，落回转写主线", job["id"])
        return False
    cues.sort(key=lambda c: c.get("start", 0))
    job["segments"] = [{"start": c["start"], "end": c["end"], "text": (c.get("text") or "").strip()}
                       for c in cues if (c.get("text") or "").strip()]
    if not job["segments"]:
        return False  # cues 全空文（罕见）：等同无字幕，落回转写主线
    job["detected_language"] = sub.get("lang")
    job["progress"] = {"download": 100, "transcribe": 100}
    if _cache_enabled():
        _cache_put_official(job, sub.get("video_id"))
    job["status"] = "completed"
    log.info("ASR 任务 %s 官方字幕直出：%d 条（%s，%s）",
             job["id"], len(job["segments"]), sub.get("kind"), sub.get("lang"))
    return True


def _pipeline_file(job, asr_engine):
    """上传文件管线（第409次）：无下载段，直接转写；结束回收临时文件。"""
    log.info("ASR 文件任务 %s 开始执行：file=%s lang=%s",
             job["id"], job.get("title"), job["language"])  # 第441次
    try:
        _check_cancel(job)  # 第513次：排队期间被取消即收场
        _transcribe(job, asr_engine, job["file_path"])
    except _JobCancelled as e:  # 第513次：抢占让位，info 级日志（非故障）
        job["status"] = "failed"
        job["error"] = str(e)
        log.info("ASR 任务 %s（文件源 %s）取消让位：%s",
                 job["id"], job.get("title", "?"), job["error"])
    except Exception as e:  # 模型/解码异常统一兜底记任务
        job["status"] = "failed"
        job["error"] = str(e)[:300]
        log.error("ASR 任务 %s（文件源 %s）失败：%s",
                  job["id"], job.get("title", "?"), job["error"])
    finally:
        job["finished_at"] = int(time.time())
        try:
            os.remove(job["file_path"])
        except OSError:
            pass


def _transcribe(job, asr_engine, audio_path, video_id=None):
    """转写共用段（URL/文件两源）：逐窗/整段消费、增量可见、完成写缓存。

    第439次（用户铁律：覆盖时间与识别结果时间是两个维度，禁止混用）：
    覆盖（coverage）= VAD 判定有人声、实际送转写的音频区间秒值数组，独立
    记录随轮询下发；识别结果段仅供字幕渲染；空洞判定与进度推进只看覆盖
    维度，绝不以结果段反推覆盖。
    2026-10-29 统一 transcribe.cpp 卡片驱动（core/asr_tc）：
    - 卡 vad=on（whisper/qwen3 内置口径）：silero VAD 出覆盖真值 → 切窗
      （≤卡 max_window_sec）逐窗转写（引擎中立循环，增量语义 after=N 不变）；
      空洞补转照旧（通用反幻觉启发过滤）。
    - 卡 vad=off（moss 内置口径）：coverage=全片 [0,duration]（不宣称无人声
      裁剪——无 VAD 边界），按时间均分切窗（≤卡 max_window_sec）逐窗转写；
      无 VAD 边界 → 空洞补转语义不适用（全片已覆盖）。固定时长切窗是内存
      防护而非 VAD 切分（整段单次 run 长音频会 OOM，见 2026-10-29 教训）。
    """
    job["status"] = "transcribing"
    _phase(job, "transcribing")  # 第441次：阶段打点（快照）
    _check_cancel(job)  # 第513次：模型加载前响应点（避免为已取消任务加载模型）
    handle, engine = asr_engine.ensure_loaded()
    card = handle.card
    # 一次解码供 VAD 与转写共用；16kHz float32 单声道，1h 音频约 230MB，
    #   与模型开销同量级可接受。
    audio = asr_tc.decode_audio_16k(audio_path)
    _check_cancel(job)
    duration = len(audio) / 16000
    job["duration"] = round(duration, 3)  # 第440次：真实解码时长入 job，随缓存条目落盘
    language = job["language"] or None
    if card["vad"] == "on":
        # VAD 覆盖真值（参数按卡）：VAD 判定无人声的区间不在覆盖内，主转写跳过
        coverage = asr_tc.vad_coverage(audio, card.get("vad_params"))
        _check_cancel(job)
        job["coverage"] = coverage  # 整体赋值；后续更新一律整体替换（快照并发安全）
        covered_total = sum(b - a for a, b in coverage)
        log.info("ASR 任务 %s VAD 覆盖：%d 区间 %.1fs / 音频 %.1fs（卡 %s）",
                 job["id"], len(coverage), covered_total, duration, card["name"])
        if not coverage:
            log.info("ASR 任务 %s 全程未检出人声，跳过主转写，直接补转空洞", job["id"])
        _windowed_segments(job, handle, audio, coverage, covered_total,
                           language=language)
        # 空洞补转：VAD 误判无人声的长间隙（BGM 重人声轻的营销号视频常态）
        #   强制转写一遍，补转区间并入覆盖——先补转再写缓存，缓存条目的
        #   覆盖必为终值。
        _fill_holes(job, handle, audio, coverage, language=language)
    else:
        # 卡 vad=off（moss 内置口径）：coverage=全片 [0,duration]（不宣称
        #   无人声裁剪——无 VAD 边界），按时间均分切窗（≤卡 max_window_sec）
        #   逐窗转写。2026-10-29 OOM 教训：1592s 整段单次 run 在 Vulkan 上
        #   out of memory（status 7，prefill 序列长度受限）——固定时长切窗
        #   是内存防护，不是 VAD 切分（用户裁定 moss 默认不用 VAD 不受影响：
        #   窗界与人声无关，静音照送）。注意 diarize 卡跨窗 speaker id 可能
        #   不一致（每次 run 独立聚类），长音频分离标签仅供参考。
        coverage = [[0.0, round(duration, 3)]]
        job["coverage"] = coverage
        log.info("ASR 任务 %s 无 VAD 时间窗切分（卡 %s vad=off，全片覆盖）："
                 "音频 %.1fs", job["id"], card["name"], duration)
        _windowed_segments(job, handle, audio, coverage, duration,
                           language=language)
    # 检测语言：引擎 run 顺带结果（moss 不支持检测返回空串，不覆盖已有值）
    if not job.get("detected_language"):
        job["detected_language"] = handle.last_language or None
    job["progress"]["transcribe"] = 100
    if _cache_enabled():
        if job.get("source") == "file":
            # 文件源无 video_id（key 为内容 SHA），engine 必须显式传——曾漏传
            # 写成空串，重传比对引擎标签失配、缓存永不命中（2026-10-29 修复）。
            _cache_put_key(job.get("cache_key"), job, engine=job["engine"])
        else:
            _cache_put(job, video_id)
    job["status"] = "completed"
    log.info("ASR 任务 %s 转写完成：%d 段，覆盖 %d 区间（%s）",
             job["id"], len(job["segments"]), len(job["coverage"]),
             job["detected_language"])


def _advance_progress(job, coverage, end):
    """进度按覆盖时间比例推进（段/窗 end 只是转写位置指示，不用于覆盖
    计算）：end 已越过的覆盖时长 ÷ 总覆盖时长。曾按「整区间完成」计数，
    vad=off 全片单区间时全程 0%、末窗才跳 100%，故改时间比例（区间内
    按已越过秒数计）。"""
    done = sum(max(0.0, min(end, b) - a) for a, b in coverage)
    total = sum(b - a for a, b in coverage)
    if total:
        job["progress"]["transcribe"] = round(done / total * 100)


def _windowed_segments(job, handle, audio, coverage, covered_total, language=None):
    """引擎中立窗口化批量循环（vad=on 卡）：切窗（asr_tc.split_windows，
    窗上限按卡 max_window_sec）逐窗调 handle.transcribe_window，段绝对时间
    直出，逐窗追加（after=N 增量语义不变，轮询端按窗可见）。"""
    max_sec = handle.card.get("max_window_sec") or 60.0
    windows = asr_tc.split_windows(coverage, audio, max_sec=max_sec)
    log.info("ASR 任务 %s 窗口化转写：%d 覆盖区间 → %d 窗（卡 %s，窗上限 %.0fs）",
             job["id"], len(coverage), len(windows), handle.card["name"], max_sec)
    next_log_mark = 300.0
    for a, b in windows:
        _check_cancel(job)  # 逐窗响应点（抢占让位出口；窗内不可中断）
        # 第572次方案A（用户裁定）：主窗失败重试一次。原实现单窗失败静默
        #   continue 留空洞，注释宣称「补转阶段会再试一次」——但补转只管
        #   VAD 空洞（≥30s 的覆盖间隙，_fill_holes），主窗属覆盖内区间，
        #   永不进补转 → 失败窗口整段缺字仍照常写缓存标 completed，重提
        #   命中坏缓存，永不自愈。修法：重试一次仍败 → 抛异常走
        #   _pipeline_url/_pipeline_file 统一 failed 收场（缓存写在
        #   _transcribe 末尾，异常自然跳过，坏缓存不落盘；第512次 failed
        #   可重提重试）。
        try:
            segs = handle.transcribe_window(audio, 16000, a, b, language=language)
        except Exception as e:
            log.warning("ASR 任务 %s 窗口转写失败 %.1f-%.1fs，重试一次：%s",
                        job["id"], a, b, e)
            try:
                segs = handle.transcribe_window(audio, 16000, a, b, language=language)
            except Exception as e2:
                raise RuntimeError(
                    f"窗口转写失败 {a:.1f}-{b:.1f}s（重试后仍败）:{e2}") from e2
        for s in segs:
            if job.get("cancel"):
                raise _JobCancelled()
            seg = {"start": round(s["start"], 3), "end": round(s["end"], 3),
                   "text": (s.get("text") or "").strip()}
            # 说话人透传（方案 D）：仅 diarize=on 卡返回可选 speaker（int ≥0），
            #   其余卡无该键，快照/缓存按原样序列化自然兼容
            if isinstance(s.get("speaker"), int) and s["speaker"] >= 0:
                seg["speaker"] = s["speaker"]
            # 合并窗含静音间隙，过通用反幻觉启发（评审 2026-10 §1.4），
            #   压静音段幻觉
            if seg["text"] and not _looks_hallucinated(seg["text"]):
                # 第573次：跨段连续重复合并——归一同文且时间相邻并入尾段
                #   不追加（主窗按时间序到达，尾段即时间前邻；只增不改已发
                #   段，after=N 增量协议不受影响，尾段 end 延伸由前端
                #   appendASRSubtitle 兜底）
                if not (job["segments"]
                        and asr_tc.try_merge_seg(job["segments"][-1], seg)):
                    job["segments"].append(seg)
        _advance_progress(job, coverage, b)
        while b >= next_log_mark:
            net = job.get("last_net") or {}
            log.info("ASR 任务 %s 转写进度：%d%% %d 段 已识别%.0f分钟 外联=%s",
                     job["id"], job["progress"]["transcribe"],
                     len(job["segments"]), next_log_mark / 60,
                     ("%s %s" % (net.get("action"), net.get("url", "")))
                     if net else "无")
            next_log_mark += 300.0


def _coverage_holes(coverage, duration):
    """覆盖维度算空洞：[0, duration] 中未被 coverage 覆盖且时长 ≥
    _HOLE_MIN_SEC 的连续区间。与识别结果段无关（两维度禁止混用）。
    duration 非正时无从计算，返回空。"""
    if not duration or duration <= 0:
        return []
    holes, pos = [], 0.0
    for a, b in sorted(coverage or []):
        if a - pos >= _HOLE_MIN_SEC:
            holes.append((pos, a))
        pos = max(pos, b)
    if duration - pos >= _HOLE_MIN_SEC:
        holes.append((pos, duration))
    return holes


def _fill_holes(job, handle, audio, coverage, language=None):
    """空洞补转：对覆盖空洞逐段强制转写；无论转出与否，补转区间
    并入覆盖（送过识别即覆盖）。覆盖只在结束时整体替换一次（快照并发安全）。
    补转段追加在主转写段之后（到达序≠时间序）：轮询批内排序与缓存条目
    排序已由第436/437次机制兜住，无需在此重排本体。
    反幻觉过滤走通用启发（空文本/连续重复串——评审 2026-10 §1.4）。"""
    _phase(job, "filling-holes")  # 第441次：阶段打点（快照）
    holes = _coverage_holes(coverage, len(audio) / 16000)
    if not holes:
        return
    log.info("ASR 任务 %s 空洞补转：%d 段（%s）",
             job["id"], len(holes),
             ", ".join(f"{a:.0f}-{b:.0f}s" for a, b in holes))
    added = 0
    for a, b in holes:
        _check_cancel(job)  # 逐空洞响应点
        try:
            segs = handle.transcribe_window(audio, 16000, a, b,
                                            language=language)
        except Exception as e:
            log.warning("ASR 任务 %s 补转失败 %.1f-%.1fs：%s",
                        job["id"], a, b, e)
            continue
        for s in segs:
            if job.get("cancel"):
                raise _JobCancelled()
            text = (s.get("text") or "").strip()
            # 通用幻觉过滤：空文本、近重复串（同字重复/同句复读）不收
            if not text or _looks_hallucinated(text):
                continue
            fill = {"start": round(float(s["start"]), 3),
                    "end": round(float(s["end"]), 3),
                    "text": text}
            # 说话人透传（方案 D）：与主路径同口径，可选字段语义
            if isinstance(s.get("speaker"), int) and s["speaker"] >= 0:
                fill["speaker"] = s["speaker"]
            # 第573次：同文时间相邻并入尾段（补转段到达序≠时间序，尾段比对
            #   是保守近似——宁可漏并，前端 appendASRSubtitle 兜底）
            if not (job["segments"]
                    and asr_tc.try_merge_seg(job["segments"][-1], fill)):
                job["segments"].append(fill)
            added += 1
    job["coverage"] = sorted(coverage + [[a, b] for a, b in holes])
    if added:
        log.info("ASR 任务 %s 空洞补转出 %d 段", job["id"], added)


def _download_hook(job):
    def hook(d):
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate")
            if total:
                job["progress"]["download"] = round(
                    d.get("downloaded_bytes", 0) / total * 100)
    return hook


def _find_tmp(tmpdir, job_id):
    """兜底：requested_downloads 缺 filepath 时按 id 前缀在临时目录定位。"""
    for name in sorted(os.listdir(tmpdir)):
        if name.startswith(job_id):
            return os.path.join(tmpdir, name)
    return None


# ---- 缓存（条目格式兼容 api/asr.py 的 multipart 缓存，管理界面可见） ----


def _cache_enabled():
    return (config.load().get("asr") or {}).get("cache", True)


def _norm_url(url):
    """第439次：URL 归一化——剥离跟踪/会话参数，只留视频身份做缓存 key。

    背景：B 站 URL 带 trackid（毫秒时间戳，每次不同）/spm_id_from/vd_source，
    整 URL SHA 作 key 缓存永不命中，同视频反复全量转写。规则（对齐扩展端
    makeVideoKey 语义）：B 站路径已含 BV/av/ep/ss 号，query 只保留 p（分 P）
    与 cid（合集定位）；YouTube watch 保留 v（youtu.be 短链取路径）；
    其余站点去 query+fragment 只留 host+path。路径尾部斜杠归一。
    """
    parts = urlsplit(url)
    host = parts.netloc.lower()
    qs = dict(parse_qsl(parts.query, keep_blank_values=True))
    keep, path = {}, parts.path.rstrip("/") or "/"
    if host.endswith("bilibili.com"):
        keep = {k: qs[k] for k in ("p", "cid") if k in qs}
    elif host.endswith("youtube.com"):
        if "v" in qs:
            keep = {"v": qs["v"]}
            path = "/watch"
    elif host.endswith("youtu.be"):
        pass  # 短链视频 id 即路径
    norm = host + path + (("?" + urlencode(keep)) if keep else "")
    return norm


def _cache_key(url):
    """缓存 key 为 site-vid slug（第440次引入；第441次用户裁定「你过虑了，
    ytdl有现成方案就用他的命名规则」——上半场的域名前缀/`--` collapse
    方案作废，回站点名形态）：文件名可读、视频号在文件名里可双向反查
    （slug 拼回站点 URL 即得视频页），取代整串 SHA（不可读不可反查）。
    命名与 yt-dlp make_archive_id（f'{ie_key.lower()} {video_id}'，B 站即
    bilibili BVxx）同规则，仅分隔符按文件名场景用 `-`。旧条目自然失效
    （孤儿文件管理页可见可清）。

    B 站：bilibili-BVxx[-pN][-cidN]（视频号 + 分 P 与合集定位，对齐
    makeVideoKey 语义；www./m. 子域与 b23.tv 展开后同归 bilibili，
    b23.tv 展开失败降级短码走通用分支）；YouTube：youtube-<v>（watch
    的 v 参数，shorts/embed 同取；youtu.be 短链 vid 即路径、归 youtube
    保同 key 命中）；其余站点：host（剥 www）+ path 安全化截断 +
    归一化 SHA 前 8 位防撞（非身份 slug，防不同页同名互覆）。
    """
    parts = urlsplit(url)
    host = parts.netloc.lower()
    if host.endswith("b23.tv"):
        try:
            url = bili_api.expand_short(url)
        except Exception as e:  # 展开失败：key 降级短码，不阻塞任务创建
            log.warning("b23.tv 短链展开失败，缓存 key 降级用短码：%s",
                        str(e)[:150])
        parts = urlsplit(url)
        host = parts.netloc.lower()
    qs = dict(parse_qsl(parts.query, keep_blank_values=True))
    if host.endswith("bilibili.com"):
        m = (re.search(r"/video/(BV[0-9A-Za-z]{10})", parts.path)
             or re.search(r"/video/(av\d+)", parts.path, re.IGNORECASE)
             or re.search(r"/bangumi/play/((?:ep|ss)\d+)", parts.path))
        if m:
            slug = "bilibili-" + m.group(1)
            if qs.get("p"):
                slug += "-p" + re.sub(r"\W", "", qs["p"], flags=re.ASCII)
            if qs.get("cid"):
                slug += "-cid" + re.sub(r"\W", "", qs["cid"], flags=re.ASCII)
            return slug
    elif host.endswith("youtube.com"):
        if qs.get("v"):
            return "youtube-" + qs["v"]
        m = re.search(r"/(?:shorts|embed|live)/([A-Za-z0-9_-]{5,})", parts.path)
        if m:
            return "youtube-" + m.group(1)
    elif host.endswith("youtu.be"):
        v = parts.path.lstrip("/").split("/")[0]
        if v:
            return "youtube-" + v  # 短域归 youtube：同视频同 key
    # 通用站点：host（剥 www）+ path 安全化截断 + 归一化 SHA8 防撞后缀
    norm = _norm_url(url)
    h = host[4:] if host.startswith("www.") else host
    p_seg = re.sub(r"[^A-Za-z0-9_-]", "_", unquote(parts.path)).strip("_-")[:60]
    return f"{h}-{p_seg or 'root'}-{hashlib.sha256(norm.encode('utf-8')).hexdigest()[:8]}"


def _cache_get_key(key, language, tag):
    """按现成 key 读缓存（第409次：文件任务用内容 SHA-256 做 key）。

    引擎粒度复用：条目须同 tag（transcribe-cpp/卡名，换卡即失效）——
    official（官方字幕直出）恒放行（来源无关引擎）。语言不同不复用。"""
    try:
        with open(os.path.join(ASR_CACHE_DIR, _safe_key(key) + ".json"),
                  "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    eng = data.get("engine")
    if eng != "official" and eng != tag:
        return None  # 引擎/档位不同不复用（同 api 层语义）
    if language and data.get("req_language") != language:
        return None
    if not data.get("segments"):
        return None  # 无时间戳的旧条目（如 qwen 写的）对 job 无用
    return data


def _cache_put(job, video_id):
    # 第440次：key 在 create() 时一次算好存 job["cache_key"]（b23.tv 短链
    #   只展开一次），写侧不再重复 _cache_key。
    _cache_put_key(job["cache_key"], job, video_id, engine=job["engine"])


def _cache_put_official(job, video_id):
    """官方字幕直出条目（第437次方案A）：engine=official 如实标注来源，
    读侧 _cache_get_key 同样放行——下次同 URL 秒级命中。"""
    _cache_put_key(job["cache_key"], job, video_id, engine="official")


def _cache_put_key(key, job, video_id=None, engine=None):
    # engine 必传（无默认值）：条目按引擎标签命中校验，空串条目永不命中——
    #   曾靠 "" 默认值掩盖了文件源漏传的调用点，2026-10-29 改强制显式。
    assert engine is not None, "cache_put_key 需显式 engine（transcribe-cpp/<卡> 或 official）"
    entry = {
        "key": key,
        "video_id": video_id,
        "engine": engine,
        "req_language": job["language"],
        "ts": int(time.time()),
        # 第440次：条目去 text（唯一消费方管理页 preview 改从 segments 拼，
        #   api/asr.py 同步）；加 duration 真实解码时长（命中恢复、快照透出）。
        "duration": job.get("duration"),
        "language": job["detected_language"],
        # 第436次：缓存条目段按 start 排序（whisper 幻觉期可能产出时间戳紊乱段）。
        #   只排条目副本、不动 job["segments"] 本体——轮询协议按追加序切片
        #   segs[after:]，完成时重排本体会使已发游标与切片错位（漏段/重复段）。
        "segments": sorted(job["segments"], key=lambda s: s.get("start", 0)),
        # 第439次：覆盖区间真值随条目保存（覆盖维度，独立于 segments）；
        #   命中任务恢复 coverage，扩展端据此精确算覆盖率决定是否续识别。
        "coverage": job.get("coverage") or None,
    }
    os.makedirs(ASR_CACHE_DIR, exist_ok=True)
    path = os.path.join(ASR_CACHE_DIR, _safe_key(key) + ".json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(entry, f, ensure_ascii=False)
