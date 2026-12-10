"""backend 配置与路径：代码内置默认值（DEFAULTS）+ backend/config.json 用户层覆盖。

出厂不带 config.json：用户首次在管理界面设定时才生成；用户设定优于默认，
没有用户配置（或文件损坏）时回落 DEFAULTS。写入用原子替换（tmp + os.replace）；
config.json 只存用户设定（最小持久化），不固化默认值。
"""

import copy
import json
import os

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE_DIR, "config.json")
UI_DIR = os.path.join(BASE_DIR, "ui")
MEDIA_DIR = os.path.join(BASE_DIR, "media")
CACHE_DIR = os.path.join(BASE_DIR, "cache")
BIN_DIR = os.path.join(BASE_DIR, "bin")

# 模型卡片推理方式说明（追加到各卡 desc/desc_en 末尾，避免逐卡重复）：
# 所有卡片均由 llama-server（llama.cpp）子进程承载，设备在安装时由
# binaries.gpu 一次性选定（auto→vulkan，NVIDIA/AMD/Intel 通吃；见 backend/README.md
# 「推理方式与设备」）。卡片 command 无设备概念，故不在卡片级再选设备。
_INFER_SUFFIX = "。推理方式：llama-server（llama.cpp）子进程，GPU 后端随安装 binaries.gpu（auto→Vulkan）"
_INFER_SUFFIX_EN = ". Inference: llama-server (llama.cpp) subprocess; GPU backend fixed at install via binaries.gpu (auto→Vulkan)"

# 翻译特化卡片（腾讯混元 Hy-MT3-1.8B）：翻译 LLM（translate_llm.cards）默认卡。
# 2026-11-24 第三代开源，同体量迭代 Hy-MT2-1.8B（2026-10-V1 基准主选，随三代
# 上位而移除，旧指针经 _migrate_translate 归一到本卡）。官方报告：误译 -43%、
# 漏译/增译 -74%、指令遵循错误 -40%，语言 38→102 语（新增希腊/罗马尼亚/
# 匈牙利/瑞典语等 64 语），1.8B 档已超讯飞/微软/Qwen-MT-Flash 商用 API。
# 纯文本（--no-mmproj）：翻译用不到投影，省内存。translate_prompt=翻译提示词
# 模板（占位符 {dst}/{text}）：三代默认模板与二代措辞逐字一致（bench 口径
# 对齐腾讯官方 translate.py 模板措辞），与其他家模板不同，core/translate.py
# 按当前生效卡选用，无模板回落通用模板。ModelScope 仓库页未暴露该文件
# （resolve 404），第三级直链兜底改走 hf-mirror（已验证 200，Q4_K_M 文件
# 1,348,432,160 字节；第二级 MODEL_ENDPOINT 镜像重定向本就覆盖 hf-mirror，
# 此处仅直链双保险）。
# -ngl 99（2026-10-10 翻译速度评测，通用技术）：显式全层 GPU 卸载——不写则依赖
# 构建默认，老版 llama-server 默认 ngl=0 会静默全 CPU（Hy-MT2 CPU 仅 23 源词/s
# vs GPU 105）；无 GPU 机器仅告警回落 CPU，安全。同评测：无 GPU 用户机建议切
# LMT 卡（CPU 快 2.3x）；逐行请求即最优，勿做多行合并（LMT 完整性崩）。
_HY_MT3_CARD = {
    "name": "tencent/Hy-MT3-1.8B-GGUF:Q4_K_M",
    "desc": "翻译特化模型（腾讯混元 Hy-MT3-1.8B；官方 102 语互译（含中英日韩等），误译/漏译较二代大幅减少，术语/专名更稳；纯文本，禁用视觉）原始卡：https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF" + _INFER_SUFFIX,
    "desc_en": "translation-specialized (tencent Hy-MT3-1.8B; official 102-language coverage incl. zh/en/ja/ko, far fewer mistranslations/omissions than gen-2, steadier terminology; text-only, vision disabled) original card: https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF" + _INFER_SUFFIX_EN,
    "hf_repo": "tencent/Hy-MT3-1.8B-GGUF",
    "fallback_url": "https://hf-mirror.com/tencent/Hy-MT3-1.8B-GGUF/resolve/main/Hy-MT3-1.8B-Q4_K_M.gguf",
    "command": "llama-server -hf tencent/Hy-MT3-1.8B-GGUF:Q4_K_M --no-mmproj --jinja --host 127.0.0.1 --port 7789 -c 16384 -ngl 99",
    "translate_prompt": "将以下文本翻译为 `{dst}`，注意只需要输出翻译后的结果，不要额外解释：\n\n{text}",
    "sampling": {
        "temperature": 0,
        "top_p": 1.0,
        "min_p": 0
    }
}

