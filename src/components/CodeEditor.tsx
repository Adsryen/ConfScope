import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { Compartment, EditorState, type Text } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
  rectangularSelection,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  codeFolding,
  foldGutter,
  foldService,
  HighlightStyle,
  indentOnInput,
  StreamLanguage,
  syntaxHighlighting,
} from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { highlightSelectionMatches } from "@codemirror/search";
import { yaml } from "@codemirror/lang-yaml";
import { json } from "@codemirror/lang-json";
import { xml } from "@codemirror/lang-xml";
import { properties as propertiesMode } from "@codemirror/legacy-modes/mode/properties";
import { toml as tomlMode } from "@codemirror/legacy-modes/mode/toml";
import { computeFoldRanges, isFoldableFormat, MAX_FOLD_LINES, type FoldRange } from "../lib/codeFold";
import { findCodeHits, isHitScanCapped, MAX_CODE_HITS, type CodeHit } from "../lib/codeLines";
import { useRememberedState } from "../lib/viewState";
import { EscapePriority, isImeComposing, useEscape } from "../lib/useEscape";
import { FIND_KEY_OWNER_ATTR, takesFindKeyOwnership } from "../lib/findKeyOwnership";
import { pickFindTermOnOpen } from "../lib/findSelection";
import type { Format } from "../lib/format";
import CodeMinimap, { MINIMAP_RESERVED_RIGHT } from "./CodeMinimap";
import FindBar, { FindOpenButton } from "./FindBar";

interface Props {
  value: string;
  onChange: (value: string) => void;
  format: Format;
  placeholder?: string;
  ariaLabel?: string;
  /** 外部内容搜索词：在编辑器里也标红（与浏览态同一口径）。 */
  searchTerm?: string;
  /** 保留旧接口；编辑器的查找始终可用。 */
  enableFind?: boolean;
  showMinimap?: boolean;
  /**
   * 宿主页面是否在前台。CodeMirror 的内容区是 contenteditable，隐藏时不会抢全局按键，
   * 这里只需保留旧的调用契约，不额外挂全局监听。
   */
  active?: boolean;
  /** Ctrl/Cmd+S 的出口；不传则交给全局兜底吞掉原生保存。 */
  onSave?: () => void;
}

/** 对外暴露的编辑器命令式入口（父组件用它打开查找、跳到指定行）。 */
export interface CodeEditorHandle {
  openFind: () => void;
  /** 跳到 1 基行号：光标落到该行并把焦点交回编辑区。校验错误「跳到第 N 行」用它。 */
  revealLine: (lineOneBased: number) => void;
}

/** 行高与字号：与浏览态 `.code-view` 的 CSS 变量严格同值。 */
const ROW_H = 20;
const FONT_SIZE = 12.5;
const FONT_FAMILY = "'SF Mono', 'JetBrains Mono', Menlo, Consolas, monospace";
/** 缩进引导线的单位宽度（2 个空格，YAML/JSON 的常见缩进）。 */
const INDENT_UNIT_CH = 2;
/** 正文顶部留白：默认 / 查找栏开着（给它让出位置）。主题与 styles.css 的兜底值必须同值。 */
const CONTENT_PAD_TOP = 12;
const CONTENT_PAD_TOP_WITH_FIND = 52;

function languageOf(format: Format) {
  switch (format) {
    case "JSON":
      return json();
    case "XML":
    case "HTML":
      return xml();
    case "YAML":
      return yaml();
    case "Properties":
      return StreamLanguage.define(propertiesMode);
    case "TOML":
      return StreamLanguage.define(tomlMode);
    default:
      return [];
  }
}

/** 折叠区间按文档对象缓存：Text 不可变，光标移动时不会重算。 */
const foldCache = new WeakMap<Text, FoldRange[]>();

function foldRangesOf(state: EditorState, format: Format): FoldRange[] {
  const doc = state.doc;
  let ranges = foldCache.get(doc);
  if (!ranges) {
    ranges = isFoldableFormat(format) && doc.lines <= MAX_FOLD_LINES ? computeFoldRanges(doc.toString().split("\n"), format) : [];
    foldCache.set(doc, ranges);
  }
  return ranges;
}

