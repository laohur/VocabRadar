/**
 * runaway.js —— 翻译输出失控检测（退化重复输出过滤器）
 *
 * 背景：LLM 渠道（尤其免费直连的小模型）偶发退化输出——HTTP 200 但内容是
 *   单字符无限复读（如 "ooo呜呜呜呜呜呜…" 直至 max_tokens 截断）。这类结果
 *   非空、文字系统也合格，既有"非空 + 原文回显 + 文字系统"三道校验全放行，
 *   会被当成功采纳并展示。本文件给译文加第四道闸：命中任一规则即判"输出失控"。
 *
 * 四条规则（阈值取宽松侧，宁漏勿误伤——误伤会挤掉正常渠道，漏放只是偶尔一条怪译文）：
 *   ① 单字符连跑：同一字符连续 ≥6 个且全文 ≥12 字符 → 失控。
 *      呜×30 一眼即中；"哈哈哈哈哈哈"(6) 因全文不足 12 放行，笑场短句不误伤。
 *   ② 独特字符占比：全文 ≥24 字符且 去重字符数/全长 < 0.25 → 失控。
 *      兜住 "ooo呜呜…"（2/33≈0.06）这类混串，也兜住交替复读（abababab…）。
 *   ③ 长度膨胀：原文 ≥2 字符且 译文长度 > max(原文×6, 60) → 失控。
 *      "只输出译文"约束下正常译文远达不到该倍率；极短原文以 60 字符兜底防误伤。
 *      （第573次：门槛 4→2——"Aïe" 类 3 字符短原文的失控输出此前漏网）
 *   ④ 连续片段复读（第573次）：归一（去标点空白+小写，CJK 保留）后，长度
 *      2-24 字符的片段连续出现 ≥3 次且总跨度 ≥10 字符 → 失控。兜住规则①
 *      罩不住的多字片段循环（"very very very"、"okokokok…"、呜呜×N 类
 *      短于规则①全文门槛的形态）；原文自身含同构连串（任一片段连续 ≥3 次）
 *      时放行——源文本复读的忠实翻译（"非常非常非常"→"very very very
 *      good"）不是失控。跨度 ≥10 门槛放行 "谢谢谢谢谢谢"（3×谢谢=6）类
 *      叠词强调。
 * 检测思路先例：OpenAI Whisper 官方以压缩比判解码循环并换档重试
 *   （compression_ratio_threshold=2.4）、LibreTranslate PR #554 复读折叠、
 *   Argos Translate PR #235 教训（应用侧只做检测+回退，不动解码）。
 * 不引依赖，纯函数零副作用。
 */

// 归一：去空白/标点/下划线、小写。须用 Unicode 属性类（JS 的 \W 是 ASCII
//   口径，会误删中日韩字符致规则④对中文译文失效），\p{L}\p{N} 含 CJK。
function _normText(s) {
  return String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

// t 中是否存在长度 [minL, maxL] 的片段连续出现 ≥minTimes 次、总跨度 ≥minSpan
// 的连串。线性滑窗扫描，不用正则回引用（长串回溯爆炸风险）。
function _hasRepeatRun(t, minL, maxL, minTimes, minSpan) {
  const n = t.length;
  const lMax = Math.min(maxL, Math.floor(n / minTimes));
  for (let L = minL; L <= lMax; L++) {
    const need = L * minTimes;
    for (let i = 0; i + need <= n; i++) {
      const unit = t.slice(i, i + L);
      let j = i + L;
      let times = 1;
      while (times < minTimes && t.slice(j, j + L) === unit) { times++; j += L; }
      if (times < minTimes) continue;
      // minTimes 连串成立：向后延展数满连续次数再量总跨度
      while (j + L <= n && t.slice(j, j + L) === unit) { times++; j += L; }
      if (j - i >= minSpan) return true;
    }
  }
  return false;
}

/**
 * 判断译文是否为失控输出（退化重复/异常膨胀）
 * @param {string} text 渠道返回的译文
 * @param {string} [src] 原文（供长度膨胀/忠实复读规则比对，可省略）
 * @returns {boolean} true=判定失控，应作无效结果处理（换下一渠道/下一家）
 */
export function isRunawayText(text, src) {
  const t = String(text || '').trim();
  if (!t) return false;
  const s = String(src || '').trim();

  // 规则①：最长单字符连跑
  let run = 1;
  let maxRun = 1;
  for (let i = 1; i < t.length; i++) {
    run = (t[i] === t[i - 1]) ? run + 1 : 1;
    if (run > maxRun) maxRun = run;
  }
  if (maxRun >= 6 && t.length >= 12) return true;

  // 规则②：独特字符占比（按 UTF-16 码元计，emoji 密集串本就形似失控，误伤可忽略）
  if (t.length >= 24 && (new Set(t)).size / t.length < 0.25) return true;

  // 规则③：相对原文的长度膨胀（第573次：原文门槛 4→2）
  if (s.length >= 2 && t.length > Math.max(s.length * 6, 60)) return true;

  // 规则④：连续片段复读（第573次）。归一后判，防标点/大小写打断重复
  //   （"very, very, very" 与 "veryveryvery" 同判）；原文含同构连串放行
  const tn = _normText(t);
  if (tn && _hasRepeatRun(tn, 2, 24, 3, 10)) {
    const sn = _normText(s);
    // 原文侧放宽：不限跨度（源文本复读长短不一，忠实翻译不该误伤）
    if (!(sn && _hasRepeatRun(sn, 2, 24, 3, 0))) return true;
  }

  return false;
}