# 翻译特化卡片（NiuTrans LMT-60-0.6B，mradermacher 社区 Q4_K_M 量化，484MB）：
# 翻译 LLM 备选轻量卡。NiuTrans 官方权重 Apache-2.0，60 语 234 方向中英枢纽；
# 2026-10-V1 基准 §5.2b：作为进程内 NLLB-600M 的平替是全面升级（Apache vs
# CC-BY-NC、同 CPU 路径快一倍、不漏译不乱码），但术语句中英混杂，质量档请选
# Hy-MT3。translate_prompt=NiuTrans 官方英文三行式提示词（README Quickstart），
# 必须配英语言名占位符 {src_en}/{dst_en}——官方模板被换成中文指令会假崩坏
# （zh2en 输出中文，lab 翻译调研 §5 事故）。.ModelScope 无此仓库，直链兜底走
# hf-mirror（已验证 200，484,220,000 字节与本地 bench 文件一致）。
_LMT60_CARD = {
    "name": "mradermacher/LMT-60-0.6B-GGUF:Q4_K_M",
    "desc": "轻量翻译模型（NiuTrans LMT-60-0.6B 社区量化，60 语中英枢纽；质量弱于 Hy-MT3，术语句中英混杂，胜在小快省）原始卡：https://huggingface.co/NiuTrans/LMT-60-0.6B" + _INFER_SUFFIX,
    "desc_en": "lightweight translation model (NiuTrans LMT-60-0.6B community quant, 60 languages zh-en hub; weaker than Hy-MT3 on terminology, but small & fast) original card: https://huggingface.co/NiuTrans/LMT-60-0.6B" + _INFER_SUFFIX_EN,
    "hf_repo": "mradermacher/LMT-60-0.6B-GGUF",
    "fallback_url": "https://hf-mirror.com/mradermacher/LMT-60-0.6B-GGUF/resolve/main/LMT-60-0.6B.Q4_K_M.gguf",
    "command": "llama-server -hf mradermacher/LMT-60-0.6B-GGUF:Q4_K_M --no-mmproj --jinja --host 127.0.0.1 --port 7789 -c 8192 -ngl 99",
    "translate_prompt": "Translate the following text from {src_en} into {dst_en}:\n{src_en}: {text}\n{dst_en}:",
    "sampling": {
        "temperature": 0,
        "top_p": 1.0,
        "min_p": 0
    }
}

# 翻译特化卡片（NiuTrans LMT-60-1.7B，mradermacher 社区 Q4_K_M 量化，约 1.4GB）：
# 与 0.6B 同套同语清单（60 语 234 方向中英枢纽——高资源 13 语 ar/en/es/de/fr/it/
# ja/nl/pl/pt/ru/tr/zh，中资源 18 语含韩/越/泰/印，低资源 29 语含粤/藏/蒙），
# Qwen3-1.7B 底座，Apache-2.0；体积/速度/质量介于 Hy-MT3-1.8B 与 LMT-60-0.6B
# 之间（同套逐级放大，未单独跑基准）。translate_prompt 与 0.6B 完全一致
# （NiuTrans 官方英文三行式为 LMT-60 全系共用模板，README Quickstart），必须
# 配英语言名占位符 {src_en}/{dst_en}（原因见上方 0.6B 卡注记）。.ModelScope
# 无此仓库，直链兜底走 hf-mirror（已验证 200，重定向 xethub CDN，文件
# LMT-60-1.7B.Q4_K_M.gguf）。
_LMT60_17B_CARD = {
    "name": "mradermacher/LMT-60-1.7B-GGUF:Q4_K_M",
    "desc": "中量翻译模型（NiuTrans LMT-60-1.7B 社区量化，60 语 234 方向中英枢纽；体积/速度/质量介于 Hy-MT3 与 LMT-60-0.6B 之间）原始卡：https://huggingface.co/NiuTrans/LMT-60-1.7B" + _INFER_SUFFIX,
    "desc_en": "mid-size translation model (NiuTrans LMT-60-1.7B community quant, 60 languages / 234 directions, zh-en hub; sits between Hy-MT3 and LMT-60-0.6B in size/speed) original card: https://huggingface.co/NiuTrans/LMT-60-1.7B" + _INFER_SUFFIX_EN,
    "hf_repo": "mradermacher/LMT-60-1.7B-GGUF",
    "fallback_url": "https://hf-mirror.com/mradermacher/LMT-60-1.7B-GGUF/resolve/main/LMT-60-1.7B.Q4_K_M.gguf",
    "command": "llama-server -hf mradermacher/LMT-60-1.7B-GGUF:Q4_K_M --no-mmproj --jinja --host 127.0.0.1 --port 7789 -c 8192 -ngl 99",
    "translate_prompt": "Translate the following text from {src_en} into {dst_en}:\n{src_en}: {text}\n{dst_en}:",
    "sampling": {
        "temperature": 0,
        "top_p": 1.0,
        "min_p": 0
    }
}

