// YAML 解析的兼容层：与运行端（Spring 使用的 SnakeYAML）对齐。
//
// 背景（2026-12 实测）：`yaml` 2.9.0 对多行流标量的续行缩进比其它实现严格。
// 同一份配置（多行单引号 HTML 模板、续行顶格）在四套独立解析器下的结果：
//
//   SnakeYAML 2.2 / 1.33 (Spring 实际使用)  → 解析成功，58 个 key
//   Go yaml.v3                              → 解析成功，58 个 key
//   Python PyYAML 6.0.3                     → 解析成功，58 个 key
//   Node yaml 2.9.0 (本软件原先使用)          → Missing closing 'quote
//
// 四个版本（原样 / 去 Tab / 续行加缩进 / 合并单行）在 SnakeYAML 下解析出的
// createUserTep.mail / updateUserTep.mail / hpgyj.reject 长度与 SHA-256 完全相同，
// 说明「补齐续行缩进」是无损的语法等价变换。
//
// 因此这里在解析失败时做一次**定向**修复：只处理 yaml 报出的
// `Missing closing 'quote` / `Missing closing "quote` 这一类，并且只给该标量的
// 续行补足缩进。修复后必须解析成功、且错误数下降才采用；真正的未闭合引号
// （一直延续到文件末尾）不会被"猜"成合法，仍按错误返回。

import { parseDocument } from "yaml";

type YamlDocument = ReturnType<typeof parseDocument>;
type YamlError = YamlDocument["errors"][number];

/** 兼容修复的最大轮次（一处修完再修下一处）。 */
const MAX_REPAIR_ATTEMPTS = 4;

/** 是否属于「多行流标量续行缩进不足」这一类错误。 */
function isQuoteIndentError(message: string): boolean {
  return /^Missing closing ['"]quote/.test(message);
}

/** 从错误文案判断是单引号还是双引号标量。 */
function quoteOf(message: string): "'" | '"' {
  return message.startsWith('Missing closing "quote') ? '"' : "'";
}

/**
 * 行首 ASCII 空格数。
 *
 * 只认普通空格：YAML 的缩进只允许空格，NBSP(U+00A0) / 全角空格(U+3000) / Tab
 * 都是标量内容的一部分。用 trimStart() 会把它们算成缩进、并在重建行时删掉，
 * 等于静默改写配置值 —— 那就不叫「无损的语法等价修复」了。
 */
function leadingSpaces(line: string): number {
  let i = 0;
  while (i < line.length && line[i] === " ") i += 1;
  return i;
}

/** 去掉行首 ASCII 空格，其余字符（含 NBSP、全角空格、Tab）原样保留。 */
function stripLeadingSpaces(line: string): string {
  return line.slice(leadingSpaces(line));
}

/**
 * 统计一行里「有效」的引号数量。
 * - 单引号：`''` 是转义的一个单引号，奇偶不变，跳过即可；
 * - 双引号：`\"` 是转义，跳过；YAML 单引号标量里的双引号不影响单引号计数。
 */
function countQuotes(line: string, quote: "'" | '"'): number {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === "'") {
      if (ch !== "'") continue;
      if (line[i + 1] === "'") {
        i += 1; // '' 转义
        continue;
      }
      count += 1;
      continue;
    }
    if (ch === "\\") {
      i += 1; // 跳过被转义的字符
      continue;
    }
    if (ch === '"') count += 1;
  }
  return count;
}

