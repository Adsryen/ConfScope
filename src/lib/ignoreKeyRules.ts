import { wildcardMatch } from "./audit";
import type { IgnoreKeyRule } from "../store/settings";
import type { Format } from "./format";
import { extractKeys } from "./keys";

/** 新建一条规则：稳定 id 只用于 React key / 精确撤销，不参与匹配。 */
export function makeIgnoreKeyRule(input: { pattern: string; onlyDataId?: string; reason?: string; enabled?: boolean }): IgnoreKeyRule {
  return {
    id: `ignore_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    pattern: input.pattern.trim(),
    onlyDataId: (input.onlyDataId ?? "").trim(),
    reason: (input.reason ?? "").trim(),
    enabled: input.enabled !== false,
  };
}

export function isRuleEffective(rule: IgnoreKeyRule): boolean {
  return rule.enabled && rule.pattern.trim().length > 0;
}

export function effectiveIgnoreKeyRules(rules: IgnoreKeyRule[] | undefined): IgnoreKeyRule[] {
  return (rules ?? []).filter(isRuleEffective);
}

/** 某条规则是否命中 (key, dataId)：键名走 audit.wildcardMatch；onlyDataId 为空表示全部配置。 */
export function ruleMatchesKey(rule: IgnoreKeyRule, key: string, dataId: string): boolean {
  if (!isRuleEffective(rule)) return false;
  if (rule.onlyDataId && rule.onlyDataId !== dataId) return false;
  return wildcardMatch(rule.pattern, key);
}

export function matchIgnoreKeyRule(rules: IgnoreKeyRule[] | undefined, key: string, dataId: string): IgnoreKeyRule | undefined {
  return (rules ?? []).find((rule) => ruleMatchesKey(rule, key, dataId));
}

/** 把 keysDoc 形态的文本拆回键名列表（去重、保持原序）。 */
export function keyLinesFromText(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    const key = raw.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/** 当前对比里每条规则的命中数（按命中的键数量计，同一个键只算一次）。用于规则卡片上的「命中 N 项」。 */
export function countRuleHits(rules: IgnoreKeyRule[], keys: string[], dataId: string): Record<string, number> {
  const counts: Record<string, number> = {};
  const unique = Array.from(new Set(keys));
  for (const rule of rules) {
    counts[rule.id] = unique.filter((key) => ruleMatchesKey(rule, key, dataId)).length;
  }
  return counts;
}


export type PreparedCompareMode = "text" | "lines" | "key";
export type LineIgnoreRule = IgnoreKeyRule | undefined;

/** 与 diffLines 完全同口径的文本行拆分（保留末尾空行，供行号对齐）。 */
export function splitCompareLines(text: string): string[] {
  const norm = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (norm === "") return [];
  return norm.split("\n");
}

function leadingIndent(line: string): number {
  let width = 0;
  for (const ch of line) {
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 2;
    else break;
  }
  return width;
}

function unquoteKey(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  return s;
}

/** 路径本身或任一父路径命中规则都算命中（忽略父键 = 整段子树一起忽略）。 */
function matchPathRule(rules: IgnoreKeyRule[] | undefined, path: string, dataId: string): IgnoreKeyRule | undefined {
  if (!path || !rules || rules.length === 0) return undefined;
  const pieces = path.split(".").filter(Boolean);
  const candidates: string[] = [];
  for (let i = pieces.length; i >= 1; i -= 1) candidates.push(pieces.slice(0, i).join("."));
  for (const candidate of candidates) {
    const hit = matchIgnoreKeyRule(rules, candidate, dataId);
    if (hit) return hit;
  }
  return undefined;
}

function annotateJsonLines(lines: string[], rules: IgnoreKeyRule[], dataId: string): LineIgnoreRule[] {
  const out: LineIgnoreRule[] = new Array(lines.length).fill(undefined);
  const stack: Array<{ indent: number; path: string }> = [];
  // 压缩成单行的 JSON：解析后只要任一已忽略键存在，整行按忽略行处理（仅文本模式会碰到单行 JSON）。
  const nonEmpty = lines.map((l, i) => ({ l: l.trim(), i })).filter((x) => x.l !== "");
  if (nonEmpty.length === 1 && nonEmpty[0].l.startsWith("{")) {
    try {
      const paths: string[] = [];
      const walk = (value: unknown, prefix: string) => {
        if (!value || typeof value !== "object") return;
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          const next = prefix ? `${prefix}.${k}` : k;
          paths.push(next);
          walk(v, next);
        }
      };
      walk(JSON.parse(nonEmpty[0].l), "");
      if (paths.some((p) => matchPathRule(rules, p, dataId))) out[nonEmpty[0].i] = matchPathRule(rules, paths.find((p) => matchPathRule(rules, p, dataId)) ?? "", dataId);
    } catch {
      // 非法 JSON 走普通逐行解析
    }
    if (out[nonEmpty[0].i]) return out;
  }
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#")) continue;
    const indent = leadingIndent(raw);
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const m = trimmed.match(/^"((?:[^"\\]|\\.)*)"\s*:\s*(.*)$/);
    if (m) {
      const key = m[1].replace(/\\"/g, '"');
      const path = stack.length ? `${stack[stack.length - 1].path}.${key}` : key;
      stack.push({ indent, path });
      out[i] = matchPathRule(rules, path, dataId);
      continue;
    }
    if (stack.length && !/^[}\],]+$/.test(trimmed)) out[i] = matchPathRule(rules, stack[stack.length - 1].path, dataId);
  }
  return out;
}

function annotateStructuredLines(lines: string[], format: Format, rules: IgnoreKeyRule[], dataId: string): LineIgnoreRule[] {
  const out: LineIgnoreRule[] = new Array(lines.length).fill(undefined);
  const fmt = String(format);
  if (fmt === "JSON") return annotateJsonLines(lines, rules, dataId);
  const structured = fmt === "YAML" || fmt === "Properties" || fmt === "TOML";
  const stack: Array<{ indent: number; path: string }> = [];
  let section = "";
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//") || trimmed.startsWith(";")) continue;
    const indent = leadingIndent(raw);
    if (fmt === "TOML" && /^\[[^\]]+\]$/.test(trimmed)) {
      section = trimmed.slice(1, -1).trim();
      stack.length = 0;
      continue;
    }
    if (fmt === "YAML") while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    let rest = trimmed;
    if (fmt === "YAML") {
      while (rest.startsWith("- ")) rest = rest.slice(2).trimStart();
      if (rest === "-") rest = "";
    }
    let key = "";
    if (fmt === "Properties") {
      const m = rest.match(/^([^=:#\s][^=:]*?)\s*[=:]\s*(.*)$/);
      if (m) key = unquoteKey(m[1]);
    } else if (fmt === "TOML") {
      const m = rest.match(/^([^=:#\s][^=:]*?)\s*=\s*(.*)$/);
      if (m) key = unquoteKey(m[1]);
    } else if (fmt === "YAML" || !structured) {
      // YAML / TEXT：key: value（只认第一个冒号；冒号后无值也视为映射键，块内子行继承它）。
      const m = rest.match(/^("[^"]+"|'[^']+'|[^:#]+?)\s*:(?:\s+|$)(.*)$/);
      if (m) key = unquoteKey(m[1]);
    }
    if (!key) {
      // 列表项 / 块标量续行：缩进比当前键更深，或同层以 - 起头，归当前键所有。
      if (fmt === "YAML" && stack.length && (indent > stack[stack.length - 1].indent || trimmed.startsWith("-"))) {
        out[i] = matchPathRule(rules, stack[stack.length - 1].path, dataId);
      }
      continue;
    }
    let path = key;
    if (fmt === "TOML") path = section ? `${section}.${key}` : key;
    else if (fmt === "YAML" && stack.length) path = `${stack[stack.length - 1].path}.${key}`;
    else if (!structured && stack.length) path = `${stack[stack.length - 1].path}.${key}`;
    if (fmt === "YAML" || !structured) stack.push({ indent, path });
    out[i] = matchPathRule(rules, path, dataId);
  }
  return out;
}

/** 对原始文本逐行打上命中规则（不动内容、不改原始配置）。 */
export function annotateRawLines(raw: string, format: Format, rules: IgnoreKeyRule[] | undefined, dataId: string): LineIgnoreRule[] {
  const lines = splitCompareLines(raw);
  if (!rules || rules.length === 0) return lines.map(() => undefined);
  return annotateStructuredLines(lines, format, rules, dataId);
}

/**
 * 给「准备后」的对比文本逐行标注忽略规则，返回数组与 DiffPanel 的行号一一对应：
 * - text：原始文本逐行；
 * - lines：按「忽略顺序」排序后的整行（与 sortedLinesDoc 同口径）；
 * - key：keysDoc 的键名行（键名排序去重）。
 */
export function annotatePreparedLines(
  raw: string,
  format: Format,
  mode: PreparedCompareMode,
  rules: IgnoreKeyRule[] | undefined,
  dataId: string
): LineIgnoreRule[] {
  if (!rules || rules.length === 0) return [];
  if (mode === "key") return extractKeys(raw, format).map((key) => matchIgnoreKeyRule(rules, key, dataId));
  if (mode === "lines") {
    const rawAnnotations = annotateRawLines(raw, format, rules, dataId);
    const pairs = splitCompareLines(raw)
      .map((line, index) => ({ line: line.replace(/\s+$/, ""), rule: rawAnnotations[index] }))
      .filter((item) => item.line.trim() !== "");
    pairs.sort((a, b) => (a.line < b.line ? -1 : a.line > b.line ? 1 : 0));
    return pairs.map((item) => item.rule);
  }
  return annotateRawLines(raw, format, rules, dataId);
}

/** 按行级忽略标注剔除命中行（统计口径用；原展示文本保持不动）。 */
export function filterIgnoredLines(text: string, rules: LineIgnoreRule[] | undefined): string {
  if (!rules || !rules.some(Boolean)) return text;
  const lines = splitCompareLines(text);
  return lines.filter((_, index) => !rules[index]).join("\n");
}

/** 规则卡片用的命中数：取左右两侧行级命中的较大值（同一内容行两侧都命中只算一次）。 */
export function countRuleHitsFromAnnotations(
  rules: IgnoreKeyRule[],
  left: LineIgnoreRule[] | undefined,
  right: LineIgnoreRule[] | undefined
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const rule of rules) {
    const l = (left ?? []).filter((hit) => hit?.id === rule.id).length;
    const r = (right ?? []).filter((hit) => hit?.id === rule.id).length;
    counts[rule.id] = Math.max(l, r);
  }
  return counts;
}


export interface LineKeyInfo {
  /** 原始配置里的完整键路径，如 spring.datasource.password。 */
  key: string;
  kind: "key" | "container" | "list-item" | "continuation";
}

export interface PreparedLineView {
  rulesByLine: LineIgnoreRule[];
  keysByLine: (string | undefined)[];
  keyInfoByLine: (LineKeyInfo | undefined)[];
}

function resolveJsonLineKeys(lines: string[]): (LineKeyInfo | undefined)[] {
  const out: (LineKeyInfo | undefined)[] = new Array(lines.length).fill(undefined);
  const stack: Array<{ indent: number; path: string }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#")) continue;
    const indent = leadingIndent(raw);
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const m = trimmed.match(/^"((?:[^"\\]|\\.)*)"\s*:\s*(.*)$/);
    if (m) {
      const key = m[1].replace(/\\"/g, '"');
      const path = stack.length ? `${stack[stack.length - 1].path}.${key}` : key;
      stack.push({ indent, path });
      out[i] = { key: path, kind: /^[\[{]/.test(m[2].trim()) ? "container" : "key" };
      continue;
    }
    if (stack.length && !/^[}\],]+$/.test(trimmed)) {
      const path = stack[stack.length - 1].path;
      out[i] = { key: path, kind: trimmed.startsWith('"') || trimmed.startsWith("-") ? "list-item" : "continuation" };
    }
  }
  return out;
}

/** 解析原始文本每一行所属的完整键路径（结构格式；注释/空行/纯闭合括号无归属）。 */
export function resolveRawLineKeyInfo(raw: string, format: Format): (LineKeyInfo | undefined)[] {
  const lines = splitCompareLines(raw);
  const fmt = String(format);
  if (fmt === "JSON") return resolveJsonLineKeys(lines);
  const out: (LineKeyInfo | undefined)[] = new Array(lines.length).fill(undefined);
  const structured = fmt === "YAML" || fmt === "Properties" || fmt === "TOML";
  const stack: Array<{ indent: number; path: string }> = [];
  let section = "";
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//") || trimmed.startsWith(";")) continue;
    const indent = leadingIndent(rawLine);
    if (fmt === "TOML" && /^\[[^\]]+\]$/.test(trimmed)) {
      section = trimmed.slice(1, -1).trim();
      stack.length = 0;
      continue;
    }
    if (fmt === "YAML") while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    let rest = trimmed;
    if (fmt === "YAML") {
      while (rest.startsWith("- ")) rest = rest.slice(2).trimStart();
      if (rest === "-") rest = "";
    }
    let key = "";
    let value = "";
    if (fmt === "Properties") {
      const m = rest.match(/^([^=:#\s][^=:]*?)\s*[=:]\s*(.*)$/);
      if (m) { key = unquoteKey(m[1]); value = m[2]; }
    } else if (fmt === "TOML") {
      const m = rest.match(/^([^=:#\s][^=:]*?)\s*=\s*(.*)$/);
      if (m) { key = unquoteKey(m[1]); value = m[2]; }
    } else if (fmt === "YAML" || !structured) {
      const m = rest.match(/^("[^"]+"|'[^']+'|[^:#]+?)\s*:(?:\s+|$)(.*)$/);
      if (m) { key = unquoteKey(m[1]); value = m[2]; }
    }
    if (!key) {
      if (fmt === "YAML" && stack.length && (indent > stack[stack.length - 1].indent || trimmed.startsWith("-"))) {
        const path = stack[stack.length - 1].path;
        out[i] = { key: path, kind: trimmed.startsWith("-") ? "list-item" : "continuation" };
      }
      continue;
    }
    let path = key;
    if (fmt === "TOML") path = section ? `${section}.${key}` : key;
    else if (fmt === "YAML" && stack.length) path = `${stack[stack.length - 1].path}.${key}`;
    else if (!structured && stack.length) path = `${stack[stack.length - 1].path}.${key}`;
    if (fmt === "YAML" || !structured) stack.push({ indent, path });
    const v = value.trim();
    out[i] = { key: path, kind: v === "" || v.startsWith("#") ? "container" : "key" };
  }
  return out;
}

export function resolveRawLineKeys(raw: string, format: Format): (string | undefined)[] {
  return resolveRawLineKeyInfo(raw, format).map((info) => info?.key);
}

/**
 * 给 DiffView 一次算出「准备后文本」的行级忽略标注 + 键路径 + 键类型：
 * 行号下标与 DiffPanel 的行号一一对应（text 原行 / lines 排序后整行 / key keysDoc 键名行）。
 */
export function resolvePreparedView(
  raw: string,
  format: Format,
  mode: PreparedCompareMode,
  rules: IgnoreKeyRule[] | undefined,
  dataId: string
): PreparedLineView {
  if (mode === "key") {
    const keys = extractKeys(raw, format);
    return {
      rulesByLine: keys.map((key) => matchIgnoreKeyRule(rules, key, dataId)),
      keysByLine: keys,
      keyInfoByLine: keys.map((key) => ({ key, kind: "key" as const })),
    };
  }
  const rawInfos = resolveRawLineKeyInfo(raw, format);
  const rawRules = annotateRawLines(raw, format, rules, dataId);
  if (mode === "lines") {
    const pairs = splitCompareLines(raw)
      .map((line, index) => ({ line: line.replace(/\s+$/, ""), rule: rawRules[index], info: rawInfos[index] }))
      .filter((item) => item.line.trim() !== "");
    pairs.sort((a, b) => (a.line < b.line ? -1 : a.line > b.line ? 1 : 0));
    return {
      rulesByLine: pairs.map((item) => item.rule),
      keysByLine: pairs.map((item) => item.info?.key),
      keyInfoByLine: pairs.map((item) => item.info),
    };
  }
  return { rulesByLine: rawRules, keysByLine: rawInfos.map((info) => info?.key), keyInfoByLine: rawInfos };
}


export interface IgnoreWildcardSuggestion {
  pattern: string;
  kind: "leaf" | "parent";
}

/**
 * 从一行解析出的完整键路径快速生成通配符模式：
 * - leaf：同名字段通配，如 spring.datasource.password → *.password（根级 password → *password*）
 * - parent：当前父节点下所有字段，如 spring.datasource.password → spring.datasource.*
 * 父级通配仅在有父路径时给出；结果去重且排除与原键完全相同的模式。
 */
export function wildcardSuggestionsForKey(key: string): IgnoreWildcardSuggestion[] {
  const trimmed = key.trim();
  const segments = trimmed.split(".").filter(Boolean);
  if (segments.length === 0) return [];
  const leaf = segments[segments.length - 1];
  const out: IgnoreWildcardSuggestion[] = [];
  const leafPattern = segments.length > 1 ? `*.${leaf}` : `*${leaf}*`;
  if (leafPattern !== trimmed) out.push({ pattern: leafPattern, kind: "leaf" });
  if (segments.length > 1) {
    const parentPattern = `${segments.slice(0, -1).join(".")}.*`;
    if (parentPattern !== trimmed && parentPattern !== leafPattern) out.push({ pattern: parentPattern, kind: "parent" });
  }
  return out;
}
