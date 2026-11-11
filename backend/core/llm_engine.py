"""LLM 引擎：llama.cpp llama-server 子进程管理。

- 启动：卡片 command 即权威，llama-server -hf <repo>:<quant> 自动下载/管理
  模型（hub 缓存 %USERPROFILE%/.cache/huggingface/hub）
- 源选择：llama.cpp 缓存清单（-cl）命中即 --offline 离线直启（-hf 或 -mu）；
  未命中再串行探测 hf 官方 → hf-mirror → fallback_url，选定首个可达源仅
  启动一次，失败如实上抛不换源（试错启动会在 hub 缓存制造
  *.downloadInProgress 残骸）。离线 -hf 不带 --offline 会因联网解析 commit
  失败而加载断言崩溃（b10964/b11429 实测同病），故缓存命中必带 --offline
- 生命周期：resident（Flask 启动即后台拉起）/ on-demand（首请求拉起 + 空闲 idle_timeout 退出）
- backend 对外反代其 /v1/*；llm 实例 7788、translate_llm 实例 7789（翻译
  专用，与对话 LLM 分开启停，互不牵连）
- 多实例隔离：pid 文件按内部端口命名（.llama-server-<port>.pid），孤儿清场
  按监听端口定位占用者并核验进程名——各实例只清自己端口的残留，互不误伤
- b10964+ 包结构：llama-server.exe 为薄启动器，实现在 llama-server-impl.dll
"""

import collections
import logging
import os
import re
import shlex
import subprocess
import threading
import time
import urllib.request

import config

log = logging.getLogger(__name__)

# pid 文件治理：后端退出走 atexit 自动停机；被强杀/断电等未及清理时，
# 下次 start() 读 pid 文件先行终止残留 llama-server，防端口双占。
# 文件名含内部端口（_pid_file），llm/translate_llm 两实例各管各的。

# 卡片 command 中「带值旗标」白名单——用于 --flag=value 预拆与带值消费；
# --host/--port/-c 强制覆盖为配置值（后端反代依赖），其余（含 -m/--mmproj/
# -hf 等模型旗标）一律保留命令声明值原样透传（模型交 llama.cpp 自管，
# 引擎不注入任何模型路径）。
_CMD_VALUE_FLAGS = {"-m", "--model", "--mmproj", "--host", "--port",
                    "-c", "--ctx-size", "--temp", "--top-p", "--top-k",
                    "--min-p", "--repeat-penalty", "-np", "--parallel"}

# 三源重试链的镜像端点（llama.cpp 读 MODEL_ENDPOINT 重定向 repo 解析请求）
_HF_MIRROR = "https://hf-mirror.com/"

# 三源探测端点（先探测后启动；repo 存在性走 API 端点，比整仓下载轻量）
_HF_API = "https://huggingface.co/api/models/"
_HF_MIRROR_API = "https://hf-mirror.com/api/models/"

# llama.cpp 缓存清单（-cl）条目行：`   1. org/name:Q4_K_M` 或直链 URL——整行
# 单 token（允许行首序号）且含 "/"（repo id 与 URL 均含）才认作条目
_CL_ENTRY_RE = re.compile(r"^\s*(?:\d+\.\s*)?(\S+)\s*$")
# 缓存清单 TTL（秒）：status 轮询 installed 高频，复用防频繁起子进程；
# 预下载线程结束后主动失效
_CACHE_LIST_TTL = 10


# 直连探测 opener：屏蔽系统/环境代理。探测必须反映 llama-server（cpp-httplib
# 不走系统代理）的真实可达性——否则本机代理在跑而 llama-server 直连不通时，
# 探测误判可选，拉起即崩溃（2026-10-23 实测：urllib 经系统代理探测 hf 通，
# llama-server 直连失败）
_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _probe_http_ok(url, timeout=6):
    """单 URL 可达性探测——GET + Range: bytes=0-0（API 端点忽略 Range 返
    200；直链只取首分片，防整文件下载），200/206 即可达。强制直连
    （ProxyHandler({})），代理可达≠直连可达，只认 llama-server 视角。"""
    req = urllib.request.Request(url, headers={
        "User-Agent": "VocabRadar-backend/1.0",
        "Range": "bytes=0-0",
    })
    try:
        with _NO_PROXY_OPENER.open(req, timeout=timeout) as r:
            return r.status in (200, 206)
    except Exception:
        return False

# -hf 的等价长形式（_swap_hf_to_url 识别用；llama.cpp -hf/-hfr/--hf-repo 同义）
_HF_REPO_FLAGS = {"-hf", "-hfr", "--hf-repo"}


def _pid_file(cfg):
    """pid 文件路径：按内部端口命名（.llama-server-<port>.pid），llm 与
    translate_llm 两实例各写各读，互不误伤。"""
    return os.path.join(config.BASE_DIR, f".llama-server-{cfg.get('port', 7788)}.pid")


def _hub_cache_dir():
    """hf-cache.cpp 同序解析 hub 缓存根：LLAMA_CACHE →
    HF_HUB_CACHE → HUGGINGFACE_HUB_CACHE → HF_HOME(+hub) →
    XDG_CACHE_HOME(+huggingface/hub) → USERPROFILE(+.cache/huggingface/hub)。"""
    env = os.environ
    for k in ("LLAMA_CACHE", "HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE"):
        v = env.get(k)
        if v:
            return v
    v = env.get("HF_HOME")
    if v:
        return os.path.join(v, "hub")
    v = env.get("XDG_CACHE_HOME")
    if v:
        return os.path.join(v, "huggingface", "hub")
    return os.path.join(os.environ.get("USERPROFILE") or os.path.expanduser("~"),
                        ".cache", "huggingface", "hub")


