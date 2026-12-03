/**
 * 查找命中「送进横向视口」只认一个出口（轮27 波58 / F-7）。
 *
 * 缺陷长什么样：编辑态早就用「列 × 隐形探针字宽」算过 scrollLeft，浏览态却压根不写 ——
 * Nacos 里大量单行长 JSON（几 KB 挤一行），搜 serverPort 时查找栏写着「第 1/12 处」，
 * 红字在第 4000 列的屏幕外。用户看到的不是"没搜到"，是"搜到了但看不见"。
 *
 * 更麻烦的是那份列宽算式本身量不准两处系统性偏差：CSS 写着 tab-size: 2 而 column 按码点算，
 * 一个制表符只记 1 列；中日韩字符在等宽字体里占两倍字宽。⇒ 唯一口径改成量命中 <mark> 的实际矩形。
 *
 * 口径（轮133：编辑态换成 CodeMirror，DOM 量矩形那条口径只剩浏览态）：
 * 1. 浏览态的水平定位只许调 src/lib/codeScroll.ts 的 revealMarkHorizontally；编辑态没有 <mark> 可量，
 *    水平定位并入 CM 的 `EditorView.scrollIntoView` —— 两边都不许出现算式化的 scrollLeft 赋值；
 * 2. 浏览态必须**在提交后**量矩形（useLayoutEffect）：navigate 在 setState 的
 *    updater 里同步滚动，那一刻 DOM 里还是上一处命中，读 DOM 就会量到旧位置；
 *    编辑态把「选中命中 + 送进视口」收在一次 dispatch 里，且只有 revealHit 一个调用出口；
 * 3. 浏览态的外部搜索词路径（R74 locateFirstExternalHit）也须带上水平定位，别退回只滚垂直；
 * 4. 探针字宽那套旧实现（PROBE_CHARS / measureCharWidth / scrollColumnIntoView）不许复活；
 * 5. 假布局桩（src/test/codeLayout.ts 与 lib 单测的手写 DOM）必须给**视口相对**的 rect：
 *    真浏览器的 rect.left 已减过一次 scrollLeft，桩成内容坐标等于测了个假几何。
 */
import { describe, expect, it } from "vitest";
import { readScannedSource, sourceFiles } from "./scanUtils";

const LIB = "src/lib/codeScroll.ts";
const CODE_VIEW = "src/components/CodeView.tsx";
const CODE_EDITOR = "src/components/CodeEditor.tsx";
const FAKE_LAYOUT = "src/test/codeLayout.ts";
const LIB_TEST = "src/lib/codeScroll.test.ts";

