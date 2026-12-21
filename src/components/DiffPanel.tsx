import { type MouseEvent as ReactMouseEvent, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "../i18n";
import { type RowType, type DiffRow, diffLines } from "../lib/diff";
import { filterIgnoredLines, matchIgnoreKeyRule, splitCompareLines, type LineIgnoreRule } from "../lib/ignoreKeyRules";
import { changeBlockIndexes } from "../lib/diffMergeBlocks";
import type { IgnoreKeyRule } from "../store/settings";
import {
  COMMENT_INLINE_RULE_ID,
  COMMENT_PURE_RULE_ID,
  isCommentFormatSupported,
  makeCommentIgnoreRule,
  prepareCommentSide,
  type IgnoreCommentMode,
} from "../lib/ignoreComments";
import { Format } from "../lib/format";
import { highlightLine } from "../lib/highlight";
import { useWheelSurface } from "../lib/useWheelColumnResolver";
import { installSideSelectionGuard } from "../lib/sideSelectionGuard";
import { markHighlightedHtml } from "../lib/codeLines";
import {
  baseIndexForSide,
  marksForRowSide,
  toLineHits,
  type DiffFindRow,
  type DiffMark,
  type DiffSide,
} from "../lib/diffFind";
import { useScrollResetOnContentChange } from "../lib/useScrollResetOnContentChange";
import { useFindLayer } from "../lib/useFindLayer";
import FindBar, { FindOpenButton } from "./FindBar";
import KeyLineActions, { type KeyLineMenuState } from "./KeyLineActions";

export type MergeActionDirection = "left-to-right" | "right-to-left";
export type MergeActionScope = "row" | "block";

export interface MergeActionLabels {
  leftToRight: string;
  rightToLeft?: string;
}

export interface MergeActionState {
  direction: MergeActionDirection;
}

export type MergeActionAvailability = Partial<Record<MergeActionDirection, boolean>>;

/** 用户从行号 gutter 的 ＋ / 右键菜单选择把该行键名加入当前忽略预设的范围。 */
export interface AddKeyToPresetRequest {
  key: string;
  /** 实际写入预设的键名模式；缺省等于 key。快速通配时传生成的通配符。 */
  pattern?: string;
  dataId: string;
  side: "left" | "right";
  lineNo: number;
  scope: "current" | "all"; // current => onlyDataId=当前 dataId；all => onlyDataId=""
}

interface Props {
  leftLabel: string;
  rightLabel: string;
  leftText: string;
  rightText: string;
  /** 提供时按该格式做语法高亮（TEXT 不高亮）。 */
  format?: Format;
  onlyChanges?: boolean;
  onOnlyChangesChange?: (value: boolean) => void;
  hideOnlyChangesToggle?: boolean;
  mergeActionLabels?: MergeActionLabels;
  getMergeActionState?: (rowIndex: number) => MergeActionState | undefined;
  mergeActionScope?: MergeActionScope;
  mergeActionAvailability?: MergeActionAvailability;
  /**
   * 箭头不可用时的理由（轮27 F-9）。
   *
   * 这颗箭头是 icon-only，禁用理由没有第二个可见渠道；而原生 `disabled` 按钮上 Blink 整段跳过
   * title（轮26 F-1 实测）⇒ 不可用时改挂 `aria-disabled` + 点击早退，把理由放进 title。
   * 不给理由时 title 退回动作名（行为同旧版，只是提示变得看得见）。
   */
  mergeActionUnavailableReason?: string;
  onMergeAction?: (rowIndex: number, direction: MergeActionDirection, rowIndexes?: number[]) => void;
  /** 展示在 diff 区顶部的警告条（如 duplicate key 提示）。 */
  warnings?: string[];
  /** 是否启用视图内 Ctrl+F 查找（轮48）。与浏览态 / 编辑态同一个条子、同一对口径开关。 */
  enableFind?: boolean;
  /**
   * 左侧「按内容搜索」的词（轮55 C线）。
   *
   * 语义与 CodeView 的 searchTerm 完全一致：查找栏没开时命中层接这个词，开栏后由栏内的词接管
   * —— 两边各标各的会让人以为搜索坏了。栏关闭 + 有词 = 整篇标红；清空词 = 标红一起退场。
   */
  searchTerm?: string;
  /**
   * 宿主页面当前是否可见可交互。被保活隐藏的页面里不能再挂全局 Ctrl+F 监听：
   * 隐藏时 document.activeElement 退回 body，本面板会把按键判给自己，劫持前台视图的查找
   * （与 CodeView / CodeEditor 同一口径）。
   */
  active?: boolean;
  /** 仅「仅 Key」对比模式传入：命中忽略键规则的行灰显为无差异，不计入三项差异统计。 */
  ignoreRules?: IgnoreKeyRule[];
  /** onlyDataId 作用域匹配用；对比单文件时为该配置的 dataId。 */
  ignoreDataId?: string;
  /** 是否显示被忽略的键行（默认显示）。隐藏只影响视图，不影响统计口径。 */
  showIgnoredRows?: boolean;
  /** 配置对比的注释处理：off 参与对比，pure 忽略纯注释行，all 同时忽略行尾注释。 */
  ignoreComments?: IgnoreCommentMode;
  /**
   * 所有对比模式（文本 / 忽略顺序整行 / 仅 Key）的行级忽略标注：由 DiffView 按原始格式解析出
   * 每一行所属的键路径后传入，下标与 DiffPanel 行号一一对应。提供任一侧即启用忽略视图。
   */
  leftIgnoredRules?: LineIgnoreRule[];
  rightIgnoredRules?: LineIgnoreRule[];
  /**
   * YAML 逐行正文：按差异块应用时，遇到任意 dedent（下一结构行缩进小于上一结构行）就切块，
   * 让每个回退后的 YAML 分支都可以单独应用。仅 text 模式 + YAML 格式由 DiffView 传入。
   */
  splitYamlDedentBlocks?: boolean;
  /** 每行解析出的完整键路径（下标 = 行号-1；undefined 表示注释/空行/不可归属）。 */
  leftLineKeys?: (string | undefined)[];
  rightLineKeys?: (string | undefined)[];
  /** 当前生效的忽略预设名（只用于菜单文案）。 */
  currentIgnorePresetName?: string;
  /** 用户在行号菜单选择范围后回调；真正写入 settings 由 DiffView 负责。 */
  onAddKeyToPreset?: (request: AddKeyToPresetRequest) => void;
}

interface RowIgnoreInfo {
  rule: IgnoreKeyRule;
  side: "left" | "right";
}

interface DisplayEntry {
  row: DiffRow;
  rowIndex: number;
  ignored?: boolean;
  ignoredLeft?: RowIgnoreInfo;
  ignoredRight?: RowIgnoreInfo;
}

function mergeActionClass(direction: MergeActionDirection, state?: MergeActionState): string {
  return `diff-merge-btn ${direction}${state?.direction === direction ? " active" : ""}`;
}

function rowHasMergeActions(type: RowType): boolean {
  return type !== "equal";
}

/**
 * 行号菜单锚定在 viewport 内：按优化稿菜单 392px 宽、约 470px 高（长键折行/已忽略状态再留余量）夹取，
 * 既避免右/下边被裁掉，也避免旧 360×260 估算把卡片推出屏幕。
 */
const LINE_MENU_WIDTH = 408;
const LINE_MENU_HEIGHT = 500;
function clampLineMenuPosition(x: number, y: number): { x: number; y: number } {
  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1024;
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 768;
  return {
    x: Math.min(Math.max(8, x), Math.max(8, viewportWidth - LINE_MENU_WIDTH)),
    y: Math.min(Math.max(8, y), Math.max(8, viewportHeight - LINE_MENU_HEIGHT)),
  };
}

function changeBlockPosition(blockIndexes: number[], rowIndex: number): "single" | "first" | "middle" | "last" | null {
  if (blockIndexes.length === 0) return null;
  if (blockIndexes.length === 1 && blockIndexes[0] === rowIndex) return "single";
  if (blockIndexes[0] === rowIndex) return "first";
  if (blockIndexes[blockIndexes.length - 1] === rowIndex) return "last";
  return blockIndexes.includes(rowIndex) ? "middle" : null;
}

function mergeCenterClass(
  blockMode: boolean,
  blockPosition: ReturnType<typeof changeBlockPosition>,
  showActions: boolean
): string {
  const classes = ["diff-merge-center"];
  if (blockMode && blockPosition) {
    classes.push("block-mode");
    classes.push(`block-${blockPosition}`);
    if (blockPosition === "single") classes.push("block-first", "block-last");
  }
  if (showActions) classes.push("has-actions");
  return classes.join(" ");
}

interface CellProps {
  text: string | null;
  side: DiffSide;
  format?: Format;
  /** 本格要标的命中（编号全篇连续，见 lib/diffFind 的 baseIndexForSide）。无命中时是同一个空数组常量。 */
  marks: DiffMark[];
  /** 命中忽略键规则：该格灰显并带「已忽略」小标签。 */
  ignoredRule?: IgnoreKeyRule;
}

/**
 * 渲染一个 diff 单元格：语法高亮 HTML + 查找命中标红。
 *
 * 两层 memo 是两笔钱，分开挡（轮28 F-14 在代码视图里挡过同一笔）：
 * - baseHtml 只跟「这一格的文本 + 格式」有关；
 * - markedHtml 只跟「本格分到哪几处命中」有关。
 * 「当前命中」不在这两层里 —— 它走 DOM 类（CURRENT_HIT_CLASS），
 * 所以按 Enter 换一处命中时既不重新高亮也不重新解析 HTML。
 *
 * 一律走 highlightLine(text, format ?? "TEXT")：TEXT 那条分支就是 escapeHtml，
 * 与 React 文本节点在 DOM 上逐字等价，而标红需要的是 HTML。
 */
function Cell({ text, side, format, marks, ignoredRule }: CellProps) {
  const { t: tCell } = useTranslation();
  const tIgnoredTag = () => tCell("ignoreKeys.ignoredTag");
  const baseHtml = useMemo(() => (text == null ? null : highlightLine(text, format ?? "TEXT")), [text, format]);
  const markedHtml = useMemo(
    () => (baseHtml == null ? null : markHighlightedHtml(baseHtml, toLineHits(marks), baseIndexForSide(marks))),
    [baseHtml, marks]
  );
  if (markedHtml == null) return <pre className={`diff-cell ${side}`} />;
  if (ignoredRule) {
    const commentKind =
      ignoredRule.id === COMMENT_INLINE_RULE_ID ? "inline" : ignoredRule.id === COMMENT_PURE_RULE_ID ? "pure" : null;
    return (
      <pre
        className={`diff-cell ${side} is-ignored`}
        data-ignore-pattern={commentKind ? undefined : ignoredRule.pattern}
        data-ignore-kind={commentKind ?? undefined}
      >
        <span className="diff-cell-text" dangerouslySetInnerHTML={{ __html: markedHtml }} />
        <span
          className={`diff-ignored-tag${commentKind ? " is-comment" : ""}`}
          title={commentKind ? tCell(commentKind === "inline" ? "ignoreComments.tagInlineTitle" : "ignoreComments.tagPureTitle") : ignoredRule.reason || ignoredRule.pattern}
        >
          {commentKind ? tCell(commentKind === "inline" ? "ignoreComments.tagInline" : "ignoreComments.tagPure") : tIgnoredTag()}
        </span>
      </pre>
    );
  }
  return <pre className={`diff-cell ${side}`} dangerouslySetInnerHTML={{ __html: markedHtml }} />;
}

/**
 * 行号槽的命中态。指示只许走「号码变红」这一个通道：给整行叠背景会把
 * 「这行是新增/删除的」和「这行有命中」挤进同一个视觉通道，而 diff 行的语义底色本来就更响
 * （R41-3，与 .code-ln.is-hit / .udiff-gutter.is-hit 同口径）。
 */
function gutterClass(marks: DiffMark[], isCurrentRow: boolean, currentMarkIndexes: Set<number>): string {
  if (!marks.length) return "diff-gutter";
  const current = isCurrentRow && marks.some((mark) => currentMarkIndexes.has(mark.index));
  return `diff-gutter is-hit${current ? " is-current" : ""}`;
}

/** 并排展示两段文本的智能行级差异：增/删/改高亮 + 变更统计，可只看变更行。 */
export default function DiffPanel({
  leftLabel,
  rightLabel,
  leftText,
  rightText,
  format,
  onlyChanges: controlledOnlyChanges,
  onOnlyChangesChange,
  hideOnlyChangesToggle = false,
  mergeActionLabels,
  getMergeActionState,
  mergeActionScope = "block",
  mergeActionAvailability,
  mergeActionUnavailableReason,
  onMergeAction,
  warnings,
  enableFind = true,
  searchTerm,
  active = true,
  ignoreRules,
  ignoreDataId = "",
  showIgnoredRows = true,
  ignoreComments = "off",
  leftIgnoredRules,
  rightIgnoredRules,
  splitYamlDedentBlocks = false,
  leftLineKeys,
  rightLineKeys,
  currentIgnorePresetName,
  onAddKeyToPreset,
}: Props) {
  const { t } = useTranslation();
  /** Ctrl+F / F3 的所有权根（轮39 R39-3）：条子、浮标、正文选区都在这棵树里。 */
  const rootRef = useRef<HTMLDivElement>(null);
  const [localOnlyChanges, setLocalOnlyChanges] = useState(false);
  const onlyChanges = controlledOnlyChanges ?? localOnlyChanges;
  const setOnlyChanges = (value: boolean) => {
    if (controlledOnlyChanges === undefined) setLocalOnlyChanges(value);
    onOnlyChangesChange?.(value);
  };
  /**
   * `.diff-body` 是本面板唯一的滚动容器，登记给页面级滚轮兜底当靶子（轮33 F-34）。
   * 兄弟节点 `.diff-warnings` / `.diff-stats` / `.diff-head` 的祖先链里一个可滚容器都没有
   * （research/p3_batch_match_chrome.txt），单文件态那 5 条死区就在这一块；批量态
   * `.diff-stats` / `.diff-head` 还被复用进左列列表项里，所以只能按几何选，不能按 class 选。
   */
  const bodyRef = useRef<HTMLDivElement>(null);
  useWheelSurface(bodyRef);
  /** 行号 gutter 的锚定菜单（key/dataId/side/lineNo + viewport 坐标）。 */
  const [lineMenu, setLineMenu] = useState<KeyLineMenuState | null>(null);
  const lineMenuTriggerRef = useRef<HTMLElement | null>(null);
  const commentFormat = format ?? "TEXT";
  const commentActive = ignoreComments !== "off" && isCommentFormatSupported(commentFormat);
  const commentView = useMemo(() => {
    if (!commentActive) return null;
    const left = prepareCommentSide(leftText, commentFormat, ignoreComments);
    const right = prepareCommentSide(rightText, commentFormat, ignoreComments);
    const normalized = diffLines(left.normalizedText, right.normalizedText);
    const rows = normalized.rows.map((row) => ({
      ...row,
      left: row.leftNo != null ? left.originalLines[row.leftNo - 1] ?? row.left : null,
      right: row.rightNo != null ? right.originalLines[row.rightNo - 1] ?? row.right : null,
    }));
    return { left, right, rows };
  }, [commentActive, ignoreComments, format, leftText, rightText]);
  const rawResult = useMemo(
    () => (commentView ? { added: 0, removed: 0, modified: 0, rows: commentView.rows } : diffLines(leftText, rightText)),
    [commentView, leftText, rightText]
  );

  const closeLineMenu = (restoreFocus = false) => {
    setLineMenu(null);
    const trigger = lineMenuTriggerRef.current;
    lineMenuTriggerRef.current = null;
    if (restoreFocus && trigger && trigger.isConnected) trigger.focus();
  };

  const openLineMenuAtPoint = (
    triggerHost: HTMLElement,
    clientX: number,
    clientY: number,
    target: Pick<KeyLineMenuState, "key" | "side" | "lineNo" | "alreadyIgnored">
  ) => {
    // 右键 menu 关闭后把焦点还给该行号槽里的 ＋ 按钮（若有）。
    lineMenuTriggerRef.current = triggerHost.querySelector<HTMLButtonElement>(".diff-gutter-add");
    const position = clampLineMenuPosition(clientX, clientY);
    setLineMenu({ ...target, dataId: ignoreDataId, x: position.x, y: position.y });
  };

  const openLineMenuFromButton = (
    event: ReactMouseEvent<HTMLButtonElement>,
    target: Pick<KeyLineMenuState, "key" | "side" | "lineNo" | "alreadyIgnored">
  ) => {
    const currentlyOpen =
      lineMenu !== null && lineMenu.key === target.key && lineMenu.side === target.side && lineMenu.lineNo === target.lineNo;
    if (currentlyOpen) {
      closeLineMenu(false);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    lineMenuTriggerRef.current = event.currentTarget;
    const position = clampLineMenuPosition(rect.right + 4, rect.bottom + 4);
    setLineMenu({ ...target, dataId: ignoreDataId, x: position.x, y: position.y });
  };

  // 换文件/换对比内容/换 dataId 时收起旧菜单，避免把上一份配置的键名写进新上下文。
  useEffect(() => {
    setLineMenu(null);
    lineMenuTriggerRef.current = null;
  }, [leftText, rightText, ignoreDataId]);

  /**
   * 忽略键规则只在宿主以「仅 Key」模式提供 ignoreRules 时生效（逐行文本/排序行没有键的概念）：
   * 统计走剔除命中键后的 keysDoc 文本，展示行保留原始行序，只把被忽略的格灰显成无差异。
   */
  const ignoreView = useMemo(() => {
    const hasPrepared = leftIgnoredRules !== undefined || rightIgnoredRules !== undefined;
    if (!hasPrepared && (!ignoreRules || ignoreRules.length === 0) && !commentActive) return null;
    const leftAll = splitCompareLines(leftText);
    const rightAll = splitCompareLines(rightText);
    const leftKeyAnnotated: LineIgnoreRule[] =
      leftIgnoredRules ??
      leftAll.map((line) => (line ? matchIgnoreKeyRule(ignoreRules, line.trim(), ignoreDataId) : undefined));
    const rightKeyAnnotated: LineIgnoreRule[] =
      rightIgnoredRules ??
      rightAll.map((line) => (line ? matchIgnoreKeyRule(ignoreRules, line.trim(), ignoreDataId) : undefined));
    const leftAnnotated: LineIgnoreRule[] = leftAll.map((_, index) => leftKeyAnnotated[index] ?? commentView?.left.pureRules[index]);
    const rightAnnotated: LineIgnoreRule[] = rightAll.map((_, index) => rightKeyAnnotated[index] ?? commentView?.right.pureRules[index]);
    const leftCompareText = commentView ? commentView.left.normalizedText : leftText;
    const rightCompareText = commentView ? commentView.right.normalizedText : rightText;
    // 统计：从两侧剔除被忽略行后再做一次 diff，只保留非忽略内容的真实增删改数量。
    const filteredStats = diffLines(filterIgnoredLines(leftCompareText, leftAnnotated), filterIgnoredLines(rightCompareText, rightAnnotated));
    const entries: DisplayEntry[] = rawResult.rows.map((row, rowIndex) => {
      const lrule = row.left != null && row.leftNo != null ? leftAnnotated[row.leftNo - 1] : undefined;
      const rrule = row.right != null && row.rightNo != null ? rightAnnotated[row.rightNo - 1] : undefined;
      if (!lrule && !rrule) {
        // all 模式：代码部分相等但原文仅因行尾注释不同 ⇒ 整行按无差异并标记为行尾注释。
        if (commentView && row.type === "equal" && row.left != null && row.right != null && row.left !== row.right) {
          const inlineLeft = row.leftNo != null && commentView.left.inlineFlags[row.leftNo - 1];
          const inlineRight = row.rightNo != null && commentView.right.inlineFlags[row.rightNo - 1];
          if (inlineLeft || inlineRight) {
            return {
              row: { ...row, type: "equal" as const },
              rowIndex,
              ignored: true,
              ignoredLeft: inlineLeft ? { rule: makeCommentIgnoreRule("inline"), side: "left" as const } : undefined,
              ignoredRight: inlineRight ? { rule: makeCommentIgnoreRule("inline"), side: "right" as const } : undefined,
            };
          }
        }
        return { row, rowIndex };
      }
      const ignoredLeft = lrule ? { rule: lrule, side: "left" as const } : undefined;
      const ignoredRight = rrule ? { rule: rrule, side: "right" as const } : undefined;
      const bothIgnored = (!row.left || !!lrule) && (!row.right || !!rrule);
      // 行内两侧都被忽略、或单侧增删的行被忽略 ⇒ 整行按无差异；modify 只有一侧被忽略时保留另一侧的真实变化。
      if (bothIgnored || row.type !== "modify") {
        return { row: { ...row, type: "equal" }, rowIndex, ignored: true, ignoredLeft, ignoredRight };
      }
      return { row, rowIndex, ignoredLeft, ignoredRight };
    });
    const ignoredCount = entries.filter((entry) => entry.ignored || entry.ignoredLeft || entry.ignoredRight).length;
    return {
      entries,
      added: filteredStats.added,
      removed: filteredStats.removed,
      modified: filteredStats.modified,
      ignoredCount,
    };
  }, [ignoreRules, ignoreDataId, leftText, rightText, rawResult, leftIgnoredRules, rightIgnoredRules, commentActive, commentView]);

  const stats = ignoreView ?? rawResult;
  /** 忽略规则生效后的完整行集（与 rawResult 同下标）：被忽略的行按 equal 处理，不能跨它们成块。 */
  const effectiveRows = useMemo(
    () => (ignoreView ? ignoreView.entries.map((entry) => entry.row) : rawResult.rows),
    [ignoreView, rawResult]
  );
  const rows = useMemo(
    () =>
      (ignoreView ? ignoreView.entries : rawResult.rows.map((row, rowIndex) => ({ row, rowIndex }) as DisplayEntry)).filter(
        (entry) => (!entry.ignored || showIgnoredRows) && (!onlyChanges || entry.row.type !== "equal")
      ),
    [ignoreView, rawResult, onlyChanges, showIgnoredRows]
  );

  const identical = stats.added === 0 && stats.removed === 0 && stats.modified === 0;
  const ignoredCount = ignoreView?.ignoredCount ?? 0;

  /* ── 视图内查找（轮48 接入，轮49 交给共享层）─────────────────────────────────
   * 条子是 src/components/FindBar.tsx 那唯一一份，状态与副作用编排是
   * src/lib/useFindLayer.ts 那唯一一份。本面板只剩宿主自己才有的三样东西：
   * 1. `findRows` —— 编号的事实源必须是**渲染出来的**行集；
   * 2. 几何出口 —— `.diff-body` 同时是滚动容器、定位坐标系、关栏后归还焦点的那一层。
   *    为什么这一派不能套代码视图的行号公式：`.diff-cell` 是 pre-wrap + break-all，
   *    一行长 JSON 能在视口里占十几屏，「行 i 的 top = padTop + i * ROW_H」在这里根本不成立
   *    ⇒ 定位必须量 DOM（lib/codeScroll 的 revealRowVertically），净空仍是一个数。
   * 3. 两条标记出口与 sticky 锚点的 JSX。
   */
  const findBarRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  /** ⌕ 浮标的 ref 只服务于本文件的 JSX，共享层不读它（见 useFindLayer 入参处的说明）。 */
  const findOpenBtnRef = useRef<HTMLButtonElement>(null);

  /**
   * 行集必须是渲染出来的 `rows` 而不是 `result.rows`：勾上「仅显示变更」后，
   * 被隐藏的行仍留在编号里，Enter 就会落到 DOM 里根本不存在的 <mark> 上（当场失联）。
   */
  const findRows = useMemo<DiffFindRow[]>(
    () => rows.map(({ row, rowIndex }) => ({ rowIndex, left: row.left, right: row.right })),
    [rows]
  );

  // 批量对比的左右正文现在也参与左侧的跨项内容搜索（轮55 C线）：有词就把整篇标红，
  // 没词（单文件对比、或词被清空）传空串就等于「栏一关没词」，标红与命中表一起清空。
  const find = useFindLayer({
    rows: findRows,
    externalTerm: searchTerm ?? "",
    active,
    enableFind,
    rootRef,
    bodyRef,
    findBarRef,
    findInputRef,
  });
  const {
    findOpen,
    findTerm,
    changeTerm,
    effectiveTerm,
    caseSensitive,
    wholeWord,
    toggleCaseSensitive,
    toggleWholeWord,
    result: findResult,
    hitCount,
    activeIdx,
    currentGroup,
    currentMarkIndexes,
    padTop,
    openFind,
    closeFind,
    navigate,
    onFindKeyDown,
    resetFindForNewContent,
  } = find;

  // 换文件把滚动位置拉回起点（R9）。这条是轮48 顺手修的真 bug：本面板此前根本没接这个 hook，
  // 批量态点下一个 dataId 之后正文仍停在上一份文件的偏移处，看起来像「内容没换」。
  //
  // onReset 是轮56 加的第二件事，顺序由 hook 保证（先归零再回调）：外部搜索词下传时，
  // 归零之后紧接着把首个命中行拉进视口——否则左栏写着「第 25 行」，点进来却永远停在文件开头。
  // 定位口径整个待在 useFindLayer 里（与改词那条出口同一出处），本文件不许自己写 scrollTop。
  //
  // key 传的是**两侧标签**（连接 / 命名空间 / dataId 就是这一屏的身份），不是正文（轮134 缺陷 A）：
  // 本面板的正文会被就地改掉——点「拿左侧到右侧预览」的箭头、在「微调右侧」抽屉里手改——
  // 这些都不是换文件。用正文当 key 时，用户正看着的那一段会被整屏拽回顶端，左右两列同处
  // .diff-body 这一个滚动容器，所以看到的是「两侧一起跳顶」。
  // 换成标签之后，两条出口各归各：切 dataId ⇒ 标签变 ⇒ 归零 + 定位；就地改内容 ⇒ 位置不动。
  // 不许再把 leftText / rightText 加回这里——那等于把轮134 的缺陷重新装回去。
  useScrollResetOnContentChange(bodyRef, [leftLabel, rightLabel], find.locateFirstExternalHit);

  /**
   * 串侧守卫（轮66）：只沿左栏往下拖 3 行也会把右侧卷进选区（实测左起左止命中右 2 格、173 字符），
   * 因为每行的左右两格是兄弟节点而选区按文档序取区间。这里把「鼠标起手的那一侧」写进
   * `.diff-body` 的类，另一侧临时 user-select:none —— 引擎对不可选子树是高亮和复制文本
   * 一起剔除的，行号槽一直靠这条。装卸都跟着这块正文走，单配置与批量两块面板各装各的。
   */
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    return installSideSelectionGuard(body);
  }, []);

  // 换内容同时收起查找栏，防止旧关键词污染新内容。
  // 这里**不许**改成调用 closeFind：换文件是用户在列表里点出来的，焦点该留在他点的位置；
  // closeFind 的语义是「我刚结束查找，把焦点还给正文」，两条出口别混（R62 口径）。
  useEffect(() => {
    resetFindForNewContent();
  }, [leftText, rightText, resetFindForNewContent]);

  return (
    <div className="diff-panel" ref={rootRef}>
      {warnings && warnings.length > 0 && (
        <div className="diff-warnings" role="status">
          {warnings.map((warning, index) => (
            <div className="diff-warning" key={index}>
              {"\u26A0"} {warning}
            </div>
          ))}
        </div>
      )}
      <div className="diff-stats">
        {identical ? (
          <span className="diff-same">{t("diff.sideBySideIdentical")}</span>
        ) : (
          <>
            <span className="stat stat-add">{t("diff.statAdded", { count: stats.added })}</span>
            <span className="stat stat-del">{t("diff.statDeleted", { count: stats.removed })}</span>
            <span className="stat stat-mod">{t("diff.statModified", { count: stats.modified })}</span>
          </>
        )}
        {ignoredCount > 0 && (
          <span className="stat stat-ignored" title={t("ignoreKeys.subtitle")}>
            {t("ignoreKeys.statsIgnored", { count: ignoredCount })}
          </span>
        )}
        {!hideOnlyChangesToggle && (
          <label className="diff-toggle">
            <input type="checkbox" checked={onlyChanges} onChange={(e) => setOnlyChanges(e.target.checked)} />
            {t("diff.onlyChanges")}
          </label>
        )}
      </div>

      <div className={`diff-head${onMergeAction ? " with-merge" : ""}`}>
        <div className="diff-head-cell" title={leftLabel}>
          {leftLabel}
        </div>
        {onMergeAction && <div className="diff-head-merge" aria-hidden="true" />}
        <div className="diff-head-cell" title={rightLabel}>
          {rightLabel}
        </div>
      </div>

      <div className="diff-body mono" ref={bodyRef} tabIndex={0} role="region" aria-label={t("config.content")}>
        {/*
          查找条的锚点（轮48）：`.diff-body` 是本面板唯一的滚动容器，只有它自己的**在流子元素**
          能被 sticky 钉在可见顶缘——条子于是跟着正文滚到哪儿都悬在最上。
          锚点的高度就是净空（padTopForFindBar 那一个数）：开栏时第一行让到条子下面、关栏时归零，
          不需要给 `.diff-panel` 加 position:relative，也不需要动 `.diff-body` 的 padding / overflow
          （那条 overflow 上还钉着 overscroll 守卫）。锚点自己不吃鼠标，免得这条带子挡住行上的
          选区与滚轮；条子与按钮各自吃回去（见 styles.css 的 `.diff-find-anchor > *`）。
        */}
        {enableFind && (
          <div className="diff-find-anchor" style={{ height: `${padTop}px` }}>
            {findOpen ? (
              <FindBar
                term={findTerm}
                hasTerm={Boolean(effectiveTerm)}
                hitCount={hitCount}
                currentHit={activeIdx}
                capped={findResult.capped}
                cappedMax={hitCount}
                caseSensitive={caseSensitive}
                wholeWord={wholeWord}
                onTermChange={changeTerm}
                onInputKeyDown={onFindKeyDown}
                onToggleCaseSensitive={toggleCaseSensitive}
                onToggleWholeWord={toggleWholeWord}
                onNavigate={navigate}
                onClose={closeFind}
                barRef={findBarRef}
                inputRef={findInputRef}
              />
            ) : (
              <FindOpenButton onOpen={openFind} btnRef={findOpenBtnRef} />
            )}
          </div>
        )}
        {rows.length === 0 ? (
          <div className="diff-empty">{t("diff.noDiffRows")}</div>
        ) : (
          rows.map((entry) => {
            const { row: r, rowIndex, ignoredLeft, ignoredRight } = entry;
            const mergeState = getMergeActionState?.(rowIndex);
            const canMerge = Boolean(onMergeAction && mergeActionLabels && rowHasMergeActions(r.type));
            const canMergeLeftToRight = mergeActionAvailability?.["left-to-right"] ?? true;
            const canMergeRightToLeft = mergeActionAvailability?.["right-to-left"] ?? true;
            const blockMode = mergeActionScope === "block";
            const mergeTargetRows =
              canMerge && blockMode
                ? changeBlockIndexes(effectiveRows, rowIndex, { splitYamlDedent: splitYamlDedentBlocks })
                : [rowIndex];
            const blockPosition = canMerge && blockMode ? changeBlockPosition(mergeTargetRows, rowIndex) : null;
            const showMergeActions = canMerge && (!blockMode || mergeTargetRows[0] === rowIndex);
            const showBlockBrace = canMerge && blockMode && blockPosition !== null && blockPosition !== "single";
            // 点不动时 title 换成理由：这颗箭头是 icon-only，理由看不见就等于没修（轮27 F-9）。
            // 宿主没给理由则退回动作名，不留空提示。
            const leftToRightTitle = (!canMergeLeftToRight && mergeActionUnavailableReason) || mergeActionLabels?.leftToRight || "";
            // 左右两格各自分到哪些命中（无命中的格子拿到同一个空数组常量 ⇒ memo 不重算）
            const leftMarks = marksForRowSide(findResult, rowIndex, "left");
            const rightMarks = marksForRowSide(findResult, rowIndex, "right");
            const isCurrentRow = currentGroup?.rowIndex === rowIndex;
            // 行号从 1 起：lineKeys 下标 = 行号 - 1；空串/缺失均视为不可归属（注释、空行等）。
            const rawLeftKey = r.leftNo != null && r.left != null ? leftLineKeys?.[r.leftNo - 1] : undefined;
            const rawRightKey = r.rightNo != null && r.right != null ? rightLineKeys?.[r.rightNo - 1] : undefined;
            const leftKey = rawLeftKey ? rawLeftKey : undefined;
            const rightKey = rawRightKey ? rawRightKey : undefined;
            const leftSideBlocked = Boolean(entry.ignored || ignoredLeft);
            const rightSideBlocked = Boolean(entry.ignored || ignoredRight);

            const renderGutter = (
              side: "left" | "right",
              lineNo: number | null | undefined,
              key: string | undefined,
              blocked: boolean,
              marks: DiffMark[]
            ) => {
              const target =
                key && lineNo != null
                  ? ({ key, side, lineNo, alreadyIgnored: blocked } as const)
                  : null;
              const showAdd = Boolean(target && !blocked);
              const addTitle = target ? t("ignoreLines.addButtonAria", { key: target.key }) : "";
              return (
                <span
                  className={`${gutterClass(marks, isCurrentRow, currentMarkIndexes)} diff-gutter-with-action`}
                  data-gutter-side={side}
                  data-line-no={lineNo ?? undefined}
                  onContextMenu={(event) => {
                    if (!target) return;
                    event.preventDefault();
                    openLineMenuAtPoint(event.currentTarget, event.clientX, event.clientY, target);
                  }}
                >
                  <span className="diff-gutter-no">{lineNo ?? ""}</span>
                  {showAdd && target && (
                    <button
                      type="button"
                      className="diff-gutter-add"
                      data-diff-key-trigger="true"
                      aria-label={addTitle}
                      title={addTitle}
                      onClick={(event) => openLineMenuFromButton(event, target)}
                    >
                      ＋
                    </button>
                  )}
                </span>
              );
            };
            return (
              <div
                className={`diff-row ${r.type}${entry.ignored ? " ignored" : ""}${ignoredLeft ? " ignored-left" : ""}${ignoredRight ? " ignored-right" : ""}${onMergeAction ? " with-merge" : ""}${mergeState ? ` merge-${mergeState.direction}` : ""}`}
                key={rowIndex}
                // 步进与定位都按行算，这一颗属性就是「序号 → DOM 那一行」的唯一出口，
                // 由 lib/codeScroll 的 revealRowVertically 拿去量矩形（不许在组件里换成公式近似）。
                data-row-index={rowIndex}
              >
                {renderGutter("left", r.leftNo, leftKey, leftSideBlocked, leftMarks)}
                <Cell text={r.left} side="left" format={format} marks={leftMarks} ignoredRule={showIgnoredRows ? ignoredLeft?.rule : undefined} />
                {onMergeAction && (
                  <span className={mergeCenterClass(blockMode, blockPosition, showMergeActions)}>
                    {showBlockBrace && <span className="diff-merge-block-brace" aria-hidden="true" />}
                    {showMergeActions && mergeActionLabels?.rightToLeft && canMergeRightToLeft && (
                      <button
                        type="button"
                        className={mergeActionClass("right-to-left", mergeState)}
                        onClick={() => onMergeAction(rowIndex, "right-to-left", mergeTargetRows)}
                        aria-label={mergeActionLabels.rightToLeft}
                        title={mergeActionLabels.rightToLeft}
                        // 旧版这里写着 disabled={!canMergeRightToLeft}，但本行的渲染条件已经要求
                        // canMergeRightToLeft 为真才画这颗箭头 ⇒ 那个表达式永远取 false，是死代码。
                      >
                        {"\u2190"}
                      </button>
                    )}
                    {showMergeActions && mergeActionLabels && (
                      <button
                        type="button"
                        className={mergeActionClass("left-to-right", mergeState)}
                        onClick={() => {
                          // 不可用时照样响应点击（原生 disabled 会把事件整颗吞掉，提示也就没处显示），
                          // 所以这道早退闸就是「点不动」的实现本身。
                          if (!canMergeLeftToRight) return;
                          onMergeAction(rowIndex, "left-to-right", mergeTargetRows);
                        }}
                        aria-label={mergeActionLabels.leftToRight}
                        // 键盘 Enter / Space 在原生 button 上会合成一次 click ⇒ 这道闸同时护住键盘路径。
                        aria-disabled={!canMergeLeftToRight || undefined}
                        title={leftToRightTitle}
                      >
                        {"\u2192"}
                      </button>
                    )}
                  </span>
                )}
                {renderGutter("right", r.rightNo, rightKey, rightSideBlocked, rightMarks)}
                <Cell text={r.right} side="right" format={format} marks={rightMarks} ignoredRule={showIgnoredRows ? ignoredRight?.rule : undefined} />
              </div>
            );
          })
        )}
      </div>
      {lineMenu && (
        <KeyLineActions
          menu={lineMenu}
          currentIgnorePresetName={currentIgnorePresetName}
          onAddKeyToPreset={onAddKeyToPreset}
          onClose={closeLineMenu}
        />
      )}
    </div>
  );
}
