import type { Format } from "./format";
import { splitCompareLines, type LineIgnoreRule } from "./ignoreKeyRules";
import type { IgnoreKeyRule } from "../store/settings";

/** 配置对比的注释处理模式：off 参与对比；pure 忽略纯注释行；all 同时忽略行尾注释。 */
export type IgnoreCommentMode = "off" | "pure" | "all";

export const COMMENT_PURE_RULE_ID = "__ignore_comment_pure__";
export const COMMENT_INLINE_RULE_ID = "__ignore_comment_inline__";

export function isCommentFormatSupported(format: Format | string): boolean {
  return String(format).toUpperCase() !== "JSON";
}

export interface CommentLineAnalysis {
  pure: boolean;
  inline: boolean;
  compareLine: string;
}

function findOutsideQuotes(line: string, chars: string[], format: string): number {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (!chars.includes(ch)) continue;
    // YAML / TOML 的 # 必须位于行首或空白之后；TEXT 的 // 也是。
    if (ch === "#" || (format === "TEXT" && ch === "/" && line[i + 1] === "/")) {
      const isLineStart = line.slice(0, i).trim() === "";
      const prev = i > 0 ? line[i - 1] : "";
      if (isLineStart || /\s/.test(prev)) return i;
    }
  }
  return -1;
}

/** 判断一行是纯注释、行尾注释，还是普通代码行；同时给出 all 模式下用于比较的代码部分。 */
export function analyzeCommentLine(line: string, format: Format | string): CommentLineAnalysis {
  const fmt = String(format).toUpperCase();
  if (fmt === "JSON") return { pure: false, inline: false, compareLine: line };
  const trimmed = line.trim();
  if (!trimmed) return { pure: false, inline: false, compareLine: line };

  if (fmt === "XML" || fmt === "HTML") {
    const start = line.indexOf("<!--");
    if (start < 0) return { pure: false, inline: false, compareLine: line };
    const prefix = line.slice(0, start);
    const end = line.indexOf("-->", start + 4);
    const suffix = end >= 0 ? line.slice(end + 3) : "";
    if (prefix.trim() === "") return { pure: true, inline: false, compareLine: line };
    return { pure: false, inline: true, compareLine: `${prefix}${suffix}`.replace(/\s+$/, "") };
  }

  if (fmt === "PROPERTIES") {
    if (trimmed.startsWith("#") || trimmed.startsWith("!")) return { pure: true, inline: false, compareLine: line };
    return { pure: false, inline: false, compareLine: line };
  }

  if (fmt === "TEXT") {
    const idx = findOutsideQuotes(line, ["#"], "TEXT");
    const slash = findOutsideQuotes(line, ["/"], "TEXT");
    const at = idx >= 0 ? idx : slash;
    if (at < 0) return { pure: false, inline: false, compareLine: line };
    const prefix = line.slice(0, at);
    if (prefix.trim() === "") return { pure: true, inline: false, compareLine: line };
    return { pure: false, inline: true, compareLine: prefix.replace(/\s+$/, "") };
  }

  // YAML / TOML：行首 # 或引号外、空白后的 #。TOML 的纯注释与行尾注释同样成立。
  const hash = findOutsideQuotes(line, ["#"], fmt);
  if (hash < 0) return { pure: false, inline: false, compareLine: line };
  const prefix = line.slice(0, hash);
  if (prefix.trim() === "") return { pure: true, inline: false, compareLine: line };
  return { pure: false, inline: true, compareLine: prefix.replace(/\s+$/, "") };
}

export function makeCommentIgnoreRule(kind: "pure" | "inline"): IgnoreKeyRule {
  return {
    id: kind === "inline" ? COMMENT_INLINE_RULE_ID : COMMENT_PURE_RULE_ID,
    pattern: kind === "inline" ? "# inline-comment" : "# comment",
    onlyDataId: "",
    reason: "",
    enabled: true,
  };
}

export interface CommentSideView {
  originalLines: string[];
  normalizedText: string;
  pureRules: LineIgnoreRule[];
  inlineFlags: boolean[];
}

/** 把一侧原文准备成：原始展示行 + 注释剥离后的比较文本 + 纯注释行标记。 */
export function prepareCommentSide(text: string, format: Format | string, mode: IgnoreCommentMode): CommentSideView {
  const lines = splitCompareLines(text);
  if (mode === "off" || !isCommentFormatSupported(format)) {
    return { originalLines: lines, normalizedText: text, pureRules: lines.map(() => undefined), inlineFlags: lines.map(() => false) };
  }
  const pureRules: LineIgnoreRule[] = [];
  const inlineFlags: boolean[] = [];
  const compareLines = lines.map((line) => {
    const info = analyzeCommentLine(line, format);
    pureRules.push(info.pure ? makeCommentIgnoreRule("pure") : undefined);
    const inline = mode === "all" && info.inline;
    inlineFlags.push(inline);
    return inline ? info.compareLine : line;
  });
  return { originalLines: lines, normalizedText: compareLines.join("\n"), pureRules, inlineFlags };
}

/** 批量统计用：按注释处理模式剔除纯注释行 / 行尾注释，保留其余行序。 */
export function filterIgnoredComments(text: string, format: Format | string, mode: IgnoreCommentMode): string {
  if (mode === "off" || !isCommentFormatSupported(format)) return text;
  const lines = splitCompareLines(text);
  const out: string[] = [];
  for (const line of lines) {
    const info = analyzeCommentLine(line, format);
    if (info.pure) continue;
    out.push(mode === "all" && info.inline ? info.compareLine : line);
  }
  return out.join("\n");
}
