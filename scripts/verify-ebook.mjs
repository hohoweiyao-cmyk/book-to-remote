#!/usr/bin/env node
/**
 * verify-ebook.mjs — 电子书交付前验证（**按内容判定，不靠扩展名**）
 *
 * 上传微信读书 / 投送 Kindle 前必须跑，避免把损坏文件、或「反爬错误页」
 * 当成书投出去。
 *
 * 用法:
 *   node verify-ebook.mjs <file> [--expect-size <bytes>] [--size-tolerance <0..1>] [--no-content]
 *
 * 输出 JSON:
 *   {
 *     ok, file, ext,
 *     format,                 // 由文件头嗅探出的真实格式
 *     ext_matches_content,    // 扩展名是否与内容相符（null = 无法判定）
 *     size, sha256,
 *     validation,             // 校验分级，绝不谎报
 *     size_check,             // 与服务端声明大小的比对结果（未传 --expect-size 时为 null）
 *     content,                // 内容体检：章数/字数/目录数/末章结尾/广告词（--no-content 时为 null）
 *     issues[], routing{weread, kindle_mail}, targets{}
 *   }
 *
 * 为什么还要「内容体检」（2026-09-30 加）：容器校验全过的一本《斗破苍穹》
 * （ocf_container + 大小与服务端一致），拆开才发现只有 81 章、末章空、内嵌下载站广告。
 * 容器完整 ≠ 内容完整，所以体积/哈希都对得上也可能是一坨废品。
 *
 * Kindle 投送路由只有一条：kindle_mail（邮箱投送，附件上限 ~5.25MB）。
 * 超限文件 routing.kindle_mail=false 且 issues 给出「换更小版本」的明确建议 —— 不降级、不静默。
 *
 * 校验分级（validation）：
 *   ocf_container  EPUB 容器结构完整（mimetype 正确 + container.xml 存在 + CRC 全通过）
 *   magic_only     仅文件头魔数匹配（PDF / MOBI / AZW3 / 纯文本）
 *   needs_review   无法归类，必须人工检查
 *
 * 退出码: 0 = 通过, 2 = 未通过
 *
 * ⚠️ 即便是 ocf_container，也只证明「容器结构完整」——不等于内容完整，
 * 不是 EPUBCheck，也不是病毒扫描。汇报时不得说成「已通过内容校验」。
 */

import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_EXT, MAX_KINDLE_MAIL,
  inspectContainer, sha256,
} from './ebook-format.mjs';
import { inspectContent } from './book-inspect.mjs';

const WE_READ_OK = ['epub', 'mobi', 'azw3', 'txt', 'pdf', 'doc', 'docx', 'umd'];
const KINDLE_MAIL_OK = ['epub', 'pdf', 'doc', 'docx'];