def _repo_cache_path(repo):
    """hf_repo（org/name）→ hub 缓存目录 models--<org>--<name> 实际路径；
    不存在返回 None。目录名匹配大小写不敏感（用户手改 hf_repo 大小写不误判）。"""
    org, _, name = str(repo or "").strip().strip("/").partition("/")
    if not org or not name:
        return None
    root = _hub_cache_dir()
    target = f"models--{org}--{name}".casefold()
    try:
        for e in os.scandir(root):
            if e.name.casefold() == target and e.is_dir():
                return e.path
    except OSError:
        pass
    return None


def _repo_cache_bytes(repo):
    """单 repo 的 hub 缓存字节量（目录不存在返回 0）——手动预下载的进度
    分母用 repo_info 元数据字节数，分子扫本 repo 目录（含 .incomplete 半成品，
    下载中即占位），与 llama.cpp 下载进度同口径。计数用 lstat 递归：hub 1.x
    Python 侧新布局文件直落 snapshots/（blobs 空），llama.cpp 旧布局 blobs 实
    文件 + snapshots 符号链接——lstat 对链接只计链接本身，两种布局不重不漏。"""
    path = _repo_cache_path(repo)
    if not path:
        return 0
    total = 0
    for dirpath, _dirs, files in os.walk(path):
        for f in files:
            try:
                total += os.lstat(os.path.join(dirpath, f)).st_size
            except OSError:
                continue
    return total


def _card_hf_args(card):
    """从卡片解析下载要素 (repo, quant, want_mmproj)：hf_repo 优先，缺则从
    command 的 -hf/-hfr/--hf-repo 值取（值形如 org/repo[:quant]）；
    want_mmproj=命令未显式 --no-mmproj（视觉卡随模型一并下 mmproj，
    对齐 llama.cpp -hf 行为）。"""
    repo = str((card or {}).get("hf_repo") or "").strip()
    quant, want_mmproj = "", "--no-mmproj" not in str((card or {}).get("command") or "")
    try:
        tokens = shlex.split(str((card or {}).get("command") or ""), posix=False)
    except ValueError:
        tokens = []
    i = 1  # parts[0] 是可执行文件名
    while i < len(tokens):
        tok = tokens[i].strip().strip('"').strip("'")
        if tok.lower() in ("-hf", "-hfr", "--hf-repo") and i + 1 < len(tokens):
            val = tokens[i + 1].strip().strip('"').strip("'")
            if not repo:
                repo = val.partition(":")[0]
            quant = val.partition(":")[2]
            i += 2
            continue
        if tok.lower().startswith(("-hf=", "-hfr=", "--hf-repo=")):
            val = tok.partition("=")[2].strip('"').strip("'")
            if not repo:
                repo = val.partition(":")[0]
            quant = val.partition(":")[2]
        i += 1
    return repo, quant, want_mmproj


def _cache_has_repo(entries, repo, quant):
    """缓存清单是否含 repo[:quant]（-cl 条目形如 org/name[:quant]）。声明
    quant 时须精确命中 repo:quant——快照缺该 quant 文件时离线必失败，宁可
    误判未装走在线链；未声明 quant（-hf 交 llama.cpp 自选）命中裸 repo 或
    任一 quant 条目即可。"""
    if not entries or not repo:
        return False
    low = {e.lower() for e in entries}
    r = str(repo).strip().strip("/").lower()
    if not r:
        return False
    q = str(quant or "").strip().lower()
    return f"{r}:{q}" in low if q else r in low or any(e.startswith(r + ":") for e in low)


def _cache_has_url(entries, url, mmproj_url=""):
    """缓存清单是否含直链（-mu 下载在 -cl 清单按 URL 记名）。mmproj_url
    非空时一并核验——缺 mmproj 的离线直启对视觉卡不完整，宁走在线补齐。"""
    if not entries or not url:
        return False
    low = {e.lower() for e in entries}
    return url.lower() in low and (not mmproj_url or mmproj_url.lower() in low)


def _sibling_field(s, key):
    """repo 文件条目取字段：新版 huggingface_hub 是 RepoSibling 属性，
    旧版/某些路径是 dict——两种形态都兼容。"""
    v = getattr(s, key, None)
    if v is None and isinstance(s, dict):
        v = s.get(key)
    return v


def _select_repo_files(siblings, quant, want_mmproj):
    """从 repo 文件清单挑要下的 GGUF：quant 精确匹配文件名尾段（含分片
    -00001-of-00002 形态）；无 quant 只下 mmproj（避免整仓误下）。返回
    (files, expected_bytes)。"""
    files, expected = [], 0
    quant_pat = (re.compile(r"(?:^|[-_.])" + re.escape(quant.lower())
                            + r"(?:\.gguf|-000\d+-of-\d+\.gguf)$")
                 if quant else None)
    for s in siblings or []:
        fn = str(_sibling_field(s, "rfilename") or "")
        base = fn.rsplit("/", 1)[-1].lower()
        if not base.endswith(".gguf"):
            continue
        size = int(_sibling_field(s, "size") or 0)
        if "mmproj" in base:
            if want_mmproj:  # mmproj 与 quant 无关，视觉卡才下
                files.append(fn)
                expected += size
            continue
        if quant_pat is not None and quant_pat.search(base):
            files.append(fn)
            expected += size
    return files, expected


