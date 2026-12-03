/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import {
  computeFoldRanges,
  enclosingFolds,
  foldRows,
  isFoldableFormat,
  MAX_FOLD_LINES,
  splitHtmlByLines,
  wrapCodeRows,
  type FoldRange,
} from "./codeFold";
import { escapeHtml, highlightCode } from "./highlight";
import { splitLines } from "./codeLines";

/** 与 codeLines.test.ts 同一口径：剥离标签 + 反转义，模拟 .code-area 的 textContent。 */
function textContent(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x27;/g, "'");
}

const YAML = ["server:", "  port: 8080", "  ssl:", "    enabled: true", "    key: /a", "  name: x", "other: 1"].join("\n");

function starts(folds: FoldRange[]): number[] {
  return folds.map((fold) => fold.start).sort((a, b) => a - b);
}

describe("computeFoldRanges", () => {
  it("YAML 按缩进求多层块区间", () => {
    const folds = computeFoldRanges(splitLines(YAML), "YAML");
    expect(folds).toEqual([
      { start: 0, end: 5 },
      { start: 2, end: 4 },
    ]);
  });

  it("空行与注释不打断块", () => {
    const lines = ["a:", "  b: 1", "", "  # note", "  c: 2", "d: 3"];
    expect(computeFoldRanges(lines, "YAML")).toEqual([{ start: 0, end: 4 }]);
  });

  it("列表项的字段各成一块，列表本身也可折叠", () => {
    const lines = ["list:", "  - name: a", "    url: x", "  - name: b"];
    const folds = computeFoldRanges(lines, "YAML");
    expect(folds).toEqual([
      { start: 0, end: 3 },
      { start: 1, end: 2 },
    ]);
  });

  it("文档分隔符断开上一份栈", () => {
    const lines = ["a:", "  b: 1", "---", "c:", "  d: 2"];
    expect(starts(computeFoldRanges(lines, "YAML"))).toEqual([0, 3]);
  });

  it("JSON 按括号配对，跳过字符串里的括号", () => {
    const lines = ["{", '  "a": {', '    "b": "x}y"', "  },", '  "c": [', "    1", "  ]", "}"];
    const folds = computeFoldRanges(lines, "JSON");
    expect(folds).toEqual([
      { start: 0, end: 7 },
      { start: 1, end: 3 },
      { start: 4, end: 6 },
    ]);
  });

  it("Properties/TOML 按 section 折叠，尾部空行不计入", () => {
    const lines = ["[a]", "x=1", "", "[b]", "y=2"];
    expect(computeFoldRanges(lines, "Properties")).toEqual([
      { start: 0, end: 1 },
      { start: 3, end: 4 },
    ]);
  });

  it("TEXT / XML 不提供折叠", () => {
    expect(computeFoldRanges(["<a>", "  <b/>", "</a>"], "XML")).toEqual([]);
    expect(isFoldableFormat("TEXT")).toBe(false);
    expect(isFoldableFormat("YAML")).toBe(true);
    expect(MAX_FOLD_LINES).toBeGreaterThan(1000);
  });

  it("YAML 顶格续行的多行单引号标量也能折叠（mail 模板场景）", () => {
    const lines = ["tpl:", "  mail: '<p> a </p> ", "<p> b </p> '", "next: 1"];
    // tpl 行按缩进可折叠；mail 行的顶格续行再单独给出一个标量折叠区间
    expect(computeFoldRanges(lines, "YAML")).toEqual([
      { start: 0, end: 1 },
      { start: 1, end: 2 },
    ]);
  });

  it("真正未闭合的引号不产出标量折叠区间（缩进块仍在）", () => {
    const lines = ["tpl:", "  mail: '<p> a </p> ", "next: 1"];
    expect(computeFoldRanges(lines, "YAML")).toEqual([{ start: 0, end: 1 }]);
  });
});

describe("foldRows", () => {
  const lines = splitLines(YAML);
  const folds = computeFoldRanges(lines, "YAML");

  it("全展开时映射是恒等的", () => {
    const folded = foldRows(lines.length, folds, new Set());
    expect(folded.rows).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(folded.displayOf).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(folded.marks.get(0)).toEqual({ total: 5, collapsed: false });
    expect(folded.marks.get(2)).toEqual({ total: 2, collapsed: false });
  });

  it("收起外层时内层一并隐藏", () => {
    const folded = foldRows(lines.length, folds, new Set([0]));
    expect(folded.rows).toEqual([0, 6]);
    expect(folded.displayOf[0]).toBe(0);
    expect(folded.displayOf[3]).toBe(-1);
    expect(folded.displayOf[6]).toBe(1);
    expect(folded.marks.get(0)).toEqual({ total: 5, collapsed: true });
  });

  it("只收起内层时，同一父块里的兄弟行仍然可见", () => {
    const folded = foldRows(lines.length, folds, new Set([2]));
    expect(folded.rows).toEqual([0, 1, 2, 5, 6]);
    expect(folded.displayOf[5]).toBe(3);
    expect(folded.marks.get(2)).toEqual({ total: 2, collapsed: true });
  });

  it("enclosingFolds 给出跳转时要逐层展开的那些起点", () => {
    expect(enclosingFolds(4, folds)).toEqual([0, 2]);
    expect(enclosingFolds(6, folds)).toEqual([]);
  });
});

describe("splitHtmlByLines / wrapCodeRows", () => {
  it("跨行的高亮标签在行尾闭合、下一行重开", () => {
    const lines = splitHtmlByLines('<span class="hljs-string">a\nb</span>\nc');
    expect(lines).toEqual(['<span class="hljs-string">a</span>', '<span class="hljs-string">b</span>', "c"]);
  });

  it("包裹后 textContent 与原文逐字相等（含末尾换行）", () => {
    for (const code of ["a\nb", "a\nb\n", "", "\n", "x\r\ny\r\n"]) {
      const html = code.endsWith("\n") ? `${highlightCode(code, "TEXT")}<span></span>` : highlightCode(code, "TEXT");
      const wrapped = wrapCodeRows(html, () => false);
      expect(textContent(wrapped)).toBe(code);
    }
  });

  it("被折叠的行用 display 类隐藏，但正文文本仍在", () => {
    const code = "a:\n  b: 1\n  c: 2\nd: 3";
    const wrapped = wrapCodeRows(escapeHtml(code), (i) => i === 1 || i === 2);
    expect(textContent(wrapped)).toBe(code);
    expect((wrapped.match(/code-row is-folded/g) ?? []).length).toBe(2);
  });

  it("高亮后的 YAML 也能逐行切开并保持文本", () => {
    const code = "a:\n  b: 'x'\n  c: 2";
    const wrapped = wrapCodeRows(highlightCode(code, "YAML"), () => false);
    expect(textContent(wrapped)).toBe(code);
  });
});
