/**
 * 查找栏打开时的顶部净空只认一个出口（轮27 波58 / F-8，轮49 起分两派）。
 *
 * 缺陷长什么样：`.code-find` 是浮在正文上的绝对定位层，而 `scrollLineIntoView` 是
 * `clamp(y - clientHeight / 2, 0, …)` —— 命中在文件开头时算出负数被夹到 0，**没有任何滚动余量**
 * 把行让到条子下面。于是搜 `spring:` / `serverPort:` 这类就在第 1 行的顶层键，
 * 开栏后红字与命中行底色整条被查找条盖住（实测盖住第 1-2 行）。
 *
 * 只能靠留白解决，而「行 i 的 top = 净空 + i * ROW_H」这条公式同时被行号层、命中行底色层、
 * 可见区间计算、缩略图四处使用 ⇒ 净空必须是**一个**数导出的，改一处四层跟着走。
 *
 * 口径（轮133：编辑态换成 CodeMirror 后不再套行号公式，净空改走 CSS 变量）：
 * 1. 净空公式住在 src/lib/codeScroll.ts（padTopForFindBar / measureFindBarHeight），谁量谁调用；
 *    编辑态换 CM 后不再用这条公式——它一旦重新出现，就是第二份净空口径复活。
 * 2. 「条高在绘制前量 + 关栏清零」这套编排只有一个出处：套行号公式的代码视图还握着一份
 *    （轮49 时浏览态 + 编辑态各一份，编辑态改 CM 后只剩浏览态），量 DOM 的两个宿主统一经
 *    src/lib/useFindLayer.ts；再冒第三份就是第五处要各自漏改的地方。
 * 3. 条高必须**绘制前**在 useLayoutEffect 里量（窄容器 flex-wrap 成两行是真会发生的事），
 *    且关栏时把量到的值清零，否则下一份文件带着旧条高开栏；
 * 4. 净空那个数必须真的下发到正文：浏览态走 `--code-pad-top`；编辑态走 `--cm-content-pad-top`
 *    （主题里 `.cm-content` 的 paddingTop 消费它）；量 DOM 那一派走锚点高度
 *    ——锚点是滚动容器的在流子元素，撑净空而不动 padding / overflow；
 * 5. CSS 变量基础值与实现同值：浏览态 `--code-pad-top` = PAD_TOP 常量；编辑态
 *    `.code-editor-cm-host` 的 `--cm-content-pad-top` = 主题兜底值 = 关栏派生值。
 *    净空只由内联覆盖下发，CSS 里写死大值会让关栏后正文凭空矮一截。
 * 6. 开栏那个数必须真的把首行让出来：52px ≥ FIND_BAR_TOP + 兜底栏高 + FIND_BAR_GAP。
 */
import { describe, expect, it } from "vitest";
import { readScannedSource } from "./scanUtils";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT } from "./scanUtils";

const LIB = "src/lib/codeScroll.ts";
const CODE_VIEW = "src/components/CodeView.tsx";
const CODE_EDITOR = "src/components/CodeEditor.tsx";
const DIFF_PANEL = "src/components/DiffPanel.tsx";
const UNIFIED_DIFF = "src/components/UnifiedDiff.tsx";
const LAYER = "src/lib/useFindLayer.ts";
const BAR = "src/components/FindBar.tsx";
const CSS_FILE = "src/styles.css";

const CSS = readFileSync(join(PROJECT_ROOT, CSS_FILE), "utf8");

/**
 * 三个派别（轮133 按**几何口径**切：编辑态换成 CodeMirror 后不再套行号公式）：
 * - FORMULA_HOSTS 套行号公式：定行高 + 还要 syncScroll() 把 transform 推给行号层与缩略图，
 *   自己握着条高测量；
 * - CM_HOST 用 CodeMirror：行号层 / 命中层由 CM 自己画，净空是一个 CSS 变量
 *   （`--cm-content-pad-top`，开栏 52 / 关栏 12），不量条高、不含公式；
 * - DOM_HOSTS 量 DOM：`.diff-cell` / `.udiff-text` 是 pre-wrap + break-all，一行长 JSON 能在
 *   视口里占十几屏，行号公式在那儿不成立 ⇒ 测量与落地都交给共享层，宿主只把净空接到锚点上。
 */
