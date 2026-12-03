// 配置正文的层级折叠：折叠区间计算、可见行映射、按行包裹高亮 HTML。
//
// 为什么放在 lib 而不是组件里：折叠的几何口径（display index ↔ 真实行号）要能被单测
// 逐条钉住，CodeView 只负责渲染与事件。这里全部是纯函数。
//
// 关键不变式（与 codeLines.ts 同一条）：wrapCodeRows 产出的 HTML 交给 <pre> 后，
// textContent 必须与原始代码逐字符相等——被折叠的行只是 display:none，它们的换行符
// 仍在自己的 <span> 里，所以复制/检索/retest 读到的正文不受折叠影响。

import type { Format } from "./format";

/** 一个可折叠区间：从父行 start 到块末行 end（0 基，含两端）。 */
export interface FoldRange {
  start: number;
  end: number;
}

/**
 * 折叠只对不超过这个行数的正文启用。
 *
 * 折叠态要把整篇正文包成一行一个 <span>（否则无法按行 display:none），
 * 20 万行时这串 HTML 与 DOM 节点量都不适合一次重建；配置文件的现实规模远小于此。
 * 超限时退化为纯文本视图（不提供折叠槽），不影响浏览与查找。
 */
export const MAX_FOLD_LINES = 20000;

/** 该格式是否提供层级折叠。XML/HTML 的标签匹配留作后续，TEXT 无层级可言。 */
export function isFoldableFormat(format: Format): boolean {
  switch (format) {
    case "YAML":
    case "JSON":
    case "Properties":
    case "TOML":
      return true;
    default:
      return false;
  }
}

/** 缩进宽度（tab 按 1 计，与"YAML 禁止 tab 缩进"的报错口径一致）。 */
function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function isNoise(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === "" || trimmed.startsWith("#");
}

/**
 * YAML：按缩进栈求块区间。
 *
 * 不依赖「key:」语法，所以块序列、锚点、流式标量都能正确配对；列表项
 * （`- name: x` 后跟同层字段）也会各成一个折叠块。文档分隔符 `---` / `...`
 * 视作缩进 -1，把栈清空后再继续。
 *
 * 复杂度 O(n)：每个行只入栈出栈一次。
 */
function computeIndentFolds(lines: string[]): FoldRange[] {
  const folds: FoldRange[] = [];
  const stack: { indent: number; start: number; last: number }[] = [];
  const closeTop = () => {
    const top = stack.pop();
    if (top && top.last > top.start) folds.push({ start: top.start, end: top.last });
  };
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (isNoise(raw)) continue;
    const trimmed = raw.trim();
    if (/^(---|\.\.\.)$/.test(trimmed)) {
      while (stack.length) closeTop();
      continue;
    }
    const indent = indentOf(raw);
    while (stack.length && indent <= stack[stack.length - 1].indent) closeTop();
    if (stack.length) stack[stack.length - 1].last = i;
    stack.push({ indent, start: i, last: i });
  }
  while (stack.length) closeTop();
  return folds;
}

/**
 * JSON：按括号配对求折叠区间（跳过字符串与转义，注释不是合法 JSON，不处理）。
 * 单行 JSON（压缩格式）没有可折叠的行，自然不会产出区间。
 */
function computeJsonFolds(lines: string[]): FoldRange[] {
  const folds: FoldRange[] = [];
  const stack: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{" || ch === "[") stack.push(i);
      else if (ch === "}" || ch === "]") {
        const start = stack.pop();
        if (start !== undefined && i > start) folds.push({ start, end: i });
      }
    }
  }
  return folds;
}