# 出厂内置的 LLM 模型卡片（llama-server -hf 自动下载，HF hub 缓存；fallback_url
# 走 ModelScope 镜像）。默认不选卡（llm.model 为空），管理页选卡后才落 config.json。
# Qwen3/Qwen3.5 系模板默认开思考（--jinja 下思考走 delta.reasoning_content）：思考
# 吃满 max_tokens 会正文为空、扩展侧报 "SSE returned no content"（20261023 实测），
# 故卡级统一 --reasoning off 默认关思考（与 MiniCPM-V 4.7 卡同款）；管理页测试窗的
# 请求级 chat_template_kwargs 仍可勾选开启。
_BUILTIN_CARDS = [
    {
        "name": "unsloth/Qwen3-0.6B-GGUF:Q4_K_M",
        "desc": "最小最快的对话/翻译模型（纯文本，无视觉 OCR；Q4_K_M 量化更省盘）" + _INFER_SUFFIX,
        "desc_en": "smallest & fastest chat/translate model (text-only, no vision OCR; Q4_K_M, smaller)" + _INFER_SUFFIX_EN,
        "hf_repo": "unsloth/Qwen3-0.6B-GGUF",
        "fallback_url": "https://modelscope.cn/models/unsloth/Qwen3-0.6B-GGUF/resolve/master/Qwen3-0.6B-Q4_K_M.gguf",
        "command": "llama-server -hf unsloth/Qwen3-0.6B-GGUF:Q4_K_M --reasoning off --jinja --host 127.0.0.1 --port 7788 -c 16384",
        "sampling": {
            "temperature": 0.7,
            "top_p": 0.8,
            "top_k": 20,
            "min_p": 0,
            "repeat_penalty": 1.1
        }
    },
    {
        "name": "unsloth/Qwen3.5-0.8B-GGUF:Q4_K_M",
        "desc": "对话/翻译/视觉 OCR 模型（多模态；Q4_K_M 量化更省盘）" + _INFER_SUFFIX,
        "desc_en": "chat/translate/vision OCR model (multimodal; Q4_K_M, smaller)" + _INFER_SUFFIX_EN,
        "hf_repo": "unsloth/Qwen3.5-0.8B-GGUF",
        "fallback_url": "https://modelscope.cn/models/unsloth/Qwen3.5-0.8B-GGUF/resolve/master/Qwen3.5-0.8B-Q4_K_M.gguf",
        "fallback_mmproj_url": "https://modelscope.cn/models/unsloth/Qwen3.5-0.8B-GGUF/resolve/master/mmproj-F16.gguf",
        "command": "llama-server -hf unsloth/Qwen3.5-0.8B-GGUF:Q4_K_M --image-min-tokens 1024 --reasoning off --jinja --host 127.0.0.1 --port 7788 -c 16384",
        "sampling": {
            "temperature": 0.7,
            "top_p": 0.8,
            "top_k": 20,
            "min_p": 0,
            "repeat_penalty": 1.1
        }
    },
    # MiniCPM-V 4.7 1B（官方 GGUF，2026-10 发布）：Qwen3.5 底座 + SigLIP2 视觉塔，
    # 官方评测整体与效率双超 Qwen3.5-0.8B。llama.cpp 支持随 PR #29416 合入（安装器
    # 取 latest nightly，≥ b11574 满足）。视觉投影必须 -mmu 钉官方推荐的
    # mmproj-model-f16.gguf——-hf 的自动挑选按「量化位数贴近模型」启发式
    # （download.cpp find_best_sibling），Q4 模型会误选 mmproj-model-f16-4x.gguf
    # （4x 细粒度变体，视觉 token ×4）；arg.cpp 中 mmproj.url 非空即跳过仓库自动
    # 挑选，-hf 三源链不受影响。-mmu 用 ModelScope 直链：hf 官方与仅 hf-mirror
    # 两种可达场景都可用（MODEL_ENDPOINT 只重定向 -hf 的仓库解析，不覆盖绝对
    # URL）。--reasoning off：官方注明 v4.7 模板默认开思考，普通回复须显式关
    # （请求级 chat_template_kwargs 仍可按需覆盖，管理页思考开关不受影响）。
    {
        "name": "openbmb/MiniCPM-V-4.7-1B-gguf:Q4_K_M",
        "desc": "对话/翻译/视觉 OCR 模型（多模态，MiniCPM-V 4.7 官方 GGUF；Q4_K_M+视觉投影约 1.8GB 盘；官方评测整体与效率双超 Qwen3.5-0.8B；需 PR #29416 后的 llama.cpp）原始卡：https://huggingface.co/openbmb/MiniCPM-V-4.7-1B-gguf" + _INFER_SUFFIX,
        "desc_en": "chat/translate/vision OCR model (multimodal, official MiniCPM-V 4.7 GGUF; ~1.8GB disk incl. vision projector; beats Qwen3.5-0.8B on official evals; needs llama.cpp with MiniCPM-V 4.7 support, PR #29416) original card: https://huggingface.co/openbmb/MiniCPM-V-4.7-1B-gguf" + _INFER_SUFFIX_EN,
        "hf_repo": "openbmb/MiniCPM-V-4.7-1B-gguf",
        "fallback_url": "https://modelscope.cn/models/OpenBMB/MiniCPM-V-4.7-1B-gguf/resolve/master/MiniCPM-V-4_7-1B-Q4_K_M.gguf",
        "fallback_mmproj_url": "https://modelscope.cn/models/OpenBMB/MiniCPM-V-4.7-1B-gguf/resolve/master/mmproj-model-f16.gguf",
        "command": "llama-server -hf openbmb/MiniCPM-V-4.7-1B-gguf:Q4_K_M -mmu https://modelscope.cn/models/OpenBMB/MiniCPM-V-4.7-1B-gguf/resolve/master/mmproj-model-f16.gguf --reasoning off --jinja --host 127.0.0.1 --port 7788 -c 16384",
        "sampling": {
            "temperature": 0.7,
            "top_p": 0.8,
            "top_k": 100,
            "min_p": 0,
            "repeat_penalty": 1.05
        }
    },
    {
        "name": "unsloth/Qwen3.5-2B-GGUF:Q4_K_M",
        "desc": "对话/翻译/视觉 OCR 模型（多模态；比 0.8b 更强）" + _INFER_SUFFIX,
        "desc_en": "chat/translate/vision OCR model (multimodal; stronger than 0.8b)" + _INFER_SUFFIX_EN,
        "hf_repo": "unsloth/Qwen3.5-2B-GGUF",
        "fallback_url": "https://modelscope.cn/models/unsloth/Qwen3.5-2B-GGUF/resolve/master/Qwen3.5-2B-Q4_K_M.gguf",
        "fallback_mmproj_url": "https://modelscope.cn/models/unsloth/Qwen3.5-2B-GGUF/resolve/master/mmproj-F16.gguf",
        "command": "llama-server -hf unsloth/Qwen3.5-2B-GGUF:Q4_K_M --image-min-tokens 1024 --reasoning off --jinja --host 127.0.0.1 --port 7788 -c 16384",
        "sampling": {
            "temperature": 0.7,
            "top_p": 0.8,
            "top_k": 20,
            "min_p": 0,
            "repeat_penalty": 1.1
        }
    },
    {
        "name": "unsloth/Qwen3.5-4B-GGUF:Q4_K_M",
        "desc": "对话/翻译/视觉 OCR 模型（多模态；约 3.4GB 盘，显存占用明显高于 2B，小显存卡慎与 ASR/翻译并发）" + _INFER_SUFFIX,
        "desc_en": "chat/translate/vision OCR model (multimodal; ~3.4GB disk, noticeably more VRAM than 2b, mind concurrency on small-VRAM GPUs)" + _INFER_SUFFIX_EN,
        "hf_repo": "unsloth/Qwen3.5-4B-GGUF",
        "fallback_url": "https://modelscope.cn/models/unsloth/Qwen3.5-4B-GGUF/resolve/master/Qwen3.5-4B-Q4_K_M.gguf",
        "fallback_mmproj_url": "https://modelscope.cn/models/unsloth/Qwen3.5-4B-GGUF/resolve/master/mmproj-F16.gguf",
        "command": "llama-server -hf unsloth/Qwen3.5-4B-GGUF:Q4_K_M --image-min-tokens 1024 --reasoning off --jinja --host 127.0.0.1 --port 7788 -c 16384",
        "sampling": {
            "temperature": 0.7,
            "top_p": 0.8,
            "top_k": 20,
            "min_p": 0,
            "repeat_penalty": 1.1
        }
    },
    {
        "name": "unsloth/Qwen3.5-9B-GGUF:Q4_K_M",
        "desc": "对话/翻译/视觉 OCR 最强档（多模态；约 6.6GB 盘；Q4 权重+投影已近 8GB 显存上限，仅限独占运行，并发/长上下文易 OOM 自担）" + _INFER_SUFFIX,
        "desc_en": "chat/translate/vision OCR model, strongest tier (multimodal; ~6.6GB disk; Q4 weights+mmproj near the 8GB VRAM ceiling — dedicated use only, OOM at your own risk)" + _INFER_SUFFIX_EN,
        "hf_repo": "unsloth/Qwen3.5-9B-GGUF",
        "fallback_url": "https://modelscope.cn/models/unsloth/Qwen3.5-9B-GGUF/resolve/master/Qwen3.5-9B-Q4_K_M.gguf",
        "fallback_mmproj_url": "https://modelscope.cn/models/unsloth/Qwen3.5-9B-GGUF/resolve/master/mmproj-F16.gguf",
        "command": "llama-server -hf unsloth/Qwen3.5-9B-GGUF:Q4_K_M --image-min-tokens 1024 --reasoning off --jinja --host 127.0.0.1 --port 7788 -c 16384",
        "sampling": {
            "temperature": 0.7,
            "top_p": 0.8,
            "top_k": 20,
            "min_p": 0,
            "repeat_penalty": 1.1
        }
    },
    {
        "name": "openbmb/MiniCPM5-1B-GGUF:Q4_K_M",
        "desc": "轻量纯文本备选模型（无视觉 OCR；Q4_K_M 量化更省盘）" + _INFER_SUFFIX,
        "desc_en": "lightweight text-only fallback (no vision OCR; Q4_K_M, smaller)" + _INFER_SUFFIX_EN,
        "hf_repo": "openbmb/MiniCPM5-1B-GGUF",
        "fallback_url": "https://modelscope.cn/models/OpenBMB/MiniCPM5-1B-GGUF/resolve/master/MiniCPM5-1B-Q4_K_M.gguf",
        "command": "llama-server -hf openbmb/MiniCPM5-1B-GGUF:Q4_K_M --jinja --host 127.0.0.1 --port 7788 -c 16384",
        "sampling": {
            "temperature": 0.7,
            "top_p": 0.95,
            "min_p": 0,
            "repeat_penalty": 1.1
        }
    },
    {
        "name": "openbmb/MiniCPM5-2B-GGUF:Q4_K_M",
        "desc": "纯文本备选模型（无视觉 OCR；比 1b 更强）" + _INFER_SUFFIX,
        "desc_en": "text-only fallback (no vision OCR; stronger than 1b)" + _INFER_SUFFIX_EN,
        "hf_repo": "openbmb/MiniCPM5-2B-GGUF",
        "fallback_url": "https://modelscope.cn/models/OpenBMB/MiniCPM5-2B-GGUF/resolve/master/MiniCPM5-2B-Q4_K_M.gguf",
        "command": "llama-server -hf openbmb/MiniCPM5-2B-GGUF:Q4_K_M --jinja --host 127.0.0.1 --port 7788 -c 16384",
        "sampling": {
            "temperature": 0.7,
            "top_p": 0.95,
            "min_p": 0,
            "repeat_penalty": 1.1
        }
    },
]

