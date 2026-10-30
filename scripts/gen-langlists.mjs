#!/usr/bin/env node
/**
 * VocabRadar 浏览器扩展 语言列表生成脚本（Node ESM，2026-10-29）
 *
 * 输入:
 *   - VocabFreq 数据集 README.md（--readme，默认 D:/code/河狸记词/data/hf-upload/VocabFreq/README.md）
 *     内含三段 <!-- BEGIN GENERATED LANGUAGE TABLE:data_<tier> --> 包裹的语言表，
 *     表头 | code | language | native name | ...，第 1 列=语言码、第 3 列=自称名。
 *
 * 输出:
 *   - src/lib/langlists.js（自动生成勿手改）：WF_TIERS / DEFAULT_WF_TIER / SMALL_LANGS
 *
 * 用户裁定"只记住小档，其他靠加载"（2026-10-29）：扩展仅内置 small 档语言列表；
 * middle/large 档运行时经 SW 从数据集 README.md 拉取解析（wf.js WF_LANGS），
 * 解析规则与本脚本同款（第 1 列=码、第 3 列=自称名，跳过表头/分隔行）。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_README = 'D:/code/河狸记词/data/hf-upload/VocabFreq/README.md';
const readmePath = resolve(process.cwd(), process.argv[2] || DEFAULT_README);

const md = readFileSync(readmePath, 'utf8');

// 提取三段语言表（data_small / data_middle / data_large）
const sectionRe = /<!-- BEGIN GENERATED LANGUAGE TABLE:(data_[a-z]+) -->([\s\S]*?)<!-- END GENERATED LANGUAGE TABLE:\1 -->/g;
const tierRe = /^\|\s*([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)\s*\|[^|]*\|\s*(.*?)\s*\|/;
const tiers = {}; // 'data_small' -> [{code, name}]
for (const m of md.matchAll(sectionRe)) {
  const tier = m[1];
  const rows = [];
  for (const line of m[2].split('\n')) {
    const t = tierRe.exec(line);
    if (!t) continue;
    if (t[1] === 'code' || /^-+$/.test(t[1])) continue; // 表头/分隔行
    rows.push({ code: t[1], name: t[2] });
  }
  tiers[tier] = rows;
}

const counts = { data_small: 43, data_middle: 347, data_large: 1000 };
const missing = Object.keys(counts).filter((k) => !tiers[k]);
if (missing.length) {
  console.error(`[gen-langlists] README 缺少语言表段落: ${missing.join(', ')}（来源 ${readmePath}）`);
  process.exit(1);
}
for (const [tier, rows] of Object.entries(tiers)) {
  const mark = rows.length === counts[tier] ? '' : `（预期 ${counts[tier]}，不符，请核对）`;
  console.log(`[gen-langlists] ${tier}: ${rows.length} 语${mark}`);
}

const small = tiers.data_small;
if (small.length !== counts.data_small) {
  console.error(`[gen-langlists] data_small 条数 ${small.length} ≠ ${counts.data_small}，中止，不遮蔽。`);
  process.exit(1);
}

const entries = small.map((r) => `  ${JSON.stringify(r.code)}: ${JSON.stringify(r.name)},`);
const out = `// 自动生成：node scripts/gen-langlists.mjs（勿手改）
// 来源：VocabFreq README.md 三档语言表（第 1 列=码、第 3 列=自称名）。
// 用户裁定"只记住小档，其他靠加载"（2026-10-29）：仅内置 small 档；middle/large
// 档运行时经 SW 从数据集 README.md 拉取解析（wf.js WF_LANGS）。

// 三档档位键（与数据集目录 data_<tier>/ 一致）
export const WF_TIERS = ['small', 'middle', 'large'];
// 默认档位（用户裁定 2026-10-29）
export const DEFAULT_WF_TIER = 'small';

// small 档 ${small.length} 语（README 排序，code → 自称名）
export const SMALL_LANGS = {
${entries.join('\n')}
};
`;
const outPath = resolve(ROOT, 'src/lib/langlists.js');
writeFileSync(outPath, out, 'utf8');
console.log(`[gen-langlists] 已写出 ${outPath}（small 档 ${small.length} 语）`);