/** Properties / TOML：`[section]` 折叠到下一个 section 之前（尾部空行不计入块）。 */
function computeSectionFolds(lines: string[]): FoldRange[] {
  const starts: number[] = [];
  lines.forEach((line, i) => {
    if (/^\s*\[\[?[^\]]+\]\]?\s*$/.test(line)) starts.push(i);
  });
  const folds: FoldRange[] = [];
  starts.forEach((start, k) => {
    let end = (k + 1 < starts.length ? starts[k + 1] : lines.length) - 1;
    while (end > start && !lines[end].trim()) end -= 1;
    if (end > start) folds.push({ start, end });
  });
  return folds;
}

/** 统计一行里有效引号数（`''` 与 `\"` 是转义，奇偶不变）。 */
function countQuotes(line: string, quote: "'" | '"'): number {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === "'") {
      if (ch !== "'") continue;
      if (line[i + 1] === "'") {
        i += 1;
        continue;
      }
      count += 1;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === '"') count += 1;
  }
  return count;
}

/** 该行是否以引号开启一个值：`key: '...` / `- '...`。 */
function valueQuoteOf(line: string): "'" | '"' | null {
  const viaKey = /^[^:#]*:\s*(['"])/.exec(line);
  if (viaKey) return viaKey[1] as "'" | '"';
  const viaItem = /^\s*-\s+(['"])/.exec(line);
  if (viaItem) return viaItem[1] as "'" | '"';
  return null;
}

/**
 * YAML 多行引号标量：`mail: '第一行` 后面顶格继续、直到 `'` 闭合。
 *
 * 缩进块算法看不见这种块（续行不比 key 深），但 Nacos 等编辑器会把它当成可折叠单元。
 * 只在引号确实未在本行闭合时才向下找闭合行；一直找不到（真语法错误）就不产出区间。
 */
function computeQuoteFolds(lines: string[]): FoldRange[] {
  const folds: FoldRange[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (isNoise(line)) continue;
    const quote = valueQuoteOf(line);
    if (!quote) continue;
    let total = countQuotes(line, quote);
    if (total % 2 === 0) continue;
    for (let j = i + 1; j < lines.length; j += 1) {
      total += countQuotes(lines[j], quote);
      if (total % 2 === 0) {
        if (j > i) folds.push({ start: i, end: j });
        break;
      }
    }
  }
  return folds;
}

/** 同一个起始行只保留最长区间（缩进块与多行标量可能指向同一父行）。 */
function mergeFolds(folds: FoldRange[]): FoldRange[] {
  const byStart = new Map<number, FoldRange>();
  for (const fold of folds) {
    const current = byStart.get(fold.start);
    if (!current || fold.end > current.end) byStart.set(fold.start, fold);
  }
  return [...byStart.values()].sort((a, b) => a.start - b.start);
}

/** 按格式求全部可折叠区间（0 基、含两端），按起始行升序。 */
export function computeFoldRanges(lines: string[], format: Format): FoldRange[] {
  const folds = (() => {
    switch (format) {
      case "YAML":
        return mergeFolds([...computeIndentFolds(lines), ...computeQuoteFolds(lines)]);
      case "JSON":
        return computeJsonFolds(lines);
      case "Properties":
      case "TOML":
        return computeSectionFolds(lines);
      default:
        return [];
    }
  })();
  return folds.sort((a, b) => a.start - b.start);
}

/** 折叠后的行映射。 */
export interface FoldedRows {
  /** display index → 真实行号（0 基）。 */
  rows: number[];
  /** 真实行号 → display index；被折叠隐藏时为 -1。 */
  displayOf: number[];
  /**
   * 每个 display index 的折叠信息（只有块起点才有）：
   * `total` = 块内子行数（start+1..end 的行数），`collapsed` = 当前是否收起。
   */
  marks: Map<number, { total: number; collapsed: boolean }>;
}

/**
 * 把「真实行」映射成「可见行」。
 *
 * 折叠区间可以嵌套：外层收起时内层整体不可见，不需要先展开内层；
 * 内层收起只影响它自己那一段。被隐藏的行 displayOf 记 -1。
 */
export function foldRows(totalLines: number, folds: FoldRange[], collapsed: ReadonlySet<number>): FoldedRows {
  const byStart = new Map<number, FoldRange>();
  for (const fold of folds) {
    if (fold.start >= 0 && fold.end > fold.start && fold.end < totalLines) byStart.set(fold.start, fold);
  }
  const rows: number[] = [];
  const displayOf = new Array<number>(totalLines).fill(-1);
  const marks = new Map<number, { total: number; collapsed: boolean }>();
  const blocked = new Uint8Array(totalLines);
  for (let i = 0; i < totalLines; i += 1) {
    if (blocked[i]) continue;
    const display = rows.length;
    rows.push(i);
    displayOf[i] = display;
    const fold = byStart.get(i);
    if (!fold) continue;
    const collapsedNow = collapsed.has(i);
    marks.set(display, { total: fold.end - i, collapsed: collapsedNow });
    if (collapsedNow) {
      for (let j = i + 1; j <= fold.end; j += 1) blocked[j] = 1;
      i = fold.end;
    }
  }
  return { rows, displayOf, marks };
}

/** 找出所有包含该真实行的折叠起点（用于跳转时逐层展开）。 */
export function enclosingFolds(realLine: number, folds: FoldRange[]): number[] {
  return folds.filter((fold) => realLine > fold.start && realLine <= fold.end).map((fold) => fold.start);
}

const TAG_RE = /^<(\/?)([A-Za-z][A-Za-z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>$/;

/**
 * 把高亮后的整篇 HTML 按 \n 切成行，并保证每行标签闭合。
 *
 * highlight.js 的 token <span> 可能跨行（块标量、多行字符串）。直接 split("\n")
 * 会把这些标签切成前后半截，浏览器整篇解析时还能自愈，但按行包裹后每行是独立的
 * <span>，半截标签会被就地补全成错误的嵌套。这里维护开放标签栈：行尾补闭合、
 * 下一行开头重开，切出来的每行都是合法片段，拼回去的文本与标签结构与原来等价。
 */
export function splitHtmlByLines(html: string): string[] {
  const lines: string[] = [];
  const stack: string[] = [];
  let current = "";
  const tokens = html.match(/<[^>]*>|\n|[^<\n]+|</g) ?? [];
  for (const token of tokens) {
    if (token === "\n") {
      let closed = current;
      for (let k = stack.length - 1; k >= 0; k -= 1) closed += closingTagOf(stack[k]);
      lines.push(closed);
      current = stack.join("");
      continue;
    }
    if (token.startsWith("<")) {
      const match = TAG_RE.exec(token);
      if (match) {
        const [, slash, , rest] = match;
        const selfClosing = /\/\s*$/.test(rest);
        if (slash) {
          if (stack.length) stack.pop();
        } else if (!selfClosing) {
          stack.push(token);
        }
      }
    }
    current += token;
  }
  lines.push(current);
  return lines;
}

function closingTagOf(openTag: string): string {
  const match = /^<([A-Za-z][A-Za-z0-9-]*)/.exec(openTag);
  return match ? `</${match[1]}>` : "";
}

/**
 * 按行包裹 HTML：每个真实行一个 `.code-row`，行尾的 \n 放进 span 内部。
 *
 * - 换行符必须在 span 内：`display:none` 才会连同换行一起消失（否则留一条空行，
 *   行号层与正文当场错位）；
 * - 行与行之间不插入任何字符，textContent 与原文逐字相等；
 * - 最后一行不加 \n（与 splitLines 的段数/换行数口径一致）。
 */
export function wrapCodeRows(html: string, isHidden: (realLine: number) => boolean): string {
  const parts = splitHtmlByLines(html);
  let out = "";
  for (let i = 0; i < parts.length; i += 1) {
    const hidden = isHidden(i);
    const tail = i < parts.length - 1 ? "\n" : "";
    out += `<span class="code-row${hidden ? " is-folded" : ""}">${parts[i]}${tail}</span>`;
  }
  return out;
}
