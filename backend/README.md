# VocabRadar Backend

本地后端：LLM（llama.cpp）/ 翻译 / ASR / OCR / 媒体下载，监听 `127.0.0.1:7777`。
**本服务为可选增强**：浏览器扩展没有它也完整可用（对话 LLM 默认本地后端，未启动时如实报错，可切官方后端或自备 Key）；
安装后扩展可切换到本地推理/离线 ASR 等增强能力。规划详见 `docs/plan-backend.md`。

## 启动

```bash
# 1. 首次安装（幂等，可重复跑）：装依赖、下 llama.cpp
#    （LLM 模型由 llama-server 首次选卡时自动下载；ASR 卡 gguf 首用自动下载）
python backend/scripts/install.py

# 2. 升级（llama.cpp / yt-dlp；详见下方「升级」章节）
python backend/scripts/install.py --check
python backend/scripts/install.py --upgrade

# 3. 日常启动（自动打开 http://127.0.0.1:7777 管理界面）
python backend/app.py

# 也可运行级指定端口（仅本次生效，不写回 config.json）
python backend/app.py --port 8888
```

- 要求系统 Python ≥ 3.10（安装器不内置 Python）。
- 运行日志：stderr 同步输出 + `backend/logs/backend.log`（UTF-8，2MB×5 轮转；
  llama-server 子进程输出一并采集），排障先看这里。
- 下载代理自适应：HuggingFace / GitHub 直连不通时自动切换镜像（hf-mirror.com、
  ghfast.top 等），无需手动设置；也可设 `HF_ENDPOINT` / `GH_PROXY` 强制指定。
- 模型也可手动放置：GGUF 与 mmproj 放 `backend/models/` 即可（跳过下载）。

## 配置

`backend/config.json`（改端口等；完整默认值见 `backend/config.py`）。
端口被占用时启动自动向后递延（7777 被占 → 试 7778..7827）并写回；
`--port` 指定时不写回。扩展侧未手动填写「本地后端地址」时会自动扫描
7777–7827 发现新端口（探测 `/api/health`，命中缓存 60 秒），无需同步修改；
已手动填写地址的才需要在 扩展设置-本地后端地址 同步修改。

## 推理方式与设备

全部本地推理，分两类载体：llama-server 子进程（llama.cpp）与进程内引擎。

### llama-server（LLM 对话 / 视觉 OCR / 翻译）

- 载体：llama-server 子进程（llama.cpp，GGUF），两个独立实例分开启停、分开选卡——
  对话 LLM 内部端口 7788、翻译 LLM 内部端口 7789。
- 设备：**二进制级、全局一次选定**。安装时 `config.binaries.gpu`
  （auto | vulkan | cuda | cpu）决定下载哪一份 llama-server
  （`scripts/install.py`：auto→vulkan，NVIDIA/AMD/Intel 通吃、免 CUDA 版本匹配）。
  卡片 `command` 只有 `-ngl 99`（全层 GPU 卸载）等运行参数，**不含设备选择**——
  因此不存在「每张卡各选设备」；切换设备需改 `binaries.gpu` 重装并重启。
- 兼容：CUDA 版仅 NVIDIA；非 NVIDIA 卡请用默认 Vulkan。

### ASR（transcribe.cpp 单引擎，卡片驱动，2026-10-29 统一）

唯一引擎 transcribe.cpp（PyPI `transcribe-cpp` + 平台原生 provider 轮子：
win/linux=CPU+Vulkan、mac arm64=CPU+Metal，双包版本须一致）。模型按**卡片**
管理（管理界面 ASR 页），四张内置卡：

| 卡片 | family | 语言覆盖 | 时间戳 | VAD | 单窗上限 | 说话人分离 | Q4 权重 |
|---|---|---|---|---|---|---|---|
| whisper-large-v3-turbo（默认） | whisper | 99 语 | 段级 | 开 | 60s | — | ~511MB |
| qwen3asr-1.7B | qwen3 | ~30 语 | 无（段=窗界） | 开 | 30s | — | ~1.26GB |
| moss | moss | zh/en | 段级 | 关（时长窗） | 60s | ✔（逐窗独立聚类） | ~589MB |
| voxtral-realtime-4b | voxtral | 13 语 | 无（段=窗界） | 开 | 30s | — | ~2.8GB |

- 选卡：`asr.model` 指针（管理页 ASR 页「设为默认」）；换卡不热切，下次引擎
  加载生效。缓存条目按引擎标签 `transcribe-cpp/<卡名>` 隔离，换卡自然失效。
- 实时字幕（`/api/asr/streams`）：voxtral 卡且 `asr.stream.native_stream=true`
  时走原生 delay-token 流（边收边喂、增量句级定稿 + tentative 尾行）；其余卡为
  固定 10s 硬切块。
- 转写流程：卡 vad=on（whisper/qwen3/voxtral）走 silero VAD 覆盖 → 能量谷切窗逐窗
  转写（空洞 ≥30s 补转）；卡 vad=off（moss）全片覆盖按固定时长时间窗切分
  （不跑 VAD；整段单次 run 长音频会 KV OOM——实测 ≤800s 安全、1592s 必挂）。