/** 由整文档偏移换算 1 基行号。 */
function offsetToLineNumber(text: string, offset: number): number {
  let line = 1;
  const end = Math.min(offset, text.length);
  for (let i = 0; i < end; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/** 从起始行往下找闭合引号所在行；找不到（直到文末仍未闭合）返回 null。 */
function findClosingLine(lines: string[], startLine: number, quote: "'" | '"'): number | null {
  let count = countQuotes(lines[startLine - 1] ?? "", quote);
  if (count % 2 === 0) return null;
  for (let n = startLine + 1; n <= lines.length; n += 1) {
    count += countQuotes(lines[n - 1] ?? "", quote);
    if (count % 2 === 0) return n;
  }
  return null;
}

interface RepairOutcome {
  text: string;
  /** 1 基行号 → 该行新增的 ASCII 空格数（多轮修复累积）。 */
  addedByLine: number[];
}

function repairQuoteIndents(content: string): RepairOutcome {
  const lines = content.split("\n");
  const addedByLine: number[] = [];
  let text = content;
  for (let attempt = 0; attempt < MAX_REPAIR_ATTEMPTS; attempt += 1) {
    const doc = parseDocument(text, { uniqueKeys: true });
    const candidates = doc.errors.filter((error) => isQuoteIndentError(error.message));
    if (!candidates.length) break;

    let changed = false;
    // 从后往前改：行数不变，但这样便于阅读与排查
    const ordered = [...candidates].sort((a, b) => (b.pos?.[0] ?? 0) - (a.pos?.[0] ?? 0));
    for (const error of ordered) {
      const quote = quoteOf(error.message);
      const startLine = error.pos ? offsetToLineNumber(text, error.pos[0]) : 0;
      if (!startLine) continue;
      const endLine = findClosingLine(lines, startLine, quote);
      if (!endLine) continue;
      // 续行必须比该 key 的缩进更深；补到 key 缩进 + 2，已更深的行不动。
      const target = leadingSpaces(lines[startLine - 1]) + 2;
      for (let n = startLine + 1; n <= endLine; n += 1) {
        const line = lines[n - 1];
        if (line === undefined) continue;
        const current = leadingSpaces(line);
        if (current < target) {
          lines[n - 1] = " ".repeat(target) + stripLeadingSpaces(line);
          addedByLine[n] = (addedByLine[n] ?? 0) + (target - current);
          changed = true;
        }
      }
    }
    if (!changed) break;
    text = lines.join("\n");
  }
  return { text, addedByLine };
}

/**
 * 把「修复后文本」里的偏移映射回原文。
 *
 * 修复只会在行首插入 ASCII 空格、不改行数，所以：落在新增空格区内的偏移映射到该行
 * 行首，其余偏移减去该行累计新增的空格数。不做这层映射，validate 拿原文去换算修复后
 * 的 pos，行号列号会整体前移。
 */
function makeOffsetMapper(repairedText: string, addedByLine: number[]): (offset: number) => number {
  return (offset: number): number => {
    if (!addedByLine.length) return offset;
    let line = 1;
    let lineStart = 0;
    const limit = Math.min(Math.max(offset, 0), repairedText.length);
    for (let i = 0; i < limit; i += 1) {
      if (repairedText[i] === "\n") {
        line += 1;
        lineStart = i + 1;
      }
    }
    const added = addedByLine[line] ?? 0;
    if (!added) return offset;
    const column = offset - lineStart;
    return offset - Math.min(Math.max(column, 0), added);
  };
}

const identityOffset = (offset: number): number => offset;

export interface CompatYamlParse {
  /** 解析结果。修复成功时是修复后文本的 AST，值与运行端一致。 */
  doc: YamlDocument;
  /** 是否应用了「多行流标量续行补缩进」的兼容修复。 */
  repaired: boolean;
  /** 修复后仍存在的错误（修复成功时可能为空，也可能只剩与修复无关的错误）。 */
  errors: readonly YamlError[];
  /**
   * 把 doc.errors 里的 pos 偏移换算回**原文**的偏移。
   * 未修复时是恒等函数。调用方要用它来算行列，否则修复补过的空格会让坐标前移。
   */
  mapOffsetToOriginal: (offset: number) => number;
}

/**
 * 解析 YAML：先按原样严格解析；只有出现「续行缩进」类错误时才做定向修复并重解析。
 *
 * 采用修复结果的条件是「错误数比原来少」：少一个就算进步，剩下的错误照常返回，
 * 但它们的 pos 属于修复后文本 —— 调用方必须用 mapOffsetToOriginal 换算回原文，
 * 否则「一处引号缩进 + 一处重复键」这种组合会带着错位坐标展示给用户。
 * 恒不采用「修复后错误数没下降」的结果，保证不会把真正的语法错误洗成合法。
 */
export function parseYamlDocumentCompat(content: string, options: { uniqueKeys?: boolean } = {}): CompatYamlParse {
  const opts = { uniqueKeys: true, ...options };
  const first = parseDocument(content, opts);
  if (!first.errors.length) {
    return { doc: first, repaired: false, errors: first.errors, mapOffsetToOriginal: identityOffset };
  }
  if (!first.errors.some((error) => isQuoteIndentError(error.message))) {
    return { doc: first, repaired: false, errors: first.errors, mapOffsetToOriginal: identityOffset };
  }

  const outcome = repairQuoteIndents(content);
  if (outcome.text === content) {
    return { doc: first, repaired: false, errors: first.errors, mapOffsetToOriginal: identityOffset };
  }

  const second = parseDocument(outcome.text, opts);
  if (second.errors.length >= first.errors.length) {
    return { doc: first, repaired: false, errors: first.errors, mapOffsetToOriginal: identityOffset };
  }
  return {
    doc: second,
    repaired: true,
    errors: second.errors,
    mapOffsetToOriginal: makeOffsetMapper(outcome.text, outcome.addedByLine),
  };
}
