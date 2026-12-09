"""站点-视频 key 生成（第592次自 asr_job 下沉共享）。

cache_key 产出 site-vid slug（bilibili-BVxx[-pN][-cidN] / youtube-<vid> /
其余站点 host-path-sha8），命名与 yt-dlp make_archive_id
（f'{ie_key.lower()} {video_id}'，B 站即 bilibili BVxx）同规则，仅分隔符
按文件名场景用 `-`——文件名可读、视频号可双向反查。原第439~441次演化
过程见 asr_job 缓存节历史注记。

共享动机：core/ytdl 下载产物文件名改用 key（第592次用户裁定「后端下载
保存文件名都用key」），与 asr_job 缓存 key 同源同规则。

注意：bili_api expand_short（b23.tv 短链展开）只在函数体内懒导入——
bili_api 顶层 `from core.ytdl import parallel_download`，若本模块顶层
导入 bili_api 会与 ytdl→vidkey 形成 import 环。
"""

import hashlib
import logging
import re
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit

log = logging.getLogger(__name__)


def norm_url(url):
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


def cache_key(url):
    """缓存 key 为 site-vid slug（第440次引入；第441次用户裁定「你过虑了，
    ytdl有现成方案就用他的命名规则」——上半场的域名前缀/`--` collapse
    方案作废，回站点名形态）：文件名可读、视频号在文件名里可双向反查
    （slug 拼回站点 URL 即得视频页），取代整串 SHA（不可读不可反查）。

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
            from core import bili_api  # 懒导入防环（见模块头）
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
    norm = norm_url(url)
    h = host[4:] if host.startswith("www.") else host
    p_seg = re.sub(r"[^A-Za-z0-9_-]", "_", unquote(parts.path)).strip("_-")[:60]
    return f"{h}-{p_seg or 'root'}-{hashlib.sha256(norm.encode('utf-8')).hexdigest()[:8]}"