const LIB_IMPORT = /from "\.\.?\/lib\/codeScroll"/;
/** 抓出「赋给 scrollLeft 的右边是什么」。 */
const SCROLL_LEFT_ASSIGN = /\.scrollLeft\s*=\s*([^\n;]*)/g;
/** 组件里允许的唯一形状：把一层的偏移同步给另一层（编辑态 pre 跟着 textarea 走）。 */
const SCROLL_LEFT_SYNC = /^[\w.]*scrollLeft$/;
/** 算式化的水平定位：夹值 / 数学函数 / 字面量，全是第二份实现的形状。 */
const COMPUTED_RHS = /(?:^|[\s(+-])(?:clamp\b|Math\.|[\d.])/;

/** 列出文件里所有「用算式写横向偏移」的赋值点。 */
function computedScrollLeftSites(src: string): string[] {
  return [...src.matchAll(SCROLL_LEFT_ASSIGN)]
    .map((m) => (m[1] ?? "").trim())
    .filter((rhs) => !SCROLL_LEFT_SYNC.test(rhs) && COMPUTED_RHS.test(rhs));
}

/** 抽出文件里的 useLayoutEffect 块（到依赖数组那一行为止）。 */
function layoutEffectBlocks(src: string): string[] {
  return [...src.matchAll(/useLayoutEffect\(\(\) => \{[\s\S]*?\n\s*\}, \[/g)].map((m) => m[0]);
}

describe("查找命中的水平定位单一出口（波58 F-7）", () => {
  const files = sourceFiles();
  /**
   * src/lib 下的模块是这些几何口径的**归属地**（水平定位归 codeScroll、归零归
   * useScrollResetOnContentChange），守卫要防的是站点自己再抄一份算式，不是防 lib 写它自己的活。
   */
  const siteFiles = files.filter((file) => !file.startsWith("src/lib/"));
  const read = readScannedSource;

  it("浏览态仍从 lib 引水平定位；编辑态交给 CodeMirror 的 scrollIntoView，两边都不许留算式", () => {
    // 先钉住归属地本身：lib 里那一份实现没了的话，下面「组件不许有第二份」就成了空判据
    expect(read(LIB), "src/lib/codeScroll.ts 里找不到 revealMarkHorizontally 的实现").toMatch(/export function revealMarkHorizontally\(/);
    const view = read(CODE_VIEW);
    expect(view, `${CODE_VIEW} 没有引用 lib/codeScroll`).toMatch(LIB_IMPORT);
    expect(computedScrollLeftSites(view), `${CODE_VIEW} 里出现了第二份算式化的横向定位`).toEqual([]);
    // 编辑态（CM）：没有 DOM mark 可量，水平定位并入 CM 的 scrollIntoView，只许一个 API 出口
    const editor = read(CODE_EDITOR);
    expect(editor, `${CODE_EDITOR} 没有走 CM 的 scrollIntoView（命中送不进视口）`).toMatch(/EditorView\.scrollIntoView\(/);
    expect(computedScrollLeftSites(editor), `${CODE_EDITOR} 里出现了第二份算式化的横向定位`).toEqual([]);
  });

  it("任何站点都不许出现第二份算式化的横向定位", () => {
    const offenders = siteFiles.flatMap((file) =>
      computedScrollLeftSites(readScannedSource(file)).map((rhs) => `${file}: .scrollLeft = ${rhs}`)
    );
    expect(offenders, "出现了第二份水平定位实现").toEqual([]);
  });

  it("浏览态的水平定位写在提交之后；编辑态的跳转只有 revealHit 一个出口", () => {
    const view = read(CODE_VIEW);
    const blocks = layoutEffectBlocks(view);
    expect(
      blocks.some((block) => block.includes("revealMarkHorizontally")),
      `${CODE_VIEW} 没在 useLayoutEffect 里做水平定位（在 updater 里量只能量到上一处命中的矩形）`
    ).toBe(true);

    // 编辑态：DOM 量矩形这条口径已不存在（CM 里没有 <mark>），改钉「唯一出口 + 与命中/导航同步」。
    const editor = read(CODE_EDITOR);
    expect(editor, `${CODE_EDITOR} 又引回了 DOM 量矩形的水平定位（CM 里没有 mark 可量，已由 scrollIntoView 取代）`).not.toContain(
      "revealMarkHorizontally"
    );
    const calls = [...editor.matchAll(/\brevealHit\(/g)];
    expect(calls, `${CODE_EDITOR} 的跳转出现了第二处出口（换一处命中会滚两次）`).toHaveLength(1);
    const effect = [...editor.matchAll(/useEffect\(\(\) => \{[\s\S]*?\n\s*\}, \[([^\]]*)\]\);/g)].find((m) => m[0].includes("revealHit("));
    expect(effect, `${CODE_EDITOR} 的 revealHit 不再由导航效果驱动`).toBeTruthy();
    expect(effect![1].replace(/\s+/g, " ").trim(), `${CODE_EDITOR} 的跳转不再随导航计数（navTick）落地`).toBe("navTick");
    expect(effect![0], `${CODE_EDITOR} 的跳转没先判「栏开着且有命中」`).toMatch(/if \(!findOpen \|\| !hits\.length\) return;/);
    expect(effect![0], `${CODE_EDITOR} 的跳转没读当前命中序号`).toContain("activeIdx");
  });

  it("编辑态的跳转在一次 dispatch 里同时提交选区与滚动，不再手写 scroll 偏移", () => {
    const editor = read(CODE_EDITOR);
    const start = editor.indexOf("const revealHit = useCallback");
    const reveal = start < 0 ? "" : editor.slice(start, editor.indexOf("const navigate = useCallback"));
    expect(reveal, "找不到 revealHit 的实现体（形状变了，守卫在空转）").not.toBe("");
    expect(reveal, "跳转没把命中送进视口").toMatch(/EditorView\.scrollIntoView\(from, \{ y: "center" \}\)/);
    expect(reveal, "跳转没把选区落到命中上（光标与标红会错开）").toMatch(/selection: \{ anchor: from, head: to \}/);
    expect(reveal, "编辑态又手写滚动偏移（第二份定位实现）").not.toMatch(/scroll(Top|Left)\s*=/);
  });

  it("内容搜索点开的 R74 路径也带水平定位，不许只滚垂直", () => {
    const src = read(CODE_VIEW);
    const locate = src.slice(src.indexOf("locateFirstExternalHit"), src.indexOf("}, [findOpen, hits, scrollLineIntoView]"));
    expect(locate, "找不到 locateFirstExternalHit 的实现体").not.toBe("");
    expect(locate).toContain("scrollLineIntoView(first.line)");
    expect(locate, "外部搜索词路径又退回只滚垂直：长行里的红字在屏幕外").toContain("revealMarkHorizontally");
  });

  it("探针字宽那套旧实现不许复活（量不准 Tab 与中日韩，还多养一份口径）", () => {
    const editor = read(CODE_EDITOR);
    for (const dead of ["PROBE_CHARS", "measureCharWidth", "scrollColumnIntoView", "code-editor-probe"]) {
      expect(editor, `CodeEditor 里又出现了 ${dead}`).not.toContain(dead);
    }
    const styles = readScannedSource("src/styles.css");
    expect(styles, ".code-editor-probe 的样式残留：探针已删，样式该一起删").not.toContain("code-editor-probe");
  });

  it("假布局与手写 DOM 都桩视口相对的矩形：桩成内容坐标等于测了个假几何", () => {
    expect(readScannedSource(FAKE_LAYOUT)).toMatch(/start \* charWidth - scroller\.scrollLeft/);
    expect(readScannedSource(LIB_TEST)).toMatch(/spec\.left - left/);
  });
});
