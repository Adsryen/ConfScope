import { ReactNode, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Connection, connectionEnvironmentName, connectionProjectName } from "../store/connections";
import { getConfig, listAllConfigs } from "../api/nacos";
import { detectFormat } from "../lib/format";
import { environmentTone } from "../lib/envTone";
import { normalizeConfig, type ConfigEntry, type ParseStatus } from "../lib/normalize";
import { buildAuditMatrix, type AuditRow, type AuditSource } from "../lib/audit";
import { checkDuplicateConfigs, type DuplicateGroup, type DuplicateLocation } from "../lib/duplicateConfigCheck";
import {
  addRuleToIgnorePreset,
  setActiveIgnorePreset,
  setIgnoreKeyPresetRules,
  updateDuplicateCheckSettings,
  updateIgnoreKeySettings,
  type IgnoreKeyRule,
} from "../store/settings";
import { ruleMatchesKey } from "../lib/ignoreKeyRules";
import { resolveIgnorePreset } from "../lib/ignoreKeyPresets";
import { openIgnorePresetSettings } from "../lib/ignorePresetNavigation";
import IgnoreKeyRulesPanel from "./IgnoreKeyRules";
import IgnorePresetSwitcher from "./IgnorePresetSwitcher";
import ConfirmModal from "./ConfirmModal";
import { useSettings } from "../lib/useSettings";
import { useTranslation } from "../i18n";
import { environmentLabel, localizeDefaultName } from "../lib/defaultNameCopy";
import { describeConfigListGaps, isStaleRequestError } from "../lib/configListStatus";
import { reportError } from "../lib/errorCenter";
import { exportAuditCSV, exportAuditJSON, downloadFile } from "../lib/export";
import {
  applyEntryRiskSummary,
  type ApplyEntryEndpoint,
  type ApplyEntryItem,
  type ApplyEntryPayload,
  type ApplyEntryRef,
} from "../lib/applyEntry";
import CopyButton from "./CopyButton";
import { clickableRowProps } from "../lib/clickableRow";
import { createAuditSession, auditSessionEvent, endAuditSession } from "../lib/auditSessionLog";
import { readViewState, useRememberedState, useScrollMemory, writeViewState } from "../lib/viewState";
import Select from "./Select";
import { errorText } from "../lib/errorText";
import { useScrollResetRef } from "../lib/useScrollResetOnContentChange";
import { statusMessageProps } from "../lib/statusSemantics";
import type { DiffJumpParams } from "../lib/diffJump";
import {
  MAX_AUDIT_SEARCH_ROWS,
  MAX_RANGES_PER_CELL,
  buildAuditSearchTargets,
  clampAuditHitIndex,
  searchAuditRows,
  type AuditRowHit,
  type AuditSearchScope,
  type AuditSearchTarget,
} from "../lib/auditSearch";
import { useDeferredSearchInput } from "../lib/deferredSearchInput";
import { holdsTextCaret, isFindShortcutKey } from "../lib/findKeyOwnership";
import type { MatchRange } from "../lib/textMatch";
import { EscapePriority, isImeComposing, useEscape } from "../lib/useEscape";

// 轮46 R04：跳转参数的契约收在 src/lib/diffJump.ts 一份，这里只转出给既有引用方（App 从这里导入）。
export type { DiffJumpParams, DiffJumpSideParams } from "../lib/diffJump";

/** r111 窗口化渲染：行高 48px（border-box 含 1px 底边框，与 styles.css `.audit-matrix-body .audit-matrix-row` 的 height 同一实测口径）；
 *  窗口两侧各留 10 行 overscan，快速滚动不露白。 */
const MATRIX_ROW_HEIGHT = 48;
/** 「单元格自动换行」档的行高：值格最多 4 行、key 格最多 2 行，超出仍然截断（见 styles.css
 *  `.audit-matrix[data-wrap="1"]`）。窗口化渲染必须有确定行高才能算 offset，所以换行档也只能是
 *  固定值——这两个常量与 CSS 的配对由 tests/ux/auditMatrixRowHeightStaysPaired.test.ts 钉住。 */
const MATRIX_ROW_WRAP_HEIGHT = 108;
const MATRIX_OVERSCAN = 10;

/**
 * 重复检查组展开后每页渲染多少组。
 * 取 10 是实测值：单组（徽标 + key + 若干位置行 + 动作行）约 150–250px，10 组一屏半读完，
 * 再长就要用户自己决定继续展开——页面钉死的详情条不能被这份清单顶出视口。
 */
const DUP_GROUP_PAGE = 10;

interface Props {
  connections: Connection[];
  onNavigateToDiff?: (params: DiffJumpParams) => void;
  onStartApply?: (payload: ApplyEntryPayload) => void;
}

type AuditStatus = "consistent" | "partial" | "inconsistent" | "missing" | "parse_error" | "ignored";

export interface EnvSource {
  conn: Connection;
  namespace: string;
  group: string;
  dataIdFilter: string;
}

type AuditSortKey = "dataId" | "key" | "status";
type AuditSortDir = "asc" | "desc";

/** lib/viewState 里记的环境来源形状（连接对象不进记忆层，按 id 重新取最新配置）。 */
interface RememberedEnvSource {
  connId: string;
  namespace: string;
  group: string;
  dataIdFilter: string;
}

interface NormalizeRule {
  id: string;
  type: "prefix" | "suffix" | "replace";
  pattern: string;
  replacement: string;
  caseSensitive: boolean;
}

/*
 * 轮142 A4：归一化规则的唯一文案口径。
 * 折叠态那颗 chip 只剩「开/关」两个字，悬停要回答的是「现在到底按哪几条在归一」，
 * 而展开面板的规则列表本来就在拼这句话——判据写两份必然漂，所以提到这里共用。
 */
function describeNormalizeRule(rule: NormalizeRule, t: (key: string) => string): string {
  const typeLabel =
    rule.type === "prefix" ? t("audit.normalizePrefix") : rule.type === "suffix" ? t("audit.normalizeSuffix") : t("audit.normalizeReplace");
  const sensitive = rule.caseSensitive ? ` [${t("audit.caseSensitive")}]` : "";
  return `${typeLabel}: ${rule.pattern} → ${rule.replacement || t("audit.normalizeDeleteHint")}${sensitive}`;
}

// r139 搜索口径三档的文案键：与 lib/auditSearch 的 AuditSearchScope 一一对应，
// 分段控件按这个顺序渲染（全部 → 仅名称 → 仅值），互斥而非「值优先」，用户切档时看到的集合必须能解释。
const AUDIT_SEARCH_SCOPE_LABELS: Record<AuditSearchScope, string> = {
  all: "audit.searchScopeAll",
  name: "audit.searchScopeName",
  value: "audit.searchScopeValue",
};

const STATUS_LABELS: Record<AuditStatus, string> = {
  consistent: "audit.statusConsistent",
  partial: "audit.statusPartial",
  inconsistent: "audit.statusInconsistent",
  missing: "audit.statusMissing",
  parse_error: "audit.statusParseError",
  ignored: "audit.statusIgnored",
};

const STATUS_CLASS: Record<AuditStatus, string> = {
  consistent: "ok",
  partial: "warn",
  inconsistent: "err",
  missing: "missing",
  parse_error: "err",
  ignored: "dim",
};

function envKey(s: EnvSource): string {
  return `${s.conn.id}:${s.namespace}`;
}

function envLabel(s: EnvSource, t: (key: string) => string): string {
  return `${environmentLabel(s.conn, t)} / ${s.conn.name || s.conn.sourceName} / ${s.namespace || "public"}`;
}

function envShortLabel(s: EnvSource, t: (key: string) => string): string {
  return `${environmentLabel(s.conn, t)} / ${s.namespace || "public"}`;
}

function applyEntryEndpoint(env: EnvSource, t: (key: string) => string): ApplyEntryEndpoint {
  return {
    provider: env.conn.provider ?? "nacos",
    connectionId: env.conn.id,
    connectionName: env.conn.name || env.conn.sourceName || env.conn.id,
    namespace: env.namespace,
    label: envLabel(env, t),
  };
}

function summaryBar(rows: AuditRow[], t: (key: string, params?: Record<string, string | number>) => string) {
  const total = rows.length;
  const counts = new Map<AuditStatus, number>();
  for (const row of rows) counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
  const items: { status: AuditStatus; count: number }[] = [];
  for (const status of ["consistent", "partial", "inconsistent", "missing", "parse_error", "ignored"] as AuditStatus[]) {
    const count = counts.get(status) ?? 0;
    if (count > 0) items.push({ status, count });
  }
  return (
    <div className="audit-summary">
      <span className="audit-summary-total">{t("audit.totalConfigs", { count: total })}</span>
      {items.map((item) => (
        <span key={item.status} className={`audit-summary-item ${STATUS_CLASS[item.status]}`}>
          {item.status === "ignored" ? t("ignoreKeys.statsIgnored", { count: item.count }) : `${t(STATUS_LABELS[item.status])}: ${item.count}`}
        </span>
      ))}
    </div>
  );
}

/**
 * 矩阵 body 的窗口化渲染（r111：2000×6 下全量行 DOM 节点 36021，超 C3 硬上限 16000，只挂可见窗口）：
 * 全高 spacer 撑出滚动条，窗口按 translateY 平移。
 * 滚动状态收在这个组件里——滚动事件只重渲染列表（可见窗口约几十行），
 * 不带动工具栏 / 环境卡片 / 详情面板；程序化滚动（恢复记忆位置）也经浏览器 scroll 事件从这里同步。
 * 行定位与斑马纹都按逻辑行序（matrixWindow.start + index）算，窗口滚动时条纹与选中态不漂移。
 */
/**
 * 命中片段渲染：矩阵格子里是任意正文，一律用 React 节点切分，**不走 innerHTML**——
 * 浏览页摘要那边有 `escapeHtml` 兜着，这里少调一次就是注入面。
 * `currentRangeIndex` 是导航停在的那一段在 ranges 里的下标（-1 = 没停在这里）：
 * 只有那一段吃实心高亮，其余命中仍是普通红底。按「一处红底 = 一个可停靠位置」编号，
 * 界面上的 1/N 才是可数的，不再出现同一页两套「处」。
 */