# ASR 内置四卡（2026-10-29 用户裁定：后端统一 transcribe.cpp，卡片驱动；
# builtin 只读，用户可另存新卡改量化/参数）。字段与 core/asr_tc.normalize_card
# 同构；vad_params 默认取 fw 同口径（threshold 0.5 / min_speech_ms 250 /
# min_silence_ms 2000 / speech_pad_ms 400——asr_job 第564次 _WINDOW_MERGE_GAP
# 的参数依据，行为零回归）。全部来自 handy-computer 官方 gguf（library 即
# transcribe.cpp），文件名字节数已对 repo tree 逐一核实。
# voxtral 卡（2026-12-10）：Mistral Voxtral-Mini-4B-Realtime-2602，13 语
# 自动检测，无时间戳；社区 GGUF（ModelScope mysteriov/cloudlnk 与
# VibeVoice）均为 CrispASR/audio.cpp 生态、arch 不符，仅 handy-computer
# 仓库可被 transcribe.cpp 加载（实测）。
_BUILTIN_ASR_CARDS = [
    {
        "name": "whisper-large-v3-turbo",
        "family": "whisper",
        "gguf": "whisper-large-v3-turbo-Q4_K_M.gguf",
        "hf_repo": "handy-computer/whisper-large-v3-turbo-gguf",
        "vad": "on",
        "vad_params": {"threshold": 0.5, "min_speech_ms": 250,
                       "min_silence_ms": 2000, "speech_pad_ms": 400},
        "max_window_sec": 60,
        "diarize": "off",
        "diarize_capable": False,
        "desc": "默认 ASR 模型（99 语言，段级时间戳；Q4_K_M 约 536MB 盘；VAD 切窗 ≤60s）",
        "desc_en": "default ASR model (99 languages, segment timestamps; Q4_K_M ~536MB; VAD windows <=60s)",
    },
    {
        "name": "qwen3asr-1.7B",
        "family": "qwen3",
        "gguf": "Qwen3-ASR-1.7B-Q4_K_M.gguf",
        "hf_repo": "handy-computer/Qwen3-ASR-1.7B-gguf",
        "vad": "on",
        "vad_params": {"threshold": 0.5, "min_speech_ms": 250,
                       "min_silence_ms": 2000, "speech_pad_ms": 400},
        "max_window_sec": 30,
        "diarize": "off",
        "diarize_capable": False,
        "desc": "多语言备选（约 30 语言；无段内时间戳，按 VAD 窗界出段；Q4_K_M 约 1.26GB 盘；窗上限 30s——韩语超 30s 段末幻觉为模型已知问题）",
        "desc_en": "multilingual alternative (~30 languages; no in-segment timestamps, segments follow VAD window bounds; Q4_K_M ~1.26GB; 30s window cap — Korean >30s end-of-segment hallucination is a known model issue)",
    },
    {
        "name": "moss",
        "family": "moss",
        "gguf": "MOSS-Transcribe-Diarize-Q4_K_M.gguf",
        "hf_repo": "handy-computer/moss-transcribe-diarize-gguf",
        "vad": "off",
        "vad_params": {},
        "max_window_sec": 60,
        "diarize": "on",
        "diarize_capable": True,
        "desc": "中英模型，唯一支持说话人分离（Q4_K_M 约 617MB 盘；默认不跑 VAD，按固定时长时间窗 ≤60s 切分转写；说话人标签逐窗独立聚类，跨窗一致性仅供参考）",
        "desc_en": "zh/en model, the only one with speaker diarization (Q4_K_M ~617MB; no VAD by default — fixed-length time windows <=60s; per-window speaker IDs are clustered independently, cross-window consistency not guaranteed)",
    },
    {
        "name": "voxtral-realtime-4b",
        "family": "voxtral",
        "gguf": "Voxtral-Mini-4B-Realtime-2602-Q4_K_M.gguf",
        "hf_repo": "handy-computer/Voxtral-Mini-4B-Realtime-2602-gguf",
        "vad": "on",
        "vad_params": {"threshold": 0.5, "min_speech_ms": 250,
                       "min_silence_ms": 2000, "speech_pad_ms": 400},
        "max_window_sec": 30,
        "diarize": "off",
        "diarize_capable": False,
        "desc": "13 语（Mistral Voxtral-Mini-4B-Realtime，Apache-2.0；无时间戳——按 VAD 窗界出段；Q4_K_M 约 2.83GB 盘；窗上限 30s；真流式模型，实时路对本卡走原生 delay-token 流（asr.stream.native_stream），其余卡为固定 10s 硬切）",
        "desc_en": "13 languages (Mistral Voxtral-Mini-4B-Realtime, Apache-2.0; no timestamps — segments follow VAD window bounds; Q4_K_M ~2.83GB; 30s window cap; natively streaming — the live-caption path uses its native delay-token stream (asr.stream.native_stream), other cards use fixed 10s chunks)",
    },
]

