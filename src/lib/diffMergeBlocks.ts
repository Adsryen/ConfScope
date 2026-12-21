import type { DiffRow } from "./diff";

/**
 * 把连续的变更行切成可独立应用的块：
 * - 默认沿用旧口径：一整段连续变更 = 一个块；
 * - YAML（仅逐行正文模式）在任意「下一结构行缩进 < 上一结构行缩进」处切块：
 *   enabled: true（更深） → jetcache:（回到更浅层）时，两段各自拥有箭头；
 *   落差多大都切（2→0、6→0 同样处理），不限于降一级。
 *
 * 返回的数组下标是原始 rows 下标，顺序与旧 changeBlockIndexes 一致。
 */
export function changeBlockIndexes(
  rows: Pick<DiffRow, "type" | "left" | "right">[],
  rowIndex: number,
  options?: { splitYamlDedent?: boolean }
): number[] {
  if (rowIndex < 0 || rowIndex >= rows.length || rows[rowIndex].type === "equal") return [];
  let runStart = rowIndex;
  let runEnd = rowIndex;
  while (runStart > 0 && rows[runStart - 1].type !== "equal") runStart -= 1;
  while (runEnd + 1 < rows.length && rows[runEnd + 1].type !== "equal") runEnd += 1;

  if (!options?.splitYamlDedent) {
    return range(runStart, runEnd);
  }

  const boundaries = new Set<number>();
  for (const side of ["left", "right"] as const) {
    collectDedentBoundaries(rows, runStart, runEnd, side, boundaries);
  }
  const sorted = [...boundaries].sort((a, b) => a - b);
  let segmentStart = runStart;
  let segmentEnd = runEnd;
  for (const boundary of sorted) {
    if (boundary <= rowIndex) segmentStart = Math.max(segmentStart, boundary);
    else if (boundary > rowIndex) {
      segmentEnd = boundary - 1;
      break;
    }
  }
  return range(segmentStart, segmentEnd);
}

function range(start: number, end: number): number[] {
  const out: number[] = [];
  for (let i = start; i <= end; i += 1) out.push(i);
  return out;
}

export function yamlIndentWidth(line: string): number {
  let width = 0;
  for (const ch of line) {
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 2;
    else break;
  }
  return width;
}

function isIgnorableYamlLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === "" || trimmed.startsWith("#");
}

/** 该结构行是否开始一个 YAML 块标量（| / >，可带 chomping / indent 指示符）。 */
function opensYamlBlockScalar(line: string): boolean {
  const code = line.replace(/\s+#.*$/, "").replace(/\s+$/, "");
  return /(?:^|:\s+|-\s+)[|>][+-]?\d*\s*$/.test(code);
}

/**
 * 逐结构行扫描单侧文本，记录所有 dedent 边界。
 * 块标量内容行内部怎么缩进都不算结构级别变化，避免把脚本字符串切碎。
 */
function collectDedentBoundaries(
  rows: Pick<DiffRow, "type" | "left" | "right">[],
  runStart: number,
  runEnd: number,
  side: "left" | "right",
  boundaries: Set<number>
): void {
  let previousIndent: number | null = null;
  let blockScalar: { parentIndent: number; contentIndent: number | null } | null = null;
  for (let i = runStart; i <= runEnd; i += 1) {
    const text = rows[i][side];
    if (text == null || isIgnorableYamlLine(text)) continue;
    const indent = yamlIndentWidth(text);
    if (blockScalar) {
      if (blockScalar.contentIndent == null) {
        if (indent > blockScalar.parentIndent) {
          blockScalar.contentIndent = indent;
          continue;
        }
        // 空块标量：没有更深的内容行，直接结束块标量并继续按结构行处理当前行
        blockScalar = null;
      } else if (indent >= blockScalar.contentIndent) {
        continue;
      } else {
        blockScalar = null;
      }
    }
    if (previousIndent !== null && indent < previousIndent) boundaries.add(i);
    previousIndent = indent;
    if (opensYamlBlockScalar(text)) blockScalar = { parentIndent: indent, contentIndent: null };
  }
}
