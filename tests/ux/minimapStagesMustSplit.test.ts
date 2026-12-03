/**
 * 缩略图必须分两阶段算，标尺不许退回全文 maxLen，而且**两个视图只许有一份实现**
 * （轮28 F-11 + F-12 + F-13 / 轮30 F-20 + F-24）。
 *
 * 三条缺陷各自都有「一改就退回去」的形状，所以钉形状不钉性能数字：
 * 1) F-12：`minimapRows` 原先挂在含 currentLine 的 memo 上，桶内行长 / 行类型 / 条宽只跟正文有关，
 *    却每按一次 Enter 把 20 万行重新 `line.replace(/\t/g, "  ")` 一遍（实测单次 21-46ms）。
 *    ⇒ 贵的那一阶段（prepareMinimapBuckets）不许看命中，视图侧的 buckets memo 依赖只许 [lines, rowLimit]。
 * 2) F-11：条宽用全文最长行归一时，「800 行正常配置 + 1 行 60000 字符证书」让 266/267 个桶
 *    塌到 3px 下限（实测条宽 p50 = 3.0px），缩略图唯一的用处（哪里内容密集）没了。
 *    ⇒ 标尺走桶最长行的 p95 常量，ratio 必须 `min(1, …)` 触顶，函数里不许再出现 maxLen。
 * 3) F-13：`hasMinimap` 原先只看「设置开了且有行」，内容不满一屏时缩略图照样画——
 *    点了不动的死控件。加可滚判断的同时，右侧留白**必须继续用旧条件**，
 *    否则「隐藏缩略图 ⇒ 正文宽 8px ⇒ 可能不再需要横向滚动条 ⇒ clientHeight 变 ⇒ 又该显示」自激振荡。
 * 4) F-24（本轮新增）：这条控件原先只有浏览态有，编辑态整个没有；「照着再补一份」会把
 *    上面三条口径各复制一遍，两份实现就是下一轮 bug 的出处。
 *    ⇒ 桶表 / 画布 / 点击映射 / 尺寸观察 / 视口框只许住在 src/components/CodeMinimap.tsx，
 *      两个视图只递数据与几何，画布与 jumpFromPointer 一处都不许再出现。
 *
 * 末尾几条自检把几种退回钉成判红。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT, readScannedSource } from "./scanUtils";

const LIB = "src/lib/codeLines.ts";
const MM = "src/components/CodeMinimap.tsx";
const VIEW = "src/components/CodeView.tsx";
const EDITOR = "src/components/CodeEditor.tsx";
// 轮33 F-34：换算/夹界/当帧同步这份出口收在 wheelScroll.ts，页面级兜底解析在 useWheelColumnResolver.ts
const WHEEL_CORE = "src/lib/wheelScroll.ts";
const RESOLVER = "src/lib/useWheelColumnResolver.ts";
const CSS_FILE = "src/styles.css";

const CSS = readFileSync(join(PROJECT_ROOT, CSS_FILE), "utf8");

/** 取 `export function name(...)` 到下一个顶层 export 之前（够覆盖整个函数体）。 */
function exportedBody(source: string, name: string): string {
  const start = source.indexOf(`export function ${name}(`);
  expect(start, `找不到 ${name} 的定义`).toBeGreaterThanOrEqual(0);
  const rest = source.slice(start);
  const end = rest.search(/\nexport (async )?(function|const|interface|type)\b/);
  return end > 0 ? rest.slice(0, end) : rest;
}

/** 取 `export function name(...)` 的形参表原文。 */
function exportedParams(source: string, name: string): string {
  const start = source.indexOf(`export function ${name}(`);
  expect(start, `找不到 ${name} 的定义`).toBeGreaterThanOrEqual(0);
  const open = start + `export function ${name}(`.length;
  const close = source.indexOf("): ", open) >= 0 ? source.indexOf("): ", open) : source.indexOf(") {", open);
  expect(close, `${name} 的形参表读不到`).not.toBeNull();
  return source.slice(open, close).replace(/\s+/g, " ");
}

/** 取某条 `const x = useMemo(...)` 的依赖数组内容（空白压成单空格）。 */
function memoDeps(source: string, decl: string): string {
  const start = source.indexOf(decl);
  expect(start, `缺少 ${decl}`).toBeGreaterThanOrEqual(0);
  const found = /,\s*\[([^\]]*)\]\)/.exec(source.slice(start));
  expect(found, `${decl} 的依赖数组读不到`).not.toBeNull();
  return (found?.[1] ?? "").replace(/\s+/g, " ").trim();
}

/** 把若干条与「右侧留白」相关的声明行挑出来（留白的判据必须只看设置位）。 */
function padLines(source: string): string[] {
  return source.split("\n").filter((line) => /(--code-pad-right|--code-find-right|const padRight)/.test(line));
}