function main() {
  const argv = process.argv.slice(2);
  const flag = (k, d = null) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const file = argv[0];

  const out = { ok: true, file, issues: [] };
  const emit = () => process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  const die = (msg) => { out.ok = false; out.issues.push(msg); emit(); process.exit(2); };

  if (!file || file.startsWith('--')) {
    return die('用法: node verify-ebook.mjs <file> [--expect-size <bytes>] [--size-tolerance <0..1>]');
  }
  if (!existsSync(file)) return die(`文件不存在: ${file}`);
  const st = statSync(file);
  if (!st.isFile()) return die(`不是普通文件: ${file}`);

  out.size = st.size;
  out.ext = path.extname(file).toLowerCase().replace('.', '');
  const extNorm = out.ext === 'htm' ? 'html' : out.ext;

  // --- 1) 内容嗅探 + 容器校验（全部委托给共用层） ---
  const insp = inspectContainer(file);
  out.issues.push(...insp.issues);
  out.validation = insp.validation;

  // MOBI 与 AZW3 共用 BOOKMOBI 魔数，靠扩展名细分；否则一律记 mobi。
  out.format = insp.raw === 'mobi'
    ? (['azw3', 'azw', 'azw4'].includes(extNorm) ? extNorm : 'mobi')
    : insp.family;

  const allowed = ALLOWED_EXT[insp.raw];
  out.ext_matches_content = allowed ? allowed.includes(extNorm) : null;

  const contentOk = insp.validation === 'ocf_container' || insp.validation === 'magic_only';

  // --- 2) 与服务端声明大小交叉比对（拦住截断下载与错误页） ---
  const expectRaw = flag('--expect-size');
  const tol = Math.max(0, Math.min(1, parseFloat(flag('--size-tolerance', '0.01')) || 0));
  if (expectRaw == null) {
    out.size_check = null;
  } else {
    const expect = Number(expectRaw);
    if (!Number.isFinite(expect) || expect <= 0) {
      out.issues.push(`--expect-size 取值非法：${expectRaw}`);
      out.size_check = null;
    } else {
      const delta = st.size - expect;
      const ratio = Math.abs(delta) / expect;
      const match = ratio <= tol;
      out.size_check = { expected: expect, actual: st.size, delta, ratio: Number(ratio.toFixed(6)), tolerance: tol, match };
      if (!match) {
        out.issues.push(`实际大小 ${st.size}B 与服务端声明 ${expect}B 不符（相差 ${delta > 0 ? '+' : ''}${delta}B，`
          + `${(ratio * 100).toFixed(2)}%）—— 极可能是截断下载或错误页，不要投送`);
      }
    }
  }

  // --- 3) 扩展名与内容不符 ---
  if (out.ext_matches_content === false) {
    out.issues.push(`扩展名 .${out.ext} 与实际内容(${out.format})不一致 —— 请确认是否下错文件`);
  }

  // --- 4) 体积（Kindle 仅邮箱投送一条通道：超限 = 明确失败，不静默降级） ---
  if (contentOk && KINDLE_MAIL_OK.includes(out.format) && st.size > MAX_KINDLE_MAIL) {
    out.issues.push(`超过 Kindle 邮件附件上限 ~5.25MB（实际 ${(st.size / 1048576).toFixed(2)}MB）`
      + ' —— Kindle 仅支持邮箱投送，请改选更小体积的版本（不同版本体积差异常很大，回 search 重选）');
  }
  if (contentOk && !WE_READ_OK.includes(out.format)) out.issues.push(`微信读书可能不支持 .${out.format}`);

  // --- 5) SHA-256（供 .source.json 留痕，日后可核对） ---
  out.sha256 = sha256(file);

  // --- 5.5) 内容体检：残本 / 拼装广告本 / 截断（容器校验查不出来的那一类） ---
  // 只对「容器或魔数判定通过」的文件做，废品没必要再拆一遍。
  // --no-content 用于只想快速看体积/路由时跳过（大书拆包要几秒）。
  if (!argv.includes('--no-content') && contentOk) {
    try {
      const ci = inspectContent(file);
      out.content = { ...ci.stats, warnings: ci.warnings };
      for (const m of ci.issues) out.issues.push(m);
    } catch (e) {
      // 体检脚本自己出错 ≠ 文件有问题：只记 warning，不置 ok=false
      out.content = null;
      out.content_warning = `内容体检失败（请人工拆包确认）：${e.message}`;
    }
  } else {
    out.content = null;
  }

  // --- 6) 投送路由（集中判定，避免各处各判一套） ---
  // Kindle 只走邮箱投送（2026-09-30 起：网页投送通道已整体移除，超限不降级、直接失败并给出建议）
  out.routing = {
    weread: contentOk && WE_READ_OK.includes(out.format),
    kindle_mail: contentOk && KINDLE_MAIL_OK.includes(out.format) && st.size <= MAX_KINDLE_MAIL,
  };
  // 兼容旧字段（targets.kindle 原映射 kindle_web，网页通道移除后改为邮件路由）
  out.targets = { weread: out.routing.weread, kindle: out.routing.kindle_mail };

  out.ok = out.issues.length === 0;
  emit();
  process.exit(out.ok ? 0 : 2);
}

main();