def _hub_cache_bytes():
    """hub 缓存根下全部模型目录字节总量（无根目录返回 None）。

    start() 等待期每轮取一次：大小变化=下载活动进行中，据此延长健康等待
    超时（首次自动下载体积大；\r 进度条不产生换行，输出行检测不可用，
    改量测缓存体积）。仅元数据遍历，毫秒级开销。计数用 lstat 递归——
    hub 1.x Python 侧新布局文件直落 snapshots/（blobs 空），llama.cpp 旧
    布局 blobs 实文件 + snapshots 符号链接，lstat 两种布局都不重不漏。"""
    root = _hub_cache_dir()
    total = 0
    try:
        entries = list(os.scandir(root))
    except OSError:
        return None
    for e in entries:
        if not e.is_dir() or not e.name.startswith("models--"):
            continue
        for dirpath, _dirs, files in os.walk(e.path):
            for f in files:
                try:
                    total += os.lstat(os.path.join(dirpath, f)).st_size
                except OSError:
                    continue
    return total


def _fmt_bytes(n):
    """字节量人读格式（日志用）。"""
    v, unit = float(n or 0), ["B", "KB", "MB", "GB"]
    i = 0
    while v >= 1024 and i < len(unit) - 1:
        v /= 1024
        i += 1
    return f"{v:.1f}{unit[i]}"


def _pid_alive_is_llama(pid):
    """pid 复用防护：确认该 pid 当前进程名含 llama 才动手，防误伤复用 pid 的新进程。"""
    try:
        if os.name == "nt":
            out = subprocess.run(
                ["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"],
                capture_output=True, text=True, timeout=5,
                creationflags=subprocess.CREATE_NO_WINDOW).stdout or ""
            return "llama" in out.lower()
        with open(f"/proc/{pid}/comm", "r", encoding="utf-8", errors="replace") as f:
            return "llama" in (f.read() or "").lower()
    except Exception:
        return False


def _kill_stale_pid(self):
    """拉起前清场：读本实例 pid 文件，进程名核验通过则终止残留 llama-server，
    随后删 pid 文件。文件按内部端口命名，多实例互不误读。"""
    pid_file = _pid_file(self.cfg)
    try:
        with open(pid_file, "r", encoding="utf-8") as f:
            pid = int((f.read() or "").strip())
    except (OSError, ValueError):
        return
    if pid > 0 and _pid_alive_is_llama(pid):
        log.info(f"发现残留 llama-server（pid={pid}），先行终止")
        try:
            os.kill(pid, 9)  # Windows 上映射 TerminateProcess
        except OSError as e:
            log.warning(f"终止残留进程 pid={pid} 失败：{e}")
    try:
        os.remove(pid_file)
    except OSError:
        pass


def _kill_port_occupants(self):
    """端口兜底清场：pid 文件可能与活进程脱钩（正常停机清除后进程未死、
    强杀后未及写入），孤儿 llama-server 占住本实例端口后新实例 bind 不上。
    按监听端口定位占用者并核验进程名后终止——只清自己端口的，多实例
    （llm 7788 / translate_llm 7789）互不误伤。无 netstat/lsof/ss 可用时
    跳过（端口冲突会在启动时报错，不遮蔽）。"""
    port = str(self.cfg.get("port", 7788))
    pids = []
    try:
        if os.name == "nt":
            out = subprocess.run(["netstat", "-ano", "-p", "tcp"],
                                 capture_output=True, text=True, timeout=10,
                                 creationflags=subprocess.CREATE_NO_WINDOW).stdout or ""
            for line in out.splitlines():
                cols = line.split()
                # TCP  127.0.0.1:7788  0.0.0.0:0  LISTENING  <pid>（[::]:7788 同列）
                if (len(cols) >= 5 and cols[3].upper() == "LISTENING"
                        and cols[1].rsplit(":", 1)[-1] == port
                        and cols[4].isdigit()):
                    pids.append(int(cols[4]))
        else:
            out = subprocess.run(["lsof", "-ti", f"tcp:{port}", "-sTCP:LISTEN"],
                                 capture_output=True, text=True, timeout=10).stdout or ""
            pids = [int(p) for p in out.split() if p.strip().isdigit()]
            if not pids:  # lsof 缺席再试 ss（-p 需同进程权限才可见 pid）
                out = subprocess.run(["ss", "-ltnpH", f"sport = :{port}"],
                                     capture_output=True, text=True,
                                     timeout=10).stdout or ""
                pids = [int(m) for m in re.findall(r"pid=(\d+)", out)]
    except Exception as e:
        log.warning(f"扫描端口 {port} 占用进程失败：{e}")
        return
    for pid in pids:
        if not _pid_alive_is_llama(pid):
            continue
        log.info(f"发现 llama-server 占用端口 {port}（pid={pid}），先行终止")
        try:
            os.kill(pid, 9)  # Windows 上映射 TerminateProcess
        except OSError as e:
            log.warning(f"终止进程 pid={pid} 失败：{e}")


def _clean_download_stale():
    """清理 hub 缓存中的 *.downloadInProgress 下载残骸——失败启动在 blobs
    留下的半成品，Windows 上与同名正式 blob rename 冲突。调用时机在
    _kill_orphan_llama 清场之后，无并发写者，删除安全；下次下载从头重建该分片。"""
    root = _hub_cache_dir()
    try:
        entries = list(os.scandir(root))
    except OSError:
        return
    for e in entries:
        if not e.is_dir() or not e.name.startswith("models--"):
            continue
        blobs = os.path.join(e.path, "blobs")
        try:
            for b in os.scandir(blobs):
                if b.is_file() and b.name.endswith(".downloadInProgress"):
                    try:
                        os.remove(b.path)
                        log.info(f"清理下载残骸：{b.path}")
                    except OSError as ex:
                        log.warning(f"清理下载残骸失败 {b.path}：{ex}")
        except OSError:
            continue


