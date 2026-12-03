/**
 * 编辑态行号槽的跨文件几何一致性守卫（R22）。
 *
 * 为什么读磁盘而不是断言渲染结果：行号、命中行底色、跳到第 N 行的滚动量全靠
 * 「行 i 的 top = PAD_TOP + i * ROW_H」这条公式，而它同时写在两个地方——
 * CodeEditor.tsx / CodeView.tsx 的常量与 styles.css 的自定义属性。jsdom 没有布局引擎，
 * 数值一旦对不上，单测全绿但真机上行号会逐行错位（正是本仓库历史上反复踩的坑）。
 * 这类「CSS 与 TS 同源」的约束只能用静态读文件守住。
 *
 * 轮135 起编辑态换成了 CodeMirror 6（单层渲染）：行号槽由 lineNumbers() 生成
 * （.cm-gutters / .cm-lineNumbers .cm-gutterElement），不再自绘 .code-gutter / .code-ln。
 * 几何同源的等价证据因此变成：
 *   - ROW_H 与 `.code-editor` / `.code-view` 的 --code-row-h 逐值相等；
 *   - `.cm-scroller` 的 lineHeight 必须用 `${ROW_H}px`，不许写相对倍数；
 *   - 编辑态行号槽宽度与浏览态 --code-gutter-w 同一数值；
 *   - 编辑态不再回流旧的两层行号结构（.code-gutter / .code-ln / .code-lines）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PROJECT_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CSS = readFileSync(join(PROJECT_ROOT, "src/styles.css"), "utf8");
const EDITOR = readFileSync(join(PROJECT_ROOT, "src/components/CodeEditor.tsx"), "utf8");
const VIEW = readFileSync(join(PROJECT_ROOT, "src/components/CodeView.tsx"), "utf8");

/** 取 `const NAME = 12;` 形式的数值常量。 */
function tsConst(src: string, name: string): number {
  const m = new RegExp(String.raw`const ${name} = (\d+)`, "m").exec(src);
  expect(m, `找不到常量 ${name}`).not.toBeNull();
  return Number.parseInt(m![1], 10);
}

/** 取某个选择器规则块里 `--name: value;` 的声明值。 */
function cssVar(selector: string, name: string): string {
  const block = new RegExp(`${selector.replace(/\./g, String.raw`\.`)} \\{([^}]*)\\}`, "m").exec(CSS);
  expect(block, `styles.css 里找不到 ${selector} 规则块`).not.toBeNull();
  const decl = new RegExp(`${name}: ([^;]+);`).exec(block![1]);
  expect(decl, `${selector} 里没有 ${name}`).not.toBeNull();
  return decl![1].trim();
}

/** 取 editorTheme 里 `.cm-lineNumbers .cm-gutterElement` 块声明的 minWidth。 */
function editorGutterMinWidth(): string {
  const m = /"\.cm-lineNumbers \.cm-gutterElement": \{[\s\S]*?minWidth: "([^"]+)"/.exec(EDITOR);
  expect(m, "找不到 CodeMirror 行号槽（.cm-lineNumbers .cm-gutterElement）的 minWidth").not.toBeNull();
  return m![1];
}

describe("编辑态与浏览态共用同一套行网格", () => {
  it("CodeEditor 的 ROW_H 与编辑态 / 浏览态的 --code-row-h 逐值相等", () => {
    const rowH = `${tsConst(EDITOR, "ROW_H")}px`;
    expect(cssVar(".code-editor", "--code-row-h")).toBe(rowH);
    expect(cssVar(".code-view", "--code-row-h")).toBe(rowH);
  });

  it("两个视图同网格：编辑态与浏览态的行高、槽宽一致", () => {
    expect(tsConst(EDITOR, "ROW_H")).toBe(tsConst(VIEW, "ROW_H"));
    // 浏览态槽宽常量必须等于它自己的 CSS 变量……
    expect(`${tsConst(VIEW, "GUTTER_W")}px`).toBe(cssVar(".code-view", "--code-gutter-w"));
    // ……编辑态行号槽由 lineNumbers() 生成，宽度也必须与浏览态同一数值。
    expect(editorGutterMinWidth()).toBe(cssVar(".code-view", "--code-gutter-w"));
  });

  it("行高用 ROW_H 常量而不是相对倍数，正文左内边距是固定 px", () => {
    expect(
      EDITOR,
      ".cm-scroller 的 lineHeight 必须用 `${ROW_H}px`：写成 1.5 之类的相对倍数，字号一变网格就和浏览态对不上"
    ).toMatch(/"\.cm-scroller": \{[\s\S]*?lineHeight: `\$\{ROW_H\}px`/);
    expect(EDITOR, ".cm-line 的左内边距必须是固定 px，别跟着字号变成相对量").toMatch(/"\.cm-line": \{ paddingLeft: "\d+px" \}/);
  });

  it("行号槽交给 CodeMirror 的 lineNumbers()，编辑态不再自绘旧的两层行号结构", () => {
    expect(EDITOR).toContain("lineNumbers()");
    expect(EDITOR).not.toContain('className="code-gutter"');
    expect(EDITOR).not.toContain('className="code-lines"');
    expect(EDITOR).not.toContain("code-ln");
  });
});