function renderHighlighted(text: string, ranges: MatchRange[], currentRangeIndex: number, keyPrefix: string): ReactNode {
  if (!text || ranges.length === 0) return text;
  const nodes: ReactNode[] = [];
  let last = 0;
  ranges.forEach((range, index) => {
    if (range.index > last) nodes.push(text.slice(last, range.index));
    nodes.push(
      <mark key={`${keyPrefix}-${index}`} className={index === currentRangeIndex ? "search-hit search-hit-current" : "search-hit"}>
        {text.slice(range.index, range.index + range.length)}
      </mark>
    );
    last = range.index + range.length;
  });
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

/**
 * 矩阵 body 的窗口化渲染（r111：2000×6 下全量行 DOM 节点 36021，超 C3 硬上限 16000，只挂可见窗口）：
 * 全高 spacer 撑出滚动条，窗口按 translateY 平移。
 * 滚动状态收在这个组件里——滚动事件只重渲染列表（可见窗口约几十行），
 * 不带动工具栏 / 环境卡片 / 详情面板；程序化滚动（恢复记忆位置）也经浏览器 scroll 事件从这里同步。
 * 行定位与斑马纹都按逻辑行序（matrixWindow.start + index）算，窗口滚动时条纹与选中态不漂移。
 *
 * r139 搜索态的三条约束：
 * 1. **定位不能查 DOM**：未渲染的行根本不在 DOM 里，只能按行索引 × 行高定位，
 *    所以动滚动条走视图状态实现提供的 revealIndex——位置由唯一实现写，
 *    页面不自己碰 scrollTop（守卫 tests/ux/viewStateSingleStore 钉这条），原生 scroll 事件再回流一次同步视图。
 * 2. **同一次命中只滚一趟**：nonce 不变就不许再动滚动条，否则用户自己拖走后会被反复拽回来。
 * 3. **命中行不做整行背景**：行背景/徽标承载 一致·不一致·缺失·解析失败 四种语义，
 *    盖掉就废了矩阵，所以只有左侧标记线（`.has-hit`）+ 格子里的红底。
 */
interface AuditMatrixListProps {
  rows: AuditRow[];
  envIds: string[];
  baseline: string;
  selectedRowId: string | null;
  onSelectRow: (row: AuditRow) => void;
  /** 搜索态的命中索引；null = 没在搜（渲染与既有行为逐字节一致）。 */
  hits: Map<string, AuditRowHit> | null;
  /** 导航当前停在哪一处（行 + 列），只有它上面的红底吃 search-hit-current。 */
  currentTarget: AuditSearchTarget | null;
  /** 要求列表把这一行带进视口；nonce 不变 = 不再动滚动条。 */
  focusRowId: string | null;
  focusNonce: number;
  /** 当前行的固定高度：48（单行档）或 108（换行档），必须与 CSS 一致，否则窗口化会算错 offset。 */
  rowHeight: number;
  /** 行内「忽略」快捷动作：只加规则 + 本地重算矩阵，绝不第二次取数。 */
  onQuickIgnore: (row: AuditRow) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

function AuditMatrixList({
  rows,
  envIds,
  baseline,
  selectedRowId,
  onSelectRow,
  hits,
  currentTarget,
  focusRowId,
  focusNonce,
  rowHeight,
  onQuickIgnore,
  t,
}: AuditMatrixListProps) {
  // 矩阵滚动位置：审计结果要手动跑一次才有，挂载时列表是空的（真实浏览器会把偏移夹回 0），
  // 所以按条数作为列表版本，数据到达后再恢复一次（见 lib/viewState）。
  const matrixScroll = useScrollMemory("audit.scroll.matrix", rows.length);
  const { revealIndex } = matrixScroll;
  const [matrixScrollTop, setMatrixScrollTop] = useState(0);
  const [matrixViewportH, setMatrixViewportH] = useState(0);

  const matrixWindow = useMemo(() => {
    const total = rows.length;
    if (total === 0) return { start: 0, rows: [] as AuditRow[] };
    const visible = Math.max(matrixViewportH, rowHeight);
    const start = Math.max(0, Math.min(Math.floor(matrixScrollTop / rowHeight) - MATRIX_OVERSCAN, total - 1));
    const end = Math.max(start + 1, Math.min(Math.ceil((matrixScrollTop + visible) / rowHeight) + MATRIX_OVERSCAN, total));
    return { start, rows: rows.slice(start, end) };
  }, [rows, matrixScrollTop, matrixViewportH, rowHeight]);

  // 容器挂载 / 尺寸变化（窗口 resize、详情面板挤占）时把 scrollTop 与可视高度读回状态。
  // 同步走原生 scroll 监听：onScroll 属性直连 matrixScroll.onScroll（写 viewState），
  // 这里不再包一层，视图状态守卫（ref/onScroll 直绑）和行为都保得住。
  useLayoutEffect(() => {
    const el = matrixScroll.ref.current;
    if (!el) return;
    const sync = () => {
      setMatrixScrollTop((prev) => (prev === el.scrollTop ? prev : el.scrollTop));
      setMatrixViewportH((prev) => (prev === el.clientHeight ? prev : el.clientHeight));
    };
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => {
      el.removeEventListener("scroll", sync);
      observer.disconnect();
    };
  }, [rows.length > 0, matrixScroll.ref]);

  // 命中导航的程序化定位（见头部约束 1/2）：只在 nonce 变化时动一次，且已经看得见就不动。
  const appliedNonceRef = useRef(-1);
  useLayoutEffect(() => {
    if (appliedNonceRef.current === focusNonce) return;
    appliedNonceRef.current = focusNonce;
    if (!focusRowId) return;
    const index = rows.findIndex((row) => row.id === focusRowId);
    if (index < 0) return;
    // 已经看得见就一动不动（PRD：命中导航不许把用户已读的那屏顶走）
    revealIndex(index, rowHeight);
  }, [focusRowId, focusNonce, rows, revealIndex, rowHeight]);

  return (
    <div className="audit-matrix-body" ref={matrixScroll.ref} onScroll={matrixScroll.onScroll}>
      <div className="audit-matrix-spacer" style={{ height: rows.length * rowHeight }}>
        <div className="audit-matrix-window" style={{ transform: `translateY(${matrixWindow.start * rowHeight}px)` }}>
          {matrixWindow.rows.map((row, index) => {
            const hit = hits ? (hits.get(row.id) ?? null) : null;
            const isCurrentRow = currentTarget?.rowId === row.id;
            // 停靠处 → 该列 ranges 里的下标；不是同一列就是 -1（不亮）
            const currentNameRange = (kind: "dataId" | "key") =>
              isCurrentRow && currentTarget?.kind === kind ? currentTarget.rangeIndex : -1;
            return (
              <div
                key={row.id}
                className={`audit-matrix-row ${selectedRowId === row.id ? "selected" : ""}${
                  (matrixWindow.start + index) % 2 === 1 ? " zebra" : ""
                }${hit ? " has-hit" : ""}${isCurrentRow ? " current-hit" : ""}`}
                onClick={() => onSelectRow(row)}
                {...clickableRowProps(() => onSelectRow(row), { role: "group", selected: selectedRowId === row.id })}
              >
                <div className="audit-cell key">
                  <span className={`audit-status-badge ${STATUS_CLASS[row.status]}`}>{t(STATUS_LABELS[row.status])}</span>
                  <div className="audit-key-path">
                    <span className="audit-dataid" title={row.dataId}>
                      {renderHighlighted(row.dataId, hit?.dataIdRanges ?? [], currentNameRange("dataId"), `${row.id}-d`)}
                    </span>
                    <span className="audit-key" title={row.key}>
                      {renderHighlighted(row.key, hit?.keyRanges ?? [], currentNameRange("key"), `${row.id}-k`)}
                    </span>
                  </div>
                  {row.status !== "ignored" && (
                    <button
                      className="btn btn-ghost btn-sm audit-ignore-inline"
                      title={t("audit.ignoreThisTitle")}
                      aria-label={t("audit.ignoreThis")}
                      onClick={(event) => {
                        event.stopPropagation();
                        onQuickIgnore(row);
                      }}
                    >
                      {t("audit.ignoreThisShort")}
                    </button>
                  )}
                </div>
                {envIds.map((envId) => {
                  const cell = row.values[envId];
                  const cellHit = hit?.cells.find((item) => item.envId === envId) ?? null;
                  if (row.status === "ignored") {
                    const pattern = row.ignorePattern || "*";
                    const ignoredNote = `${row.dataId} · ${t("ignoreKeys.cellIgnoredPattern", { pattern })}`;
                    return (
                      <div key={envId} className="audit-cell value is-ignored" title={row.ignoreReason ? `${ignoredNote} · ${row.ignoreReason}` : ignoredNote}>
                        <span className="audit-ignored-badge">{t("ignoreKeys.noDiffBadge")}</span>
                        <span className="audit-ignored-note">{ignoredNote}</span>
                      </div>
                    );
                  }
                  if (!cell || !cell.exists) {
                    return (
                      <div key={envId} className="audit-cell missing">
                        —
                      </div>
                    );
                  }
                  const isBaselineCell = envId === baseline;
                  const differ = !isBaselineCell && baseline && row.values[baseline]?.value !== cell.value;
                  // 只有 kind/envId 都对上的那一处才亮，所以直接把 rangeIndex 当「是不是当前处」用
                  const currentCellRange =
                    isCurrentRow && currentTarget?.kind === "cell" && currentTarget.envId === envId ? currentTarget.rangeIndex : -1;
                  const value = cell.value ?? "";
                  return (
                    <div
                      key={envId}
                      className={`audit-cell value ${differ ? "differ" : ""}${cellHit ? " hit" : ""}`}
                      title={cellHit && cellHit.count > 1 ? `${value}\n${t("audit.searchHitSuffix", { count: cellHit.count })}` : value}
                    >
                      <span className="audit-value">
                        {renderHighlighted(value, cellHit?.ranges ?? [], currentCellRange, `${row.id}-${envId}`)}
                      </span>
                      {cell.parseStatus === "error" && <span className="audit-parse-err">⚠</span>}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export default function AuditView({ connections, onNavigateToDiff, onStartApply }: Props) {
  const { t } = useTranslation();
  // 矩阵详情每格的环境标题 id 前缀：让只读的 pre 用 aria-labelledby 指向它（R39）
  const envLabelIdBase = useId();
  const ignoreRulesPanelId = useId();
  const firstProject = connections[0] ? connectionProjectName(connections[0]) : "";
  const projectNames = useMemo(() => {
    const names = new Set(connections.map((c) => connectionProjectName(c)));
    return Array.from(names).sort();
  }, [connections]);
  // 切 Tab 不再丢：项目、环境筛选、忽略/归一化规则、状态筛选与排序都记在 lib/viewState（R27）
  const [selectedProject, setSelectedProject] = useRememberedState<string>("audit.project", firstProject);
  const projectConns = useMemo(
    () => connections.filter((c) => connectionProjectName(c) === selectedProject),
    [connections, selectedProject]
  );

  // 记住的项目可能因为连接被删/改名而不复存在，回落到第一个可用项目，避免空白页
  useEffect(() => {
    if (projectNames.length === 0 || projectNames.includes(selectedProject)) return;
    setSelectedProject(projectNames[0]);
  }, [projectNames, selectedProject, setSelectedProject]);

  // 环境来源（最多 6 个）
  // group 默认跟随连接配置的默认 group（留空 = 该命名空间全部 group）
  const defaultGroupFor = (c: Connection) => {
    const g = (c.defaultGroup ?? "").trim();
    return g && g !== "DEFAULT_GROUP" ? g : "";
  };
  const [envSources, setEnvSources] = useState<EnvSource[]>(() => {
    const nonLocal = projectConns.filter((c) => c.sourceType !== "local-snapshot");
    // 只记连接 id 与三个筛选值，连接对象本身按最新配置重新取（改过地址/命名空间的连接不会被旧快照钉住）
    const remembered = readViewState<RememberedEnvSource[]>("audit.envs");
    const hydrated = (remembered ?? [])
      .map((item): EnvSource | null => {
        const conn = nonLocal.find((c) => c.id === item.connId);
        if (!conn) return null;
        return { conn, namespace: item.namespace, group: item.group, dataIdFilter: item.dataIdFilter };
      })
      .filter((env): env is EnvSource => env !== null);
    if (hydrated.length > 0) return hydrated.slice(0, 6);
    return nonLocal.slice(0, 4).map((c) => ({
      conn: c,
      namespace: c.defaultNamespace ?? "",
      group: defaultGroupFor(c),
      dataIdFilter: "",
    }));
  });

  useEffect(() => {
    writeViewState(
      "audit.envs",
      envSources.map((env) => ({ connId: env.conn.id, namespace: env.namespace, group: env.group, dataIdFilter: env.dataIdFilter }))
    );
  }, [envSources]);

  useEffect(() => {
    setEnvSources((prev) => {
      const nonLocal = projectConns.filter((c) => c.sourceType !== "local-snapshot");
      if (nonLocal.length === 0) return [];
      return nonLocal.slice(0, 4).map((c) => {
        const existing = prev.find((s) => s.conn.id === c.id);
        return existing ?? { conn: c, namespace: c.defaultNamespace ?? "", group: defaultGroupFor(c), dataIdFilter: "" };
      });
    });
  }, [projectConns]);

  const [rows, setRows] = useState<AuditRow[]>([]);
  // r110：审计已取回的全量来源（重复检查的输入）。只在内存里用，不写数据文件（R6 只读）。
  const [auditSources, setAuditSources] = useState<AuditSource[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 聚合列表的不完整信号（命中安全上限 / 有页失败）与已扫描条数，两者都必须让用户看见
  const [runGaps, setRunGaps] = useState<string[]>([]);
  const [scanCount, setScanCount] = useState(0);
  const auditReqId = useRef(0);
  const [selectedRow, setSelectedRow] = useState<AuditRow | null>(null);
  // 详情区每个环境一格，切换数据项时这些 <pre> 复用同一批节点，不归零就会让新内容
  // 停在上一份的偏移处，用户会以为差异就只有滚到的这几行（轮13 波29 / R49）。
  const resetRef = useScrollResetRef([selectedRow?.dataId ?? "", selectedRow?.key ?? ""]);
  const [baseline, setBaseline] = useState<string>("");
  const [showSettings, setShowSettings] = useRememberedState<boolean>("audit.showSettings", false);
  // 轮142 A4：审计条件区（项目/环境/设置）默认在跑完一轮审计后自动收起——那一排环境卡片
  // 竖着占掉大半个视口，用户真正要看的是矩阵。折叠态不销毁条件（只是不渲染），摘要栏
  // 把关键几项带出来，改条件点一下就能展开。
  const [condOpen, setCondOpen] = useRememberedState<boolean>("audit.conditionsOpen", true);
  // 用户自己点过折叠钮之后，就不再替他自动收/展（否则每次重跑审计都把窗口按回去）。
  const condTouchedByUser = useRef(false);
  // 轮142 A3：矩阵单元格自动换行档（长值不再靠 title 悬停看全文）。
  const [wrapCells, setWrapCells] = useRememberedState<boolean>("audit.wrapCells", false);
  // 快速忽略的回执（含规则下标，供「撤销」精确摘掉这一条）。
  const [quickIgnoreNotice, setQuickIgnoreNotice] = useState<{ ruleId: string; text: string } | null>(null);

  // r110 重复检查面板：默认收起（展开态把整块清单摊在页面里，见下文 dup-check 的位置注释）。
  const [dupPanelOpen, setDupPanelOpen] = useRememberedState<boolean>("audit.dupPanelOpen", false);
  // 展开后分页渲染，一次只多给 DUP_GROUP_PAGE 组；换一批检查结果（判据/忽略清单/审计数据变了）就回到第一页。
  const [dupVisibleGroups, setDupVisibleGroups] = useState(DUP_GROUP_PAGE);

  // r110：重复检查的判据开关与忽略清单走设置通道（cs.settings → appDataDoc 数据文件），
  // 重启后仍在；不新开 localStorage 键、不动 schemaVersion。
  const settings = useSettings();
  const dupSettings = settings.duplicateCheck;
  const ignoreKeySettings = settings.ignoreKeyRules;
  // 矩阵自动模式：取当前参与审计的环境连接（按最新 connections 重新匹配，避免 envSources 里旧连接快照
  // 钉住 defaultIgnorePresetId）。各环境默认一致才采用，否则回退全局默认；手动 active 优先。
  const auditPresetConnections = useMemo(
    () =>
      envSources
        .map((src) => connections.find((c) => c.id === src.conn.id))
        .filter((c): c is Connection => Boolean(c)),
    [envSources, connections]
  );
  const presetResolution = useMemo(
    () => resolveIgnorePreset(settings, { connections: auditPresetConnections }),
    [settings, auditPresetConnections]
  );
  const [ignoreRulesEnabled, setIgnoreRulesEnabled] = useState(true);
  const activePreset = presetResolution.preset;
  // 全部规则（含 disabled）供规则面板 / 命中计数；仅启用规则参与 buildMatrix。
  const sharedIgnoreRules = activePreset.rules;
  const effectiveIgnoreRules = useMemo(
    () => (ignoreRulesEnabled ? presetResolution.rules : []),
    [ignoreRulesEnabled, presetResolution.rules]
  );
  const showIgnoredRows = ignoreKeySettings.showIgnored;
  const [ignorePanelOpen, setIgnorePanelOpen] = useState(false);
  const [dupIgnoreInput, setDupIgnoreInput] = useState("");
  // 每组的勾选顺序 = 出口顺序：第 1 个勾选是来源（对比左/回退保留），第 2 个是目标（对比右/回退覆盖）。
  // 键用 locKey 而不是 envId：同环境两份来源（归一化后同一身份）envId 相同，envId 在组内不唯一。
  const [dupSelection, setDupSelection] = useState<Map<string, string[]>>(new Map());

  // 名称归一化
  const [normalizeEnabled, setNormalizeEnabled] = useRememberedState<boolean>("audit.normalizeEnabled", false);
  const [normalizeRules, setNormalizeRules] = useRememberedState<NormalizeRule[]>("audit.normalizeRules", []);
  const [normalizeForm, setNormalizeForm] = useState<NormalizeRule>({
    id: "",
    type: "prefix",
    pattern: "",
    replacement: "",
    caseSensitive: false,
  });
  const [pendingNormalizeRemove, setPendingNormalizeRemove] = useState<number | null>(null);

  // 导出
  const [exportFormat, setExportFormat] = useState<"csv" | "json">("csv");
  const [sanitizeExport, setSanitizeExport] = useState(true);

  // 过滤与排序
  const [statusFilter, setStatusFilter] = useRememberedState<Set<string>>("audit.statusFilter", new Set<string>());
  const [sortKey, setSortKey] = useRememberedState<AuditSortKey>("audit.sortKey", "dataId");
  const [sortDir, setSortDir] = useRememberedState<AuditSortDir>("audit.sortDir", "asc");

  const genId = () => `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

  const addNormalizeRule = () => {
    if (!normalizeForm.pattern.trim()) return;
    setNormalizeRules((prev) => [...prev, { ...normalizeForm, id: genId() }]);
    setNormalizeForm({ id: "", type: "prefix", pattern: "", replacement: "", caseSensitive: false });
  };

  const removeNormalizeRule = (index: number) => setNormalizeRules((prev) => prev.filter((_, i) => i !== index));

  // 环境 ID 列表
  const envIds = useMemo(() => envSources.map(envKey), [envSources]);

  // 导出处理
  const handleExport = useCallback(() => {
    if (rows.length === 0) return;
    const opts = { sanitize: sanitizeExport };
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    if (exportFormat === "csv") {
      const csv = exportAuditCSV(rows, envSources, opts);
      downloadFile(csv, `audit-${timestamp}.csv`, "text/csv;charset=utf-8");
    } else {
      const json = exportAuditJSON(rows, envSources, opts);
      downloadFile(JSON.stringify(json, null, 2), `audit-${timestamp}.json`, "application/json");
    }
  }, [rows, envSources, exportFormat, sanitizeExport]);

  // 跳转 DiffView
  const handleJumpToDiff = useCallback(() => {
    if (!selectedRow || !baseline || !onNavigateToDiff) return;
    const baselineCell = selectedRow.values[baseline];
    // 找第一个值不匹配的环境
    const targetEnvId =
      envIds.find((envId) => {
        if (envId === baseline) return false;
        const cell = selectedRow.values[envId];
        return cell?.exists && cell.value !== baselineCell?.value;
      }) ?? envIds.find((envId) => envId !== baseline);
    if (!targetEnvId) return;
    const targetEnv = envSources.find((env) => envKey(env) === targetEnvId);
    onNavigateToDiff({
      leftConnId: baseline.split(":")[0],
      rightConnId: targetEnvId.split(":")[0],
      left: {
        tenant: selectedRow.values[baseline]?.namespace ?? selectedRow.namespace,
        group: selectedRow.group,
        dataId: selectedRow.originalDataIds[baseline] ?? selectedRow.dataId,
      },
      right: {
        tenant: targetEnv ? targetEnv.namespace : selectedRow.namespace,
        group: selectedRow.group,
        dataId: selectedRow.originalDataIds[targetEnvId] ?? selectedRow.dataId,
      },
    });
  }, [selectedRow, baseline, envIds, onNavigateToDiff]);

  const handleStartApply = useCallback(() => {
    if (!selectedRow || !baseline || !onStartApply) return;
    const baselineEnv = envSources.find((env) => envKey(env) === baseline);
    const baselineCell = selectedRow.values[baseline];
    const targetEnvId =
      envIds.find((envId) => {
        if (envId === baseline) return false;
        const cell = selectedRow.values[envId];
        return !cell?.exists || cell.value !== baselineCell?.value;
      }) ?? envIds.find((envId) => envId !== baseline);
    const targetEnv = targetEnvId ? envSources.find((env) => envKey(env) === targetEnvId) : undefined;
    if (!baselineEnv || !targetEnv || !targetEnvId) return;

    const sourceRef: ApplyEntryRef = {
      provider: baselineEnv.conn.provider ?? "nacos",
      connectionId: baselineEnv.conn.id,
      namespace: baselineEnv.namespace || selectedRow.namespace,
      group: selectedRow.group,
      dataId: selectedRow.originalDataIds[baseline] ?? selectedRow.dataId,
      key: selectedRow.key,
    };
    const targetRef: ApplyEntryRef = {
      provider: targetEnv.conn.provider ?? "nacos",
      connectionId: targetEnv.conn.id,
      namespace: targetEnv.namespace || selectedRow.values[targetEnvId]?.namespace || selectedRow.namespace,
      group: selectedRow.group,
      dataId: selectedRow.originalDataIds[targetEnvId] ?? selectedRow.dataId,
      key: selectedRow.key,
    };
    const item = {
      ...targetRef,
      sourceRef,
      targetRef,
    };

    onStartApply({
      sourceType: "audit",
      scope: "key",
      source: applyEntryEndpoint(baselineEnv, t),
      target: applyEntryEndpoint(targetEnv, t),
      items: [item],
      rangeSummary: applyEntryRiskSummary([item], selectedRow.status === "ignored" ? 1 : 0),
      origin: {
        mode: "audit",
        returnMode: "audit",
      },
    });
  }, [selectedRow, baseline, envSources, envIds, onStartApply, t]);

  const applyNormalize = useCallback(
    (name: string): string => {
      if (!normalizeEnabled) return name;
      let result = name;
      for (const rule of normalizeRules) {
        const flags = rule.caseSensitive ? "" : "i";
        switch (rule.type) {
          case "prefix": {
            const re = new RegExp(`^${rule.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, flags);
            result = result.replace(re, rule.replacement);
            break;
          }
          case "suffix": {
            const re = new RegExp(`${rule.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, flags);
            result = result.replace(re, rule.replacement);
            break;
          }
          case "replace": {
            const escaped = rule.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const re = new RegExp(escaped, flags + "g");
            result = result.replace(re, rule.replacement);
            break;
          }
        }
      }
      return result;
    },
    [normalizeEnabled, normalizeRules]
  );

  // 轮142 A4：折叠态 chip 的悬停全文。关掉时解释「这个开关管什么」，打开时给出「现在按哪几条归一」，
  // 否则摘要栏剩下的就只是两个没人敢忽略的状态字。
  const normalizeHint = useMemo(() => {
    if (!normalizeEnabled || normalizeRules.length === 0) return t("audit.normalizeEnabledLabel");
    return normalizeRules.map((rule) => describeNormalizeRule(rule, t)).join("\n");
  }, [normalizeEnabled, normalizeRules, t]);

  // ── 轮142 A2：矩阵的唯一构建口径 + 改规则后的本地重算 ────────────────────────
  // buildAuditMatrix 是纯函数（吃已取回的 sources + 规则），所以「加一条忽略规则」根本不需要
  // 再跑一遍网络：取一次数、随时重算是这个面板能秒生效的前提。R6（审计只读、不重复取数）
  // 和 tests/ux/auditMatrixLargeData 的调用次数判据都靠这份唯一出口守住。
  const buildMatrix = useCallback(
    (sources: AuditSource[], rules: IgnoreKeyRule[]) =>
      buildAuditMatrix(sources, {
        ignoreKeyRules: rules.length > 0 ? rules : undefined,
        normalizeName: normalizeEnabled ? applyNormalize : (name: string) => name,
      }),
    [applyNormalize, normalizeEnabled]
  );

  /**
   * 规则是配置对比 / 配置矩阵共用的一份 settings；另一页改了规则或本页增删 / 开关后，
   * 直接从已取回的 auditSources 纯本地重算，不重新请求网络（只读、无远端写入）。
   * lastBuildRef 记住刚算过的那一份输入：runAudit 写完 sources/rows 后的订阅回调不重复算第二次。
   */
  const lastMatrixBuildRef = useRef<{ sources: AuditSource[]; rules: IgnoreKeyRule[]; build: typeof buildMatrix } | null>(null);
  const rebuildFromLocalRules = useCallback(
    (rules: IgnoreKeyRule[]) => {
      if (auditSources.length === 0) return;
      const last = lastMatrixBuildRef.current;
      if (last && last.sources === auditSources && last.rules === rules && last.build === buildMatrix) return;
      const next = buildMatrix(auditSources, rules);
      lastMatrixBuildRef.current = { sources: auditSources, rules, build: buildMatrix };
      setRows(next);
      setSelectedRow((prev) => (prev ? (next.find((row) => row.id === prev.id) ?? null) : null));
    },
    [auditSources, buildMatrix]
  );

  useEffect(() => {
    rebuildFromLocalRules(effectiveIgnoreRules);
  }, [effectiveIgnoreRules, rebuildFromLocalRules]);

  const addQuickIgnore = useCallback(
    (row: AuditRow) => {
      // 规则值必须用归一化后的 row.dataId：矩阵忽略匹配比对的是归一化桶里的 dataId。
      // 写入当前解析出的生效预设（自动模式也不改 activePresetId）；规则清洗由 store helper 负责。
      const preset = presetResolution.preset;
      const result = addRuleToIgnorePreset(preset.id, {
        pattern: row.key,
        onlyDataId: row.dataId,
        reason: t("audit.ignoreReasonQuick"),
        enabled: true,
      });
      if (result.status === "duplicate") {
        setQuickIgnoreNotice({ ruleId: "", text: t("audit.ignoredAlready") });
        return;
      }
      if (result.status === "missing-preset" || !result.rule) return;
      setIgnoreRulesEnabled(true);
      setQuickIgnoreNotice({
        ruleId: result.rule.id,
        text: t(showIgnoredRows ? "audit.ignoredAdded" : "audit.ignoredAddedHidden", { dataId: row.dataId, key: row.key }),
      });
    },
    [presetResolution, showIgnoredRows, t]
  );

  const undoQuickIgnore = useCallback(() => {
    if (!quickIgnoreNotice || !quickIgnoreNotice.ruleId) {
      setQuickIgnoreNotice(null);
      return;
    }
    setIgnoreKeyPresetRules(
      presetResolution.preset.id,
      sharedIgnoreRules.filter((rule) => rule.id !== quickIgnoreNotice.ruleId)
    );
    setQuickIgnoreNotice(null);
  }, [presetResolution, sharedIgnoreRules, quickIgnoreNotice]);

  // A4 可见性判定：没跑过审计时条件区永远展开——此时条件本身就是页面主体，没有可让位的对象
  // （既有测试与 retest 都在审计前读环境卡片，靠这条保持不变）。
  const condVisible = rows.length === 0 || condOpen;
  // 折叠后条件区不在 DOM 里，设置面板自然也不在：aria-expanded 必须说实话，不能读 showSettings。
  const settingsVisible = condVisible && showSettings;
  // 进度文案从按钮里搬出来：写进按钮会让按钮随文案变宽，整条动作条左右抖。
  const runNote = loading && scanCount > 0 ? t("audit.scanning", { count: scanCount }) : "";

  // 折叠交互：条件收起时点「忽略规则与执行审计设置」要顺手把条件区展开，
  // 否则用户点完什么也不会出现，读起来像按钮坏了。
  const toggleSettings = () => {
    if (!condVisible) {
      setCondOpen(true);
      setShowSettings(true);
      return;
    }
    setShowSettings(!showSettings);
  };

  const toggleConditions = () => {
    condTouchedByUser.current = true;
    setCondOpen((prev) => !prev);
  };

  // ── r110 重复配置检查（只读）────────────────────────────────────────────
  // 对审计已取回 sources 的纯计算：判据与忽略清单来自设置，名称归一化复用矩阵同一口径。
  // R5 规模读数见 PRD「实测结论」——当前规模纯计算为毫秒级，直接同帧算；
  // 若将来超阈值，改走任务中心后台跑，不许在 UI 线程扫全表。
  const dupResult = useMemo(() => {
    if (auditSources.length < 2) return null;
    return checkDuplicateConfigs(auditSources, {
      criteria: { keyDup: dupSettings.keyDupEnabled, exactBody: dupSettings.exactBodyEnabled },
      ignoredKeyPatterns: dupSettings.ignoredKeyPatterns,
      normalizeName: normalizeEnabled ? applyNormalize : undefined,
    });
  }, [
    auditSources,
    dupSettings.keyDupEnabled,
    dupSettings.exactBodyEnabled,
    dupSettings.ignoredKeyPatterns,
    normalizeEnabled,
    applyNormalize,
  ]);

  const addDupIgnorePattern = () => {
    const pattern = dupIgnoreInput.trim();
    if (!pattern) return;
    if (!dupSettings.ignoredKeyPatterns.includes(pattern)) {
      updateDuplicateCheckSettings({ ignoredKeyPatterns: [...dupSettings.ignoredKeyPatterns, pattern] });
    }
    setDupIgnoreInput("");
  };

  const removeDupIgnorePattern = (pattern: string) => {
    updateDuplicateCheckSettings({
      ignoredKeyPatterns: dupSettings.ignoredKeyPatterns.filter((item) => item !== pattern),
    });
  };

  const addDupIgnorePatternFor = (key: string) => {
    if (dupSettings.ignoredKeyPatterns.includes(key)) return;
    updateDuplicateCheckSettings({ ignoredKeyPatterns: [...dupSettings.ignoredKeyPatterns, key] });
  };

  const toggleDupLocation = (groupId: string, locKey: string) => {
    setDupSelection((prev) => {
      const current = prev.get(groupId) ?? [];
      const next = current.includes(locKey) ? current.filter((item) => item !== locKey) : [...current, locKey].slice(-2); // 最多 2 个，第 3 个勾选顶掉最早勾选
      const updated = new Map(prev);
      updated.set(groupId, next);
      return updated;
    });
  };

  const orderedPicked = useCallback(
    (group: DuplicateGroup): DuplicateLocation[] =>
      (dupSelection.get(group.id) ?? [])
        .map((locKey) => group.locations.find((loc) => loc.locKey === locKey))
        .filter((loc): loc is DuplicateLocation => loc !== undefined),
    [dupSelection]
  );

  useEffect(() => {
    setDupVisibleGroups(DUP_GROUP_PAGE);
  }, [dupResult]);

  // 出口一：送去对比（复用既有 DiffView 跳转，第 1 个勾选在左、第 2 个在右）。
  const handleDupCompare = useCallback(
    (group: DuplicateGroup) => {
      const [left, right] = orderedPicked(group);
      if (!left || !right || !onNavigateToDiff) return;
      onNavigateToDiff({
        leftConnId: left.connId,
        rightConnId: right.connId,
        left: { tenant: left.namespace, group: left.group, dataId: left.dataId },
        right: { tenant: right.namespace, group: right.group, dataId: right.dataId },
      });
    },
    [orderedPicked, onNavigateToDiff]
  );

  // 出口二：生成回退计划（复用 apply 通道只生成计划，不直接写）。
  // 只给「值不同」档：值相同的组两份一样，回退没有意义。
  const handleDupRollbackPlan = useCallback(
    (group: DuplicateGroup) => {
      if (!group.key || !onStartApply) return;
      const [sourceLoc, targetLoc] = orderedPicked(group);
      if (!sourceLoc || !targetLoc) return;
      const sourceConn = connections.find((c) => c.id === sourceLoc.connId);
      const targetConn = connections.find((c) => c.id === targetLoc.connId);
      if (!sourceConn || !targetConn) return;
      const sourceRef: ApplyEntryRef = {
        provider: sourceConn.provider ?? "nacos",
        connectionId: sourceConn.id,
        namespace: sourceLoc.namespace,
        group: sourceLoc.group,
        dataId: sourceLoc.dataId,
        key: group.key,
      };
      const targetRef: ApplyEntryRef = {
        provider: targetConn.provider ?? "nacos",
        connectionId: targetConn.id,
        namespace: targetLoc.namespace,
        group: targetLoc.group,
        dataId: targetLoc.dataId,
        key: group.key,
      };
      const item: ApplyEntryItem = { ...targetRef, sourceRef, targetRef };
      // 端点命名与矩阵行同一个 helper：label 是 envLabel 口径，跳转/计划页显示一致。
      const endpointFor = (loc: DuplicateLocation, conn: Connection): ApplyEntryEndpoint =>
        applyEntryEndpoint({ conn, namespace: loc.namespace, group: loc.group, dataIdFilter: "" }, t);
      onStartApply({
        sourceType: "audit",
        scope: "key",
        source: endpointFor(sourceLoc, sourceConn),
        target: endpointFor(targetLoc, targetConn),
        items: [item],
        rangeSummary: applyEntryRiskSummary([item], 0),
        origin: { mode: "audit", returnMode: "audit" },
      });
    },
    [orderedPicked, connections, onStartApply, t]
  );
  // ────────────────────────────────────────────────────────────────────────

  const updateSource = (index: number, patch: Partial<EnvSource>) => {
    setEnvSources((prev) => prev.map((s, i) => (i === index ? { ...s, ...patch } : s)));
  };

  const addSource = () => {
    if (envSources.length >= 6) return;
    const unused = projectConns.filter((c) => c.sourceType !== "local-snapshot" && !envSources.some((s) => s.conn.id === c.id));
    if (unused.length === 0) return;
    setEnvSources((prev) => [
      ...prev,
      { conn: unused[0], namespace: unused[0].defaultNamespace ?? "", group: defaultGroupFor(unused[0]), dataIdFilter: "" },
    ]);
  };

  const removeSource = (index: number) => {
    setEnvSources((prev) => prev.filter((_, i) => i !== index));
  };

  const runAudit = useCallback(async () => {
    if (envSources.length < 2) {
      setError(t("audit.atLeastTwo"));
      return;
    }
    setLoading(true);
    setError(null);
    setRows([]);
    setAuditSources([]);
    setDupSelection(new Map());
    setSelectedRow(null);
    setRunGaps([]);
    setScanCount(0);
    setQuickIgnoreNotice(null);
    // 请求序号守卫：重跑审计后旧聚合结果必须作废，不得覆盖新一轮结果
    const myReq = ++auditReqId.current;
    const session = createAuditSession("audit");
    auditSessionEvent(session, {
      kind: "audit_run_start",
      scope: "audit",
      selectedCount: envSources.length,
      left: envSources.map((env) => envLabel(env, t)).join(" | "),
    });

    try {
      const sources: AuditSource[] = [];
      const errors: string[] = [];
      const gaps: string[] = [];

      for (const env of envSources) {
        try {
          const dataId = env.dataIdFilter.trim() ? `*${env.dataIdFilter.trim()}*` : "";
          // 按 pagesAvailable 取全该环境的配置条目，超过安全上限或少页时显式提示
          const listResult = await listAllConfigs(env.conn, env.namespace, dataId, env.group, {
            pageSize: 500,
            isStale: () => myReq !== auditReqId.current,
            onProgress: (loaded) => {
              if (myReq === auditReqId.current) setScanCount(loaded);
            },
          });
          const entriesList: { dataId: string; entries: ConfigEntry[]; format: string }[] = [];
          for (const item of listResult.items) {
            try {
              const content = await getConfig(env.conn, env.namespace, item.dataId, item.group);
              const fmt = detectFormat(item.dataId, item.configType, content);
              const { entries } = normalizeConfig(content, fmt);
              entriesList.push({ dataId: item.dataId, entries, format: fmt });
            } catch {
              // 单个配置加载失败不影响整体
              entriesList.push({
                dataId: item.dataId,
                entries: [
                  {
                    key: "__parse__",
                    value: t("audit.configLoadFailedValue"),
                    valueType: "text" as const,
                    sourcePath: "__parse__",
                    parseStatus: "error" as ParseStatus,
                  },
                ],
                format: "TEXT",
              });
            }
          }
          gaps.push(...describeConfigListGaps(listResult, t).map((gap) => `${envShortLabel(env, t)}: ${gap}`));
          for (const item of entriesList) {
            sources.push({
              envId: envKey(env),
              label: envLabel(env, t),
              providerType: env.conn.provider ?? "nacos",
              namespace: env.namespace,
              group: env.group || "DEFAULT_GROUP",
              dataId: item.dataId,
              entries: item.entries,
            });
          }
        } catch (e) {
          // 作废信号继续上抛，由外层静默处理，不能污染本轮 errors
          if (isStaleRequestError(e)) throw e;
          errors.push(`${envShortLabel(env, t)}: ${errorText(e)}`);
        }
      }

      if (myReq !== auditReqId.current) return;
      setRunGaps(gaps);

      if (sources.length === 0) {
        setError(t("audit.noData"));
        return;
      }

      const matrix = buildMatrix(sources, effectiveIgnoreRules);
      lastMatrixBuildRef.current = { sources, rules: effectiveIgnoreRules, build: buildMatrix };
      setRows(matrix);
      // 矩阵与重复检查共用这一份来源，不重复取数。
      setAuditSources(sources);
      setBaseline(envSources[0] ? envKey(envSources[0]) : "");
      // A4：结果已经出来了，条件区不再有用武之地——自动收起把视口还给矩阵。
      // 用户手动展开/收起过（condTouchedByUser）就尊重他的选择，不再替他按。
      if (matrix.length > 0 && !condTouchedByUser.current) setCondOpen(false);
      const statusSummary: Record<string, number> = {};
      for (const row of matrix) {
        statusSummary[row.status] = (statusSummary[row.status] ?? 0) + 1;
      }
      auditSessionEvent(session, {
        kind: "audit_run_result",
        result: errors.length === 0 ? "success" : "failure",
        statusSummary,
        error: errors.length > 0 ? errors.join(" | ") : undefined,
      });
      endAuditSession(session, errors.length === 0 ? "success" : "failure", errors.length > 0 ? errors.join(" | ") : undefined);

      if (errors.length > 0) {
        reportError({
          title: t("audit.partialError"),
          source: t("app.audit"),
          message: errors.join(" | "),
        });
      }
    } catch (e) {
      if (isStaleRequestError(e)) return;
      setError(errorText(e));
      auditSessionEvent(session, { kind: "audit_run_result", result: "failure", error: errorText(e) });
      endAuditSession(session, "failure", errorText(e));
    } finally {
      setLoading(false);
    }
  }, [buildMatrix, envSources, effectiveIgnoreRules, setCondOpen, t]);

  // 过滤与排序后的行
  const filteredRows = useMemo(() => {
    let result = rows;
    // 状态过滤
    if (statusFilter.size > 0) {
      result = result.filter((row) => statusFilter.has(row.status));
    }
    // 隐藏已忽略（由忽略键规则面板的「显示已忽略的行」实时驱动）
    if (!showIgnoredRows) {
      result = result.filter((row) => row.status !== "ignored");
    }
    // 排序
    return [...result].sort((a, b) => {
      let cmp = 0;
      if (sortKey === "dataId") cmp = a.dataId.localeCompare(b.dataId);
      else if (sortKey === "key") cmp = a.key.localeCompare(b.key);
      else if (sortKey === "status") cmp = a.status.localeCompare(b.status);
      return sortDir === "asc" ? cmp : -cmp;
    });
  }, [rows, statusFilter, showIgnoredRows, sortKey, sortDir]);

  // ---- r139 项目级跨环境内容搜索：状态与派生 ----
  // 顺序口径（design §6）：rows → 状态筛选/隐藏忽略 → 排序（= filteredRows）→ 搜索 → 「只看命中行」折叠。
  // 搜索吃的是「已排序的集合」，于是下一处的导航序就是屏幕上的视觉序，用户不会来回横跳。
  const [searchInput, setSearchInput] = useRememberedState<string>("audit.searchTerm", "");
  const [appliedTerm, setAppliedTerm] = useState(searchInput);
  const [searchScope, setSearchScope] = useRememberedState<AuditSearchScope>("audit.searchScope", "all");
  const [onlyHits, setOnlyHits] = useRememberedState<boolean>("audit.onlyHits", true);
  const [currentTargetIndex, setCurrentTargetIndex] = useState(0);
  const [focusTarget, setFocusTarget] = useState<{ rowId: string; nonce: number } | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const hasRows = rows.length > 0;

  // 回显永远即时、扫描等上屏：矩阵是纯内存全扫，2000 行 × 6 列每敲一个字母重扫一遍会掉帧，
  // 半截拼音更会把命中数显示成 0（轮66 同一课的第二次应用）。
  const deferredSearch = useDeferredSearchInput((value) => setAppliedTerm(value.trim()));

  const searchResult = useMemo(
    () => searchAuditRows(filteredRows, envIds, appliedTerm, searchScope),
    [filteredRows, envIds, appliedTerm, searchScope]
  );
  const searchTargets = useMemo(() => buildAuditSearchTargets(searchResult, envIds), [searchResult, envIds]);
  const visibleRows = useMemo(
    () => (!searchResult.active || !onlyHits ? filteredRows : filteredRows.filter((row) => searchResult.rowHits.has(row.id))),
    [filteredRows, searchResult, onlyHits]
  );
  const currentTarget = searchTargets.length > 0 ? searchTargets[clampAuditHitIndex(currentTargetIndex, searchTargets.length)] : null;

  // 命中集与序号在事件回调里读 ref 而不是闭包：否则每次扫描结果变化都要重建回调，
  // 键盘监听的 effect 跟着重挂，连按 Enter 时会出现「跳回第一处」的陈旧闭包。
  const searchTargetsRef = useRef(searchTargets);
  searchTargetsRef.current = searchTargets;
  const currentTargetIndexRef = useRef(currentTargetIndex);
  currentTargetIndexRef.current = currentTargetIndex;
  /**
   * 定位序号：只用来自增计数，不用 Date.now()。
   * 按住 Enter 连跳时 keydown repeat 可以落到同一毫秒里，撞车的 nonce 会被
   * 「同一 nonce 只滚一趟」判成已经滚过，界面看起来就是「按了没反应」。
   */
  const focusSeqRef = useRef(0);
  const bumpFocus = useCallback((rowId: string | null) => {
    focusSeqRef.current += 1;
    setFocusTarget(rowId ? { rowId, nonce: focusSeqRef.current } : null);
  }, []);

  const moveTarget = useCallback(
    (delta: number) => {
      const targets = searchTargetsRef.current;
      if (targets.length === 0) return;
      const next = clampAuditHitIndex(currentTargetIndexRef.current + delta, targets.length);
      // ref 当场写回：同一次按键里还要拿它算 focusTarget，下一次按键也可能在重渲染前到达。
      currentTargetIndexRef.current = next;
      setCurrentTargetIndex(next);
      bumpFocus(targets[next].rowId);
    },
    [bumpFocus]
  );

  // 换词 / 换口径 / 结果集第一次出现：回到第一处并定位过去。
  // 依赖里刻意没有滚动位置和选中行——那些是用户自己的动作，不该被程序拽回命中行。
  useEffect(() => {
    if (!appliedTerm) {
      currentTargetIndexRef.current = 0;
      setCurrentTargetIndex(0);
      setFocusTarget(null);
      return;
    }
    if (!hasRows) return;
    const first = searchTargetsRef.current[0] ?? null;
    currentTargetIndexRef.current = 0;
    setCurrentTargetIndex(0);
    bumpFocus(first ? first.rowId : null);
  }, [appliedTerm, bumpFocus, hasRows, searchScope]);

  const submitSearch = useCallback(
    (value: string) => {
      const query = value.trim();
      if (!hasRows) {
        // 还没跑过审计：词先留着，这轮跑完 effect 会自动接上第一处（「执行并搜索」）。
        setAppliedTerm(query);
        if (query) void runAudit();
        return;
      }
      if (query !== appliedTerm) {
        deferredSearch.runNow(query);
        return;
      }
      moveTarget(1);
    },
    [appliedTerm, deferredSearch, hasRows, moveTarget, runAudit]
  );

  // 清空搜索：Esc 收起（栏开着时它是最内层的瞬时态，优先级 page 足够——本页没有别的 page 级 Esc）。
  useEscape(
    searchResult.active,
    () => {
      setSearchInput("");
      deferredSearch.cancel();
      setAppliedTerm("");
    },
    EscapePriority.page
  );

  /**
   * 页级 Ctrl+F / ⌘F（r139 R5）：焦点不在文本框里时把光标送进矩阵搜索框。
   *
   * 为什么不复用 lib/useFindLayer：那一层是「正文 DOM 上打标记 + 量矩形居中」的模型，
   * 矩阵是窗口化虚拟列表，未渲染的行根本不在 DOM 里，量不到矩形，只能按行号 × 行高算 scrollTop。
   * 所有权口径仍复用 lib/findKeyOwnership 的 holdsTextCaret：忽略规则、环境名这些输入框里的
   * Ctrl+F 归浏览器原生查找，这里抢了就成死键（轮39 取证 #7/#8）。
   */
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (!isFindShortcutKey(event)) return;
      const active = document.activeElement;
      if (holdsTextCaret(active) && active !== searchInputRef.current) return;
      event.preventDefault();
      searchInputRef.current?.focus({ preventScroll: true });
      searchInputRef.current?.select();
    };
    // 捕获阶段：矩阵行 clickable、弹层等下游监听都拦在 React 冒泡里，这里要抢在它们之前。
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, []);

  // 切换状态过滤
  const toggleStatusFilter = (status: string) => {
    setStatusFilter((prev) => {
      const next = new Set(prev);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      return next;
    });
  };

  // 切换排序
  const toggleSort = (key: AuditSortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
  };

  if (connections.length === 0) {
    return <div className="pad-msg big">{t("diff.noConnection")}</div>;
  }

  const ignoreRuleHitCounts: Record<string, number> = {};
  for (const rule of sharedIgnoreRules) {
    ignoreRuleHitCounts[rule.id] = rows.filter((row) => ruleMatchesKey(rule, row.key, row.dataId)).length;
  }

  return (
    <div className="page-surface audit-page">
      <div className="page-header">
        <div>
          <h3>{t("app.audit")}</h3>
          <div className="page-subtitle">{t("app.auditPlanned")}</div>
        </div>
      </div>

      {/* 轮142 A1/A4：动作条挪到最上面常驻。旧版把「执行审计」压在整排环境卡片下面，
          跑完审计后条件已无用却仍占大半个视口，用户要滚动才能看到矩阵——现在跑完自动收起，
          折叠态用摘要 chips 保留关键条件，点一下即可展开改条件。 */}
      <div className="audit-toolbar">
        <div className="audit-actions">
          {rows.length > 0 && (
            <button
              className="btn btn-ghost btn-sm audit-cond-toggle"
              onClick={toggleConditions}
              aria-expanded={condVisible}
              title={condVisible ? t("audit.condCollapse") : t("audit.condExpand")}
            >
              <span className="audit-disclosure-icon" aria-hidden="true" />
              {condVisible ? t("audit.condCollapse") : t("audit.condExpand")}
            </button>
          )}
          {!condVisible && (
            <div className="audit-cond-summary" role="group" aria-label={t("audit.condSummaryAria")}>
              <span className="audit-cond-chip" title={localizeDefaultName(selectedProject, t)}>
                {t("audit.condProject", { name: localizeDefaultName(selectedProject, t) })}
              </span>
              <span className="audit-cond-chip" title={envSources.map((env) => envLabel(env, t)).join(" | ")}>
                {t("audit.condEnvs", { count: envSources.length })}
              </span>
              <span className="audit-cond-chip" title={effectiveIgnoreRules.map((rule) => `${rule.onlyDataId || "*"} / ${rule.pattern}`).join("\n")}>
                {t("audit.condIgnores", { count: effectiveIgnoreRules.length })}
              </span>
              <span className="audit-cond-chip" title={normalizeHint}>
                {normalizeEnabled ? t("audit.condNormalizeOn") : t("audit.condNormalizeOff")}
              </span>
            </div>
          )}
          <button className="btn btn-ghost btn-sm audit-settings-toggle" onClick={toggleSettings} aria-expanded={settingsVisible}>
            <span className="audit-disclosure-icon" aria-hidden="true" />
            {t("audit.settingsToggle")}
          </button>
          <button className="btn btn-primary audit-run-button" onClick={runAudit} disabled={loading}>
            {loading && scanCount === 0 ? t("common.loading") : t("audit.runAudit")}
          </button>
          {/* 进度写进按钮里会让按钮随文案变宽、整条动作条左右抖；单拆一栏常驻占位。 */}
          <span className="audit-run-note" {...statusMessageProps("info")} title={runNote || undefined}>
            {runNote}
          </span>
          {rows.length > 0 && (
            <div className="audit-export">
              <button className="btn btn-ghost" onClick={handleExport}>
                {t("audit.export")} ({exportFormat === "csv" ? "CSV" : "JSON"})
              </button>
              <label className="check-row audit-export-opt">
                <input
                  type="checkbox"
                  checked={exportFormat === "json"}
                  onChange={(e) => setExportFormat(e.target.checked ? "json" : "csv")}
                />
                <span>JSON</span>
              </label>
              <label className="check-row audit-export-opt">
                <input type="checkbox" checked={sanitizeExport} onChange={(e) => setSanitizeExport(e.target.checked)} />
                <span>{t("audit.sanitizeToggle")}</span>
              </label>
            </div>
          )}
          {error && (
            <div className="test-msg err" {...statusMessageProps("error")}>
              <span>{error}</span>
              <CopyButton text={error} label={t("common.copyError")} />
            </div>
          )}
          {runGaps.length > 0 && (
            <div className="diff-warnings" role="status">
              {runGaps.map((gap) => (
                <div className="diff-warning" key={gap}>
                  {gap}
                </div>
              ))}
              <div className="field-error-actions">
                <CopyButton text={runGaps.join("\n")} label={t("common.copyError")} />
              </div>
            </div>
          )}
          {quickIgnoreNotice && (
            <div className="audit-action-note" {...statusMessageProps("info")}>
              <span title={quickIgnoreNotice.text}>{quickIgnoreNotice.text}</span>
              {Boolean(quickIgnoreNotice.ruleId) && (
                <button className="btn btn-ghost btn-sm" onClick={undoQuickIgnore}>
                  {t("audit.undo")}
                </button>
              )}
            </div>
          )}
        </div>
        {condVisible && (
          <div className="audit-conditions">
          <div className="audit-project-row">
            <label className="field">
              <span>{t("connection.project")}</span>
              <Select
                className="wide"
                value={selectedProject}
                options={projectNames.map((n) => ({ value: n, label: localizeDefaultName(n, t) }))}
                onChange={setSelectedProject}
              />
            </label>
          </div>
          <div className="audit-envs">
            {envSources.map((env, index) => (
              <div className="audit-env-card" key={`${env.conn.id}:${env.namespace}`}>
                <div className="audit-env-head">
                  <span
                    className={`env-badge env-${environmentTone(connectionEnvironmentName(env.conn))}`}
                    title={localizeDefaultName(connectionEnvironmentName(env.conn), t)}
                  >
                    {localizeDefaultName(connectionEnvironmentName(env.conn), t)}
                  </span>
                  <span className="audit-env-name">{env.conn.name || env.conn.sourceName}</span>
                  {envSources.length > 2 && (
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={() => removeSource(index)}
                      title={t("common.delete")}
                      aria-label={t("common.delete")}
                    >
                      ×
                    </button>
                  )}
                </div>
                <label className="field">
                  <span>{t("app.namespace")}</span>
                  <input
                    type="text"
                    className="search-input mono"
                    spellCheck={false}
                    value={env.namespace}
                    placeholder="public"
                    onChange={(e) => updateSource(index, { namespace: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span>group</span>
                  <input
                    type="text"
                    className="search-input mono"
                    spellCheck={false}
                    value={env.group}
                    placeholder={t("diff.groupPlaceholder")}
                    onChange={(e) => updateSource(index, { group: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span>dataId {t("audit.filter")}</span>
                  <input
                    type="text"
                    className="search-input mono"
                    spellCheck={false}
                    value={env.dataIdFilter}
                    placeholder={t("audit.allConfigs")}
                    onChange={(e) => updateSource(index, { dataIdFilter: e.target.value })}
                  />
                </label>
              </div>
            ))}
            {envSources.length < 6 && (
              <button className="btn btn-ghost btn-sm audit-add-env" onClick={addSource}>
                {t("audit.addEnv")}
              </button>
            )}
          </div>
          {settingsVisible && (
            <div className="audit-settings">
              {/* 名称归一化 */}
              <div className="audit-settings-section">
                <h4>{t("audit.normalizeTitle")}</h4>
                <label className="check-row">
                  <input type="checkbox" checked={normalizeEnabled} onChange={(e) => setNormalizeEnabled(e.target.checked)} />
                  <span>{t("audit.normalizeEnabledLabel")}</span>
                </label>
                {normalizeEnabled && (
                  <>
                    {normalizeRules.length > 0 && (
                      <div className="ignore-rules-list">
                        {normalizeRules.map((rule, i) => (
                          <div className="ignore-rule-item" key={rule.id}>
                            <span className="ignore-rule-text">{describeNormalizeRule(rule, t)}</span>
                            <button
                              className="btn btn-ghost btn-sm"
                              onClick={() => setPendingNormalizeRemove(i)}
                              title={t("audit.removeRule")}
                              aria-label={t("audit.removeRule")}
                            >
                              ×
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="field-row">
                      <select
                        className="search-input"
                        aria-label={t("audit.ruleType")}
                        value={normalizeForm.type}
                        onChange={(e) => setNormalizeForm({ ...normalizeForm, type: e.target.value as NormalizeRule["type"] })}
                      >
                        <option value="prefix">{t("audit.normalizePrefix")}</option>
                        <option value="suffix">{t("audit.normalizeSuffix")}</option>
                        <option value="replace">{t("audit.normalizeReplace")}</option>
                      </select>
                      <input
                        type="text"
                        className="search-input mono"
                        spellCheck={false}
                        placeholder={t("audit.matchPattern")}
                        aria-label={t("audit.matchPattern")}
                        value={normalizeForm.pattern}
                        onChange={(e) => setNormalizeForm({ ...normalizeForm, pattern: e.target.value })}
                      />
                      <input
                        type="text"
                        className="search-input mono"
                        spellCheck={false}
                        placeholder={t("audit.replaceTo")}
                        aria-label={t("audit.replaceTo")}
                        value={normalizeForm.replacement}
                        onChange={(e) => setNormalizeForm({ ...normalizeForm, replacement: e.target.value })}
                      />
                    </div>
                    <label className="check-row">
                      <input
                        type="checkbox"
                        checked={normalizeForm.caseSensitive}
                        onChange={(e) => setNormalizeForm({ ...normalizeForm, caseSensitive: e.target.checked })}
                      />
                      <span>{t("audit.caseSensitive")}</span>
                    </label>
                    <button className="btn btn-ghost btn-sm" onClick={addNormalizeRule}>
                      {t("audit.addNormalizeRule")}
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
          </div>
        )}
      </div>

      {/* 过滤与排序 + r139 项目级跨环境内容搜索 */}
      {(rows.length > 0 || envSources.length >= 2) && (
        <div className="audit-filter-bar">
          {/* 搜索块常驻：环境凑够一对就把框摆出来，此时回车 = 先执行这轮审计再带着原词搜，省一趟来回点。 */}
          <div className="audit-search" role="group" aria-label={t("audit.searchGroupAria")}>
            <div className="view-mode" role="group" aria-label={t("audit.searchScopeGroupAria")}>
              {(["all", "name", "value"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`btn btn-ghost btn-sm${searchScope === mode ? " active" : ""}`}
                  aria-pressed={searchScope === mode}
                  onClick={() => setSearchScope(mode)}
                >
                  {t(AUDIT_SEARCH_SCOPE_LABELS[mode])}
                </button>
              ))}
            </div>
            <input
              ref={searchInputRef}
              type="search"
              className="search-input audit-search-input"
              value={searchInput}
              placeholder={t("audit.searchPlaceholder")}
              aria-label={t("audit.searchAriaLabel")}
              title={hasRows ? undefined : t("audit.searchNeedsAudit")}
              onChange={(e) => {
                setSearchInput(e.target.value);
                deferredSearch.schedule(e.target.value);
              }}
              onCompositionStart={deferredSearch.onCompositionStart}
              onCompositionEnd={(e) => deferredSearch.onCompositionEnd(e.currentTarget.value)}
              onKeyDown={(e) => {
                // 组合态的 Enter / F3 属于输入法候选窗（轮16 R61 同一课），此处不劫持
                if (isImeComposing(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  submitSearch(e.currentTarget.value);
                } else if (e.key === "F3") {
                  e.preventDefault();
                  moveTarget(e.shiftKey ? -1 : 1);
                }
              }}
            />
            {searchResult.active && hasRows && (
              <span className="audit-search-count" role="status">
                {searchTargets.length === 0 ? t("audit.searchNoHit") : `${currentTargetIndex + 1}/${searchTargets.length}`}
              </span>
            )}
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => moveTarget(-1)}
              disabled={searchTargets.length === 0}
              aria-label={t("audit.searchPrev")}
            >
              ↑
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => moveTarget(1)}
              disabled={searchTargets.length === 0}
              aria-label={t("audit.searchNext")}
            >
              ↓
            </button>
            {!hasRows && searchInput.trim() && (
              <button type="button" className="btn btn-primary btn-sm" onClick={() => submitSearch(searchInput)}>
                {t("audit.searchRunAndSearch")}
              </button>
            )}
          </div>
          {hasRows && (
            <>
              <span className="audit-filter-label">{t("audit.filter")}:</span>
              {(["consistent", "partial", "inconsistent", "missing", "parse_error", "ignored"] as const).map((status) => (
                <button
                  key={status}
                  className={`btn btn-sm ${statusFilter.has(status) ? "btn-primary" : "btn-ghost"}`}
                  onClick={() => toggleStatusFilter(status)}
                  aria-pressed={statusFilter.has(status)}
                >
                  {t(STATUS_LABELS[status])}
                </button>
              ))}
              <label className="check-row audit-filter-opt">
                <input type="checkbox" checked={wrapCells} onChange={(e) => setWrapCells(e.target.checked)} />
                <span>{t("audit.wrapCells")}</span>
              </label>
              <span className="audit-filter-sort">
                {(["dataId", "key", "status"] as const).map((key) => (
                  <button
                    key={key}
                    className={`btn btn-sm ${sortKey === key ? "btn-primary" : "btn-ghost"}`}
                    onClick={() => toggleSort(key)}
                    aria-pressed={sortKey === key}
                  >
                    {key} {sortKey === key ? (sortDir === "asc" ? "↑" : "↓") : ""}
                  </button>
                ))}
              </span>
            </>
          )}
          <div className="audit-ignore-preset-anchor">
            <IgnorePresetSwitcher
              resolution={presetResolution}
              presets={ignoreKeySettings.presets}
              defaultPresetId={ignoreKeySettings.defaultPresetId}
              activePresetId={ignoreKeySettings.activePresetId}
              onSelectPreset={(id) => setActiveIgnorePreset(id)}
              onManagePresets={() => openIgnorePresetSettings()}
              rulesEnabled={ignoreRulesEnabled}
              onToggleRulesEnabled={setIgnoreRulesEnabled}
              className="audit-ignore-preset-switcher"
            />
            <button
              type="button"
              className={`btn btn-ghost btn-sm ignore-key-trigger audit-ignore-rules-edit${ignorePanelOpen ? " active" : ""}`}
              aria-expanded={ignorePanelOpen}
              aria-controls={ignoreRulesPanelId}
              onClick={() => setIgnorePanelOpen((open) => !open)}
            >
              {t("ignoreKeys.editCurrent")}
            </button>
          </div>
        </div>
      )}

      {ignorePanelOpen && (
        <div className="ignore-key-matrix-panel" id={ignoreRulesPanelId}>
          <IgnoreKeyRulesPanel
            variant="matrix"
            rules={sharedIgnoreRules}
            onRulesChange={(rules) => setIgnoreKeyPresetRules(activePreset.id, rules)}
            showIgnored={showIgnoredRows}
            onShowIgnoredChange={(checked) => updateIgnoreKeySettings({ showIgnored: checked })}
            hitCounts={ignoreRuleHitCounts}
          />
        </div>
      )}

      {/* r139 搜索摘要：命中数、作用域、两处必须说出口的上限（PRD R10）。
          「在 1842 行里命中 26 处」比「26 处命中」有用得多——用户要知道搜的是不是自己以为的那一部分，
          触顶（前 5000 行）与格子内区间截断（每格最多画 20 段）都写在这里，不做静默降级。 */}
      {searchResult.active && (
        <div className="audit-search-summary">
          {hasRows ? (
            <>
              <span className="audit-search-summary-main" role="status">
                {t("audit.searchHitsSummary", {
                  hits: searchTargets.length,
                  total: searchResult.scannedRowCount,
                  envs: envIds.length,
                })}
              </span>
              <label className="check-row audit-search-opt">
                <input type="checkbox" checked={onlyHits} onChange={(e) => setOnlyHits(e.target.checked)} />
                <span>{t("audit.searchOnlyHits")}</span>
              </label>
              {searchResult.capped && (
                <span className="audit-search-warn" role="status">
                  {t("audit.searchCapped", {
                    max: MAX_AUDIT_SEARCH_ROWS,
                    rest: searchResult.scopeRowCount - searchResult.scannedRowCount,
                  })}
                </span>
              )}
              {searchResult.truncatedCells > 0 && (
                <span className="audit-search-warn" role="status">
                  {t("audit.searchRangesTruncated", { count: searchResult.truncatedCells, max: MAX_RANGES_PER_CELL })}
                </span>
              )}
              {runGaps.length > 0 && (
                <span className="audit-search-warn" role="status">
                  {t("audit.searchScopeIncomplete")}
                </span>
              )}
            </>
          ) : (
            <span className="audit-search-summary-main" role="status">
              {t("audit.searchNeedsAudit")}
            </span>
          )}
        </div>
      )}

      {/* 状态摘要 */}
      {rows.length > 0 && summaryBar(rows, t)}

      {/* r110 跨配置重复检查（只读）：与矩阵共用本次审计取回的结果，纯计算、不取数不写数。
          它在页面流里的位置是硬约束，不是排版偏好：必须排在 .audit-detail 之前。
          详情条靠 sticky;bottom:0 钉在底部，而 sticky 只在「它后面还有内容可滚」时才成立；
          任何一块排在它后面，滚到底时它就被顶回文档流、跟着一起飞出视口
          （1.9.20 之后实测：清单 5107px，滚到底详情条 top = -4463px，F35 的 AC3 因此红）。
          放在矩阵之前还有一层好处：清单变高时矩阵的文档位置与可滚动距离同步变长，两相抵消，
          矩阵的视口落点与清单长度无关（实测算式 493 + dupH − room(119 + dupH) = 374 恒定）。
          清单本身默认收起 + 展开后每页 10 组：一次审计出几十组重复是常态，
          全摊开等于把矩阵整个推出首屏。 */}
      {dupResult && (
        <section className="dup-check" aria-label={t("dupCheck.title")}>
          <div className="dup-check-head">
            <div className="dup-check-head-main">
              <h4>{t("dupCheck.title")}</h4>
              {/* 组数在收起态也必须可见：它是用户决定「要不要点开」的唯一依据。 */}
              <span className="dup-check-count">
                {t(dupResult.groups.length === 1 ? "dupCheck.groupCountOne" : "dupCheck.groupCount", {
                  count: dupResult.groups.length,
                })}
              </span>
              <p className="dup-check-hint">{t("dupCheck.hint")}</p>
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm dup-check-toggle"
              aria-expanded={dupPanelOpen}
              onClick={() => setDupPanelOpen(!dupPanelOpen)}
            >
              {t(dupPanelOpen ? "dupCheck.collapse" : "dupCheck.expand")}
            </button>
          </div>
          <div className="dup-check-bar">
            <label className="check-row">
              <input
                type="checkbox"
                checked={dupSettings.keyDupEnabled}
                onChange={(e) => updateDuplicateCheckSettings({ keyDupEnabled: e.target.checked })}
              />
              <span>{t("dupCheck.criterionKeyDup")}</span>
            </label>
            <label className="check-row">
              <input
                type="checkbox"
                checked={dupSettings.exactBodyEnabled}
                onChange={(e) => updateDuplicateCheckSettings({ exactBodyEnabled: e.target.checked })}
              />
              <span>{t("dupCheck.criterionExactBody")}</span>
            </label>
            <span className="dup-check-stat">
              {t("dupCheck.checkedConfigs", { count: dupResult.checkedSources })}
              {dupSettings.keyDupEnabled ? ` · ${t("dupCheck.checkedKeys", { count: dupResult.checkedKeys })}` : ""}
              {dupSettings.exactBodyEnabled && dupResult.parseSkippedSources > 0
                ? ` · ${t("dupCheck.parseSkipped", { count: dupResult.parseSkippedSources })}`
                : ""}
            </span>
          </div>
          {dupPanelOpen && (
            <>
              <div className="dup-check-ignores">
                <div className="dup-check-ignores-head">
                  <span className="dup-check-ignores-label">{t("dupCheck.ignoreKeysLabel")}</span>
                  {dupSettings.ignoredKeyPatterns.length === 0 && (
                    <span className="dup-check-ignores-empty">{t("dupCheck.ignoreEmpty")}</span>
                  )}
                </div>
                {dupSettings.ignoredKeyPatterns.length > 0 && (
                  <div className="ignore-rules-list">
                    {dupSettings.ignoredKeyPatterns.map((pattern) => (
                      <div className="ignore-rule-item" key={pattern}>
                        <span className="ignore-rule-text">
                          <code>{pattern}</code>
                        </span>
                        <button
                          className="btn btn-ghost btn-sm"
                          onClick={() => removeDupIgnorePattern(pattern)}
                          aria-label={t("dupCheck.ignoreRemoveAria", { pattern })}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                <div className="field-row">
                  <input
                    type="text"
                    className="search-input mono"
                    spellCheck={false}
                    placeholder={t("dupCheck.ignoreKeyPlaceholder")}
                    aria-label={t("dupCheck.ignoreKeyPlaceholder")}
                    value={dupIgnoreInput}
                    onChange={(e) => setDupIgnoreInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") addDupIgnorePattern();
                    }}
                  />
                  <button type="button" className="btn btn-ghost btn-sm" onClick={addDupIgnorePattern} disabled={!dupIgnoreInput.trim()}>
                    {t("dupCheck.ignoreAdd")}
                  </button>
                </div>
              </div>
              {dupResult.groups.length === 0 ? (
                <p className="dup-check-empty">
                  {!dupSettings.keyDupEnabled && !dupSettings.exactBodyEnabled ? t("dupCheck.noResultsAllOff") : t("dupCheck.noResults")}
                </p>
              ) : (
                <>
                  <ul className="dup-check-groups">
                    {dupResult.groups.slice(0, dupVisibleGroups).map((group) => {
                      const groupKey = group.key;
                      const picked = dupSelection.get(group.id) ?? [];
                      return (
                        <li className="dup-check-group" key={group.id}>
                          <div className="dup-check-group-head">
                            <span
                              className={`dup-check-badge ${
                                group.criterion === "exactBody"
                                  ? "dup-check-badge-body"
                                  : group.tier === "diffValue"
                                    ? "dup-check-badge-diff"
                                    : "dup-check-badge-same"
                              }`}
                            >
                              {t(
                                group.criterion === "exactBody"
                                  ? "dupCheck.badgeExactBody"
                                  : group.tier === "diffValue"
                                    ? "dupCheck.badgeKeyDupDiffValue"
                                    : "dupCheck.badgeKeyDupSameValue"
                              )}
                            </span>
                            {groupKey && (
                              <span className="dup-check-key">
                                <code title={groupKey}>{groupKey}</code>
                                <CopyButton text={groupKey} ariaLabel={t("dupCheck.copyKeyAria", { key: groupKey })} />
                              </span>
                            )}
                            <span className="dup-check-scope">{t("dupCheck.scopeSummary", { count: group.configCount })}</span>
                            {groupKey && (
                              <button type="button" className="btn btn-ghost btn-sm" onClick={() => addDupIgnorePatternFor(groupKey)}>
                                {t("dupCheck.ignoreThisKey")}
                              </button>
                            )}
                          </div>
                          <ul className="dup-check-locations">
                            {group.locations.map((loc) => {
                              const pi = picked.indexOf(loc.locKey);
                              return (
                                <li key={loc.locKey}>
                                  <label className="check-row dup-check-loc">
                                    <input type="checkbox" checked={pi >= 0} onChange={() => toggleDupLocation(group.id, loc.locKey)} />
                                    <span className="dup-check-loc-label">{loc.label}</span>
                                    <code className="dup-check-loc-ref" title={`${loc.namespace}/${loc.group}/${loc.dataId}`}>
                                      {loc.namespace}/{loc.group}/{loc.dataId}
                                    </code>
                                    {pi === 0 && <span className="dup-check-loc-role">{t("dupCheck.sourceRole")}</span>}
                                    {pi === 1 && <span className="dup-check-loc-role">{t("dupCheck.targetRole")}</span>}
                                    {group.criterion === "keyDup" && loc.value !== undefined && (
                                      <code className="dup-check-loc-value" title={loc.value}>
                                        {loc.value}
                                      </code>
                                    )}
                                  </label>
                                </li>
                              );
                            })}
                          </ul>
                          <div className="dup-check-actions">
                            <span className="dup-check-actions-hint">
                              {t(
                                group.criterion === "keyDup" && group.tier === "diffValue"
                                  ? "dupCheck.rollbackHint"
                                  : "dupCheck.compareHint"
                              )}
                            </span>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={picked.length !== 2}
                              onClick={() => handleDupCompare(group)}
                            >
                              {t("dupCheck.compare")}
                            </button>
                            {group.criterion === "keyDup" && group.tier === "diffValue" && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={picked.length !== 2}
                                onClick={() => handleDupRollbackPlan(group)}
                              >
                                {t("dupCheck.rollbackPlan")}
                              </button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                  {dupResult.groups.length > dupVisibleGroups && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm dup-check-more"
                      onClick={() => setDupVisibleGroups((n) => n + DUP_GROUP_PAGE)}
                    >
                      {t("dupCheck.showMore", {
                        count: Math.min(DUP_GROUP_PAGE, dupResult.groups.length - dupVisibleGroups),
                      })}
                    </button>
                  )}
                </>
              )}
            </>
          )}
        </section>
      )}

      {/* 矩阵表格 */}
      {rows.length > 0 && (
        <div className="audit-matrix" data-wrap={wrapCells ? "1" : "0"}>
          <div className="audit-matrix-header">
            <div className="audit-matrix-row">
              <div className="audit-cell key">{t("audit.configItem")}</div>
              {envSources.map((env) => (
                <div key={envKey(env)} className={`audit-cell env ${baseline === envKey(env) ? "baseline" : ""}`}>
                  <div className="audit-env-label">{envShortLabel(env, t)}</div>
                  {/* r139 列头徽标：这一列命中几处。徽标数必须等于格子里能数出来的红底数，
                      所以它读的是同一个 searchResult.perEnvCounts，不做第二次匹配。 */}
                  {searchResult.active && searchResult.perEnvCounts[envKey(env)] ? (
                    <span
                      className="audit-env-hit-badge"
                      title={t("audit.searchEnvCount", {
                        env: envShortLabel(env, t),
                        count: searchResult.perEnvCounts[envKey(env)],
                      })}
                    >
                      {searchResult.perEnvCounts[envKey(env)]}
                    </span>
                  ) : null}
                  {baseline !== envKey(env) && (
                    <button className="btn btn-ghost btn-sm" onClick={() => setBaseline(envKey(env))}>
                      {t("audit.setBaseline")}
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          {searchResult.active && visibleRows.length === 0 ? (
            /* 0 命中必须把作用域念出来（PRD R10 / AES-07）：只说「没有结果」，
               用户会以为是搜索坏了；说清「在多少行、几个环境里搜过这个词」才判得掉。 */
            <div className="audit-search-nohit" role="status">
              {t("audit.searchNoHitInScope", {
                total: searchResult.scannedRowCount,
                envs: envIds.length,
                term: searchResult.term,
              })}
            </div>
          ) : (
            <AuditMatrixList
              rows={visibleRows}
              envIds={envIds}
              baseline={baseline}
              hits={searchResult.active ? searchResult.rowHits : null}
              currentTarget={currentTarget}
              focusRowId={focusTarget?.rowId ?? null}
              focusNonce={focusTarget?.nonce ?? -1}
              selectedRowId={selectedRow?.id ?? null}
              onSelectRow={setSelectedRow}
              rowHeight={wrapCells ? MATRIX_ROW_WRAP_HEIGHT : MATRIX_ROW_HEIGHT}
              onQuickIgnore={addQuickIgnore}
              t={t}
            />
          )}
        </div>
      )}

      {/* 详情面板 */}
      {selectedRow && (
        <div className="audit-detail">
          <div className="audit-detail-head">
            <div>
              <strong>{selectedRow.dataId}</strong>
              <span className="audit-detail-key"> / {selectedRow.key}</span>
            </div>
            <div className="audit-detail-actions">
              {baseline && onNavigateToDiff && (
                <button className="btn btn-primary btn-sm" onClick={handleJumpToDiff}>
                  {t("audit.jumpToDiff")}
                </button>
              )}
              {baseline && onStartApply && (
                <button className="btn btn-primary btn-sm" onClick={handleStartApply}>
                  {t("audit.startApply")}
                </button>
              )}
              {selectedRow.status !== "ignored" && (
                <button className="btn btn-ghost btn-sm" onClick={() => addQuickIgnore(selectedRow)}>
                  {t("audit.ignoreThis")}
                </button>
              )}
              <button className="btn btn-ghost btn-sm" onClick={() => setSelectedRow(null)}>
                {t("audit.close")}
              </button>
            </div>
          </div>
          <div className="audit-detail-body">
            {envIds.map((envId) => {
              const cell = selectedRow.values[envId];
              const env = envSources.find((s) => envKey(s) === envId);
              const envLabelId = `${envLabelIdBase}-${envId}`;
              // r139：详情面板与矩阵格子共用同一份命中区间（不二次匹配）。格子里有红底、点开详情却一片白，
              // 用户只会读成「搜索结果不可信」。当前停靠处同样吃 search-hit-current 那一档高亮。
              const detailHit = searchResult.active
                ? (searchResult.rowHits.get(selectedRow.id)?.cells.find((item) => item.envId === envId) ?? null)
                : null;
              const isCurrentDetailCell =
                detailHit !== null &&
                currentTarget?.kind === "cell" &&
                currentTarget.rowId === selectedRow.id &&
                currentTarget.envId === envId;
              const currentDetailRange = isCurrentDetailCell && currentTarget ? currentTarget.rangeIndex : -1;
              return (
                <div key={envId} className="audit-detail-env">
                  <div className="audit-detail-env-label" id={envLabelId}>
                    {env ? envShortLabel(env, t) : envId}
                  </div>
                  <pre className="audit-detail-value" tabIndex={0} role="region" aria-labelledby={envLabelId} ref={resetRef}>
                    {cell?.exists
                      ? renderHighlighted(
                          cell.value ?? "",
                          detailHit?.ranges ?? [],
                          currentDetailRange,
                          `detail-${selectedRow.id}-${envId}`
                        )
                      : t("audit.detailMissing")}
                  </pre>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {!rows.length && !loading && !error && <div className="pad-msg big">{t("audit.selectHint")}</div>}
      {pendingNormalizeRemove !== null && normalizeRules[pendingNormalizeRemove] && (
        <ConfirmModal
          title={t("audit.normalizeDeleteTitle")}
          message={t("audit.normalizeDeleteConfirm", { rule: describeNormalizeRule(normalizeRules[pendingNormalizeRemove], t) })}
          confirmLabel={t("common.delete")}
          cancelLabel={t("common.cancel")}
          danger
          onConfirm={() => {
            removeNormalizeRule(pendingNormalizeRemove);
            setPendingNormalizeRemove(null);
          }}
          onCancel={() => setPendingNormalizeRemove(null)}
        />
      )}
    </div>
  );
}
