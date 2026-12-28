import { Fragment } from "react";
import type { ReactNode } from "react";
import { useTranslation } from "../i18n";
import CopyButton from "./CopyButton";
import ExternalLink from "./ExternalLink";
import "./AiAssistantView.css";

export interface MarkdownViewProps {
  content?: string;
  /** 兼容可能的调用方命名；content 优先。 */
  text?: string;
  source?: string;
  className?: string;
}

type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;
type TableAlign = "left" | "center" | "right" | undefined;

interface ListItem {
  text: string;
  children: Block[];
}

type Block =
  | { type: "heading"; level: HeadingLevel; text: string }
  | { type: "paragraph"; text: string }
  | { type: "code"; lang: string; code: string }
  | { type: "hr" }
  | { type: "blockquote"; blocks: Block[] }
  | { type: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { type: "table"; headers: string[]; rows: string[][]; aligns: TableAlign[] };

const ESCAPABLE = "[\\\\`*_{}\\[\\]()#+\\-.!~|>]";
const ESCAPABLE_RE = new RegExp(`^${ESCAPABLE}$`);

function normalizeNewlines(source: string): string {
  return source.replace(/\r\n?/g, "\n");
}

function countIndent(line: string): number {
  const match = /^[ \t]*/.exec(line);
  return match ? match[0].replace(/\t/g, "    ").length : 0;
}

interface FenceInfo {
  char: string;
  length: number;
  lang: string;
}

function fenceStart(line: string): FenceInfo | null {
  const match = /^ {0,3}(`{3,}|~{3,})\s*(\S*)/.exec(line);
  if (!match) return null;
  return { char: match[1]![0]!, length: match[1]!.length, lang: match[2]!.trim() };
}

function isFenceClose(line: string, fence: FenceInfo): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  return !!match && match[1]![0] === fence.char && match[1]!.length >= fence.length;
}

function atxHeading(line: string): { level: HeadingLevel; text: string } | null {
  const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
  if (!match) return null;
  const text = (match[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim();
  return { level: match[1]!.length as HeadingLevel, text };
}

function isHorizontalRule(line: string): boolean {
  return /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
}

function isBlockquoteLine(line: string): boolean {
  return /^ {0,3}>/.test(line);
}

function stripBlockquotePrefix(line: string): string {
  return line.replace(/^ {0,3}>[ \t]?/, "");
}

interface ListLineMatch {
  indent: number;
  marker: string;
  ordered: boolean;
  text: string;
}

function listLine(line: string): ListLineMatch | null {
  const match = /^([ \t]*)([-*+]|\d+[.)])[ \t]+(.*)$/.exec(line);
  if (!match) return null;
  return {
    indent: countIndent(match[1]!),
    marker: match[2]!,
    ordered: /^\d/.test(match[2]!),
    text: match[3]!.trim(),
  };
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

function tableAlign(cell: string): TableAlign {
  const trimmed = cell.trim();
  const left = trimmed.startsWith(":");
  const right = trimmed.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return undefined;
}

function isTableSeparator(line: string): boolean {
  if (!line.includes("|")) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function isTableStart(lines: string[], index: number): boolean {
  const header = lines[index];
  const separator = lines[index + 1];
  if (header === undefined || separator === undefined) return false;
  if (!header.includes("|")) return false;
  if (!isTableSeparator(separator)) return false;
  const headerCells = splitTableRow(header);
  const separatorCells = splitTableRow(separator);
  return headerCells.length === separatorCells.length;
}

function dedentLines(lines: string[]): string {
  const nonBlank = lines.filter((line) => line.trim().length > 0);
  if (nonBlank.length === 0) return "";
  const minIndent = Math.min(...nonBlank.map((line) => countIndent(line)));
  return lines
    .map((line) => {
      let remaining = minIndent;
      let index = 0;
      while (index < line.length && remaining > 0) {
        if (line[index] === " ") {
          remaining -= 1;
          index += 1;
        } else if (line[index] === "\t") {
          remaining -= 4;
          index += 1;
        } else break;
      }
      return line.slice(index);
    })
    .join("\n");
}

function isBlockStarter(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  if (!line.trim()) return true;
  if (fenceStart(line)) return true;
  if (atxHeading(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (isBlockquoteLine(line)) return true;
  if (listLine(line)) return true;
  if (isTableStart(lines, index)) return true;
  return false;
}

function parseList(lines: string[], startIndex: number): { block: Block; next: number } {
  const first = listLine(lines[startIndex]!)!;
  const baseIndent = first.indent;
  const ordered = first.ordered;
  const start = ordered ? Number.parseInt(first.marker, 10) || 1 : 1;
  const items: ListItem[] = [];
  let index = startIndex;

  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) {
      let probe = index + 1;
      while (probe < lines.length && !lines[probe]!.trim()) probe += 1;
      const nextMatch = probe < lines.length ? listLine(lines[probe]!) : null;
      if (nextMatch && nextMatch.indent >= baseIndent) {
        index = probe;
        continue;
      }
      break;
    }
    const match = listLine(line);
    if (!match) {
      if (items.length > 0 && countIndent(line) > baseIndent) {
        items[items.length - 1]!.text += `\n${line.trim()}`;
        index += 1;
        continue;
      }
      break;
    }
    if (match.indent < baseIndent) break;
    if (match.indent === baseIndent) {
      if (match.ordered !== ordered) break;
      items.push({ text: match.text, children: [] });
      index += 1;
      continue;
    }
    if (items.length === 0) {
      items.push({ text: match.text, children: [] });
      index += 1;
      continue;
    }
    const nestedStart = index;
    let probe = index;
    while (probe < lines.length) {
      const nestedLine = lines[probe]!;
      if (!nestedLine.trim()) {
        let nextNonBlank = probe + 1;
        while (nextNonBlank < lines.length && !lines[nextNonBlank]!.trim()) nextNonBlank += 1;
        const nextNested = nextNonBlank < lines.length ? listLine(lines[nextNonBlank]!) : null;
        if (nextNested && nextNested.indent > baseIndent) {
          probe = nextNonBlank;
          continue;
        }
        break;
      }
      const probeMatch = listLine(nestedLine);
      if (probeMatch && probeMatch.indent <= baseIndent) break;
      if (!probeMatch && countIndent(nestedLine) <= baseIndent) break;
      probe += 1;
    }
    const nestedSource = dedentLines(lines.slice(nestedStart, probe));
    items[items.length - 1]!.children.push(...parseBlocks(nestedSource));
    index = probe;
  }

  return { block: { type: "list", ordered, start, items }, next: index };
}

function parseBlocks(source: string): Block[] {
  const normalized = normalizeNewlines(source);
  if (!normalized.trim()) return [];
  const lines = normalized.split("\n");
  const blocks: Block[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = fenceStart(line);
    if (fence) {
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !isFenceClose(lines[index]!, fence)) {
        codeLines.push(lines[index]!);
        index += 1;
      }
      if (index < lines.length) index += 1; // closing fence
      blocks.push({ type: "code", lang: fence.lang, code: codeLines.join("\n") });
      continue;
    }

    const heading = atxHeading(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading.level, text: heading.text });
      index += 1;
      continue;
    }

    if (isHorizontalRule(line)) {
      blocks.push({ type: "hr" });
      index += 1;
      continue;
    }

    if (isBlockquoteLine(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length && isBlockquoteLine(lines[index]!)) {
        quoteLines.push(stripBlockquotePrefix(lines[index]!));
        index += 1;
      }
      blocks.push({ type: "blockquote", blocks: parseBlocks(quoteLines.join("\n")) });
      continue;
    }

    if (listLine(line)) {
      const parsed = parseList(lines, index);
      blocks.push(parsed.block);
      index = parsed.next;
      continue;
    }

    if (isTableStart(lines, index)) {
      const headerLine = lines[index]!;
      const separatorLine = lines[index + 1]!;
      const headers = splitTableRow(headerLine);
      const aligns = splitTableRow(separatorLine).map(tableAlign);
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length) {
        const rowLine = lines[index]!;
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        if (isBlockStarter(lines, index) && !rowLine.trim().startsWith("|")) break;
        const cells = splitTableRow(rowLine);
        rows.push(headers.map((_, cellIndex) => cells[cellIndex] ?? ""));
        index += 1;
      }
      blocks.push({ type: "table", headers, rows, aligns });
      continue;
    }

    const paragraphLines: string[] = [line];
    index += 1;
    while (index < lines.length) {
      if (isBlockStarter(lines, index)) break;
      paragraphLines.push(lines[index]!);
      index += 1;
    }
    blocks.push({ type: "paragraph", text: paragraphLines.join("\n").trim() });
  }

  return blocks;
}

function sanitizeUrl(raw: string): string | null {
  let value = raw.trim();
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1).trim();
  if (!value) return null;
  if (/[\u0000-\u0020\u007f]/.test(value)) return null;
  if (!/^(https?:\/\/|mailto:)/i.test(value)) return null;
  return value;
}

interface ParsedLink {
  label: string;
  url: string;
  end: number;
}

function parseLinkAt(text: string, start: number): ParsedLink | null {
  if (text[start] !== "[") return null;
  let labelEnd = -1;
  for (let index = start + 1; index < text.length; index += 1) {
    if (text[index] === "\\") {
      index += 1;
      continue;
    }
    if (text[index] === "]") {
      labelEnd = index;
      break;
    }
  }
  if (labelEnd < 0 || text[labelEnd + 1] !== "(") return null;
  let depth = 1;
  let cursor = labelEnd + 2;
  let urlEnd = -1;
  for (; cursor < text.length; cursor += 1) {
    const ch = text[cursor];
    if (ch === "\\") {
      cursor += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        urlEnd = cursor;
        break;
      }
    }
  }
  if (urlEnd < 0) return null;
  return { label: text.slice(start + 1, labelEnd), url: text.slice(labelEnd + 2, urlEnd), end: urlEnd + 1 };
}

function renderInline(text: string, keyPrefix: string, allowLinks = true): ReactNode[] {
  const nodes: ReactNode[] = [];
  let buffer = "";
  let nodeIndex = 0;
  let index = 0;

  const flushBuffer = () => {
    if (buffer) {
      nodes.push(buffer);
      buffer = "";
    }
  };
  const addNode = (node: ReactNode) => {
    flushBuffer();
    nodes.push(<Fragment key={`${keyPrefix}-${nodeIndex}`}>{node}</Fragment>);
    nodeIndex += 1;
  };

  while (index < text.length) {
    const ch = text[index]!;

    if (ch === "\\" && index + 1 < text.length && ESCAPABLE_RE.test(text[index + 1]!)) {
      buffer += text[index + 1]!;
      index += 2;
      continue;
    }

    if (ch === "`") {
      const runMatch = /^`+/.exec(text.slice(index));
      const run = runMatch ? runMatch[0] : "`";
      const close = text.indexOf(run, index + run.length);
      if (close >= 0) {
        let code = text.slice(index + run.length, close).replace(/\n/g, " ");
        if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0) {
          code = code.slice(1, -1);
        }
        addNode(<code className="md-inline-code">{code}</code>);
        index = close + run.length;
        continue;
      }
    }

    if (allowLinks && ch === "[") {
      const link = parseLinkAt(text, index);
      if (link) {
        const safe = sanitizeUrl(link.url);
        const label = renderInline(link.label, `${keyPrefix}-link-${nodeIndex}`, false);
        if (safe) {
          addNode(
            <ExternalLink className="md-link" href={safe}>
              {label}
            </ExternalLink>
          );
        } else {
          addNode(<>{label}</>);
        }
        index = link.end;
        continue;
      }
    }

    if (allowLinks && ch === "<") {
      const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(text.slice(index));
      if (auto) {
        const raw = auto[1]!;
        const safe = sanitizeUrl(raw);
        if (safe) {
          addNode(
            <ExternalLink className="md-link" href={safe}>
              {raw}
            </ExternalLink>
          );
          index += auto[0].length;
          continue;
        }
      }
    }

    if (allowLinks && (ch === "h" || ch === "H" || ch === "m" || ch === "M") && (index === 0 || /[\s([>]/.test(text[index - 1]!))) {
      const auto = /^(https?:\/\/[^\s<>()]+|mailto:[^\s<>]+)/i.exec(text.slice(index));
      if (auto) {
        let raw = auto[1]!;
        let trailing = "";
        while (/[.,;!?。，；：！？]$/.test(raw)) {
          trailing = raw.slice(-1) + trailing;
          raw = raw.slice(0, -1);
        }
        const safe = sanitizeUrl(raw);
        if (safe) {
          addNode(
            <ExternalLink className="md-link" href={safe}>
              {raw}
            </ExternalLink>
          );
          buffer += trailing;
          index += auto[0].length;
          continue;
        }
      }
    }

    if (text.startsWith("***", index) || text.startsWith("___", index)) {
      const delimiter = text.slice(index, index + 3);
      const close = text.indexOf(delimiter, index + 3);
      if (close > index + 3 && !/\s/.test(text[index + 3]!) && !/\s/.test(text[close - 1]!)) {
        addNode(
          <strong>
            <em>{renderInline(text.slice(index + 3, close), `${keyPrefix}-bi-${nodeIndex}`, allowLinks)}</em>
          </strong>
        );
        index = close + 3;
        continue;
      }
    }

    if (text.startsWith("**", index) || text.startsWith("__", index)) {
      const delimiter = text.slice(index, index + 2);
      const close = text.indexOf(delimiter, index + 2);
      if (close > index + 2 && !/\s/.test(text[index + 2]!) && !/\s/.test(text[close - 1]!)) {
        addNode(<strong>{renderInline(text.slice(index + 2, close), `${keyPrefix}-b-${nodeIndex}`, allowLinks)}</strong>);
        index = close + 2;
        continue;
      }
    }

    if (text.startsWith("~~", index)) {
      const close = text.indexOf("~~", index + 2);
      if (close > index + 2 && !/\s/.test(text[index + 2]!) && !/\s/.test(text[close - 1]!)) {
        addNode(<del>{renderInline(text.slice(index + 2, close), `${keyPrefix}-s-${nodeIndex}`, allowLinks)}</del>);
        index = close + 2;
        continue;
      }
    }

    if (ch === "*" || ch === "_") {
      const intrawordUnderscore =
        ch === "_" && index > 0 && /\w/.test(text[index - 1]!) && index + 1 < text.length && /\w/.test(text[index + 1]!);
      if (!intrawordUnderscore) {
        const close = text.indexOf(ch, index + 1);
        if (
          close > index + 1 &&
          !/\s/.test(text[index + 1]!) &&
          !/\s/.test(text[close - 1]!) &&
          !(ch === "_" && close + 1 < text.length && /\w/.test(text[close + 1]!))
        ) {
          addNode(<em>{renderInline(text.slice(index + 1, close), `${keyPrefix}-i-${nodeIndex}`, allowLinks)}</em>);
          index = close + 1;
          continue;
        }
      }
    }

    if (ch === "\n") {
      addNode(<br />);
      index += 1;
      continue;
    }

    buffer += ch;
    index += 1;
  }
  flushBuffer();
  return nodes;
}

function renderBlocks(
  blocks: Block[],
  keyPrefix: string,
  t: (key: string, params?: Record<string, string | number>) => string
): ReactNode[] {
  return blocks.map((block, blockIndex) => {
    const key = `${keyPrefix}-b${blockIndex}`;
    switch (block.type) {
      case "heading": {
        const Tag = `h${block.level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
        return <Tag key={key}>{renderInline(block.text, `${key}-h`)}</Tag>;
      }
      case "paragraph":
        return <p key={key}>{renderInline(block.text, `${key}-p`)}</p>;
      case "hr":
        return <hr key={key} className="md-hr" />;
      case "blockquote":
        return (
          <blockquote key={key} className="md-quote">
            {renderBlocks(block.blocks, `${key}-q`, t)}
          </blockquote>
        );
      case "list": {
        const ListTag = block.ordered ? "ol" : "ul";
        return (
          <ListTag key={key} className="md-list" start={block.ordered && block.start !== 1 ? block.start : undefined}>
            {block.items.map((item, itemIndex) => (
              <li key={`${key}-li${itemIndex}`}>
                {renderInline(item.text, `${key}-li${itemIndex}`)}
                {item.children.length > 0 && renderBlocks(item.children, `${key}-li${itemIndex}-c`, t)}
              </li>
            ))}
          </ListTag>
        );
      }
      case "code": {
        const displayLang = block.lang || t("ai.markdown.plainText");
        const preLabel = block.lang ? t("ai.markdown.codeBlockAriaLang", { lang: block.lang }) : t("ai.markdown.codeBlockAria");
        return (
          <div key={key} className="md-code-block">
            <div className="md-code-head">
              <span className="md-code-lang">{displayLang}</span>
              <CopyButton
                text={block.code}
                label={t("ai.markdown.copyCode")}
                ariaLabel={t("ai.markdown.copyCodeAria", { lang: displayLang })}
              />
            </div>
            <pre className="md-code-pre" tabIndex={0} role="region" aria-label={preLabel}>
              <code>{block.code}</code>
            </pre>
          </div>
        );
      }
      case "table":
        return (
          <div key={key} className="md-table-wrap" tabIndex={0} role="region" aria-label={t("ai.markdown.tableAria")}>
            <table className="md-table">
              <thead>
                <tr>
                  {block.headers.map((header, cellIndex) => (
                    <th key={`${key}-th${cellIndex}`} style={{ textAlign: block.aligns[cellIndex] ?? "left" }}>
                      {renderInline(header, `${key}-th${cellIndex}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={`${key}-tr${rowIndex}`}>
                    {row.map((cell, cellIndex) => (
                      <td key={`${key}-td${rowIndex}-${cellIndex}`} style={{ textAlign: block.aligns[cellIndex] ?? "left" }}>
                        {renderInline(cell, `${key}-td${rowIndex}-${cellIndex}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      default:
        return null;
    }
  });
}

/** 纯 React 安全 Markdown 渲染：不使用 innerHTML，原始 HTML 只作为文本转义显示。 */
export default function MarkdownView({ content, text, source, className }: MarkdownViewProps) {
  const { t } = useTranslation();
  const raw = content ?? text ?? source ?? "";
  const blocks = raw.trim() ? parseBlocks(raw) : [];
  return <div className={`md-view${className ? ` ${className}` : ""}`}>{renderBlocks(blocks, "md", t)}</div>;
}