class LlmEngine:
    """llama-server 进程属主。实例挂在 app.extensions['engines']（唯一属主）。"""

    def __init__(self, cfg, section="llm"):
        self.cfg = cfg or {}
        self.section = section  # config 段名（llm / translate_llm）：stopped 持久化落点，
        # 翻译实例不写对话 LLM 段（此前硬编码 "llm"，translate_llm 关停会误伤对话引擎）
        self.proc = None
        self.lock = threading.Lock()
        self._starting = False  # start() 健康等待期间为 True，idle_watch 须避让
        # 手动停机标志——stop() 置位、start() 解除；置位期间惰性拉起点
        # （api/llm.py 反代、core/ocr.py LLM 识别）不得自动拉起。
        # 从 config <llm>.stopped 恢复：默认 False（默认随用随拉，
        # 20261101 裁定），仅管理页显式关停持久化 true 拦截
        self._manual_stop = bool(self.cfg.get("stopped"))
        self.inflight = 0       # 活跃请求数（on-demand 防推理中被空闲误杀）
        self.last_used = time.time()
        # 最近输出环形缓冲（启动即退出报错附证据，不遮蔽失败原因）
        self._last_lines = collections.deque(maxlen=8)
        # 手动预下载状态（管理页「下载」按钮）：卡片名 -> {state, progress, source, error}
        self._downloads = {}
        # llama.cpp 缓存清单 TTL 缓存 (时刻, 条目集)：-cl 子进程结果复用
        self._cl_cache = None
        if self.cfg.get("mode", "resident") == "on-demand":
            threading.Thread(target=self._idle_watch, daemon=True).start()

    # ---- 状态与路径 ----

    def status(self):
        # running 以 /health 200 为准（进程存活不等于能服务：下载/加载模型期
        # 活着但未监听/503）；活着未就绪=starting 三态。model=当前生效卡名
        # （llm.model 未选时回落首卡，与 start() 实际拉起的模型一致）。
        alive = self.proc is not None and self.proc.poll() is None
        running = alive and self._health_ok()
        card = self.current_card()
        return {
            "running": running,
            "starting": alive and not running,  # 启动中（进程活但 /health 未 200）
            "engine": self.cfg.get("engine", "llamacpp"),
            "mode": self.cfg.get("mode", "resident"),
            "port": self.cfg.get("port", 7788),
            "parallel": self._parallel(),        # 并行槽位（-np，管理页设定）
            "model": str((card or {}).get("name") or ""),  # 生效卡名（总览页模型列）
            "cards": self.list_cards(),            # 卡片只读清单（管理页展示）
            "manual_stop": self._manual_stop,      # 手动停机中（惰性拉起被抑制）
        }

    def _health_ok(self):
        """探活 /health——200 才算真的能服务（加载模型期 503、下载期未监听
        均不算）；status() 三态与 start() 幂等判定共用。"""
        try:
            with urllib.request.urlopen(self.base_url() + "/health", timeout=0.8) as r:
                return r.status == 200
        except Exception:
            return False

    def base_url(self):
        return f"http://127.0.0.1:{self.cfg.get('port', 7788)}"

    def server_path(self):
        """定位 llama-server 可执行文件；排除 -impl.dll（薄启动器结构的实现库）。"""
        cands = []
        for root, _dirs, files in os.walk(config.BIN_DIR):
            for f in files:
                if f.startswith("llama-server"):
                    cands.append(os.path.join(root, f))
        exact = f"llama-server{'.exe' if os.name == 'nt' else ''}"
        hit = next((h for h in cands if os.path.basename(h) == exact), None)
        if hit:
            return hit
        return next((h for h in cands
                     if os.path.splitext(h)[1] not in (".dll", ".so", ".dylib")), None)

    def _cached_entries(self):
        """llama.cpp 缓存清单（`llama-server -cl`，llama.cpp 自己的可用性视角）：
        条目集合（repo[:quant] 或直链 URL），TTL 内复用。exe 缺失或执行失败
        返回 None，调用方降级目录判定——不遮蔽、不断链。"""
        now = time.time()
        if self._cl_cache and now - self._cl_cache[0] < _CACHE_LIST_TTL:
            return self._cl_cache[1]
        exe = self.server_path()
        if not exe:
            return None
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        try:
            out = subprocess.run([exe, "-cl"], capture_output=True, timeout=15,
                                 creationflags=flags)
            if out.returncode != 0:
                raise RuntimeError(f"exit {out.returncode}")
        except Exception as e:
            log.warning("读取 llama-server 缓存清单失败（%s），退回目录判定", e)
            return None
        entries = set()
        for line in (out.stdout or b"").decode("utf-8", "replace").splitlines():
            m = _CL_ENTRY_RE.match(line)
            if m and "/" in m.group(1):
                entries.add(m.group(1))
        self._cl_cache = (now, entries)
        return entries

    def current_card(self):
        """当前生效卡片——llm.model 为卡片名（匹配 cards[].name），
        未命中或为空回落首卡；无卡片返回 None（start() 报错）。
        translate 的卡片级翻译提示词模板（translate_prompt）亦经此读取。"""
        cards = [c for c in (self.cfg.get("cards") or []) if isinstance(c, dict)]
        chosen = (self.cfg.get("model") or "").strip().lower()
        if chosen:
            hit = next((c for c in cards
                        if str(c.get("name") or "").strip().lower() == chosen), None)
            if hit:
                return hit
            log.warning("llm.model=%r 未命中卡片名，回落首卡", chosen)
        return cards[0] if cards else None

    def card_installed(self, card):
        """installed 判定=llama.cpp 缓存清单（-cl 权威视角）含该卡模型：
        repo[:quant] 条目或 fallback_url 直链条目（want_mmproj 时连 mmproj
        一并核验）。残缺下载目录不再误报已装；清单不可得退回目录存在判定
        （旧口径，宁滥勿缺）。"""
        repo, quant, want_mmproj = _card_hf_args(card)
        if not repo:
            return False
        entries = self._cached_entries()
        if entries is not None:
            fb = str((card or {}).get("fallback_url") or "").strip()
            fb_mmproj = str((card or {}).get("fallback_mmproj_url") or "").strip()
            return (_cache_has_repo(entries, repo, quant)
                    or _cache_has_url(entries, fb, fb_mmproj if want_mmproj else ""))
        return _repo_cache_path(repo) is not None

    def list_cards(self):
        """卡片只读清单（管理页展示数据源）：name/desc/installed。"""
        out = []
        for c in (self.cfg.get("cards") or []):
            if not isinstance(c, dict):
                continue
            out.append({"name": str(c.get("name") or ""),
                        "desc": str(c.get("desc") or ""),
                        "installed": self.card_installed(c)})
        return out

    # ---- 手动预下载（管理页卡片「下载」按钮；llama.cpp 自管下载的补充——
    #      不切默认卡也可提前把权重拉进 hub 缓存，启动时缓存命中离线直启） ----

    def download_state(self, card_name):
        """卡片下载状态（无记录返回 None）。"""
        return self._downloads.get(str(card_name or ""))

    def start_card_download(self, card):
        """后台预下载卡片模型进 HF hub 缓存（hf → hf-mirror 双源，对齐启动
        探测链；cache_dir 与 llama.cpp 同根，启动即缓存命中）。幂等：进行中
        重复触发返回现状不另起线程。返回状态 dict 快照。"""
        name = str((card or {}).get("name") or "")
        cur = self._downloads.get(name)
        if cur and cur.get("state") == "running":
            return dict(cur)
        state = {"state": "running", "progress": 0, "source": "", "error": ""}
        self._downloads[name] = state
        threading.Thread(target=self._download_worker, args=(dict(card), state),
                         daemon=True).start()
        return dict(state)

    def _download_worker(self, card, state):
        """下载线程体：挑文件 → 双源下载（官方失败转 hf-mirror）→ 看门线程
        按 repo 缓存增量报进度。失败如实写 state 不抛出（管理页轮询可见）。"""
        from huggingface_hub import HfApi

        name = str(card.get("name") or "")
        repo, quant, want_mmproj = _card_hf_args(card)
        try:
            if not repo:
                raise RuntimeError("卡片未配置 hf_repo 且 command 不含 -hf，无法定位下载仓库")
            api = HfApi()
            source = "hf"
            try:
                info = api.model_info(repo, files_metadata=True)
            except Exception as e:
                api = HfApi(endpoint=_HF_MIRROR.rstrip("/"))
                info = api.model_info(repo, files_metadata=True)
                source = "hf-mirror"
                log.info("卡片 %s 预下载：hf 官方源不可达（%s），转 hf-mirror", name, str(e)[:120])
            files, expected = _select_repo_files(info.siblings, quant, want_mmproj)
            if not files:
                raise RuntimeError(
                    f"仓库 {repo} 中未匹配到可下载文件"
                    + (f"（quant={quant}）" if quant else "（卡片未声明 quant，且无 mmproj）"))
            state["source"] = source
            log.info("卡片 %s 开始预下载（%s 源，%d 个文件，约 %s）：%s",
                     name, source, len(files), _fmt_bytes(expected) if expected else "?", repo)
            stop = threading.Event()
            if expected > 0:
                def _watch():
                    while not stop.wait(1.0):
                        done = _repo_cache_bytes(repo)
                        state["progress"] = min(99, round(done / expected * 100))
                threading.Thread(target=_watch, daemon=True).start()
            try:
                for fn in files:
                    api.hf_hub_download(repo_id=repo, filename=fn,
                                        cache_dir=_hub_cache_dir())
            finally:
                stop.set()
            state.update(state="done", progress=100)
            log.info("卡片 %s 预下载完成（%s 源）", name, source)
        except Exception as e:
            state.update(state="failed", error=str(e)[:300])
            log.warning("卡片 %s 预下载失败：%s", name, str(e)[:300])
            if not state.get("source"):
                # 双源都进不去时给出可读指引（直链兜底仅启动链支持）
                log.warning("提示：hf 与 hf-mirror 均不可达或仓库无法访问；"
                            "fallback_url 直链兜底只在 llama-server 启动链生效")
        self._cl_cache = None  # 预下载落盘（成败皆然）缓存清单即失效，installed/离线直启即时刷新

    def _parallel(self):
        """llama-server 并行槽位数（-np）：配置值，下限 1，默认 config.DEFAULT_SLOTS
        （并行路数唯一出处，与 asr.job_slots 共用）。"""
        try:
            return max(1, int(self.cfg.get("parallel", config.DEFAULT_SLOTS)))
        except (TypeError, ValueError):
            return config.DEFAULT_SLOTS

    def _ctx_total(self):
        """注入 llama-server 的总 ctx：配置 ctx × 并行槽位（llama-server 把
        总 ctx 均分各槽，放大后每槽上下文=配置 ctx；显存随总 ctx 增长）。"""
        try:
            ctx = int(self.cfg.get("ctx", 16384))
        except (TypeError, ValueError):
            ctx = 16384
        return ctx * self._parallel()

    def _command_argv(self, card, exe):
        """解析卡片 command 为启动 argv——卡片命令即权威，模型交 llama.cpp
        自管（-hf 自动下载/缓存命中离线可用），引擎不注入模型路径。

        规则：argv[0] 忽略（统一用引擎自定位 exe，保证 GPU 版二进制）；
        --host/--port/--ctx-size/-np 强制配置值（后端反代依赖；ctx 按
        parallel 放大注入——llama-server 把总 ctx 均分各槽，ctx×np 后每槽
        上下文=配置 ctx）；--jinja/--parallel 缺失追加（reasoning_content
        链路依赖 / 并发槽位默认 2=DEFAULT_SLOTS）；-m/--mmproj/-hf 等模型旗标与 --temp
        等采样旗标一律保留命令声明值，仅采样在命令未含时按 card.sampling
        注入；其余旗标逐 token 透传。command 空/解析失败返回 None，调用方报错。"""
        raw = str((card or {}).get("command") or "").strip()
        if not raw:
            return None
        try:
            tokens = shlex.split(raw, posix=False)
        except ValueError as e:
            log.warning("卡片 command 解析失败（%s），回落内置模板：%r", e, raw)
            return None
        # posix=False 保留引号于 token 内（Windows 路径反斜杠安全），此处剥引号
        tokens = [t[1:-1] if len(t) >= 2 and t[0] == t[-1] and t[0] in "\"'" else t
                  for t in tokens]
        tokens = [t for t in tokens if t]
        if len(tokens) < 2:  # 除可执行名外无任何旗标，无解析价值
            return None
        argv, seen = [exe], set()
        i = 1
        while i < len(tokens):
            t = tokens[i]
            low = t.lower()
            if low.startswith("--") and "=" in t:  # --flag=value 预拆为两 token 统一处理
                flag, _, val = t.partition("=")
                flag = flag.lower()
                val = val[1:-1] if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'" else val
                if flag in _CMD_VALUE_FLAGS:
                    tokens[i:i + 1] = [flag, val]
                    continue
            if low in _CMD_VALUE_FLAGS:
                seen.add(low)
                if low == "--host":
                    argv += [low, "127.0.0.1"]
                elif low == "--port":
                    argv += [low, str(self.cfg.get("port", 7788))]
                elif low in ("-c", "--ctx-size"):
                    # ctx 自动放大：llama-server 把总 ctx 均分各槽，注入
                    # ctx×np 后每槽上下文=配置 ctx（用户裁定 2026-10-14）
                    argv += [low, str(self._ctx_total())]
                elif low in ("-np", "--parallel"):
                    argv += [low, str(self._parallel())]
                elif i + 1 < len(tokens):  # 模型/采样旗标：一律保留命令声明值
                    argv += [low, tokens[i + 1]]
                else:
                    log.warning("卡片 command 旗标 %s 缺值，已丢弃", low)
                i += 2
            else:
                seen.add(low)
                argv.append(t)
                i += 1
        if "--jinja" not in seen:
            argv += ["--jinja"]
        # 并发槽位缺失追加：-np 不在卡片命令时按配置注入（默认 4）
        if "-np" not in seen and "--parallel" not in seen:
            argv += ["--parallel", str(self._parallel())]
        # 命令未声明的采样旗标按 card.sampling 注入
        smp = (card or {}).get("sampling")
        if isinstance(smp, dict):
            for flag, key in (("--temp", "temperature"), ("--top-p", "top_p"),
                              ("--top-k", "top_k"), ("--min-p", "min_p"),
                              ("--repeat-penalty", "repeat_penalty")):
                if key in smp and flag not in seen:
                    argv += [flag, str(smp[key])]
        return argv

    # ---- 生命周期 ----

    def _pick_source(self, card, args):
        """启动前选定源：llama.cpp 缓存清单（-cl）离线直启优先，未命中再串行
        探测三个在线源，选定首个可用源后仅启动一次，失败如实上抛不换源
        （逐源试错启动会在 hub 缓存制造 *.downloadInProgress 残骸）。
        返回 (tag, env, argv)：
        - 清单含 repo[:quant]：-hf + --offline 离线直启（-cl 是 llama.cpp 自己
          的可用性视角，断网不误判；离线 -hf 不带 --offline 会因联网解析
          commit 失败而加载断言崩溃，b10964/b11429 实测三起同因）
        - 清单含 fallback_url（want_mmproj 时连 mmproj 一并核验）：-mu(+ -mmu)
          + --offline 离线直启
        - hf 官方 API 可达：原命令（-hf 官方源）
        - hf-mirror API 可达：MODEL_ENDPOINT 指向镜像（llama.cpp 读它重定向）
        - fallback_url 直链可达：-hf 换 -mu（多模态卡加 -mmu）
        全不可达：RuntimeError 附各源探测结果。"""
        repo, quant, want_mmproj = _card_hf_args(card)
        fb = str(card.get("fallback_url") or "").strip()
        fb_mmproj = str(card.get("fallback_mmproj_url") or "").strip()
        entries = self._cached_entries()
        if entries is not None:
            if _cache_has_repo(entries, repo, quant):
                log.info("hub 缓存命中 %s，离线直启（--offline，不探测）",
                         f"{repo}:{quant}" if quant else repo)
                return "hf缓存", None, (args if "--offline" in args
                                        else args + ["--offline"])
            if fb and _cache_has_url(entries, fb, fb_mmproj if want_mmproj else ""):
                args3 = self._swap_hf_to_url(args, fb, fb_mmproj if want_mmproj else "")
                if args3 is not None:
                    log.info("fallback_url 缓存命中，离线直启（--offline，不探测）")
                    if "--offline" not in args3:
                        args3.append("--offline")
                    return "fallback_url缓存", None, args3
                log.warning("fallback_url 缓存命中但 command 未含 -hf，无法改写 -mu，落在线链")
            # 清单在手但两种缓存皆未命中：不可能离线直启，落在线三源链
        elif _repo_cache_path(repo) is not None:
            # -cl 不可得（exe 缺失/执行失败）退回目录存在判定（旧口径），宁误判不断链
            log.info("hub 缓存目录命中 %s（-cl 清单不可得，退回目录判定）", repo)
            return "hf", None, args
        misses = []
        if _probe_http_ok(_HF_API + repo):
            return "hf", None, args
        misses.append("hf 官方源不可达")
        if _probe_http_ok(_HF_MIRROR_API + repo):
            log.info("hf 官方源不可达，hf-mirror 可达，选定镜像源")
            return "hf-mirror", dict(os.environ, MODEL_ENDPOINT=_HF_MIRROR), args
        misses.append("hf-mirror 不可达")
        if not fb:
            misses.append("未配置 fallback_url")
        else:
            args3 = self._swap_hf_to_url(args, fb, fb_mmproj if want_mmproj else "")
            if args3 is None:
                misses.append("卡片 command 未含 -hf，无法改写为 fallback_url 直链")
            elif _probe_http_ok(fb):
                log.info("hf/hf-mirror 均不可达，fallback_url 直链可达，选定直链源")
                return "fallback_url", None, args3
            else:
                misses.append("fallback_url 不可达")
        hint = ("；llama.cpp 缓存中亦无该模型（-cl 清单视角），无法离线直启"
                if entries is not None else "")
        raise RuntimeError("三个下载源均不可达：" + "；".join(misses) + hint)

    def start(self, timeout=180):
        """拉起 llama-server 并等 /health 就绪（幂等，可并发调用）。

        ①缓存离线直启优先、未命中再探测三源选定启动（_pick_source），失败如实上抛不换源；
        ②幂等判定以 /health 200 为准，进程活着但未就绪（加载中）不算成功，
        清场走完整拉起；③启动中并发 start() 让位等待首个拉起结束再判成败
        （防双 Popen 双占端口、防假成功提前返回）。下载/加载期健康等待按
        hub 缓存体积增长自动续期。"""
        # 让位等待（锁外轮询）：启动中并发调用等首个拉起结束再判成败
        while self._starting:
            if self._manual_stop:  # 等待期间用户手动停机，不再继续
                raise RuntimeError("llama-server 手动停机中")
            time.sleep(0.5)
        with self.lock:
            self._manual_stop = False  # 显式 start（管理页按钮）解除手动停机抑制
            config.set_engine_stopped(self.section, False)  # 解除持久化关停（移除键回落默认随用随拉）
            if self.proc is not None and self.proc.poll() is None:
                if self._health_ok():  # 探活 200 才算已在服务
                    return True
                self._stop_locked()  # 活而不健康（加载中/僵死）：清场走完整拉起
            exe = self.server_path()
            if not exe:
                raise RuntimeError("未找到 llama-server（backend/bin/）。请先运行 backend/scripts/install.py。")
            card = self.current_card()
            if card is None:
                raise RuntimeError("未配置模型卡片（config.json llm.cards），无法拉起 llama-server")
            args = self._command_argv(card, exe)
            if args is None:
                raise RuntimeError(
                    f"卡片 {card.get('name')!r} 的 command 未配置或解析失败，无法拉起 llama-server")
            _kill_stale_pid(self)  # 拉起前终止本实例残留旧进程
            _kill_port_occupants(self)  # 按端口兜底清场：pid 文件丢失的孤儿占口
            _clean_download_stale()  # 清 .downloadInProgress 残骸（Windows rename 冲突）
            self._starting = True  # 置位，idle_watch 在健康等待期避让
        try:
            tag, env, final_args = self._pick_source(card, args)
            self._spawn_and_wait(final_args, env, tag, exe, timeout)
            return True
        except RuntimeError:
            with self.lock:
                self._stop_locked()  # 失败残骸清场（terminate 已死进程无害，清 pid 文件）
            raise
        finally:
            self._starting = False

    def _spawn_and_wait(self, args, env, tag, exe, timeout):
        """Popen + 写 pid + 输出采集 + 等待 /health 就绪（选定源单次启动共用）。"""
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        p = subprocess.Popen(args, cwd=os.path.dirname(exe), env=env,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                             creationflags=flags)
        with self.lock:  # 短持锁赋值，防与并发 stop() 竞态
            self.proc = p
        try:  # 记录 pid，供后端异常退出后下次启动清场
            with open(_pid_file(self.cfg), "w", encoding="utf-8") as f:
                f.write(str(p.pid))
        except OSError as e:
            log.warning(f"写 pid 文件失败：{e}")
        # 下载/启动前打印完整执行命令（可复制复现；三源每层各打一条）
        log.info("拉起 llama-server（%s 源，端口 %s）：%s",
                 tag, self.cfg.get("port", 7788), subprocess.list2cmdline(args))
        if env is not None and env.get("MODEL_ENDPOINT"):
            log.info("镜像端点：MODEL_ENDPOINT=%s", env["MODEL_ENDPOINT"])
        self._last_lines.clear()  # 先清再启采集线程，防首行被清竞态
        # 输出采集：后台读线程逐行入日志，排障可查
        threading.Thread(target=self._drain_output, args=(p.stdout,), daemon=True).start()
        deadline = time.time() + timeout
        last_bytes = _hub_cache_bytes()
        while time.time() < deadline:
            if p.poll() is not None:
                tail = " ｜ ".join(self._last_lines) or "无输出"
                raise RuntimeError(f"启动即退出（code {p.returncode}）：{tail}")
            try:
                with urllib.request.urlopen(f"{self.base_url()}/health", timeout=2) as r:
                    if r.status == 200:
                        log.info("llama-server 就绪（%s 源）", tag)
                        self.touch()  # 就绪即刷新空闲基准：闭合 _starting=False → api 层 touch() 间的误杀窗口
                        return True
            except Exception:
                pass
            b = _hub_cache_bytes()
            if b is not None:
                if last_bytes is None:  # 首轮仅建基线，防无下载活动也白续期
                    last_bytes = b
                elif b != last_bytes:   # 缓存体积在涨=下载进行中，续期
                    last_bytes = b
                    deadline = max(deadline, time.time() + 120)
            time.sleep(0.5)
        raise RuntimeError(f"健康等待超时（{timeout}s，下载活跃自动续期后仍超时）")

    @staticmethod
    def _swap_hf_to_url(argv, fb_url, fb_mmproj):
        """第③源 argv 改写：-hf <repo>[:<quant>] 替换为 -mu <fallback_url>；
        多模态卡有 fallback_mmproj_url 时追加 -mmu。未找到 -hf 返回 None。"""
        out, i, swapped = [], 0, False
        while i < len(argv):
            t = argv[i]
            low = t.lower()
            if low in _HF_REPO_FLAGS and i + 1 < len(argv):
                out += ["-mu", fb_url]
                swapped = True
                i += 2
            elif low.startswith("--hf-repo=") or low.startswith("-hf="):
                out += ["-mu", fb_url]
                swapped = True
                i += 1
            else:
                out.append(t)
                i += 1
        if not swapped:
            return None
        if fb_mmproj:
            out += ["-mmu", fb_mmproj]
        return out

    def stop(self, manual=True):
        """停机。manual=True（管理页按钮）置位手动停机标志并持久化
        stopped:true（进程重启后仍拦截自动拉起）；manual=False（on-demand
        空闲自动退出）不置位，下次请求照常自动拉起。"""
        if manual:
            with self.lock:
                self._manual_stop = True
                self._stop_locked()
            config.set_engine_stopped(self.section, True)  # 持久化主动关停（写 true 拦截自动拉起）
        else:
            with self.lock:
                self._stop_locked()

    def auto_start_allowed(self):
        """惰性拉起点（api/llm.py、core/ocr.py）用：手动停机期间返回 False。"""
        return not self._manual_stop

    def _stop_locked(self):
        if self.proc is not None and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
        self.proc = None
        try:  # pid 文件随停机清除（进程已自行退出也清，保持无残留）
            os.remove(_pid_file(self.cfg))
        except OSError:
            pass

    def _drain_output(self, stream):
        """后台读线程：llama-server 输出逐行入日志（stderr 已并入 stdout）。

        进程退出/管道关闭时 for 循环 EOF 自然结束；流以局部引用固定，
        防止 stop() 后重启新实例时误读新管道。"""
        try:
            for raw in stream:
                line = raw.decode("utf-8", "replace").rstrip()
                if line:
                    self._last_lines.append(line)  # 最近输出环形缓冲，供启动即退出报错取证
                    log.info("llama-server: %s", line)
        except (OSError, ValueError):
            pass

    def touch(self):
        """记录最近使用时刻（on-demand 空闲计时基准）。"""
        self.last_used = time.time()

    def begin_request(self):
        """活跃请求开始：inflight+1 并刷新空闲基准（推理期间不被空闲误杀）。"""
        with self.lock:
            self.inflight += 1
            self.last_used = time.time()

    def end_request(self):
        """活跃请求结束（含异常/断连）：inflight-1，空闲从请求结束重新计时。"""
        with self.lock:
            self.inflight = max(0, self.inflight - 1)
            self.last_used = time.time()

    def ensure_started(self):
        """resident 模式后台预拉（不阻塞 Flask 服务）；on-demand 交由首请求。"""
        if self.cfg.get("mode", "resident") == "resident":
            threading.Thread(target=self._safe_start, daemon=True).start()

    def _safe_start(self):
        try:
            self.start()
        except Exception as e:
            log.error(str(e))

    def _idle_watch(self):
        """on-demand 空闲退出线程（daemon）。"""
        timeout = int(self.cfg.get("idle_timeout", 600))
        step = min(30, max(1, timeout // 10))
        while True:
            time.sleep(step)
            if (not self._starting  # start() 健康等待期不退出（防模型加载中被误杀）
                    and self.inflight == 0  # 有活跃请求不退出（防长推理中被误杀）
                    and self.proc is not None and self.proc.poll() is None
                    and time.time() - self.last_used > timeout):
                log.info(f"空闲超过 {timeout}s，退出 llama-server（on-demand）")
                self.stop(manual=False)  # 空闲自动退出不算手动停机，不抑制下次拉起
