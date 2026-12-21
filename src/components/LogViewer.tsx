// 审计日志页：全宽表格视图（每行一个会话 / 独立操作事件，详情行内展开）。
// 实时事件来自内存环形缓冲（auditSessionLog），持久化事件来自 Go 绑定 ReadAuditLogLines。
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "../i18n";
import { ReadAuditLogLines } from "../../wailsjs/go/app/App";
import { clickableRowProps } from "../lib/clickableRow";
import { formatClock, formatDateTime, formatElapsed, formatListTime } from "../lib/formatDateTime";
import { useScrollResetOnContentChange, useScrollResetRef } from "../lib/useScrollResetOnContentChange";
import {
  listAuditSessions,
  onAuditSessionUpdate,
  sessionsFromJsonlLines,
  type AuditEventPayload,
  type AuditSession,
} from "../lib/auditSessionLog";
import { useRememberedState } from "../lib/viewState";
import BusyLabel from "./BusyLabel";
import CopyButton from "./CopyButton";

function eventTime(event: AuditEventPayload): number {
  const t = Date.parse(event.ts);
  return Number.isFinite(t) ? t : 0;
}

const KNOWN_LOG_KINDS = ["compare", "audit", "apply", "mcp", "operation"] as const;
const KNOWN_LOG_KIND_SET = new Set<string>(KNOWN_LOG_KINDS);
const KIND_ORDER = ["compare", "audit", "apply", "mcp", "operation"];

interface PersistentSession {
  id: string;
  kind: string;
  startedAt: string;
  status: "running" | "success" | "failure";
  events: AuditEventPayload[];
}
type LogSession = PersistentSession | AuditSession;

function buildPersistentSessions(grouped: Map<string, AuditEventPayload[]>): PersistentSession[] {
  const sessions: PersistentSession[] = [];
  for (const [id, events] of grouped) {
    events.sort((a, b) => eventTime(a) - eventTime(b));
    const first = events[0];
    const last = events[events.length - 1];
    const kind = (first?.scope as string) || (first?.kind as string) || "unknown";
    let status: PersistentSession["status"] = "running";
    if (last?.kind === "session_end") status = last.result === "failure" ? "failure" : "success";
    else if (last?.result === "failure") status = "failure";
    else if (last?.result === "success") status = "success";
    else if (events.some((e) => e.kind === "compare_error" || e.kind === "apply_error")) status = "failure";
    else if (events.some((e) => e.kind === "compare_result" || e.kind === "audit_run_result" || e.kind === "apply_result")) status = "success";
    sessions.push({ id, kind, startedAt: first?.ts ?? "", status, events });
  }
  return sessions.sort((a, b) => eventTime(b.events[0]) - eventTime(a.events[0]));
}

function eventLocator(event: AuditEventPayload): string {
  if (event.label) return event.label;
  const dataId = event.dataId ?? event.item?.dataId ?? event.source?.dataId ?? event.target?.dataId ?? "";
  if (!dataId) return event.planId ?? event.taskId ?? "";
  const group = event.group ?? event.item?.group ?? event.source?.group ?? event.target?.group ?? "";
  return group ? `${group}/${dataId}` : dataId;
}

function sessionHeadline(events: AuditEventPayload[], fallback: string): string {
  for (const event of events) {
    const locator = eventLocator(event);
    if (locator) return locator;
  }
  const withSides = events.find((event) => event.left && event.right);
  if (withSides) return `${withSides.left} → ${withSides.right}`;
  return fallback;
}

function diffMetric(events: AuditEventPayload[]): string {
  let additions = 0;
  let deletions = 0;
  let changed = 0;
  let seen = false;
  for (const event of events) {
    if (event.additions === undefined && event.deletions === undefined && event.changedKeys === undefined) continue;
    seen = true;
    additions += event.additions ?? 0;
    deletions += event.deletions ?? 0;
    changed += event.changedKeys ?? 0;
  }
  if (!seen || additions + deletions + changed === 0) return "";
  const parts: string[] = [];
  if (additions) parts.push(`+${additions}`);
  if (deletions) parts.push(`−${deletions}`);
  if (changed) parts.push(`~${changed}`);
  return parts.join(" ");
}

function auditEnvCount(events: AuditEventPayload[]): number {
  return events.find((event) => event.kind === "audit_run_start")?.selectedCount ?? 0;
}