/**
 * 用项目自己的折叠规则（与浏览态同一份 `computeFoldRanges`）喂给 CodeMirror。
 * 比起语言包自带的 foldNodeProp，这份规则覆盖了 YAML 顶格续行标量与 Properties 的 section。
 */
function makeFoldService(formatRef: { current: Format }) {
  return foldService.of((state, lineStart) => {
    const ranges = foldRangesOf(state, formatRef.current);
    if (!ranges.length) return null;
    const lineNo = state.doc.lineAt(lineStart).number;
    const range = ranges.find((item) => item.start === lineNo - 1);
    if (!range) return null;
    const from = state.doc.line(lineNo).to;
    const to = state.doc.line(Math.min(range.end + 1, state.doc.lines)).to;
    return to > from ? { from, to } : null;
  });
}

/** 计算一行前面的空格数；tab 按 1 个缩进单位的一半处理，不参与精确排版。 */
function leadingSpaces(text: string): number {
  let n = 0;
  while (n < text.length && text[n] === " ") n += 1;
  return n;
}

function buildIndentDecorations(view: EditorView): DecorationSet {
  const ranges: ReturnType<Decoration["range"]>[] = [];
  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = view.state.doc.lineAt(pos);
      const depth = Math.floor(leadingSpaces(line.text) / INDENT_UNIT_CH);
      if (depth > 0) {
        ranges.push(
          Decoration.line({
            class: "cm-indent-line",
            attributes: { style: `--cm-indent-depth:${depth}` },
          }).range(line.from)
        );
      }
      pos = line.to + 1;
    }
  }
  return Decoration.set(ranges, true);
}

/** 缩进引导线：每行按缩进深度铺若干条竖线（全部层级，Nacos/IDEA 口径）。 */
function makeIndentGuides() {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildIndentDecorations(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) this.decorations = buildIndentDecorations(update.view);
      }
    },
    { decorations: (plugin) => plugin.decorations }
  );
}

/** 命中标红：所有命中都标，当前那处更亮（与浏览态同一套口径）。 */
function makeHitHighlighter(hits: CodeHit[], currentHit: number, showCurrent: boolean) {
  const build = (view: EditorView): DecorationSet => {
    const docLength = view.state.doc.length;
    const ranges: ReturnType<Decoration["range"]>[] = [];
    hits.forEach((hit, index) => {
      const from = Math.min(hit.offset, docLength);
      const to = Math.min(hit.offset + hit.length, docLength);
      if (to <= from) return;
      const isCurrent = showCurrent && index === currentHit;
      ranges.push(
        Decoration.mark({ class: isCurrent ? "cm-search-hit cm-search-hit-current" : "cm-search-hit" }).range(from, to)
      );
    });
    return Decoration.set(ranges, true);
  };
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = build(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) this.decorations = build(update.view);
      }
    },
    { decorations: (plugin) => plugin.decorations }
  );
}

/**
 * 语法配色：与浏览态 `styles.css` 里的 hljs 色板逐色对齐（VSCode Dark+）。
 * 换掉 CodeMirror 的 oneDark 是因为它的字符串偏红、括号偏白，和站点其它视图对不上。
 * 色值来源：styles.css「语法高亮配色」段，改动时两边要一起改。
 */
const configHighlightStyle = HighlightStyle.define([
  { tag: [t.propertyName, t.attributeName, t.variableName, t.definition(t.variableName)], color: "#9cdcfe" },
  { tag: [t.string, t.special(t.string)], color: "#e0a173" },
  { tag: [t.number, t.bool, t.null, t.literal, t.atom], color: "#b5cea8" },
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword], color: "#6cb6ff" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "#86b471", fontStyle: "italic" },
  { tag: [t.tagName], color: "#6cb6ff" },
  { tag: [t.punctuation, t.bracket, t.angleBracket], color: "var(--text-dim)" },
  { tag: [t.heading], color: "#4ec9b0" },
  { tag: [t.processingInstruction, t.meta], color: "var(--text-dim)" },
  { tag: [t.operator], color: "var(--text)" },
]);