const FORMULA_HOSTS = [CODE_VIEW];
const CM_HOST = CODE_EDITOR;
const DOM_HOSTS = [DIFF_PANEL, UNIFIED_DIFF];
/** 握有条高测量编排的地方：套公式的代码视图 + 共享层，只此两处（CM 不再量）。 */
const MEASURERS = [...FORMULA_HOSTS, LAYER];
/** 渲染查找条的宿主：四个。 */
const JSX_HOSTS = [CODE_VIEW, CODE_EDITOR, ...DOM_HOSTS];
/** 各宿主递给查找条的那颗 ref：必须是宿主自己的裸 ref，不许换成根节点（量到的是整页高度）。 */
const BAR_REF_OF: Record<string, string> = {
  [CODE_VIEW]: "barRef={findBarRef}",
  [CODE_EDITOR]: "barRef={barRef}",
  [DIFF_PANEL]: "barRef={findBarRef}",
  [UNIFIED_DIFF]: "barRef={findBarRef}",
};

/** 取 `const NAME = 12;` 形式的数值常量（读原文，注释已剥的版本里也还在）。 */
function tsConst(src: string, name: string): number {
  const m = new RegExp(String.raw`const ${name} = (\d+)`).exec(src);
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

/** 剥注释后逐行列出 PAD_TOP 的出现点，返回「不该在这里」的行。 */
function strayPadTopLines(src: string, file: string): string[] {
  return src
    .split("\n")
    .filter((line) => /\bPAD_TOP\b/.test(line))
    .filter((line) => !new RegExp(String.raw`^const PAD_TOP = \d+;$`).test(line.trim()))
    .filter((line) => !line.includes("padTopForFindBar("))
    .map((line) => `${file}: ${line.trim()}`);
}

/** 取某个 useLayoutEffect 块（够长的一段，含依赖数组）。 */
function layoutBlocks(src: string): string[] {
  return [...src.matchAll(/useLayoutEffect\(\(\) => \{[\s\S]*?\n\s*\}, \[/g)].map((m) => m[0]);
}

/** 编辑态净空的唯一派生点：`"--cm-content-pad-top": findOpen ? "52px" : "12px"`。 */
const CM_PAD_DERIVE = /"--cm-content-pad-top": findOpen \? "(\d+)px" : "(\d+)px"/;
/** 主题里 `.cm-content` 的 paddingTop 消费同一个变量，兜底值必须与 CSS 宿主默认值同值。 */
const CM_PAD_THEME = /paddingTop: "var\(--cm-content-pad-top, (\d+)px\)"/;

/** 列出所有对 --cm-content-pad-top 的赋值：出现第二处就是第二份净空口径。 */
function cmPadAssignments(src: string): string[] {
  return [...src.matchAll(/"--cm-content-pad-top"\s*:\s*([^\n,}]+)/g)].map((m) => (m[1] ?? "").trim());
}

describe("查找栏顶部净空单一来源（波58 F-8）", () => {
  const lib = readScannedSource(LIB);
  const layer = readScannedSource(LAYER);

  it("公式与条高测量只住在 lib 与共享层，宿主都不许自己抄", () => {
    for (const fn of ["padTopForFindBar", "measureFindBarHeight"]) {
      expect(lib, `src/lib/codeScroll.ts 里没有导出 ${fn}`).toContain(`export function ${fn}`);
      for (const file of MEASURERS) {
        expect(readScannedSource(file), `${file} 没有从 lib/codeScroll 引 ${fn}`).toContain(fn);
      }
      // 量 DOM 那一派的净空来自共享层那一个数：宿主里再出现公式名就是第二套编排
      for (const file of DOM_HOSTS) {
        expect(readScannedSource(file), `${file} 自己量了一遍条高（这套编排只许在 useFindLayer 里）`).not.toContain(fn);
      }
      // 编辑态换 CM 后净空是 CSS 变量：公式名一旦回来就是第二套净空口径
      expect(readScannedSource(CM_HOST), `${CM_HOST} 又抄了一份净空公式（CM 的净空走 --cm-content-pad-top）`).not.toContain(fn);
    }
    // 条子几何的三个数不许在组件里再写一遍字面量
    for (const file of JSX_HOSTS) {
      const src = readScannedSource(file);
      expect(src, `${file} 里自己声明了查找栏几何常量`).not.toMatch(/const FIND_BAR_/);
      expect(src, `${file} 里抄了净空算式`).not.toMatch(/8 \+ 34 \+ 8|FIND_BAR_FALLBACK_HEIGHT \+/);
    }
    // 四个宿主都把查找栏的状态交给唯一那份编排：量 DOM 那一派必须真的在调共享层
    for (const file of DOM_HOSTS) {
      expect(readScannedSource(file), `${file} 没接 useFindLayer`).toMatch(/useFindLayer\(\{/);
    }
  });

  it("浏览态 PAD_TOP 只剩「常量声明 + 交给公式」两处；编辑态的净空只有一处三元派生", () => {
    for (const file of FORMULA_HOSTS) {
      const src = readScannedSource(file);
      expect(strayPadTopLines(src, file), `${file} 还有第二处按 PAD_TOP 算几何`).toEqual([]);
      // 派生值必须真的被用出去（行号 / 命中行 / 可见区间 / 缩略图）
      expect(src, `${file} 没有将 padTop 用于可见区间`).toMatch(/scrollTop - padTop/);
      expect(src, `${file} 没有将 padTop 用于行定位`).toMatch(/padTop \+ (line|i|display) \* ROW_H/);
    }
    // 编辑态不再有 PAD_TOP 常量与公式：净空只在 `findOpen ? … : …` 这一处派生
    const editor = readScannedSource(CM_HOST);
    expect(editor, `${CM_HOST} 又出现了 PAD_TOP（CM 里净空是 CSS 变量，不是行高公式的基数）`).not.toMatch(/\bPAD_TOP\b/);
    expect(cmPadAssignments(editor), `${CM_HOST} 的净空出现了第二处派生（只许 findOpen 那一个三元）`).toHaveLength(1);
    // 共享层的净空基准是 0：diff / udiff 的正文没有 CSS 基础值，全靠锚点撑
    expect(layer, "共享层不再是「基准 0 + 条高」那一个出口").toMatch(/padTopForFindBar\(\s*0,\s*findOpen,\s*findBarHeight\s*\)/);
  });

  it("净空以 CSS 变量下发，关栏默认值与各实现同值，开栏留白真的让出首行", () => {
    // 浏览态：内联覆盖 + CSS 基础值 = PAD_TOP 常量
    const view = readScannedSource(CODE_VIEW);
    expect(view, `${CODE_VIEW} 没把净空下发成 --code-pad-top`).toMatch(/"--code-pad-top": `\$\{padTop\}px`/);
    expect(cssVar(".code-view", "--code-pad-top")).toBe(`${tsConst(view, "PAD_TOP")}px`);
    // 正文层的 padding-top 必须继续走变量，写死的值会让净空失效
    expect(CSS).toMatch(/padding: var\(--code-pad-top\)/);

    // 编辑态：内联派生 → 主题消费 → CSS 宿主默认值，三者必须同值（关栏后正文不能凭空矮/高一截）
    const editor = readScannedSource(CM_HOST);
    const derived = CM_PAD_DERIVE.exec(editor);
    expect(derived, `${CM_HOST} 的净空不再由 findOpen 一处派生`).not.toBeNull();
    const theme = CM_PAD_THEME.exec(editor);
    expect(theme, `${CM_HOST} 主题里的 .cm-content 没把 paddingTop 接到 --cm-content-pad-top`).not.toBeNull();
    expect(cssVar(".code-editor-cm-host", "--cm-content-pad-top"), "CSS 宿主默认值与主题兜底不同值").toBe(`${theme![1]}px`);
    expect(Number(derived![2]), `关栏派生值(${derived![2]}px)与 CSS 默认值不同值`).toBe(Number(theme![1]));
    // 开栏留白必须真的盖过查找条：52 ≥ 条顶 + 兜底栏高 + 缝隙
    const needed = tsConst(lib, "FIND_BAR_TOP") + tsConst(lib, "FIND_BAR_FALLBACK_HEIGHT") + tsConst(lib, "FIND_BAR_GAP");
    expect(Number(derived![1]), `开栏净空 ${derived![1]}px 不够把首行从查找条下让出来（需要 ≥ ${needed}px）`).toBeGreaterThanOrEqual(needed);
    expect(Number(derived![1])).toBeGreaterThan(Number(derived![2]));
    // 不许退回去用浏览态那条 CSS 变量
    expect(editor, `${CM_HOST} 又走回 --code-pad-top（编辑态的净空只认 --cm-content-pad-top）`).not.toMatch(/"--code-pad-top"/);
  });

  it("量 DOM 那一派把同一个净空接到锚点高度上，关栏归零", () => {
    for (const file of DOM_HOSTS) {
      const src = readScannedSource(file);
      expect(src, `${file} 的锚点高度不再用共享层那个数（自己算就是第二套净空）`).toMatch(
        /className="diff-find-anchor" style=\{\{ height: `\$\{padTop\}px` \}\}/
      );
      expect(src, `${file} 没从共享层取 padTop`).toMatch(/padTop,/);
      // 锚点必须是滚动容器的在流子元素：改成浮层就盖住第一行
      expect(src, `${file} 的查找条不再是正文的在流锚点`).toMatch(/<div className="diff-find-anchor"[\s\S]{0,120}\{findOpen \? \(/);
    }
  });

  it("条高在绘制前量、关栏清零，`.code-find` 那颗 ref 由条子持有、宿主递进去", () => {
    for (const file of MEASURERS) {
      const measure = layoutBlocks(readScannedSource(file)).find((b) => b.includes("measureFindBarHeight"));
      expect(measure, `${file} 的条高测量不在 useLayoutEffect 里（开栏那一帧会先盖住正文再跳开）`).toBeTruthy();
      // 必须真的 observe 那颗条子并收摊：typeof ResizeObserver 的门卫句里也含这个名字，
      // 只 toContain("ResizeObserver") 会把「observe 被删掉」放过去。
      expect(measure, `${file} 量完没挂 ResizeObserver：条子换行时净空不会跟着长`).toMatch(
        /new ResizeObserver\(measure\)[\s\S]*\.observe\(el\)/
      );
      expect(measure, `${file} 的 ResizeObserver 没 disconnect：切文件后会一直量着已卸载的条子`).toMatch(
        /return \(\) => ro\.disconnect\(\)/
      );
      expect(measure, `${file} 关栏没清零条高：下一份内容开栏会用上一个文件的高度`).toMatch(/setFindBarHeight\(0\)/);
    }
    // 轮48：条子只剩一份实现。被测元素挂在自己的 barRef 上，宿主把自己那颗 ref 递进去——
    // 两头钉住，将来谁把测量对象换成「宿主根节点」都会在这里判红（量到的是整页高度，净空凭空变大）。
    // 轮133：编辑态换 CM 后不再量条高，但它仍必须是「宿主自己的裸 ref」，不许换成根节点。
    const bar = readScannedSource(BAR);
    expect(bar, `${BAR} 里 .code-find 没挂被测的那颗 ref`).toMatch(
      /className="code-find"[\s\S]{0,80}ref=\{barRef\}|ref=\{barRef\}[\s\S]{0,80}className="code-find"/
    );
    for (const file of JSX_HOSTS) {
      expect(readScannedSource(file), `${file} 没把自己那颗 bar ref 递给条子`).toContain(BAR_REF_OF[file]);
    }
    // 编辑态换 CM 后不再量条高：净空是固定值，出现测量反而意味着第二套口径复活
    expect(readScannedSource(CM_HOST), `${CM_HOST} 又自己量了一遍条高`).not.toContain("measureFindBarHeight");
    // 量 DOM 那一派还要把同一颗 ref 交给共享层去量：递给条子却不递给层 = 净空永远是兜底值
    for (const file of DOM_HOSTS) {
      const call = readScannedSource(file).match(/useFindLayer\(\{[\s\S]*?\}\)/);
      expect(call, `${file} 读不到 useFindLayer 的入参块`).not.toBeNull();
      expect(call![0], `${file} 没把 findBarRef 交给共享量`).toMatch(/^\s*findBarRef,$/m);
      expect(call![0], `${file} 没把 findInputRef 交给共享层`).toMatch(/^\s*findInputRef,$/m);
    }
  });

  it("净空变化没有滚动事件：浏览态补一次 syncScroll，编辑态由 updateListener 的 syncMetrics 覆盖", () => {
    for (const file of FORMULA_HOSTS) {
      const src = readScannedSource(file);
      const block = (src.match(/useLayoutEffect\(\(\) => \{\s*syncScroll\(\);\s*\}, \[[^\]]*\]\)/g) ?? []).find((b) => /padTop/.test(b));
      expect(block, `${file} 缺「净空变了补一次 syncScroll」的 layout 效应`).toBeTruthy();
    }
    // 编辑态：净空是 CSS 变量，变化后由 CM 的几何回调把 metrics 重新推给缩略图。
    expect(readScannedSource(CM_HOST), `${CM_HOST} 的 updateListener 不再覆盖净空/几何变化，缩略图会按旧偏移排`).toMatch(
      /update\.docChanged \|\| update\.viewportChanged \|\| update\.geometryChanged\) syncMetrics\(\)/
    );
  });

  it("lib 的公式只增不减、量不到有条高兜底：留少了等于没修", () => {
    expect(lib).toMatch(/if \(!findOpen\) return basePadTop;/);
    expect(lib).toMatch(/Math\.max\(basePadTop, FIND_BAR_TOP \+ barHeight \+ FIND_BAR_GAP\)/);
    expect(lib).toMatch(/measuredBarHeight > 0 \? measuredBarHeight : FIND_BAR_FALLBACK_HEIGHT/);
  });
});

describe("守卫自身不空转：退回第二份测量必须判红（轮49）", () => {
  const layer = readScannedSource(LAYER);

  it("自检一：共享层退回「条高写死常数」必须判红", () => {
    expect(
      layoutBlocks(layer).find((b) => b.includes("measureFindBarHeight")),
      "取样点漂了：共享层里读不到条高测量"
    ).toBeTruthy();
    const regressed = layer.replace(
      "const measure = () => setFindBarHeight(measureFindBarHeight(findBarRef.current));",
      "const measure = () => setFindBarHeight(34);"
    );
    expect(regressed !== layer, "变异没落到源码里，这条自检是空转").toBe(true);
    expect(
      layoutBlocks(regressed).find((b) => b.includes("measureFindBarHeight")),
      "变异后仍然被判成「量了条高」"
    ).toBeFalsy();
  });

  it("自检二：宿主自己再抄一份测量必须判红", () => {
    const panel = readScannedSource(DIFF_PANEL);
    // 现状：DiffPanel 确实不自己量（判据才有意义）
    expect(panel, "取样点漂了：DiffPanel 现在自己量了条高").not.toMatch(/measureFindBarHeight/);
    const regressed = panel.replace(
      "const find = useFindLayer({",
      "const barHeight = measureFindBarHeight(findBarRef.current);\n  const find = useFindLayer({"
    );
    expect(regressed !== panel, "变异没落进被测文本").toBe(true);
    // 同一条判据（DOM 宿主里出现公式名就判红）打在变异体上必须咬住
    expect(regressed, "宿主自己抄测量这一步没有被挡住").toMatch(/measureFindBarHeight/);
  });

  it("自检三：锚点不再吃共享层那个净空必须判红", () => {
    const unified = readScannedSource(UNIFIED_DIFF);
    const honest = /className="diff-find-anchor" style=\{\{ height: `\$\{padTop\}px` \}\}/;
    expect(unified, "取样点漂了").toMatch(honest);
    const regressed = unified.replace("style={{ height: `${padTop}px` }}", "style={{ height: `12px` }}");
    expect(regressed !== unified, "变异没落进被测文本").toBe(true);
    expect(regressed).not.toMatch(honest);
  });

  it("自检四：编辑态再冒一处净空派生必须判红（轮133 CM 换了净空下发的通道）", () => {
    const editor = readScannedSource(CM_HOST);
    expect(cmPadAssignments(editor), "取样点漂了：编辑态里读不到净空派生").toHaveLength(1);
    const regressed = editor.replace(
      '"--cm-content-pad-top": findOpen ? "52px" : "12px",',
      '"--cm-content-pad-top": findOpen ? "52px" : "12px",\n          "--cm-content-pad-top": findOpen ? "60px" : "12px",'
    );
    expect(regressed !== editor, "变异没落进被测文本，这条自检是空转").toBe(true);
    expect(cmPadAssignments(regressed), "第二处净空派生没有被挡住").toHaveLength(2);
  });
});