function applyItemCount(events: AuditEventPayload[]): number {
  const total = events.find((event) => event.kind === "apply_session_start")?.summary?.total;
  if (typeof total === "number" && total > 0) return total;
  return events.reduce((acc, event) => acc + (event.kind === "apply_item_result" ? 1 : 0), 0);
}

function eventToneClass(event: AuditEventPayload): string {
  if (event.result === "failure" || event.error) return "log-event-tone-error";
  if (event.result === "success") return "log-event-tone-ok";
  return "log-event-tone-plain";
}

function sessionElapsedMs(events: AuditEventPayload[]): number {
  if (events.length === 0) return 0;
  return eventTime(events[events.length - 1]) - eventTime(events[0]);
}

function sessionTarget(events: AuditEventPayload[]): string {
  for (const event of events) {
    const op = event.operation ?? {};
    const conn = typeof op.connectionId === "string" ? op.connectionId : "";
    const opData = typeof op.dataId === "string" ? op.dataId : "";
    if (opData) return conn ? `${conn} / ${opData}` : opData;
    if (event.target) {
      const tc = event.target.connId || event.target.name || "";
      const td = event.target.dataId || "";
      const out = [tc, td].filter(Boolean).join(" / ");
      if (out) return out;
    }
    if (event.source?.dataId) return event.source.dataId;
    if (event.dataId) return event.group ? `${event.group} / ${event.dataId}` : event.dataId;
  }
  return "—";
}

function sessionDetailText(session: LogSession, t: (key: string, vars?: Record<string, string | number>) => string): { text: string; error: boolean } {
  const events = session.events;
  if (events.length === 1) {
    const e = events[0];
    if (e.error) return { text: e.error, error: true };
    const parts: string[] = [e.rpc || e.kind];
    if (e.operation) {
      if (typeof e.operation.contentLength === "number") parts.push(`${t("logViewer.contentLength")} ${e.operation.contentLength}`);
      if (typeof e.operation.allowProduction === "boolean" && e.operation.allowProduction) parts.push("allowProduction=true");
      if (typeof e.operation.reason === "string" && e.operation.reason) parts.push(e.operation.reason);
    }
    if (parts.join(" ").length < 24 && e.note && e.note !== e.kind) parts.push(e.note);
    return { text: parts.join(" · "), error: false };
  }
  const err = events.find((item) => item.error)?.error;
  if (session.status === "failure" && err) return { text: err, error: true };
  return { text: `${session.id} · ${events.length} ${t("logViewer.eventCountUnit")}`, error: false };
}

function sessionMetricCell(session: LogSession, t: (key: string, vars?: Record<string, string | number>) => string): string {
  const events = session.events;
  if (events.length === 1) {
    const e = events[0];
    if (typeof e.durationMs === "number" && (e.kind.startsWith("mcp_") || e.scope === "mcp")) return `${e.durationMs} ms`;
  }
  const metric = sessionMetricText(session, t);
  return `${events.length} ${t("logViewer.eventCountUnit")}${metric ? ` · ${metric}` : ""}`;
}

function sessionMetricText(s: LogSession, t: (key: string, vars?: Record<string, string | number>) => string): string {
  if (s.kind === "audit") {
    const count = auditEnvCount(s.events);
    return count > 0 ? t("logViewer.metricEnv", { count }) : "";
  }
  if (s.kind === "apply") {
    const count = applyItemCount(s.events);
    return count > 0 ? t("logViewer.metricItems", { count }) : "";
  }
  const diff = diffMetric(s.events);
  if (diff) return diff;
  return s.events.some((e) => e.kind === "compare_result") ? t("logViewer.noDiff") : "";
}