# 并行路数唯一出处（第574次用户裁定「一处设定出处调用」+「改为双路」）：
# asr.job_slots / llm.parallel / translate_llm.parallel 三键共用此默认。
# 下调依据（2026-11-04 实测教训）：多槽并行时 whisper 窗转写 Vulkan OOM
# （transcribe_run status 7）+ werkzeug 主机内存 MemoryError——多路同跑时
# 每路全片 PCM 解码驻留（1h≈230MB）+ llama-server 总 ctx（ctx×parallel）
# 显存成倍增长。config.json 用户覆盖值不受此常量约束。
DEFAULT_SLOTS = 2

DEFAULTS = {
    "port": 7777,            # 对外端口（扩展与管理界面固定指向）
    "host": "127.0.0.1",     # 只绑回环，不暴露局域网
    "llm": {
        "engine": "llamacpp",   # 固定项，无其他引擎选项
        "port": 7788,           # llama-server 内部端口，backend 反代 /v1/*
        "ctx": 16384,           # 默认 16k（大值吃显存，Vulkan 小卡易 OOM）
        "mode": "on-demand",    # resident | on-demand
        "idle_timeout": 600,    # on-demand 空闲退出秒数
        # llama-server 并行槽位（-np，默认 2=DEFAULT_SLOTS）：多请求同刻推理
        # 的并发上限，服务端队列外的第一道闸。启动时 -c 按 ctx×parallel 放大
        # 注入（每槽上下文=ctx；llama-server 把总 ctx 均分给各槽），显存随
        # 总 ctx 增长。
        "parallel": DEFAULT_SLOTS,
        # 主模型名（= 所选卡片 name，如 unsloth/Qwen3.5-0.8B-GGUF:Q4_K_M）；
        # 空 = 未选卡（needs_setup 据此判定首次设置未完成）。
        # 注意 MiniCPM5 系纯文本无 mmproj，选它则 LLM 视觉 OCR 失效，视觉需切回
        # Qwen 系或 MiniCPM-V-4.7（后者为多模态）。
        "model": "",
        # 默认随用随拉（20261101 用户裁定"默认自动拉起"）：业务请求到来自动
        # 拉起；管理页点关停 = 写 stopped:true（持久化拦截自动拉起），点启动 =
        # 移除该键回落默认。
        "stopped": False,
        "cards": _BUILTIN_CARDS,
    },
    "asr": {
        # 2026-10-29 统一 transcribe.cpp（用户裁定，唯一引擎；旧多引擎键
        # whisper_device/whisper_compute_type/qwen3_size/moss_quant/
        # moss_model_path/wcpp_quant 废弃不再读，磁盘残留无害）
        "engine": "transcribe-cpp",
        # 当前选中卡（= asr.cards 卡名）；失效回落首卡（asr_tc.current_card）
        "model": "whisper-large-v3-turbo",
        "cards": _BUILTIN_ASR_CARDS,
        "mode": "on-demand",
        "stopped": False,  # 默认随用随拉（同 llm 段 20261101 裁定口径）
        "cache": True,
        # 转写并发槽位（默认 2=DEFAULT_SLOTS）：URL job 与同步 multipart 转写
        # 共用同一槽位池，超出者排队。引擎按模型串行（0.x 一个 Model 仅一个
        # run 在飞），多槽主要是排队与下载并行收益；且每槽转写任务把全片
        # PCM 解进内存（1h≈230MB），槽越多主机内存压力越大。
        "job_slots": DEFAULT_SLOTS,
        # silero VAD gguf 显式路径覆盖；空 = backend/models/ 固定名（缺失
        # 自动补拉 hf → hf-mirror）。VAD 是引擎组件不设卡。
        "vad_model_path": "",
        # 实时流式会话（P2-A，第648次用户裁定「恢复为最初10秒硬切」）：
        # 音频从 0 起按固定块长（10s）严格相邻切分，每块收满即单次推理、
        # 整块段直接定稿上屏；不滚动、不重叠，不做 VAD 断句/句末静音定稿/
        # 两次一致/满载兜底，无 tail 实时行——等同历史 P1 固定 10s 块。
        # 代价：延迟 = 块长 + 推理（无 tail 抢跑）；换来简单可预测、无 1s
        # 碎片、无跨界裁剪丢词。首字与每块都等块满。第633次曾裁定退回 P1。
        "stream": {
            "max_sessions": 2,
            # 第648次：固定硬切块长 10s（取 min(本值, 当前卡 max_window_sec)）。
            # first_sec/step_min_sec 保留为 API 兼容字段，_cfg 里强制对齐块长
            # （create 返回形状不变，前端无需改）；不再有「首条更短/滑窗步长」
            # 的独立语义。滚动/定稿参数（step_safety/keep_left/commit_*/
            # vad_params）一并移除——硬切不使用。
            "window_max_sec": 10.0,
            "first_sec": 10.0,
            "step_min_sec": 10.0,
            # 真流式（第650次）：卡 family 支持原生 delay-token 流（当前仅
            # voxtral）时实时路走原生流：边收边喂、committed 增量定稿上屏 +
            # tentative 进 tail，不再用上面的固定块长；其余卡仍固定块硬切。
            # delay_tokens=6（80ms/token=480ms，合法集 {1..15,30}；Mistral
            # 推荐低延迟档）。native_stream=false 则该卡也回落硬切。
            "native_stream": True,
            "delay_tokens": 6,
            "feed_chunk_sec": 0.5,   # 原生流喂音频粒度（s）
            # 点播“点击即采音缓存、失败/30s 到点一次性 flush”最多缓存 30s，
            # 120s 上限留出实时追赶余量（第643次由 60 上调）。
            "max_backlog_sec": 120.0,
            # 旧会话自动结束口径（第651次）：前端异常退出留下的 streaming
            # 会话按静默时长回收；新建原生会话时若旧会话音频闲置超
            # takeover_idle_sec 则自动接管关闭，不再让用户撞 409。
            "idle_poll_sec": 45.0,
            "idle_audio_sec": 60.0,
            "takeover_idle_sec": 20.0,
            "finish_wait_sec": 15.0,
        },
    },
    "ocr": {"engine": "rapidocr", "mode": "on-demand", "stopped": False},  # engine: llm | rapidocr；mode 仅 rapidocr 生效（llm 归 llm 段管）；stopped 默认随用随拉（20261101 裁定）
    # 翻译模型选择（值 = translate_llm.cards 卡片名，全部走翻译专用 llama-server
    # 实例）：默认 = Hy-MT3-1.8B 卡（2026-11-24 三代开源，迭代 2026-10-V1 基准
    # 决策④的 Hy-MT2-1.8B）；备选 LMT-60-1.7B（中量档）与 LMT-60-0.6B（NLLB
    # 平替轻量卡）。进程内 NLLB 快路径与 Index-Translate-2B 卡已移除
    # （基准实测 NLLB 专名漏译/乱码 + CC-BY-NC 商用风险；Index 术语译坏）——
    # 旧值（含 Hy-MT2 旧卡名）经 _migrate_translate 内存归一，不悬空。首请求
    # 可能触发 llama-server 冷启动/下载。管理页翻译段下拉按模型名展示。
    "translate": {"model": _HY_MT3_CARD["name"], "mode": "on-demand", "stopped": False, "idle_timeout": 600},
    # 翻译 LLM 引擎（llama-server 实例）：与对话 LLM（llm 段，7788）分开启停、
    # 分开选卡，默认卡（首卡）= Hy-MT3-1.8B，备选 = LMT-60-1.7B（中量档）、
    # LMT-60-0.6B（轻量档）。对话/OCR 归 llm 段管，翻译 llm 归本段管，互不牵连。
    # 默认随用随拉同 llm 段口径（20261101 裁定）。
    "translate_llm": {
        "engine": "llamacpp",
        "port": 7789,            # 独立内部端口（llm 段 7788）
        "ctx": 16384,
        "parallel": DEFAULT_SLOTS,  # llama-server 并行槽位（-np），同 llm 段
        "mode": "on-demand",
        "idle_timeout": 600,
        "model": "",             # 空 = 用首卡（内置 Hy-MT3-1.8B，LMT-60 两档备选）
        "stopped": False,
        "cards": [_HY_MT3_CARD, _LMT60_17B_CARD, _LMT60_CARD],
    },
    # cookiefile：Netscape 格式 cookie.txt 路径——仅登录墙内容需要（YouTube 年龄
    # 限制/机器人墙、B 站大会员清晰度等）；务必小号导出（主号自动化下载有风控
    # 封号风险），相对路径基于 backend/ 目录，路径不存在会报错；空 = 不携带
    # cookies_from_browser：自动取已登录浏览器的 cookie（yt-dlp 原生
    # --cookies-from-browser，每次运行直读浏览器 cookie 库＝现用现取，
    # 无静态文件过期问题）；值可为浏览器名（firefox/chrome/edge/brave/
    # vivaldi/chromium…yt-dlp 支持名单）或 auto＝自动探测本机
    # 已装浏览器（Firefox 无加密最稳故最优先），空 = 关闭；与 cookiefile
    # 二选一，cookiefile 优先。Windows 上 Chrome 127+ 因 App-Bound
    # Encryption 解密会失败，Edge/Brave 视版本而定；成功与否取决于
    # 浏览器已登录目标站点
    "ytdl": {"format": "m4a", "cookiefile": "", "cookies_from_browser": ""},
    "binaries": {"gpu": "auto"},                   # auto | vulkan | cuda | cpu
}