- gguf 首用自动下载（HF → hf-mirror 兜底）落 `backend/models/`；也可手动放置。
- 内置卡只读（改动另存为新卡）；卡片字段/校验见 `core/asr_tc.normalize_card`。

### OCR（`ocr.engine` 选一）

- llm（默认）：复用对话 LLM 的 llama-server 多模态视觉（mmproj）。
- rapidocr：进程内 PP-OCR，纯 CPU（ONNX），随 pip 分发无需下载。

### 设备说明（全线 Vulkan 为主）

| 功能 | GPU 后端 | 免装的原因 |
|---|---|---|
| 对话 / 翻译 / 视觉 OCR（llama.cpp） | Vulkan（可选 CUDA 二进制档） | 一份二进制通吃 NVIDIA/AMD/Intel，运行库随显卡驱动自带 |
| ASR（transcribe.cpp） | Vulkan（win/linux）/ Metal（mac arm64） | provider 轮子免装运行库；CUDA 档另有 `transcribe-cpp-native-cu12`（约 193MB，按需手动装） |

Vulkan 的取舍：NVIDIA 显卡上比 CUDA 慢约 15%（社区同卡对照通常在
10–30% 区间），换来 AMD/Intel 显卡开箱即用、免掉数百 MB 运行库下载与
CUDA 版本匹配——所以本后端的 llama.cpp/transcribe.cpp 统一用 Vulkan 构建。
出处：

