#!/usr/bin/env node
/**
 * book-inspect.mjs — 内容体检：识别「残本 / 民间拼装广告本 / 截断下载」
 *
 * 为什么要有这一层（2026-09-30 实测教训）：
 *   一本 2.91MB 的《斗破苍穹》容器校验全过（`ocf_container`，与服务端声明大小一致），
 *   拆开才发现目录只到第 81 章（全本 1600+ 章）、末章文件是空的、内嵌 downshu.cn 广告。
 *   —— 也就是说，**容器完整 ≠ 内容完整**。体积与哈希都对得上，照样能是个废品。
 *   之前这一步靠人手工拆包比对，容易漏；现在脚本化，投送前必查。
 *
 * 用法:
 *   node book-inspect.mjs <file>            # 输出 JSON
 *
 * 判定原则（绝不谎报）：
 *   · 只报「能证实的强信号」为 issue（末章空 / 强广告词 / 正文极少）
 *   · 章数、字数、末章结尾这类**需要常识判断**的一律只报告数据，不下结论
 *   · 「没有完本标记」是弱信号：很多正常书也没有，只提示不判错
 */

import { existsSync, statSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { UNZIP } from './ebook-format.mjs';

/**
 * 强广告/拼装本特征：命中即判为「民间拼装本」，不建议投送。
 * 只收**第三方下载站**的标记（站点名 / “由 XX 整理制作” / 导流话术）。
 *
 * ⚠️ 不要把「请大家收藏与推荐 / 起点中文网首发 / 投推荐票、月票」放进这里 ——
 * 2026-09-30 实测：阅文正版《斗破苍穹》末章的作者完本感言里就有这三句，
 * 放进强词表会把官方正版误判成拼装本。那是作者本人的新书宣传，属正常内容。
 */
const STRONG_AD = [
  'downshu', '本图书由', '更多txt好书', '更多TXT好书', '更多精校小说',
  'txt电子书下载', '小说下载', '手打版', '由www.', '整理制作',
  'TXT论坛', 'txt论坛', '电子书免费下载',
];
/** 弱广告特征：只提示，不判错（含正版也常见的作者宣传与公众号导流） */
const WEAK_AD = [
  '微信公众号', 'ewm', '扫码关注', '关注我们', '精排', '免费领取',
  '请大家收藏与推荐', '起点中文网首发', '投推荐票、月票',
  // 注意：不要加「推荐票」这类单独泛词 —— 网文每章末尾都有求票语，
  // 一本 1600 章的小说能命中 300+ 次，纯噪音。
];

/** 完本标记（弱信号，命中说明收尾正常） */
const COMPLETE_MARKERS = [
  '（全文完）', '(全文完)', '（本书完）', '(本书完)', '全书完', '（完）', '(完)',
  '全文完', '本书完', '完本', '大结局', '（大结局）',
];

const TEXT_EXT = ['.html', '.xhtml', '.htm'];

const stripTags = (s) => s.replace(/<[^>]*>/g, '');
const norm = (s) => s.replace(/\s+/g, ' ').trim();

/** 列出压缩包内的文本类条目名 */
function listTextEntries(file) {
  const out = execFileSync(UNZIP, ['-Z1', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out.split('\n').map((s) => s.trim()).filter(Boolean)
    .filter((n) => TEXT_EXT.some((e) => n.toLowerCase().endsWith(e)));
}

/** 统计 TOC 条目数：优先 .ncx 的 navPoint，退回 .opf 的 spine itemref */
function countToc(tmp) {
  let navPoints = 0;
  let spine = 0;
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (e.name.toLowerCase().endsWith('.ncx')) {
        const s = readFileSync(p, 'utf8');
        navPoints += (s.match(/<navPoint[\s>]/g) || []).length;
        navPoints = Math.max(navPoints, (s.match(/<text>/g) || []).length);
      } else if (e.name.toLowerCase().endsWith('.opf')) {
        const s = readFileSync(p, 'utf8');
        spine = Math.max(spine, (s.match(/<itemref[\s>]/g) || []).length);
      }
    }
  };
  walk(tmp);
  return navPoints || spine || 0;
}

/**
 * 正文体检。返回 { stats, issues, warnings }
 * 非 epub（非 ZIP）时退化为直接读文件算字数。
 */
export function inspectContent(file, { extract = true } = {}) {
  const stats = {
    chapter_files: 0, toc_entries: 0, text_chars: 0,
    ad_strong: [], ad_weak: [], ad_tail_only: [],
    ending: '', complete_marker: null,
    last_file: '', last_file_chars: 0,
  };
  const issues = [];
  const warnings = [];

  if (!existsSync(file)) { issues.push('文件不存在'); return { stats, issues, warnings }; }
  const st = statSync(file);
  if (!st.isFile() || st.size === 0) { issues.push('不是普通文件或为空'); return { stats, issues, warnings }; }

  // 纯文本：直接算
  const head = readFileSync(file).subarray(0, 4).toString('latin1');
  if (head !== 'PK\x03\x04') {
    try {
      const t = readFileSync(file, 'utf8');
      stats.text_chars = t.replace(/\s/g, '').length;
      stats.text_chars = Math.round(stats.text_chars);
      stats.ending = norm(t.slice(-120));
      stats.complete_marker = COMPLETE_MARKERS.some((m) => stats.ending.includes(m));
    } catch { /* 二进制但非 zip，跳过正文统计 */ }
    return { stats, issues, warnings };
  }

  if (!extract) return { stats, issues, warnings };

  const tmp = mkdtempSync(path.join(tmpdir(), 'bookinspect-'));
  try {
    const entries = listTextEntries(file);
    stats.toc_entries = 0;
    if (entries.length) {
      // 只解压文本条目，跳过图片（省时间，也避免几 MB 封面拖慢扫描）
      try {
        execFileSync(UNZIP, ['-q', '-o', file, '-d', tmp, '*.html', '*.xhtml', '*.htm', '*.ncx', '*.opf'],
          { stdio: 'ignore', maxBuffer: 8 * 1024 * 1024 });
      } catch { /* 部分条目失败不影响整体 */ }
    }

    // 收集正文文件（排序后取最后一个当末章）
    const files = [];
    const walk = (dir) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (TEXT_EXT.some((x) => e.name.toLowerCase().endsWith(x))) files.push(p);
      }
    };
    walk(tmp);
    files.sort();
    stats.chapter_files = files.length;
    stats.toc_entries = countToc(tmp);

    let all = '';
    // 强词命中按「是否只出现在末章」分别计数：末章的完本感言/版权页常带导流话术，
    // 只出现在那里时不足以判定为拼装本（正版也常见）。
    const strongBody = new Map();
    const strongTail = new Map();
    for (let i = 0; i < files.length; i++) {
      let s = '';
      try { s = stripTags(readFileSync(files[i], 'utf8')); } catch { continue; }
      all += s;
      const isTail = i >= files.length - 2;   // 末章 + 次末章（感言常在倒数两节）
      for (const kw of STRONG_AD) {
        const n = s.split(kw).length - 1;
        if (n <= 0) continue;
        const bucket = isTail ? strongTail : strongBody;
        bucket.set(kw, (bucket.get(kw) || 0) + n);
      }
    }
    stats.text_chars = all.replace(/\s/g, '').length;

    for (const [kw, n] of strongBody) stats.ad_strong.push({ kw, n });
    for (const kw of WEAK_AD) { const n = all.split(kw).length - 1; if (n > 0) stats.ad_weak.push({ kw, n }); }
    // 只在末章出现的强词：降级为弱信号，但保留在 stats 里供人看
    stats.ad_tail_only = [...strongTail].map(([kw, n]) => ({ kw, n }));
    for (const [kw, n] of strongTail) if (!strongBody.has(kw)) stats.ad_weak.push({ kw: `${kw}(仅末章)`, n });

    if (files.length) {
      const last = files[files.length - 1];
      stats.last_file = path.basename(last);
      let t = '';
      try { t = stripTags(readFileSync(last, 'utf8')); } catch { /* ignore */ }
      stats.last_file_chars = t.replace(/\s/g, '').length;
      stats.ending = norm(stripTags(t)).slice(-120);
      stats.complete_marker = COMPLETE_MARKERS.some((m) => stats.ending.includes(m));
    }

    // --- 强信号 → issue ---
    if (stats.chapter_files > 0 && stats.last_file_chars === 0) {
      issues.push(`末章文件 ${stats.last_file} 没有任何文字 —— 文件被截断或拼装不全，不要投送`);
    }
    if (stats.ad_strong.length) {
      const kws = stats.ad_strong.map((a) => `${a.kw}×${a.n}`).join('、');
      issues.push(`正文含推广/拼装站标记（${kws}）—— 民间拼装本特征，建议换结构干净的版本`);
    }
    // 阈值刻意压得很低：正常的小册子/短篇集也可能只有 1~3 万字，
    // 用 2 万做硬判会把它们误杀。真正确定是废品的是「个位数 KB」那一档。
    if (stats.chapter_files > 0 && stats.text_chars < 2000) {
      issues.push(`正文仅 ${stats.text_chars} 字（${stats.chapter_files} 个正文文件）—— 几乎可以确定是残本/空壳`);
    } else if (stats.chapter_files > 0 && stats.text_chars < 20000) {
      warnings.push(`正文仅 ${stats.text_chars} 字 —— 偏短，若是长篇请核对是否完整（短篇集/小册子属正常）`);
    }

    // --- 弱信号 → warning（只提示，不下结论） ---
    if (!stats.complete_marker && stats.chapter_files > 0) {
      warnings.push('末章未出现「全文完/本书完/大结局」等收尾标记 —— 需人工确认是否完本');
    }
    if (stats.toc_entries && stats.chapter_files && stats.toc_entries < 100 && stats.chapter_files > 200) {
      warnings.push(`目录仅 ${stats.toc_entries} 条却有 ${stats.chapter_files} 个正文文件 —— 目录与正文不匹配，请核对`);
    }
    if (stats.ad_weak.length) {
      warnings.push(`正文出现弱推广词：${stats.ad_weak.map((a) => `${a.kw}×${a.n}`).join('、')}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  return { stats, issues, warnings };
}

// CLI
if (process.argv[1] && process.argv[1].endsWith('book-inspect.mjs')) {
  const file = process.argv[2];
  if (!file) {
    process.stdout.write(JSON.stringify({ error: '用法: node book-inspect.mjs <file>' }) + '\n');
    process.exit(2);
  }
  const r = inspectContent(file);
  process.stdout.write(JSON.stringify({ file, ...r, ok: r.issues.length === 0 }, null, 2) + '\n');
  process.exit(r.issues.length === 0 ? 0 : 2);
}