def deep_merge(base, override):
    """递归合并：override 覆盖 base，返回新 dict，不改动入参。"""
    out = copy.deepcopy(base)
    for k, v in (override or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = copy.deepcopy(v)
    return out


def _read_disk():
    """读磁盘 config.json；不存在/损坏/非 dict 时返回空 dict（回落默认）。"""
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            disk = json.load(f)
    except (OSError, ValueError):
        return {}
    return disk if isinstance(disk, dict) else {}


def load():
    """读配置：默认值 + config.json 用户覆盖。"""
    merged = deep_merge(copy.deepcopy(DEFAULTS), _read_disk())
    _migrate_translate(merged)
    _migrate_asr(merged)
    return merged


def _migrate_asr(cfg):
    """asr.engine 旧值归一 + 内置卡按名同步/补缺（内存视图，不回写磁盘——
    2026-10-29 统一 transcribe.cpp 后旧值 faster-whisper/qwen3-asr/moss/
    whisper-cpp 均静默回落唯一引擎；档位类旧键不迁移，选中卡缺省 whisper 卡）。

    内置卡为系统所有（管理页只读、同名另存被 400 拒），磁盘里的同名条目
    只是保存时的回声——deep_merge 列表整体覆盖，config.py 里改内置卡
    （描述/参数）传不到存量配置，故按名用 _BUILTIN_ASR_CARDS 现值替换；
    新增内置卡（2026-12-10 voxtral）同理自动补到列表末尾，否则存量
    config.json 的 cards 整表覆盖会让新卡永远不可见。自定义卡不动、顺序保持。"""
    asr = cfg.get("asr") or {}
    eng = ((asr.get("engine")) or "").strip()
    if eng and eng != "transcribe-cpp":
        asr["engine"] = "transcribe-cpp"
    builtin = {c["name"]: c for c in _BUILTIN_ASR_CARDS}
    cards = asr.get("cards")
    if isinstance(cards, list):
        for i, c in enumerate(cards):
            if isinstance(c, dict) and c.get("name") in builtin:
                cards[i] = copy.deepcopy(builtin[c["name"]])
        have = {str(c.get("name")) for c in cards
                 if isinstance(c, dict)}
        for c in _BUILTIN_ASR_CARDS:
            if c["name"] not in have:
                cards.append(copy.deepcopy(c))


def _migrate_translate(cfg):
    """translate 旧值归一 + translate_llm 内置卡按名同步（内存视图，不回写
    磁盘——用户下次保存自然落新键）。

    三类历史残留：
    - engine（已废止的引擎抽象键）→ model（模型名）：曾用 engine: "nllb"|"llm"
      表达引擎路由，用户裁定列表元素应为模型名。只看用户层原始磁盘配置
      （合并视图已被 DEFAULTS 填满，无法区分"用户已设新键"），旧键存在且
      用户层未设新键才迁移。
    - model 指向已移除的模型（进程内 NLLB 快路径废除、Index-Translate-2B 卡
      随 Hy-MT2 上位而删除、Hy-MT2 卡随 Hy-MT3 上位而删除）→ 映射到现役
      等价卡，防下拉/路由悬空："nllb"→LMT-60-0.6B（基准 §5.2b 实测平替）、
      Index 卡名/Hy-MT2 卡名→Hy-MT3（主选）。
    - translate_llm 内置卡按名同步（同 _migrate_asr 口径）：卡片 CRUD 落盘
      整表回声，deep_merge 对 list 整体替换，config.py 换代内置卡（Hy-MT2→
      Hy-MT3）传不到存量配置——磁盘在役内置卡条目用 DEFAULTS 现值替换；
      已退役的 Hy-MT2 条目原地换代为 Hy-MT3 现值（直接剔除会让列表缺默认卡、
      迁移后指针悬空），换代重名去重，用户自定义卡不动、顺序保持。"""
    disk = _read_disk().get("translate")
    legacy = disk.get("engine") if isinstance(disk, dict) else None
    if legacy is not None and not disk.get("model"):
        if legacy == "llm":
            cards = [c for c in (cfg.get("translate_llm", {}).get("cards") or [])
                     if isinstance(c, dict) and c.get("name")]
            cfg["translate"]["model"] = cards[0]["name"] if cards else _HY_MT3_CARD["name"]
        else:
            cfg["translate"]["model"] = _LMT60_CARD["name"]
    remap = {
        "nllb": _LMT60_CARD["name"],
        "indexteam/index-translate-2b-gguf:q4_k_m": _HY_MT3_CARD["name"],
        "tencent/hy-mt2-1.8b-gguf:q4_k_m": _HY_MT3_CARD["name"],
    }
    val = (cfg.get("translate", {}).get("model") or "").strip().lower()
    if val in remap:
        cfg["translate"]["model"] = remap[val]
    # 实例指针 translate_llm.model 与路由段同存卡名（管理页联动写入），同批换代
    ival = (cfg.get("translate_llm", {}).get("model") or "").strip().lower()
    if ival in remap:
        cfg["translate_llm"]["model"] = remap[ival]
    # translate_llm 内置卡同步（builtin 名集合取自 DEFAULTS 现值）
    builtin = {c["name"]: c for c in DEFAULTS["translate_llm"]["cards"]}
    retired = {"tencent/hy-mt2-1.8b-gguf:q4_k_m": _HY_MT3_CARD["name"]}
    tcards = (cfg.get("translate_llm") or {}).get("cards")
    if isinstance(tcards, list):
        out, seen = [], set()
        for c in tcards:
            if not isinstance(c, dict) or not c.get("name"):
                continue
            name = str(c["name"])
            low = name.lower()
            if low in retired:
                card = copy.deepcopy(builtin[retired[low]])  # 退役卡换代现值
            elif name in builtin:
                card = copy.deepcopy(builtin[name])          # 在役卡回声换现值
            else:
                card = c                                     # 自定义卡不动
            if card["name"] in seen:
                continue                                     # 换代重名去重
            seen.add(card["name"])
            out.append(card)
        cfg["translate_llm"]["cards"] = out


def save(cfg):
    """完整写盘（调用方负责先 deep_merge），原子替换。"""
    tmp = CONFIG_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    os.replace(tmp, CONFIG_PATH)


def update_user(body):
    """最小持久化用户设定：body deep merge 进磁盘 config.json 并落盘。

    只写用户层，不把 DEFAULTS 固化进文件（出厂默认永远跟随代码）。
    body 为管理界面提交的部分配置 dict，新值覆盖旧值。返回合并后的磁盘内容。
    """
    disk = deep_merge(_read_disk(), body)
    save(disk)
    return disk


def needs_setup():
    """未选主模型（llm.model 为空）即视为未完成首次设置
    （扩展端据此提示去管理界面选卡）。"""
    return not (load().get("llm") or {}).get("model")


def set_engine_stopped(section, stopped):
    """持久化引擎手动启停标志（config.json <section>.stopped）。

    默认值 stopped=false（默认随用随拉，业务请求自动拉起，20261101 裁定）。
    增量更新（读盘→改单键→save），不固化完整配置：
    - stopped=True（管理页关停）：写入 true → 持久化拦截自动拉起；
    - stopped=False（管理页启动）：移除该键 → 回落默认（随用随拉）。
    """
    disk = _read_disk()
    sec = disk.setdefault(section, {})
    if not isinstance(sec, dict):
        sec = disk[section] = {}
    if stopped:
        sec["stopped"] = True
    else:
        sec.pop("stopped", None)
    save(disk)