export default function LogViewer() {
  const { t } = useTranslation();
  const [liveSessions, setLiveSessions] = useState<AuditSession[]>(listAuditSessions());
  const [persistentSessions, setPersistentSessions] = useState<PersistentSession[]>([]);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [filterKind, setFilterKind] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [showContent, setShowContent] = useRememberedState<boolean>("log.showContent", true);
  const [refreshing, setRefreshing] = useState(false);
  const [persistAvailable, setPersistAvailable] = useState(true);
  const [openEvents, setOpenEvents] = useState<Set<number>>(new Set());

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const lines = await ReadAuditLogLines(20000);
      setPersistentSessions(buildPersistentSessions(sessionsFromJsonlLines(lines)));
      setPersistAvailable(true);
    } catch {
      setPersistAvailable(false);
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return onAuditSessionUpdate((sessions) => setLiveSessions(sessions));
  }, [refresh]);

  const allSessions = useMemo(() => {
    const byId = new Map<string, LogSession>();
    for (const s of persistentSessions) byId.set(s.id, s);
    for (const s of liveSessions) {
      const existing = byId.get(s.id);
      if (existing) {
        const seen = new Set(existing.events.map((e) => `${e.kind}|${e.ts}`));
        const merged = [...existing.events, ...s.events.filter((e) => !seen.has(`${e.kind}|${e.ts}`))];
        merged.sort((a, b) => eventTime(a) - eventTime(b));
        (existing as PersistentSession).events = merged;
        (existing as PersistentSession).status = s.status;
      } else {
        byId.set(s.id, s);
      }
    }
    return [...byId.values()].sort((a, b) => {
      const at = a.events[0] ? eventTime(a.events[0]) : 0;
      const bt = b.events[0] ? eventTime(b.events[0]) : 0;
      return bt - at;
    });
  }, [persistentSessions, liveSessions]);

  const kindStats = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of allSessions) counts.set(s.kind, (counts.get(s.kind) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => {
      const ai = KIND_ORDER.indexOf(a[0]);
      const bi = KIND_ORDER.indexOf(b[0]);
      if (ai >= 0 || bi >= 0) return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
      return a[0].localeCompare(b[0]);
    });
  }, [allSessions]);

  const kindLabel = useCallback((kind: string) => {
    if (!KNOWN_LOG_KIND_SET.has(kind)) return kind;
    return t(`logViewer.kind${kind.charAt(0).toUpperCase()}${kind.slice(1)}`);
  }, [t]);

  const statusLabel = (s: string) => (s === "success" ? t("logViewer.statusSuccess") : s === "failure" ? t("logViewer.statusFailure") : t("logViewer.statusRunning"));
  const statusClass = (s: string) => (s === "failure" ? "is-failure" : s === "success" ? "is-success" : "is-running");

  const sessionSearchText = useCallback((s: LogSession) => {
    const parts: string[] = [s.id, s.kind, kindLabel(s.kind), statusLabel(s.status)];
    for (const e of s.events) {
      parts.push(e.kind, e.label ?? "", e.tool ?? "", e.rpc ?? "", e.error ?? "", e.note ?? "", e.dataId ?? "", e.group ?? "", eventLocator(e));
      if (e.operation) parts.push(JSON.stringify(e.operation));
      if (e.target) parts.push(e.target.name ?? "", e.target.dataId ?? "", e.target.connId ?? "");
    }
    return parts.join(" ").toLowerCase();
  }, [kindLabel]);

  const sessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allSessions.filter((s) => {
      if (filterKind && s.kind !== filterKind) return false;
      if (!q) return true;
      return sessionSearchText(s).includes(q);
    });
  }, [allSessions, filterKind, searchQuery, sessionSearchText]);

  const pageCount = Math.max(1, Math.ceil(sessions.length / pageSize));
  const safePage = Math.min(page, pageCount);
  useEffect(() => { setPage(1); }, [filterKind, searchQuery, pageSize]);
  const pagedSessions = sessions.slice((safePage - 1) * pageSize, safePage * pageSize);
  const selected = pagedSessions.find((s) => s.id === expandedId) ?? null;
  const selectedJson = selected ? selected.events.map((e) => JSON.stringify(e)).join("\n") : "";
  const jsonlRef = useRef<HTMLPreElement>(null);
  useScrollResetOnContentChange(jsonlRef, [selected?.id ?? ""]);
  const resetRef = useScrollResetRef([selected?.id ?? ""]);

  useEffect(() => {
    setOpenEvents(new Set());
  }, [expandedId]);

  const toggleExpand = (id: string) => setExpandedId((cur) => (cur === id ? null : id));
  const clearFilters = () => { setFilterKind(""); setSearchQuery(""); };
  const expandAll = (count: number) => setOpenEvents(new Set(Array.from({ length: count }, (_, i) => i)));

  const renderDetail = (s: LogSession) => {
    const first = s.events[0];
    const single = s.events.length === 1;
    const title = single ? t("logViewer.eventDetail") : t("logViewer.sessionDetail");
    const paramEntries = single && first.operation ? Object.entries(first.operation) : [];
    const summaryCells = single
      ? first.tool
        ? [
            [t("logViewer.detailTool"), first.tool, true],
            [t("logViewer.detailTarget"), sessionTarget(s.events), false],
            [t("logViewer.detailDuration"), typeof first.durationMs === "number" ? `${first.durationMs} ms` : "—", false],
            [t("logViewer.detailRemote"), first.remote || "—", false],
          ]
        : [
            [t("logViewer.detailKind"), first.kind, true],
            [t("logViewer.detailTarget"), sessionTarget(s.events), false],
            [t("logViewer.detailStatus"), statusLabel(s.status), false],
            [t("logViewer.detailSession"), s.id, false],
          ]
      : [
          [t("logViewer.detailTarget"), sessionHeadline(s.events, s.id), true],
          [t("logViewer.detailTarget"), sessionTarget(s.events), false],
          [t("logViewer.detailEvents"), `${s.events.length} ${t("logViewer.eventCountUnit")}`, false],
          [t("logViewer.detailDuration"), formatElapsed(sessionElapsedMs(s.events)), false],
        ];
    return (
      <div className="log-table-detail">
        <div className="log-table-detail-head">
          <strong className="log-table-detail-title">{title}</strong>
          <span className="log-table-chip log-table-chip-scope">scope {s.kind}</span>
          {s.kind !== "compare" && s.kind !== "audit" && s.kind !== "apply" ? <span className="log-table-chip">{s.events.length === 1 && first.tool ? first.tool : s.id}</span> : <span className="log-table-chip">{s.id}</span>}
          <span className={`log-table-chip ${statusClass(s.status)}`}>{statusLabel(s.status)}</span>
          <span className="log-table-detail-actions">
            <CopyButton text={s.events.map((e) => JSON.stringify(e)).join("\n")} label={t("logViewer.copyJson")} />
            {!single && (
              <>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => expandAll(s.events.length)}>{t("logViewer.expandAll")}</button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpenEvents(new Set())}>{t("logViewer.collapseAll")}</button>
              </>
            )}
          </span>
        </div>
        <div className="log-table-detail-summary">
          {summaryCells.map(([label, value, accent], index) => (
            <div className={`log-table-detail-cell${index > 0 ? " has-sep" : ""}`} key={`${label}-${index}`}>
              <span className="log-table-detail-label">{label}</span>
              <span className={`log-table-detail-value${accent ? " is-accent" : ""}`} title={String(value)}>{value}</span>
            </div>
          ))}
        </div>
        {paramEntries.length > 0 && (
          <>
            <div className="log-table-params-head">
              <span>{t("logViewer.paramsLabel")}</span>
              <span>{t("logViewer.paramsNote")}</span>
            </div>
            <div className="log-table-params-grid">
              {paramEntries.map(([key, value]) => (
                <div className="log-table-param-cell" key={key}>
                  <span className="log-table-param-key">{key}</span>
                  <span className="log-table-param-value">{typeof value === "object" ? JSON.stringify(value) : String(value)}</span>
                </div>
              ))}
            </div>
          </>
        )}
        {!single && (
          <div className="log-table-timeline-wrap">
            <div className="log-table-timeline-title">
              <span>{t("logViewer.timeline")} · {s.events.length} {t("logViewer.eventCountUnit")}</span>
              <span>{t("logViewer.timelineHint")}</span>
            </div>
            <div className="log-table-timeline-list">
              {s.events.map((e, index) => {
                const carriesValue = Boolean(e.item) && (e.item?.sourceValue !== undefined || e.item?.targetValue !== undefined || e.item?.afterValue !== undefined);
                if (!showContent && carriesValue) return null;
                const locator = eventLocator(e);
                const metric = diffMetric([e]);
                return (
                  <details
                    key={index}
                    className={`log-event ${eventToneClass(e)}${openEvents.has(index) ? " is-open" : ""}`}
                    open={openEvents.has(index)}
                    onToggle={(event) => {
                      const isOpen = (event.currentTarget as HTMLDetailsElement).open;
                      setOpenEvents((prev) => {
                        if (prev.has(index) === isOpen) return prev;
                        const next = new Set(prev);
                        if (isOpen) next.add(index);
                        else next.delete(index);
                        return next;
                      });
                    }}
                  >
                    <summary>
                      <span className="log-event-ts">{formatClock(e.ts)}</span>
                      <span className="log-event-dot" aria-hidden="true">●</span>
                      <span className="log-event-kind" title={e.kind}>{e.kind}</span>
                      {locator ? <span className="log-event-loc" title={locator}>{locator}</span> : null}
                      {e.direction ? <span className="log-event-dir" title={e.direction}>{e.direction}</span> : null}
                      {metric ? <span className="log-event-metric">{metric}</span> : null}
                      {e.error ? <span className="log-event-error" title={e.error}>{e.error}</span> : null}
                    </summary>
                    <pre className="log-event-payload" tabIndex={0} role="region" aria-label={t("logViewer.eventPayload")} ref={resetRef}>{JSON.stringify(e, null, 2)}</pre>
                  </details>
                );
              })}
            </div>
          </div>
        )}
        <div className="log-table-detail-foot">
          <span className="log-table-detail-safe">{t("logViewer.safetyNote")}</span>
          <span className="log-table-detail-sid">{single && first.tool ? `session ${s.id}` : `session ${s.id}`}</span>
        </div>
        <details className="log-raw">
          <summary>{t("logViewer.rawEvents")}</summary>
          <pre className="log-jsonl" tabIndex={0} role="region" aria-label={t("logViewer.rawEvents")} ref={jsonlRef}>{selectedJson}</pre>
        </details>
      </div>
    );
  };

  const hasRows = sessions.length > 0;
  const visibleStart = hasRows ? (safePage - 1) * pageSize + 1 : 0;
  const visibleEnd = hasRows ? Math.min(safePage * pageSize, sessions.length) : 0;
  const pageNumbers = Array.from({ length: pageCount }, (_, i) => i + 1).filter((n) => n === 1 || n === pageCount || Math.abs(n - safePage) <= 1);

  return (
    <div className="page-surface data-page log-viewer log-viewer-table-page dm-redesign">
      <div className="page-header log-table-page-header">
        <div>
          <h3>{t("app.logViewer")}</h3>
          <div className="page-subtitle">{t("logViewer.subtitle")}</div>
        </div>
        <div className="page-actions log-table-header-actions">
          <span className="log-table-total-pill">{t("logViewer.totalRecords", { count: allSessions.length })}</span>
          <button className="btn btn-ghost btn-sm" onClick={() => void refresh()} disabled={refreshing}>
            <BusyLabel busy={refreshing} idle={t("logViewer.refresh")} busyText={t("logViewer.refreshing")} />
          </button>
        </div>
      </div>

      <div className="log-table-toolbar">
        <div className="log-table-filter-tabs" role="group" aria-label={t("logViewer.filterLabel")}>
          <button type="button" className={`log-table-tab${filterKind === "" ? " is-active" : ""}`} aria-pressed={filterKind === ""} onClick={() => setFilterKind("")}>
            <span>{t("logViewer.allKinds")}</span><span className="log-table-tab-count">{allSessions.length}</span>
          </button>
          {kindStats.map(([kind, count]) => (
            <button key={kind} type="button" className={`log-table-tab${filterKind === kind ? " is-active" : ""}`} aria-pressed={filterKind === kind} onClick={() => setFilterKind((cur) => (cur === kind ? "" : kind))}>
              <span>{kindLabel(kind)}</span><span className="log-table-tab-count">{count}</span>
            </button>
          ))}
        </div>
        <div className="log-table-search">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
          <input type="search" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} aria-label={t("logViewer.searchLabel")} placeholder={t("logViewer.searchPlaceholder")} spellCheck={false} />
        </div>
        <label className="log-table-show-toggle">
          <input type="checkbox" checked={showContent} onChange={(e) => setShowContent(e.target.checked)} />
          <span>{t("logViewer.showContent")}</span>
        </label>
      </div>

      <div className="log-table-table-card">
        <table className="log-table-log-table">
          <thead>
            <tr>
              <th className="log-table-col-time">{t("logViewer.colTime")}</th>
              <th className="log-table-col-status">{t("logViewer.colStatus")}</th>
              <th className="log-table-col-type">{t("logViewer.colType")}</th>
              <th className="log-table-col-event">{t("logViewer.colEvent")}</th>
              <th className="log-table-col-target">{t("logViewer.colTarget")}</th>
              <th className="log-table-col-metric">{t("logViewer.colMetric")}</th>
              <th className="log-table-col-chevron" aria-label={t("logViewer.colExpand")} />
            </tr>
          </thead>
          <tbody>
            {pagedSessions.map((s) => {
              const isOpen = expandedId === s.id;
              const firstTs = s.events[0]?.ts ?? s.startedAt;
              const sub = sessionDetailText(s, t);
              return (
                <Fragment key={s.id}>
                  <tr
                    role="button"
                    className={`log-table-row${isOpen ? " is-open" : ""}`}
                    onClick={() => toggleExpand(s.id)}
                    {...clickableRowProps(() => toggleExpand(s.id), { selected: isOpen })}
                    aria-expanded={isOpen}
                    data-session-id={s.id}
                  >
                    <td className="log-table-cell-time"><span className="log-table-time">{formatClock(firstTs)}</span><span className="log-table-date" title={`${formatDateTime(firstTs)} · ${formatListTime(firstTs, { seconds: false })}`}>{formatDateTime(firstTs).slice(0, 10)}</span></td>
                    <td className="log-table-cell-status"><span className={`log-table-status ${statusClass(s.status)}`}>{statusLabel(s.status)}</span></td>
                    <td className="log-table-cell-type"><span className="log-table-kind-wrap"><span className="log-table-kind-dot" data-kind={s.kind} aria-hidden="true" /><span className="log-table-kind" data-kind={s.kind}>{kindLabel(s.kind)}</span></span></td>
                    <td className="log-table-cell-event"><span className="log-table-event-title">{sessionHeadline(s.events, s.id)}</span>{sub.text && <span className={`log-table-event-sub${sub.error ? " is-error" : ""}`}>{sub.text}</span>}</td>
                    <td className="log-table-cell-target">{sessionTarget(s.events)}</td>
                    <td className="log-table-cell-metric">{sessionMetricCell(s, t)}</td>
                    <td className="log-table-cell-chevron" aria-hidden="true">{isOpen ? "⌃" : "›"}</td>
                  </tr>
                  {isOpen && (
                    <tr className="log-table-expanded-row">
                      <td colSpan={7}>{renderDetail(s)}</td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
        {!hasRows && (
          <div className="log-table-empty-state">
            <div className="log-table-empty-icon" aria-hidden="true">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5M8.5 8.5l5 5M13.5 8.5l-5 5" /></svg>
            </div>
            {allSessions.length === 0 ? (
              <>
                <strong>{t("logViewer.empty")}</strong>
                <span>{t("logViewer.emptyHint")}</span>
                {!persistAvailable && <span>{t("logViewer.webModeNote")}</span>}
                <div className="log-table-empty-actions"><button type="button" className="btn btn-ghost btn-sm" onClick={() => void refresh()}>{t("logViewer.refresh")}</button></div>
              </>
            ) : (
              <>
                <strong>{t("logViewer.emptyFiltered")}</strong>
                <span>{t("logViewer.emptyFilterDesc", { kind: filterKind ? kindLabel(filterKind) : t("logViewer.allKinds"), query: searchQuery.trim() || "—" })}</span>
                <span>{t("logViewer.emptyFilterHint", { count: allSessions.length })}</span>
                <div className="log-table-empty-actions">
                  <button type="button" className="btn btn-primary btn-sm" onClick={clearFilters}>{t("logViewer.clearFilters")}</button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void refresh()}>{t("logViewer.refresh")}</button>
                </div>
              </>
            )}
          </div>
        )}
        <div className="log-table-table-footer">
          {hasRows ? (
            <span>{t("logViewer.pageSummary", { start: visibleStart, end: visibleEnd, count: sessions.length })}</span>
          ) : (
            <span>{t("logViewer.filteredFooter", { total: allSessions.length })}</span>
          )}
          {hasRows && (
            <div className="log-table-pagination">
              <label className="log-table-page-size">
                <select value={pageSize} onChange={(e) => setPageSize(Number(e.target.value))} aria-label={t("logViewer.pageSize")}>
                  {[20, 50, 100].map((n) => <option key={n} value={n}>{t("logViewer.perPage", { count: n })}</option>)}
                </select>
              </label>
              <button type="button" className="log-table-page-btn" aria-label={t("logViewer.prevPage")} disabled={safePage <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>‹</button>
              {pageNumbers.map((n, idx) => (
                <Fragment key={n}>
                  {idx > 0 && n - pageNumbers[idx - 1] > 1 && <span className="log-table-page-gap">…</span>}
                  <button type="button" className={`log-table-page-btn${n === safePage ? " is-active" : ""}`} aria-current={n === safePage ? "page" : undefined} aria-label={t("logViewer.pageN", { n })} onClick={() => setPage(n)}>{n}</button>
                </Fragment>
              ))}
              <button type="button" className="log-table-page-btn" aria-label={t("logViewer.nextPage")} disabled={safePage >= pageCount} onClick={() => setPage((p) => Math.min(pageCount, p + 1))}>›</button>
            </div>
          )}
          {!hasRows && filterKind && <span className="log-table-footer-note">{t("logViewer.filterNotAudited")}</span>}
        </div>
      </div>
    </div>
  );
}