describe("缩略图分两阶段（轮28 F-12）", () => {
  it("贵的那一阶段完全不碰命中：参数与函数体里都不许出现 hits / currentLine", () => {
    const source = readScannedSource(LIB);
    const params = exportedParams(source, "prepareMinimapBuckets");
    expect(params, "prepareMinimapBuckets 不该接收命中").not.toMatch(/hits|currentLine|Set<number>/);
    expect(params).toBe("lines: string[], rowLimit: number");
    const body = exportedBody(source, "prepareMinimapBuckets");
    expect(body, "第一阶段算出了命中语义，第二阶段就没活干了").not.toMatch(/hasHit|isCurrent|currentLine/);
  });

  it("便宜的那一阶段不许重算正文：不读 lines、不做 Tab 归一、不判行类型", () => {
    const source = readScannedSource(LIB);
    const params = exportedParams(source, "decorateMinimapRows");
    expect(params).toBe("buckets: MinimapBuckets, sortedHitLines: number[], currentLine: number | null");
    const body = exportedBody(source, "decorateMinimapRows");
    expect(body, "第二阶段又去遍历全文了（每按一次 Enter 再付 21-46ms）").not.toMatch(/\.replace\(\/\\t\/g/);
    expect(body, "第二阶段重算了行长类型").not.toMatch(/isBlankLine|isCommentLine/);
    expect(body, "第二阶段重算了条宽").not.toMatch(/widthRatio\s*[:=]\s*[^,}]*\//);
  });

  it("buildMinimapRows 只是薄封装（口径只有一份，画布侧不改）", () => {
    const source = readScannedSource(LIB);
    const body = exportedBody(source, "buildMinimapRows");
    expect(body, "薄封装里不许再自己算行长").not.toMatch(/\.replace\(\/\\t\/g/);
    expect(body).toMatch(/decorateMinimapRows\(prepareMinimapBuckets\(lines,\s*rowLimit\),\s*Array\.from\(hits\),\s*currentLine\)/);
    expect(exportedParams(source, "buildMinimapRows")).toBe(
      "lines: string[], hits: Set<number>, currentLine: number | null, rowLimit: number"
    );
  });

  it("唯一那份实现里拆成两条 memo，且不许走薄封装", () => {
    const mm = readScannedSource(MM);
    expect(mm, "缩略图不许一次算完（那正是每次 Enter 重付全文的钱）").not.toMatch(/buildMinimapRows\(/);
    expect(memoDeps(mm, "const buckets = useMemo(")).toBe("lines, rowLimit");
    const rowsDeps = memoDeps(mm, "const minimapRows = useMemo(");
    expect(rowsDeps, "minimapRows 又依赖整篇正文了").not.toMatch(/\blines\b/);
    expect(rowsDeps).toContain("buckets");
    expect(rowsDeps).toContain("currentLine");
  });
});

describe("缩略图条宽标尺（轮28 F-11）", () => {
  it("标尺是 p95 常量，不是全文 maxLen", () => {
    const source = readScannedSource(LIB);
    expect(source, "p95 常量没定义").toMatch(/export const MINIMAP_WIDTH_RULER_PERCENTILE\s*=\s*0\.95;/);
    const body = exportedBody(source, "prepareMinimapBuckets");
    expect(body, "标尺退回全文最长行：一行脏数据就能把整张图压扁").not.toMatch(/\bmaxLen\b/);
    expect(body, "标尺没用分位数").toMatch(/percentileAscending\(/);
    expect(body, "ratio 没触顶，超长行会画出画布外").toMatch(/Math\.min\(1,\s*longestInBucket\s*\/\s*ruler\)/);
  });

  it("分桶最长行只算一趟（旧实现每行 replace 两次）", () => {
    const body = exportedBody(readScannedSource(LIB), "prepareMinimapBuckets");
    expect(body.match(/\.replace\(\/\\t\/g/g) || [], "同一行被量了两次长度").toHaveLength(1);
  });
});

describe("缩略图显隐与右侧留白（轮28 F-13）", () => {
  it("显隐要判「真能滚」，留白要用设置位", () => {
    const mm = readScannedSource(MM);
    expect(mm, "缩略图又在内容不满一屏时画了个点了不动的死控件").toMatch(
      /const canScrollContent = metrics\.scrollHeight <= 0 \|\| metrics\.scrollHeight > metrics\.clientHeight \+ 1;/
    );
    expect(mm, "量不到几何时不许闪没：首帧放行").toMatch(/if \(!canScrollContent\) return null;/);
    const view = readScannedSource(VIEW);
    expect(view, `${VIEW} 的留白依据必须是设置位，不是显隐`).toMatch(/const minimapReserved = showMinimap && totalLines > 0;/);
    const viewPadLines = padLines(view);
    expect(viewPadLines.length, `${VIEW} 读不到右侧留白的声明`).toBeGreaterThan(0);
    for (const line of viewPadLines) {
      expect(line, `${VIEW} 留白跟着缩略图显隐变 ⇒ 正文宽变 ⇒ 高度又变 ⇒ 抖动`).not.toMatch(
        /canScroll|scrollHeight|clientHeight|hasMinimap/
      );
    }
    expect(view, `${VIEW} 的留白数值必须取共享组件那份常量`).toContain("MINIMAP_RESERVED_RIGHT");
  });

  it("编辑态换 CodeMirror 后：显隐与留白仍只由设置位与正文决定，不读滚动几何", () => {
    // CodeMirror 版把两条留白变量换成了 --cm-editor-pad-right（写在 .cm-content 上），
    // 显隐位也从 minimapReserved 改成 hasMinimap；判据意图不变：
    // 显隐与留白都只能看「设置开了 + 有正文」，读 clientHeight/scrollHeight 就会回到 F-13 的自激振荡。
    const src = readScannedSource(EDITOR);
    expect(src, "编辑态的显隐必须由设置位 + 有正文决定（不读滚动几何）").toMatch(
      /const hasMinimap = showMinimap && value\.trim\(\)\.length > 0;/
    );
    const pad = /"--cm-editor-pad-right": ([^,\n]+),/.exec(src);
    expect(pad, "读不到编辑态右侧留白的声明").not.toBeNull();
    expect(pad![1], "编辑态留白跟着滚动几何变 ⇒ 正文宽变 ⇒ 高度又变 ⇒ 抖动").not.toMatch(
      /canScroll|scrollHeight|clientHeight/
    );
    expect(pad![1], "编辑态留白必须由设置派生的 hasMinimap 决定，而不是渲染态").toContain("hasMinimap");
  });

  it("缩略图尺寸的 ResizeObserver 依赖跟着显隐位（元素自己消失后要有人再量它）", () => {
    const mm = readScannedSource(MM);
    const block = /const measure = \(\) => setMinimapSize\([\s\S]*?\}, \[([^\]]*)\]\);/.exec(mm);
    expect(block, "读不到 minimapSize 的 ResizeObserver 块").not.toBeNull();
    expect(block?.[1], "元素会因不满一屏自己消失，只盯调用方的设置位就再也没人量它").toContain("canScrollContent");
  });
});

describe("缩略图只许有一份实现（轮30 F-24）", () => {
  /** 视图里再出现这些，就是第二份画布 / 第二份点击映射 / 第二份桶表。 */
  const SECOND_IMPLEMENTATION = [
    /getContext\("2d"\)/,
    /prepareMinimapBuckets\(/,
    /decorateMinimapRows\(/,
    /buildMinimapRows\(/,
    /jumpFromPointer/,
    /setMinimapSize/,
    /code-minimap-canvas/,
  ];

  it("两个视图都只渲染共享组件，且不残留任何第二份实现的零件", () => {
    const mm = readScannedSource(MM);
    expect(mm).toMatch(/const ctx = canvas\.getContext\("2d"\);/);
    expect(mm.match(/jumpFromPointer/g) || [], "点击映射只许有一份").toHaveLength(3); // 定义 + pointerdown + pointermove
    for (const [file, src] of [
      [VIEW, readScannedSource(VIEW)],
      [EDITOR, readScannedSource(EDITOR)],
    ] as const) {
      expect(src, `${file} 没接上共享的缩略图组件`).toMatch(/<CodeMinimap/);
      for (const pattern of SECOND_IMPLEMENTATION) {
        expect(src, `${file} 里还有第二份实现：${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it("条宽内缩与画布占宽各自只有一个出处，CSS 与 TS 同值", () => {
    const raw = readScannedSource(MM);
    const inset = /const MM_INSET_X = (\d+);/.exec(raw);
    expect(inset, "MM_INSET_X 没定义").not.toBeNull();
    const width = /export const MINIMAP_W = (\d+);/.exec(raw);
    expect(width, "MINIMAP_W 没定义").not.toBeNull();
    // 画条的 x 与条宽标尺必须用同一个数（原先一边写 4、一边写 width - 8）
    const mm = raw;
    expect(mm, "条宽标尺没用 MM_INSET_X").toMatch(/width - MM_INSET_X \* 2/);
    expect(mm.match(/ctx\.fillRect\(MM_INSET_X,/g) || [], "画条左右内缩有两处以上写法").toHaveLength(2);
    for (const selector of [".code-view", ".code-editor"]) {
      const block = new RegExp(`${selector.replace(/\./g, String.raw`\.`)} \\{([^}]*)\\}`, "m").exec(CSS);
      expect(block, `styles.css 里找不到 ${selector} 规则块`).not.toBeNull();
      expect(
        new RegExp(`--code-minimap-w: ${width?.[1]}px;`).exec(block![1]),
        `${selector} 的 --code-minimap-w 与 MINIMAP_W 不同值`
      ).not.toBeNull();
    }
    expect(inset![1], "内缩不该超过图宽的一半").toBe("4");
  });

  it("编辑态的缩略图必须压在 textarea 之上且收得到指针事件（层级靠特异度，不靠 DOM 顺序）", () => {
    expect(CSS).toMatch(/\.code-editor \.code-minimap \{\n\s*z-index: 3;\n\s*\}/);
  });
});

describe("缩略图让开原生滚动条（轮31 F-28）", () => {
  /** 取某条选择器块里的某个声明值（值内空白压平）；找不到声明返回 null。判据只看传进来的那份 CSS。 */
  function declIn(css: string, selector: string, prop: string): string | null {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    const rule = new RegExp(`${escaped} \\{([^}]*)\\}`, "m").exec(css);
    expect(rule, `styles.css 里找不到 ${selector} 规则块`).not.toBeNull();
    const found = new RegExp(`${prop.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)}:\\s*([^;]+);`).exec(rule![1]);
    return found ? found[1].replace(/\s+/g, " ").trim() : null;
  }
  const decl = (selector: string, prop: string) => declIn(CSS, selector, prop);

  /** 从 CodeMinimap.tsx 里取一个数值常量（`export const NAME = 12;` 或 `const NAME = 12;`）。 */
  function numericConst(name: string): number {
    const found = new RegExp(`(?:export )?const ${name} = (\\d+);`).exec(readScannedSource(MM));
    expect(found, `CodeMinimap.tsx 里读不到常量 ${name}`).not.toBeNull();
    return Number(found![1]);
  }

  it("CSS 侧：滚动条占宽只有一个数，缩略图按它让位", () => {
    const scrollbarW = decl("::-webkit-scrollbar", "width");
    expect(scrollbarW, "全站滚动条宽度读不到，这条守卫就成了空转").not.toBeNull();
    expect(scrollbarW, "横向滚动条高度与纵向宽度不同值？那要拆成两个变量分别让位").toBe(decl("::-webkit-scrollbar", "height"));

    expect(decl(":root", "--code-scrollbar-w"), `:root 里缺少 --code-scrollbar-w（必须与 ::-webkit-scrollbar 的 ${scrollbarW} 同源）`).toBe(
      scrollbarW
    );
    expect(decl(".code-minimap", "right"), "缩略图还贴着 right:0：整条纵向滚动条被不透明的它盖住").toBe("var(--code-scrollbar-w)");
    expect(decl(".code-minimap", "bottom"), "缩略图还贴着 bottom:0：横向滚动条右端那 66px 抓到的全是图").toBe("var(--code-scrollbar-w)");
  });

  it("TS 侧：留白按三个分量算，缺一项就是把滚动条盖回去", () => {
    const w = numericConst("MINIMAP_W");
    const gap = numericConst("MINIMAP_SIDE_GAP");
    const bar = numericConst("MINIMAP_SCROLLBAR_W");
    expect(bar, "MINIMAP_SCROLLBAR_W 必须与 CSS 那份同值").toBe(Number(decl("::-webkit-scrollbar", "width")!.replace("px", "")));

    const reserved = /export const MINIMAP_RESERVED_RIGHT = ([^;]+);/.exec(readScannedSource(MM));
    expect(reserved, "读不到 MINIMAP_RESERVED_RIGHT 的定义").not.toBeNull();
    expect(reserved![1].replace(/\s+/g, " ").trim(), "留白少了滚动条那一格：必须是三个分量之和").toBe(
      "MINIMAP_W + MINIMAP_SIDE_GAP + MINIMAP_SCROLLBAR_W"
    );
    expect(w + gap + bar, "三个分量加起来要正好等于留白（正文右缘与查找条都按它对齐）").toBe(86);

    // .code-area 的兜底留白（JS 没下发时的值）不许停在旧的两分量数字上
    const fallback = /--code-pad-right,\s*(\d+)px/.exec(CSS);
    expect(fallback, "读不到 .code-area 的右侧留白兜底值").not.toBeNull();
    expect(Number(fallback![1]), "兜底留白与 MINIMAP_RESERVED_RIGHT 分叉：JS 下发失败时就又盖住滚动条").toBe(w + gap + bar);
  });

  it("两个视图的 CSS 块各自都要看得到占宽（让位变量在 :root，靠继承下发）", () => {
    for (const selector of [".code-view", ".code-editor"]) {
      expect(decl(selector, "--code-minimap-w"), `${selector} 的 --code-minimap-w 必须与 MINIMAP_W 同值`).toBe(
        `${numericConst("MINIMAP_W")}px`
      );
    }
  });

  it("自检六：把 right/bottom 退回 0 必须判红", () => {
    const regressed = CSS.replace(".code-minimap {", ".code-minimap {").replace(
      "  right: var(--code-scrollbar-w);\n  bottom: var(--code-scrollbar-w);",
      "  right: 0;\n  bottom: 0;"
    );
    expect(regressed, "变异没落到源码里，这条自检是空转").not.toBe(CSS);
    expect(declIn(regressed, ".code-minimap", "right"), "退回 0 之后判据必须看得见差别").toBe("0");
    expect(declIn(regressed, ".code-minimap", "bottom"), "退回 0 之后判据必须看得见差别").toBe("0");
    expect(decl(".code-minimap", "right"), "真源码必须是让位写法，否则上面那两条对比是空转").not.toBe("0");
  });

  it("自检七：留白退回两个分量必须判红", () => {
    const mm = readScannedSource(MM);
    const regressed = mm.replace(
      "export const MINIMAP_RESERVED_RIGHT = MINIMAP_W + MINIMAP_SIDE_GAP + MINIMAP_SCROLLBAR_W;",
      "export const MINIMAP_RESERVED_RIGHT = MINIMAP_W + MINIMAP_SIDE_GAP;"
    );
    expect(regressed, "变异没落到源码里，这条自检是空转").not.toBe(mm);
    const reserved = /export const MINIMAP_RESERVED_RIGHT = ([^;]+);/.exec(regressed);
    expect(reserved![1].replace(/\s+/g, " ").trim(), "少一个分量就必须判红：正文右缘会压住滚动条那 10px").not.toBe(
      "MINIMAP_W + MINIMAP_SIDE_GAP + MINIMAP_SCROLLBAR_W"
    );
  });
});

describe("缩略图的鼠标出口必须自己收尾（轮31 F-25 / F-26 / F-27）", () => {
  /**
   * 写完 scrollTop 的出口必须当帧补一次同步（轮30 F-20 那条不变式）。
   *
   * 判据按「写入点 → 所属函数收尾」取窗口：行号层与命中行底色层在滚动容器之外，靠
   * `translateY(-scrollTop)` 跟手，浏览器不替我们滚它们，而 scroll 事件是异步派发的——
   * 新出口（点击、拖动、滚轮）只要少一次当帧同步，侧栏就永远慢一帧。
   */
  function unsyncedScrollWrites(source: string): number[] {
    const lines = source.split("\n");
    const offenders: number[] = [];
    lines.forEach((line, i) => {
      if (!/\.scrollTop\s*=[^=]/.test(line)) return;
      let window = "";
      for (let j = i + 1; j < lines.length; j += 1) {
        window += `${lines[j]}\n`;
        if (/^ {0,4}\}/.test(lines[j])) break;
      }
      if (!/syncScroll\??\.?\(\)/.test(window)) offenders.push(i + 1);
    });
    return offenders;
  }

  it("每一处写 scrollTop 都在同一个函数里补了同步", () => {
    // 轮32 F-33 起滚轮那一份住在共享出口里，轮33 F-34 起那份出口住在 wheelScroll.ts：两份都要扫
    for (const file of [MM, WHEEL_CORE] as const) {
      const src = readScannedSource(file);
      const writes = src.split("\n").filter((line) => /\.scrollTop\s*=[^=]/.test(line));
      expect(writes.length, `${file} 连一处写偏移都没有？那这条守卫是空转`).toBeGreaterThan(0);
      expect(unsyncedScrollWrites(src), `${file}：这些行写了正文偏移却没当帧同步行号层与命中行层`).toEqual([]);
    }
  });

  it("wheel 监听全站只许兜底根挂一份，且必须 non-passive；消费方一律不出现 onWheel", () => {
    // 轮33 F-34 起全站只剩这一份监听（页面根 / 组件根各挂一次，实现只有 useWheelColumnResolver 一份）
    for (const file of [RESOLVER] as const) {
      const src = readScannedSource(file);
      const listener = /addEventListener\("wheel",\s*[^,]+,\s*\{([^}]*)\}\)/.exec(src);
      expect(listener, `${file}：wheel 没走原生监听，或第三个参数没显式写选项`).not.toBeNull();
      expect(listener![1].replace(/\s+/g, " "), `${file}：passive 必须是 false，否则浏览器直接忽略 preventDefault`).toMatch(
        /passive: false/
      );
      expect(src, `${file}：卸载时不摘监听：浮层重建会攒出一串 handler，同一格滚轮滚好几遍`).toMatch(/removeEventListener\("wheel"/);
    }
    for (const file of [MM, VIEW, EDITOR] as const) {
      const src = readScannedSource(file);
      expect(src, `${file}：React 18 的 onWheel 挂在根容器且是 passive，preventDefault 实测无效（双滚拦不住）`).not.toMatch(/onWheel=\{/);
      expect(src, `${file}：换算只许住在 ${WHEEL_CORE} 里，抄第二份就是下一轮 bug 的出处`).not.toMatch(/addEventListener\("wheel"/);
    }
  });

  it("滚轮出口只许有一份实现，三块浮层各自都要接上（轮32 F-33 → 轮33 F-34 换接线形状）", () => {
    const core = readScannedSource(WHEEL_CORE);
    expect(core, "deltaMode 三档换算没收在共享出口里：Linux 上 WebKitGTK 按行给，当像素等于没滚").toMatch(
      /event\.deltaMode === 1 \? rowHeight : event\.deltaMode === 2/
    );
    expect(core, "写完偏移不许夹界：负偏移会让行号层与正文错开").toMatch(
      /el\.scrollTop = clamp\(el\.scrollTop \+ delta, 0, Math\.max\(0, el\.scrollHeight - el\.clientHeight\)\);/
    );
    // 消费方只许调出口：自己写 scrollTop 或再抄一份 deltaMode，就是下一轮「两份实现分叉」的出处
    for (const file of [RESOLVER] as const) {
      const src = readScannedSource(file);
      expect(src, `${file}：deltaMode 换算抄出了第二份`).not.toMatch(/deltaMode/);
      expect(src, `${file}：绕过出口自己写正文偏移`).not.toMatch(/\.scrollTop\s*=[^=]/);
      expect(src, `${file}：没接共享出口`).toMatch(/consumeWheel\(/);
    }
    // 轮33 F-34 换的是接线形状：消费方不再「一块浮层挂一份监听」，
    // 而是「把自己的正文登记成滚动面 + 组件自带一个兜底根」。
    // 查找条 / ⌕ 浮标 / 缩略图这三块浮层（research/wheelbar_probe.txt 的 532×38、wheelopen_probe.txt 的 26×26）
    // 从此不需要各自接线：它们是根内的落点，兜底按几何把那一格投给登记的正文面。
    // 逐点结论（滚一格要动正文 + 当帧三层同步）在 CodeView.test.tsx / CodeEditor.test.tsx 复跑过才删的旧接线。
    {
      const file = VIEW;
      const src = readScannedSource(file);
      expect((src.match(/useWheelSurface\(/g) || []).length, `${file} 登记了几块滚动面？`).toBe(1);
      expect(src, `${file} 没把正文容器登记给兜底`).toContain("useWheelSurface(areaRef,");
      // 轮33 F-34 G1/G2：组件级根必须自己开 localPriority。宿主面板（.apply-detail / .modal-overlay）
      // 在落点的祖先链里，不开就会被闸门挡掉，查找浮标重新变回死区——这条不是可选优化。
      expect(src, `${file} 没挂组件自己的兜底根：宿主页面（历史版本 / 变更计划）没有页面级根，会退回死区`).toMatch(
        /useWheelColumnResolver\(rootRef,\s*\{\s*localPriority:\s*true\s*\}\)/
      );
      // 判据只看这一句调用本身：组件里别处 normal 地用 ref.current（量尺寸、滚到某行）不在此列
      const call = /useWheelSurface\([^;]*\)/.exec(src)?.[0] ?? "";
      expect(call, `${file}：读不到那句登记`).not.toBe("");
      expect(call, `${file}：登记的必须是引用，不是登记那一刻的节点`).not.toMatch(/\.current\b/);
      expect((src.match(/useWheelScrollsContainer\(/g) || []).length, `${file} 还留着旧的 per-surface 接线`).toBe(0);
      expect(src, `${file} 还在递 reattachKey：改成登记引用之后这个概念就不该存在了`).not.toMatch(/reattachKey/);
    }
    // 编辑态换 CodeMirror 之后由 `.cm-scroller` 自身滚动：它的正文容器自带滚动，
    // 再登记兜底面 + 组件级根只会和 CM 抢同一格，所以两处都必须是零。
    {
      const file = EDITOR;
      const src = readScannedSource(file);
      expect(
        (src.match(/useWheelSurface\(/g) || []).length,
        `${file}：编辑态换 CodeMirror 后由 .cm-scroller 自身滚动，不该再登记兜底面`
      ).toBe(0);
      expect(src, `${file}：编辑态不该再挂兜底根，CM 的滚动容器就是它自己`).not.toMatch(/useWheelColumnResolver\(/);
      expect((src.match(/useWheelScrollsContainer\(/g) || []).length, `${file} 还留着旧的 per-surface 接线`).toBe(0);
      expect(src, `${file} 还在递 reattachKey：改成登记引用之后这个概念就不该存在了`).not.toMatch(/reattachKey/);
    }
    const mm = readScannedSource(MM);
    expect(mm, "缩略图还在自己接滚轮出口：它会和兜底根抢同一格，同一格滚两遍").not.toMatch(
      /useWheelSurface\(|useWheelColumnResolver\(|useWheelScrollsContainer\(/
    );
    expect(
      (readScannedSource(VIEW).match(/reattachKey/g) || []).length + (readScannedSource(EDITOR).match(/reattachKey/g) || []).length,
      "reattachKey 这套概念已经整体退场，别在注释里留着它当依据"
    ).toBe(0);
  });

  it("pointerdown 必须取消默认动作（mousedown 才是抢焦点那一步）", () => {
    const mm = readScannedSource(MM);
    const handler = /onPointerDown=\{\s*\(e\)\s*=>\s*\{([\s\S]*?)\n {6}\}\}/.exec(mm);
    expect(handler, "读不到 onPointerDown 的函数体").not.toBeNull();
    expect(handler![1], "不取消 pointerdown：编辑态 textarea 失焦，浏览态方向键当场失效").toMatch(/e\.preventDefault\(\);/);
    expect(handler![1], "取消默认动作不能把跳转一起取消掉").toMatch(/jumpFromPointer\(e\.clientY\);/);
  });

  it("只认主按钮，而且这一句必须排在 preventDefault 之前（轮32 F-31）", () => {
    // 右键落在这里原先也跳行；更糟的是 pointerdown 被取消之后兼容的 mousedown 不再派发，
    // 上下文菜单跟着一起没了。顺序错了等于没修：先取消再判断，菜单照样弹不出来。
    const handler = /onPointerDown=\{\s*\(e\)\s*=>\s*\{([\s\S]*?)\n {6}\}\}/.exec(readScannedSource(MM));
    expect(handler, "读不到 onPointerDown 的函数体").not.toBeNull();
    const body = handler![1];
    const guard = body.indexOf("if (e.button !== 0) return;");
    expect(guard, "没有「只认主按钮」这一句").toBeGreaterThanOrEqual(0);
    expect(body.indexOf("e.preventDefault();"), "取消在前、判断在后等于没修：右键的 pointerdown 仍被取消，菜单弹不出来").toBeGreaterThan(
      guard
    );
    expect(/jumpFromPointer\(e\.clientY\);/.test(body.slice(guard)), "跳行为主按钮保留").toBe(true);
  });

  it("画条只用正文像素尺，估算分母只许有一个出处", () => {
    const mm = readScannedSource(MM);
    expect(mm.match(/padTop \* 2/g) || [], "又出现第二处「padTop*2 + 行数*行高」估算：那就是第三把尺").toHaveLength(1);
    expect(mm, "视口框自己估分母（把 padBottom 当 padTop）").not.toMatch(/padTop \* 2 \+ totalLines \* rowHeight/);
    expect(mm, "画条又退回行序号比例尺：画的和跳的会差一个 padTop").not.toMatch(/row\.startLine \/ n\) \* height/);
    expect(mm, "画条必须按正文像素：(padTop + startLine*rowHeight) / contentHeight * height").toMatch(
      /y = \(\(padTop \+ row\.startLine \* rowHeight\) \/ contentHeight\) \* height;/
    );
    expect(mm, "分母要收在一条 memo 里，两个出口各取一次").toMatch(/const contentHeight = useMemo\(/);
    // 这条 memo 的依赖数组被 Prettier 排在下一行，通用 memoDeps（要求 ] 紧跟 )）会一路扫到别人的依赖表，这里单独宽松提取。
    const denomDeps = /const contentHeight = useMemo\([\s\S]*?,\s*\[([^\]]*)\]\s*\n\s*\);/.exec(mm);
    expect(denomDeps, "分母的依赖数组读不到").not.toBeNull();
    expect(denomDeps![1].replace(/\s+/g, " ").trim(), "分母的依赖少一项，查找栏开合或正文变长时画条就不跟着动").toBe(
      "metrics.scrollHeight, padTop, lines.length, rowHeight"
    );
  });

  it("自检八：新出口只写偏移不补同步必须判红", () => {
    const core = readScannedSource(WHEEL_CORE);
    const write = "  el.scrollTop = clamp(el.scrollTop + delta, 0, Math.max(0, el.scrollHeight - el.clientHeight));";
    const regressed = core.replace(
      `${write}
  opts.syncScroll?.();`,
      write
    );
    expect(regressed, "变异没落到源码里，这条自检是空转").not.toBe(core);
    expect(unsyncedScrollWrites(regressed), "漏掉当帧同步的那一行必须被抓出来").toEqual([
      regressed.slice(0, regressed.indexOf("el.scrollTop = clamp(el.scrollTop + delta")).split("\n").length,
    ]);
  });

  it("自检九：wheel 退回 passive 档位、丢掉原生监听、或改用 JSX 的 onWheel 都必须判红", () => {
    const hook = readScannedSource(RESOLVER);
    const registration = 'root.addEventListener("wheel", onWheel, { passive: false });';
    expect(hook, "锚点不在兜底解析器里，这条自检是空转").toContain(registration);

    const passive = hook.replace(registration, 'root.addEventListener("wheel", onWheel, { passive: true });');
    expect(passive, "变异没落到源码里，这条自检是空转").not.toBe(hook);
    expect(
      /addEventListener\("wheel",\s*[^,]+,\s*\{([^}]*)\}\)/.exec(passive)![1].replace(/\s+/g, " "),
      "passive 档位改了，判据必须看见差别"
    ).toMatch(/passive: true/);
    expect(/passive: false/.test(passive), "passive: true 还留着一份 false，判据就成了空转").toBe(false);

    const dropped = hook.replace(registration, "const onWheelJsx = onWheel;");
    expect(dropped, "变异没落到源码里，这条自检是空转").not.toBe(hook);
    expect(/addEventListener\("wheel",\s*[^,]+,\s*\{([^}]*)\}\)/.exec(dropped), "原生监听没了也必须判红").toBeNull();

    const mm = readScannedSource(MM);
    const jsx = mm.replace('className="code-minimap"', 'className="code-minimap" onWheel={(e) => onWheel(e.nativeEvent)}');
    expect(jsx, "变异没落到源码里，这条自检是空转").not.toBe(mm);
    expect(jsx, "出现 onWheel= 就必须判红（passive 监听里 preventDefault 无效）").toMatch(/onWheel=\{/);
  });

  it("自检十：pointerdown 不再 preventDefault 必须判红", () => {
    const mm = readScannedSource(MM);
    const handler = /onPointerDown=\{\s*\(e\)\s*=>\s*\{([\s\S]*?)\n {6}\}\}/.exec(mm);
    expect(handler, "读不到 onPointerDown，这条自检是空转").not.toBeNull();
    const regressed = mm.replace(handler![1], handler![1].replace("e.preventDefault();", ""));
    expect(regressed, "变异没落到源码里，这条自检是空转").not.toBe(mm);
    const regressedHandler = /onPointerDown=\{\s*\(e\)\s*=>\s*\{([\s\S]*?)\n {6}\}\}/.exec(regressed);
    expect(regressedHandler![1], "去掉 preventDefault 之后判据必须看不见它").not.toMatch(/e\.preventDefault\(\);/);
  });

  it("自检十二：主按钮判断挪到 preventDefault 之后必须判红", () => {
    const mm = readScannedSource(MM);
    const guard = "if (e.button !== 0) return;";
    expect(mm, "锚点不在源码里，这条自检是空转").toContain(guard);
    const regressed = mm.replace(guard, "").replace("e.preventDefault();", `e.preventDefault();\n        ${guard}`);
    expect(regressed, "变异没落到源码里，这条自检是空转").not.toBe(mm);
    const body = /onPointerDown=\{\s*\(e\)\s*=>\s*\{([\s\S]*?)\n {6}\}\}/.exec(regressed)![1];
    expect(
      body.indexOf("e.preventDefault();") < body.indexOf(guard),
      "取消在前、判断在后：右键的 pointerdown 仍被取消，菜单还是弹不出来"
    ).toBe(true);
    // 上面那条「必须在之前」的判据对这份变异必须失配
    const ordered = /onPointerDown=\{\s*\(e\)\s*=>\s*\{([\s\S]*?)\n {6}\}\}/.exec(mm)![1];
    expect(ordered.indexOf(guard) < ordered.indexOf("e.preventDefault();"), "真源码的顺序判据本身是空转").toBe(true);
  });

  it("自检十一：画条退回 (startLine / n) * height 必须判红", () => {
    const mm = readScannedSource(MM);
    const regressed = mm
      .replace("const y = ((padTop + row.startLine * rowHeight) / contentHeight) * height;", "const y = (row.startLine / n) * height;")
      .replace(
        "const h = Math.max(1, (((row.endLine - row.startLine) * rowHeight) / contentHeight) * height - MM_BAR_ROW_GAP);",
        "const h = Math.max(1, ((row.endLine - row.startLine) / n) * height - MM_BAR_ROW_GAP);"
      );
    expect(regressed, "变异没落到源码里，这条自检是空转").not.toBe(mm);
    expect(regressed, "退回行序号尺就必须判红").toMatch(/row\.startLine \/ n\) \* height/);
    expect(regressed, "像素尺那条判据对变异样本必须失配").not.toMatch(
      /y = \(\(padTop \+ row\.startLine \* rowHeight\) \/ contentHeight\) \* height;/
    );
  });
});

describe("自检：几种退回都必须判红", () => {
  it("自检一：把 currentLine 圈回 buckets 依赖必须判红", () => {
    const mm = readScannedSource(MM);
    const regressed = mm.replace(
      "const buckets = useMemo(() => prepareMinimapBuckets(lines, rowLimit), [lines, rowLimit]);",
      "const buckets = useMemo(() => prepareMinimapBuckets(lines, rowLimit), [lines, rowLimit, currentLine]);"
    );
    expect(regressed, "变异没落到源码里，这条自检是空转").not.toBe(mm);
    expect(memoDeps(regressed, "const buckets = useMemo("), "依赖里多一个 currentLine 就必须整篇重算").not.toBe("lines, rowLimit");
  });

  it("自检二：留白退回可滚判断必须判红", () => {
    const view = readScannedSource(VIEW);
    const regressed = view.replace("const padRight = minimapReserved ?", "const padRight = canScrollContent ?");
    expect(regressed, "变异没落到源码里，这条自检是空转").not.toBe(view);
    expect(
      padLines(regressed).some((line) => /canScroll|scrollHeight|clientHeight/.test(line)),
      "留白跟着显隐变必须判红"
    ).toBe(true);
  });

  it("自检三：标尺退回全文 maxLen 必须判红", () => {
    const source = readScannedSource(LIB);
    const regressed = source
      .replace("const ruler = Math.max(", "const maxLen = Math.max(")
      .replace("longestInBucket / ruler", "longestInBucket / maxLen");
    expect(regressed, "变异没落到源码里，这条自检是空转").not.toBe(source);
    expect(regressed.includes("longestInBucket / ruler"), "第二处变异没落地").toBe(false);
    // 上面那条 `not.toMatch(/\bmaxLen\b/)` 必须能抓到这个形状
    expect(exportedBody(regressed, "prepareMinimapBuckets"), "退回 maxLen 必须判红").toMatch(/\bmaxLen\b/);
    expect(exportedBody(regressed, "prepareMinimapBuckets"), "ratio 丢掉触顶也必须判红").not.toMatch(
      /Math\.min\(1,\s*longestInBucket\s*\/\s*ruler\)/
    );
  });

  it("自检四：编辑态自己再画一份画布必须判红", () => {
    const editor = readScannedSource(EDITOR);
    expect(editor, "真源码里已经有第二份画布了：缩略图只许住在 CodeMinimap.tsx").not.toMatch(/getContext\("2d"\)/);
    // CodeMirror 版里原来那句 `const vars = {` 已经不存在了，锚点改到显隐位这一行。
    const regressed = editor.replace(
      "const hasMinimap = showMinimap",
      `const drawSecondCanvas = (canvas: HTMLCanvasElement) => canvas.getContext("2d");\n  const hasMinimap = showMinimap`
    );
    expect(regressed, "变异没落到源码里，这条自检是空转").not.toBe(editor);
    expect(/getContext\("2d"\)/.test(regressed), "视图里冒出第二份 getContext 就必须判红").toBe(true);
  });

  it("自检五：尺寸观察的依赖退回空数组必须判红（缩略图重新出现后没人再量它）", () => {
    const mm = readScannedSource(MM);
    const regressed = mm.replace(
      "    // 依赖写 canScrollContent 而不是调用方的设置位：元素会因为「内容不满一屏」自己消失，",
      "    //\n    // 依赖写 canScrollContent 而不是调用方的设置位：元素会因为「内容不满一屏」自己消失，"
    );
    // 注释在剥过的源码里不存在，直接改依赖数组才是有效变异
    const real = mm.replace("  }, [canScrollContent]);", "  }, []);");
    expect(regressed, "改注释是空转变异（守卫读的是剥注释后的源码）").toBe(mm);
    expect(real, "变异没落到源码里，这条自检是空转").not.toBe(mm);
    const block = /const measure = \(\) => setMinimapSize\([\s\S]*?\}, \[([^\]]*)\]\);/.exec(real);
    expect(block?.[1] ?? "", "依赖退回空数组，重新挂载后没人再量它").not.toContain("canScrollContent");
  });
});