- llama.cpp 官方 llama-bench 排行榜（CUDA 居首、Vulkan 以覆盖面见长）：
  [CUDA 榜](https://github.com/ggml-org/llama.cpp/discussions/15013) ·
  [Vulkan 榜](https://github.com/ggml-org/llama.cpp/discussions/10879)
- Vulkan 后端介绍（NVIDIA 卡约慢 15%）：
  [llama.cpp gets Vulkan backend](https://lllm.dev/news/llamacpp-vulkan)

## API

安全边界：Host 头白名单（仅 `127.0.0.1`/`localhost`），防 DNS rebinding；
CORS 只放行浏览器扩展 origin；管理界面见 `GET /`（`backend/ui/`）。

### 响应形状

- `/api/*`：统一 `{ok: true, ...}` 成功；失败 `{ok: false, error: "<错误码>",
  message?: "..."}` 配语义化状态码（400 参数缺失/非法、404 not_found、
  409 冲突、501 not_implemented、502/503 引擎不可用）。
- `/v1/*`：OpenAI 兼容端点，成功响应为 OpenAI 形状；backend 自身错误
  （引擎启动失败/上游不可达）仍是 backend 形状。

### OpenAI 兼容端点（/v1/*）

任何 OpenAI 格式客户端可直连。扩展 local-backend provider 即按此消费：
`baseUrl = http://127.0.0.1:7777/v1`。

- **POST /v1/chat/completions** — llama-server 纯反代：请求 body 原样透传
  （messages/model/stream/temperature 等，支持范围以 llama-server 为准），
  SSE 流式原样转发。首个请求惰性拉起 llama-server；启动失败 `503
  llm_start_failed`、上游不可达 `502 llm_unreachable`。
- **POST /v1/audio/transcriptions** — OpenAI 转写薄壳（与
  `/api/asr/transcribe` 共用实现）：multipart `file` 必带，`language` 可带
  （透传），`model` 忽略（引擎由后端配置决定——transcribe.cpp 当前卡），
  `response_format` 恒 json。成功 `{"text": "..."}`；失败为 backend 形状
  （400 missing_file/bad_audio、503 asr_engine_failed）。

### 功能 API（/api/*）

ASR（transcribe.cpp 单引擎，卡片驱动；引擎/缓存标签由配置 `asr.model` 当前卡决定）：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | /api/asr/transcribe | multipart `file` 必带，`language`/`video_id` 可选（`engine` 仅接受 transcribe-cpp，实际引擎由后端配置决定）→ `{ok, cached, text, language, segments?}`；结果缓存（key=video_id 或音频 SHA-256 前 16 位，命中需引擎标签 transcribe-cpp/\<卡名\> 与语言一致） |
| POST | /api/asr/jobs | JSON `{url, language?}` 或 multipart `file`（key=音频 SHA-256 前 16 位）提交 → `{ok, id, status, cached}`；边下边转，缓存命中直接 completed |
| GET | /api/asr/jobs/<id>?after=N | 增量轮询：任务快照 + 第 N 段后新增 `segments` + `segments_total` + `progress{download, transcribe}` + `coverage`；status ∈ queued/downloading/transcribing/completed/failed，failed 带 error |
| GET | /api/asr/status | 引擎状态（设备列表 / GPU 可用性 / 当前卡） |
| GET / DELETE | /api/asr/cache | 缓存列表 / 清空 |
| GET | /api/asr/cache/<key> | 单条缓存全文（segments/coverage 等；扩展字幕库「从后端导入」详情源） |
| GET | /api/asr/downloads | 各卡 gguf 预下载状态（键=transcribe-cpp:\<卡名\>；cached=资产就绪；state/progress=手动预下载态） |
| POST | /api/asr/download | `{engine, name}` 手动预下载（name=卡名；gguf 补拉 hf→hf-mirror 双源落 backend/models/），后台线程执行幂等 |
| POST | /api/asr/streams | 开实时会话 `{language?, video_id?}` → `{ok, session_id, mode, delay_tokens}`（PCM16 LE 16k mono；同模型仅一路原生流，第二路 409 stream_busy） |
| POST | /api/asr/streams/<sid> | append PCM（同 seq 幂等、跳号 409）/ finish（收末段） |
| GET | /api/asr/streams/<sid>?after=N | 轮询快照（status/segments 增量/tail/coverage）+ 诊断（stall_warn 等）；未知会话 404 |
| DELETE | /api/asr/streams/<sid> | 回收会话 |
| GET / POST | /api/asr/models | 卡片列表（含 installed/is_default/builtin）/ 新增卡（字段 family/gguf/hf_repo/vad/vad_params/max_window_sec/diarize 见 `core/asr_tc.normalize_card`；重名 400 duplicate_name） |
| PUT / DELETE | /api/asr/models/\<name\> | 改卡 / 删卡；内置卡 409 builtin_card 只读（引导另存为新卡），删选中卡指针回落默认 |
| POST | /api/asr/models/download/\<name\> | 手动预下载该卡 gguf（管理页卡片「下载」按钮，进行中重复触发幂等） |

OCR：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | /api/ocr | 双入参：multipart `file` 或 JSON `{image: "data:image/...;base64,..."}`；`engine` 可选（llm / rapidocr）→ `{ok, ...识别结果}` |
| GET | /api/ocr/status | 引擎状态 |

翻译（多模型并存，按模型名选择，管理页翻译段下拉）：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | /api/translate | `{text, from?, to}` → `{ok, text, model}`；路由取配置 `translate.model`（= translate_llm.cards 卡片名，翻译专用 llama-server 实例，总览页「翻译 LLM」，端口 7789，与对话 LLM 分开启停；进程内 NLLB 快路径已移除） |
| GET | /api/translate/status | 状态（model=当前模型选择；mode=运行模式，生命周期归「翻译 LLM」实例） |
| GET | /api/translate/models | 翻译模型清单（translate_llm 卡片，name/desc/desc_en/installed/is_default；管理页下拉与「模型卡片」区数据源） |
| POST | /api/{llm,translate}/models/download/\<name\> | 手动预下载卡片模型进 HF hub 缓存（hf → hf-mirror 双源，与启动下载同库；管理页卡片「下载」按钮，进行中重复触发幂等；fallback_url 直链兜底仅 llama-server 启动链支持） |

媒体下载（yt-dlp）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | /api/ytdl/resolve?url=&format= | 解析视频信息（format 缺省取配置） |
| POST | /api/ytdl/download | `{url, format?}` → `{ok, id}`（后台任务） |
| GET | /api/ytdl/status[?id=] | 单任务或全部任务快照 |
| GET | /api/ytdl/subtitles?url=&lang= | 扩展五路字幕全失败后的兜底；两轨全空 404 no_subtitles |
| GET | /media/<file_id> | 音视频文件，`conditional=True` 自带 Range（拖动/断点） |

管理 / 升级：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | /api/health | `{ok, version, needs_setup}`（扩展健康检查） |
| GET / PUT | /api/config | 读 / 深合并写配置；port 或 host 变更返回 `restart_required: true` |
| GET | /api/status | 版本 + needs_setup + models 摘要 + 五引擎总览 |

## 升级

**升级唯一入口是安装脚本**（管理界面不设升级中心，网页不做升级入口）：

```bash
python backend/scripts/install.py --check             # 只查 llama.cpp / yt-dlp 新版本
python backend/scripts/install.py --upgrade           # 升级全部（llama.cpp + yt-dlp）
python backend/scripts/install.py --upgrade llamacpp  # 只升级 llama.cpp
python backend/scripts/install.py --upgrade ytdlp     # 只升级 yt-dlp
```

| 资产 | 检查方式 | 升级动作 |
|---|---|---|
| llama.cpp | `bin/llamacpp/.tag` vs GitHub latest release | 下载到 `_unpack` 验证 → 终止本机 llama-server（Windows 文件锁）→ 原子换名 `bin/llamacpp` → 写 `.tag`；backend 下次请求自动用新版，无需重启 |
| yt-dlp | venv 已装版本 vs PyPI latest | `pip install -U yt-dlp`；backend 重启后生效（`core/ytdl` 进程内已 import） |
| backend 自身 | 无对外发布仓库 | 仅提示：重新下载 zip 覆盖（`config.json` / `models/` / `media/` / `bin/` 保留在外置目录，不受影响） |

- 启动静默检查：`python backend/app.py` 启动时查一次，有新版本仅在日志里
  打印升级命令，不打扰、不改动任何东西。
- 模型无升级体系：llama-server `-hf` 每次启动按仓库解析，自动跟进上游新版本
  （进 HF hub 缓存）。

## 目录约定

`models/ media/ cache/ bin/` 均为运行时产物（gitignore，不随源码分发）；
升级/覆盖安装不影响这些目录。