const editorTheme = EditorView.theme(
  {
    "&": {
      height: "100%",
      backgroundColor: "transparent",
      color: "var(--text, #d4d4d4)",
      fontSize: `${FONT_SIZE}px`,
      "--cm-indent-guide": "rgba(255, 255, 255, 0.12)",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": {
      fontFamily: FONT_FAMILY,
      lineHeight: `${ROW_H}px`,
      overflow: "auto",
    },
    ".cm-content": {
      paddingTop: "var(--cm-content-pad-top, 12px)",
      paddingBottom: "14px",
      paddingRight: "var(--cm-editor-pad-right, 14px)",
      caretColor: "var(--text, #d4d4d4)",
    },
    ".cm-line": { paddingLeft: "16px" },
    ".cm-gutters": {
      backgroundColor: "var(--bg, #1e1e1e)",
      color: "var(--text-dim, #858585)",
      border: "none",
      borderRight: "1px solid var(--border, #333)",
    },
    ".cm-lineNumbers .cm-gutterElement": {
      minWidth: "52px",
      padding: "0 6px 0 10px",
      textAlign: "right",
      fontSize: "11.5px",
    },
    ".cm-foldGutter .cm-gutterElement": {
      padding: "0 2px",
      fontSize: "11px",
      color: "var(--text-dim, #858585)",
    },
    ".cm-foldGutter .cm-gutterElement:hover": { color: "var(--text, #d4d4d4)" },
    ".cm-activeLine": { backgroundColor: "rgba(255, 255, 255, 0.03)" },
    ".cm-activeLineGutter": { backgroundColor: "rgba(255, 255, 255, 0.04)" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "rgba(64, 120, 200, 0.35)",
    },
    ".cm-searchMatch": { backgroundColor: "rgba(244, 71, 71, 0.28)" },
    ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "rgba(244, 71, 71, 0.5)" },
    ".cm-panels": { backgroundColor: "var(--bg, #1e1e1e)", color: "var(--text, #d4d4d4)" },
    ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border, #333)" },
    ".cm-textfield": { backgroundColor: "var(--bg2, #252526)", color: "var(--text, #d4d4d4)", border: "1px solid var(--border, #333)" },
    ".cm-button": { backgroundColor: "var(--bg2, #252526)", backgroundImage: "none", border: "1px solid var(--border, #333)" },
    ".cm-tooltip": { backgroundColor: "var(--bg2, #252526)", border: "1px solid var(--border, #333)" },
    ".cm-indent-line": {
      backgroundImage: `repeating-linear-gradient(to right, transparent 0, transparent calc(${INDENT_UNIT_CH}ch - 1px), var(--cm-indent-guide) calc(${INDENT_UNIT_CH}ch - 1px), var(--cm-indent-guide) ${INDENT_UNIT_CH}ch)`,
      backgroundRepeat: "no-repeat",
      backgroundSize: `calc(var(--cm-indent-depth) * ${INDENT_UNIT_CH}ch) 100%`,
    },
    ".cm-foldPlaceholder": {
      backgroundColor: "var(--bg2, #252526)",
      border: "1px solid var(--border, #333)",
      borderRadius: "3px",
      color: "var(--text-dim, #858585)",
      margin: "0 2px",
      padding: "0 4px",
    },
    ".cm-search-hit": { backgroundColor: "rgba(244, 71, 71, 0.28)" },
  },
  { dark: true }
);

/**
 * 带语法高亮的可编辑代码框（CodeMirror 6）。
 *
 * 换掉原先 textarea + 高亮层的实现，是为了编辑态真正支持：
 * - 层级折叠（foldGutter + 项目自己的 computeFoldRanges，与浏览态同一套规则）；
 * - 缩进引导线（全部层级）；
 * - 原生光标 / 选区 / 输入法处理。
 *
 * 对外契约（value / onChange / onSave / CodeEditorHandle）保持不变，调用方无需改动。
 */
const CodeEditor = forwardRef<CodeEditorHandle, Props>(function CodeEditor(
  { value, onChange, format, placeholder, ariaLabel, searchTerm = "", enableFind = true, showMinimap = true, active = true, onSave }: Props,
  ref
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const formatRef = useRef(format);
  formatRef.current = format;
  /** 正文控件的可访问名：没传 ariaLabel 时退回 placeholder（不留无名控件）。 */
  const contentAriaLabel = ariaLabel ?? placeholder;

  const formatCompartment = useMemo(() => new Compartment(), []);
  const hitCompartment = useMemo(() => new Compartment(), []);
  const indentCompartment = useMemo(() => new Compartment(), []);

  const [lines, setLines] = useState<string[]>(() => value.split("\n"));
  const [metrics, setMetrics] = useState({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 });

  // 查找：状态与浏览态同口径（命中表、当前序号、两个匹配开关都记忆）。
  const [findOpen, setFindOpen] = useState(false);
  const findOpenRef = useRef(false);
  findOpenRef.current = findOpen;
  const [findTerm, setFindTerm] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const [navTick, setNavTick] = useState(0);
  const [caseSensitive, setCaseSensitive] = useRememberedState<boolean>("codeFind.caseSensitive", false);
  const [wholeWord, setWholeWord] = useRememberedState<boolean>("codeFind.wholeWord", false);
  const barRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const openBtnRef = useRef<HTMLButtonElement>(null);

  const effectiveTerm = findOpen ? findTerm : searchTerm;
  const hits = useMemo(() => {
    const term = effectiveTerm.trim();
    if (!term) return [];
    // 查找栏打开时用自己的两个开关；关着时沿用外部内容搜索词的中性口径（大小写不敏感）。
    return findCodeHits(value, term, findOpen ? { caseSensitive, wholeWord } : {});
  }, [value, effectiveTerm, findOpen, caseSensitive, wholeWord]);
  const capped = isHitScanCapped(hits);
  const currentHit = hits.length ? Math.min(Math.max(activeIdx, 0), hits.length - 1) : 0;

  const revealHit = useCallback((hit: CodeHit | undefined) => {
    const view = viewRef.current;
    if (!view || !hit) return;
    const from = Math.min(hit.offset, view.state.doc.length);
    const to = Math.min(hit.offset + hit.length, view.state.doc.length);
    view.dispatch({
      selection: { anchor: from, head: to },
      effects: EditorView.scrollIntoView(from, { y: "center" }),
    });
  }, []);

  const navigate = useCallback(
    (delta: number) => {
      if (!hits.length) return;
      setActiveIdx((prev) => (prev + delta + hits.length) % hits.length);
      setNavTick((tick) => tick + 1);
    },
    [hits.length]
  );

  const closeFind = useCallback(() => {
    setFindOpen(false);
    setFindTerm("");
    setActiveIdx(0);
    viewRef.current?.focus();
  }, []);

  const openFind = useCallback(() => {
    // 开栏即搜：选区 > 栏内旧词 > 外部搜索词（与浏览态共用 pickFindTermOnOpen）。
    // 必须在 setFindOpen 之前同步读：输入框一拿到焦点，DOM 选区就没了。
    const view = viewRef.current;
    const selection = view?.state.selection.main;
    const selectionRaw = view && selection && !selection.empty ? view.state.doc.sliceString(selection.from, selection.to) : "";
    setFindOpen(true);
    setActiveIdx(0);
    setFindTerm((prev) => pickFindTermOnOpen({ previous: prev, selectionRaw, external: searchTerm }));
  }, [searchTerm]);

  // Ctrl+F / Cmd+F / F3：所有权判定收在 ../lib/findKeyOwnership，与浏览态同一条口径（轮39 R39-3）。
  useEffect(() => {
    if (!enableFind || !active) return;
    const root = rootRef.current;
    root?.setAttribute(FIND_KEY_OWNER_ATTR, "1");
    const handler = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      const isFindKey = (event.ctrlKey || event.metaKey) && (event.key === "f" || event.key === "F");
      const isF3 = event.key === "F3";
      if (!isFindKey && !isF3) return;
      // F3 只在查找栏已打开时导航，否则把原生查找留给系统。
      if (isF3 && !findOpenRef.current) return;
      if (!takesFindKeyOwnership({ target: event.target, root: rootRef.current })) return;
      event.preventDefault();
      if (isF3) {
        findApiRef.current.navigate(event.shiftKey ? -1 : 1);
        return;
      }
      findApiRef.current.open();
    };
    window.addEventListener("keydown", handler, true);
    return () => {
      root?.removeAttribute(FIND_KEY_OWNER_ATTR);
      window.removeEventListener("keydown", handler, true);
    };
    // findApiRef / findOpenRef 都是 ref，无需进依赖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, enableFind]);

  // Esc 分层：查找栏开着时只收它自己（find 档，先于宿主弹层的 overlay 档）。
  // 桌面上焦点在输入框，Esc 走 React 冒泡；window 捕获阶段的派发器会先吃掉事件，
  // 所以必须自己登记，不能只靠输入框的 onKeyDown。
  useEscape(active && findOpen, closeFind, EscapePriority.find);

  const findApiRef = useRef({ open: openFind, navigate: (_delta: number) => {}, close: closeFind });
  findApiRef.current = { open: openFind, navigate, close: closeFind };

  const onFindKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // 查找框里不接管 Ctrl/Cmd+S：焦点不在编辑区就不该动宿主的保存（R47 既有口径），
    // 原生保存对话框由 App 的全局兜底吞掉。
    if (event.key === "Enter") {
      event.preventDefault();
      navigate(event.shiftKey ? -1 : 1);
    }
  };

  const syncMetrics = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setMetrics({ scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight });
  }, []);

  // 初始化一次：语言/搜索高亮这类可替换扩展走 Compartment，不重建整个 EditorView。
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: value,
        extensions: [
          history(),
          drawSelection(),
          dropCursor(),
          rectangularSelection(),
          indentOnInput(),
          bracketMatching(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          lineNumbers(),
          foldGutter(),
          codeFolding(),
          makeFoldService(formatRef),
          indentCompartment.of(isFoldableFormat(formatRef.current) ? makeIndentGuides() : []),
          syntaxHighlighting(configHighlightStyle),
          keymap.of([
            {
              key: "Mod-s",
              preventDefault: true,
              run: () => {
                onSaveRef.current?.();
                return true;
              },
            },
            ...defaultKeymap,
            ...historyKeymap,
            indentWithTab,
          ]),
          cmPlaceholder(placeholder ?? ""),
          // 可访问名兜底：没传 ariaLabel 时退回 placeholder，正文控件不会变成无名控件。
          EditorView.contentAttributes.of(
            contentAriaLabel ? { "aria-label": contentAriaLabel } : {}
          ),
          formatCompartment.of(languageOf(formatRef.current)),
          hitCompartment.of(makeHitHighlighter([], 0, false)),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const text = update.state.doc.toString();
              setLines(text.split("\n"));
              onChangeRef.current(text);
            }
            if (update.docChanged || update.viewportChanged || update.geometryChanged) syncMetrics();
          }),
          editorTheme,
        ],
      }),
    });
    viewRef.current = view;
    scrollRef.current = view.scrollDOM as HTMLElement;
    const onScroll = () => syncMetrics();
    view.scrollDOM.addEventListener("scroll", onScroll, { passive: true });
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => syncMetrics());
      ro.observe(view.scrollDOM);
    }
    syncMetrics();
    return () => {
      view.scrollDOM.removeEventListener("scroll", onScroll);
      ro?.disconnect();
      view.destroy();
      viewRef.current = null;
      scrollRef.current = null;
    };
    // 只在挂载时建视图：value / format / searchTerm 由下面的 effect 增量同步。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 受控值同步：只有外部值与编辑器当前文档不一致时才替换，避免打断用户输入与输入法。
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({ changes: { from: 0, to: current.length, insert: value } });
    }
  }, [value]);

  // 格式切换：只重配语言，不重建历史/折叠状态。
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: formatCompartment.reconfigure(languageOf(format)) });
    view.dispatch({ effects: indentCompartment.reconfigure(isFoldableFormat(format) ? makeIndentGuides() : []) });
  }, [format, formatCompartment, indentCompartment]);

  // 命中表/当前命中变化：重配标红层。
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: hitCompartment.reconfigure(makeHitHighlighter(hits, currentHit, findOpen)) });
  }, [hits, currentHit, findOpen, hitCompartment]);

  // 打开查找栏时把焦点交给输入框；导航（Enter/F3）时把当前命中送进视口。
  useEffect(() => {
    if (!findOpen) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [findOpen]);

  useEffect(() => {
    if (!findOpen || !hits.length) return;
    revealHit(hits[Math.min(activeIdx, hits.length - 1)]);
    // 只在导航（navTick）时落地，改词不把视口从正在编辑的行拽走。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navTick]);

  useImperativeHandle(
    ref,
    () => ({
      openFind,
      revealLine: (lineOneBased: number) => {
        const view = viewRef.current;
        if (!view) return;
        const line = view.state.doc.line(Math.min(Math.max(Math.round(lineOneBased), 1), view.state.doc.lines));
        // 整行选中：只动选区与滚动，正文一个字符都不改（「跳到第 N 行」的契约）。
        view.dispatch({
          selection: { anchor: line.from, head: line.to },
          effects: EditorView.scrollIntoView(line.from, { y: "center" }),
        });
        view.focus();
      },
    }),
    [openFind]
  );

  const hasMinimap = showMinimap && value.trim().length > 0;
  const minimapHits = useMemo(() => [...new Set(hits.map((hit) => hit.line))], [hits]);

  return (
    <div
      className={`code-editor code-editor-cm${hasMinimap ? " has-minimap" : ""}`}
      ref={rootRef}
      style={
        {
          "--cm-editor-pad-right": hasMinimap ? `${MINIMAP_RESERVED_RIGHT}px` : "14px",
          "--cm-content-pad-top": findOpen ? "52px" : "12px",
          // 查找条/⌕ 的右锚点：缩略图在场时让出同一份留白，否则会压在缩略图上。
          "--code-find-right": hasMinimap ? `${MINIMAP_RESERVED_RIGHT}px` : "16px",
        } as React.CSSProperties
      }
    >
      <div className="code-editor-cm-host" ref={hostRef} />
      {hasMinimap && (
        <CodeMinimap
          containerRef={scrollRef}
          syncScroll={syncMetrics}
          lines={lines}
          hitLineArray={minimapHits}
          currentLine={findOpen && hits[currentHit] ? hits[currentHit].line : null}
          metrics={metrics}
          rowHeight={ROW_H}
          // 正文顶部留白参与缩略图的纵向定位，必须与 .cm-content 的 paddingTop 同值。
          padTop={findOpen ? CONTENT_PAD_TOP_WITH_FIND : CONTENT_PAD_TOP}
        />
      )}
      {enableFind && !findOpen && <FindOpenButton onOpen={openFind} btnRef={openBtnRef} />}
      {enableFind && findOpen && (
        <FindBar
          term={findTerm}
          hasTerm={Boolean(findTerm.trim())}
          hitCount={hits.length}
          currentHit={currentHit}
          capped={capped}
          cappedMax={MAX_CODE_HITS}
          caseSensitive={caseSensitive}
          wholeWord={wholeWord}
          onTermChange={(next) => {
            setFindTerm(next);
            setActiveIdx(0);
          }}
          onInputKeyDown={onFindKeyDown}
          onToggleCaseSensitive={() => setCaseSensitive((prev) => !prev)}
          onToggleWholeWord={() => setWholeWord((prev) => !prev)}
          onNavigate={navigate}
          onClose={closeFind}
          barRef={barRef}
          inputRef={inputRef}
        />
      )}
    </div>
  );
});

export default CodeEditor;
