import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRememberedState, useScrollMemory } from "../lib/viewState";
import { busyProps } from "../lib/busyRegion";
import { formatBytes } from "../lib/formatBytes";
import { formatDateTime } from "../lib/formatDateTime";
import { useTranslation } from "../i18n";
import { listSnapshots, deleteSnapshot, type ConfigSnapshot, type Snapshot } from "../api/snapshot";
import {
  importSnapshotWebDAVPackage,
  listSnapshotWebDAVPackages,
  testSnapshotWebDAV,
  uploadSnapshotWebDAVPackage,
  type RemoteSnapshotWebDAVPackage,
} from "../api/snapshotWebDAV";
import { getSnapshotStats, formatSnapshotName, formatTime } from "../lib/snapshot";
import { sortSnapshots, type SnapshotSortOrder } from "../lib/snapshotSort";
import { snapshotConnectionId, snapshotNamespaceForDiff } from "../lib/snapshotConnection";
import { reportError } from "../lib/errorCenter";
import { clickableRowProps } from "../lib/clickableRow";
import { toast } from "../lib/toast";
import { recordOperation } from "../store/operationHistory";
import { loadSnapshotWebDAVState, recordSnapshotWebDAVActivity, updateSnapshotWebDAVSettings } from "../store/snapshotWebDAV";
import { applyEntryRiskSummary, type ApplyEntryPayload, type ApplyEntryRef } from "../lib/applyEntry";
import ConfirmModal from "./ConfirmModal";
import CopyButton from "./CopyButton";
import InlineError from "./InlineError";
import PasswordField from "./PasswordField";
import { errorText } from "../lib/errorText";
import { useDialogFocus } from "../lib/useDialogFocus";
import { useOverlayDismiss } from "../lib/useOverlayDismiss";
import { EscapePriority, useEscape } from "../lib/useEscape";

function RequiredMark() {
  return (
    <span className="required-mark field-required-mark" aria-hidden="true">
      *
    </span>
  );
}

export interface BackupDiffJumpParams {
  snapshot: Snapshot;
  config: ConfigSnapshot;
  sourceConnectionId: string;
  sourceConnectionName: string;
  snapshotPath: string;
  namespace: string;
  group: string;
  dataId: string;
}

interface Props {
  onNavigateToDiff?: (params: BackupDiffJumpParams) => void;
  onStartApply?: (payload: ApplyEntryPayload) => void;
}

const DOCUMENT_KEY = "__document";
type SnapshotWebDAVBusy = "test" | "upload" | "list" | "import" | null;
type BackupPackageDialog = { kind: "upload" } | { kind: "import"; remote: RemoteSnapshotWebDAVPackage };

function snapshotSourceNamespace(snapshot: Pick<Snapshot, "source">): string {
  return snapshot.source.namespace || snapshot.source.namespaceId || "public";
}

function snapshotSourceLabel(snapshot: Pick<Snapshot, "source">): string {
  return `${snapshot.source.connectionName} · ${snapshotSourceNamespace(snapshot)}`;
}

/**
 * 排序按钮图标：手写 lucide 风格的 ArrowDownWideNarrow（最新在前 / 降序）与
 * ArrowUpNarrowWide（最早在前 / 升序）。项目未依赖图标库，沿用现有内联 SVG 做法。
 */
function SnapshotSortIcon({ order }: { order: SnapshotSortOrder }) {
  return (
    <svg
      className="backup-sort-toggle-icon"
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      data-sort-icon={order === "newest" ? "arrow-down-wide-narrow" : "arrow-up-narrow-wide"}
    >
      {order === "newest" ? (
        <>
          <path d="m3 16 4 4 4-4" />
          <path d="M7 20V4" />
          <path d="M11 4h10" />
          <path d="M11 8h7" />
          <path d="M11 12h4" />
        </>
      ) : (
        <>
          <path d="m3 8 4-4 4 4" />
          <path d="M7 4v16" />
          <path d="M11 12h4" />
          <path d="M11 16h7" />
          <path d="M11 20h10" />
        </>
      )}
    </svg>
  );
}

/** 备份管理视图：展示本地快照列表，支持查看、删除、对比。 */
function buildBackupApplyPayload(snapshot: Snapshot, config: ConfigSnapshot): ApplyEntryPayload {
  const namespace = snapshotNamespaceForDiff(snapshot);
  const displayNamespace = snapshotSourceNamespace(snapshot);
  const sourceRef: ApplyEntryRef = {
    provider: "local",
    connectionId: snapshotConnectionId(snapshot.id),
    namespace,
    group: config.group || "DEFAULT_GROUP",
    dataId: config.dataId,
    key: DOCUMENT_KEY,
  };
  const targetRef: ApplyEntryRef = {
    provider: "nacos",
    connectionId: snapshot.source.connectionId,
    namespace,
    group: config.group || "DEFAULT_GROUP",
    dataId: config.dataId,
    key: DOCUMENT_KEY,
  };
  const item = {
    ...targetRef,
    sourceRef,
    targetRef,
  };

  return {
    sourceType: "backup",
    scope: "config",
    source: {
      provider: "local",
      connectionId: snapshotConnectionId(snapshot.id),
      connectionName: snapshot.name || snapshot.id,
      namespace,
      label: `${snapshot.name || snapshot.id} / ${displayNamespace}`,
    },
    target: {
      provider: "nacos",
      connectionId: snapshot.source.connectionId,
      connectionName: snapshot.source.connectionName,
      namespace,
      label: `${snapshot.source.connectionName} / ${displayNamespace}`,
    },
    items: [item],
    rangeSummary: applyEntryRiskSummary([item]),
    origin: {
      mode: "backup",
      returnMode: "backup",
    },
  };
}

export default function BackupView({ onNavigateToDiff, onStartApply }: Props) {
  const { t } = useTranslation();
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 切 Tab 不再丢：选中的快照与列表滚动位置记在 lib/viewState（R27）。
  // 注意只记这两样——打包密码 packagePassword 是敏感输入，绝不进记忆层。
  const [selectedSnapshot, setSelectedSnapshot] = useRememberedState<Snapshot | null>("backup.selectedSnapshot", null);
  const listScroll = useScrollMemory("backup.scroll.list", snapshots.length);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  // 展示顺序只活在本次挂载：首次进入默认最新在前，用户切换后在本次挂载期间保持，
  // 不写后端/设置；重新挂载回到默认。排序不改 snapshots 数据本身。
  const [snapshotSortOrder, setSnapshotSortOrder] = useState<SnapshotSortOrder>("newest");
  // loadSnapshots 的引用稳定（useEffect 依赖它），用 ref 读取当前排序供「补选」用。
  const snapshotSortOrderRef = useRef<SnapshotSortOrder>("newest");
  const [webdavDrawerOpen, setWebdavDrawerOpen] = useState(false);
  const [packageDialog, setPackageDialog] = useState<BackupPackageDialog | null>(null);
  const [snapshotWebDAV, setSnapshotWebDAV] = useState(() => loadSnapshotWebDAVState().webdav);
  const [packagePassword, setPackagePassword] = useState("");
  const [remoteSnapshots, setRemoteSnapshots] = useState<RemoteSnapshotWebDAVPackage[]>([]);
  const [snapshotWebDAVBusy, setSnapshotWebDAVBusy] = useState<SnapshotWebDAVBusy>(null);
  const [snapshotWebDAVError, setSnapshotWebDAVError] = useState<string | null>(null);
  const [snapshotWebDAVStatus, setSnapshotWebDAVStatus] = useState<string | null>(null);

  const loadSnapshots = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listSnapshots();
      setSnapshots(list || []);
      // 首次加载/刷新后若当前选中项已不存在，补选当前展示顺序下的第一条（默认即最新一条）。
      const ordered = sortSnapshots(list || [], snapshotSortOrderRef.current);
      setSelectedSnapshot((current) => (current && list?.some((snap) => snap.id === current.id) ? current : (ordered[0] ?? null)));
    } catch (e) {
      const msg = errorText(e);
      setError(msg);
      reportError({ title: t("backup.loadFailed"), message: msg, detail: msg });
    } finally {
      setLoading(false);
    }
    // setSelectedSnapshot 来自 lib/viewState 的 hook，引用本身稳定，但 eslint 认不出来，显式列进依赖
  }, [setSelectedSnapshot, t]);

  useEffect(() => {
    void loadSnapshots();
  }, [loadSnapshots]);

  const handleDelete = useCallback(
    async (id: string) => {
      const deletingSnapshot = snapshots.find((snap) => snap.id === id) ?? null;
      try {
        await deleteSnapshot(id);
        if (deletingSnapshot) {
          recordOperation({
            type: "snapshot_delete",
            result: "success",
            connectionId: deletingSnapshot.source.connectionId,
            connectionName: deletingSnapshot.source.connectionName,
            namespace: snapshotSourceNamespace(deletingSnapshot),
            group: "*",
            dataId: "*",
            rollbackable: false,
            rollbackReason: "operationHistory.rollbackSnapshotOnly",
            resourceId: deletingSnapshot.id,
            resourceName: formatSnapshotName(deletingSnapshot),
          });
        }
        toast(t("backup.deleted"), "success");
        void loadSnapshots();
        if (selectedSnapshot?.id === id) {
          setSelectedSnapshot(null);
        }
      } catch (e) {
        const msg = errorText(e);
        if (deletingSnapshot) {
          recordOperation({
            type: "snapshot_delete",
            result: "failure",
            connectionId: deletingSnapshot.source.connectionId,
            connectionName: deletingSnapshot.source.connectionName,
            namespace: snapshotSourceNamespace(deletingSnapshot),
            group: "*",
            dataId: "*",
            rollbackable: false,
            rollbackReason: "operationHistory.rollbackOnlySuccess",
            resourceId: deletingSnapshot.id,
            resourceName: formatSnapshotName(deletingSnapshot),
            error: msg,
          });
        }
        reportError({ title: t("backup.deleteFailed"), message: msg, detail: msg });
      }
      setShowDeleteConfirm(null);
    },
    [loadSnapshots, selectedSnapshot, setSelectedSnapshot, snapshots, t]
  );

  const currentSnapshotWebDAVTarget = useCallback(() => {
    const next = updateSnapshotWebDAVSettings({
      ...snapshotWebDAV,
      enabled: true,
      passwordSecretRef: snapshotWebDAV.password ? undefined : snapshotWebDAV.passwordSecretRef,
    });
    setSnapshotWebDAV(next.webdav);
    return next.webdav;
  }, [snapshotWebDAV]);

  const saveSnapshotWebDAVTarget = () => {
    const target = currentSnapshotWebDAVTarget();
    setSnapshotWebDAVStatus(t("backup.webdavSaved"));
    setSnapshotWebDAVError(null);
    toast(t("backup.webdavSaved"), "success");
    return target;
  };

  const requireSnapshotWebDAVTarget = () => {
    const target = currentSnapshotWebDAVTarget();
    if (!target.url.trim()) {
      const message = t("backup.webdavUrlRequired");
      setSnapshotWebDAVError(message);
      return null;
    }
    return target;
  };

  const requirePackagePassword = () => {
    if (!packagePassword.trim()) {
      const message = t("backup.packagePasswordRequired");
      setSnapshotWebDAVError(message);
      return false;
    }
    return true;
  };

  const testSnapshotWebDAVTarget = async () => {
    const target = requireSnapshotWebDAVTarget();
    if (!target) return;
    setSnapshotWebDAVBusy("test");
    setSnapshotWebDAVError(null);
    try {
      await testSnapshotWebDAV(target);
      recordSnapshotWebDAVActivity({ type: "test", status: "success", target: target.url, message: t("backup.webdavTestPassed") });
      setSnapshotWebDAVStatus(t("backup.webdavTestPassed"));
      toast(t("backup.webdavTestPassed"), "success");
    } catch (e) {
      const message = errorText(e);
      recordSnapshotWebDAVActivity({ type: "test", status: "failure", target: target.url, message });
      setSnapshotWebDAVError(message);
      reportError({ title: t("backup.webdavOperationFailed"), message, detail: message });
    } finally {
      setSnapshotWebDAVBusy(null);
    }
  };

  const refreshRemoteSnapshots = async () => {
    const target = requireSnapshotWebDAVTarget();
    if (!target) return;
    setSnapshotWebDAVBusy("list");
    setSnapshotWebDAVError(null);
    try {
      const list = await listSnapshotWebDAVPackages(target);
      const visible = list.filter((item) => item.name.toLowerCase().endsWith(".cssnapshot"));
      setRemoteSnapshots(visible);
      recordSnapshotWebDAVActivity({
        type: "list",
        status: "success",
        target: target.rootPath,
        message: t("backup.remoteSnapshotsLoaded"),
      });
      setSnapshotWebDAVStatus(t("backup.remoteSnapshotsLoaded"));
    } catch (e) {
      const message = errorText(e);
      recordSnapshotWebDAVActivity({ type: "list", status: "failure", target: target.rootPath, message });
      setSnapshotWebDAVError(message);
      reportError({ title: t("backup.webdavOperationFailed"), message, detail: message });
    } finally {
      setSnapshotWebDAVBusy(null);
    }
  };

  const uploadSelectedSnapshot = async (): Promise<boolean> => {
    if (!selectedSnapshot) return false;
    const target = requireSnapshotWebDAVTarget();
    if (!target || !requirePackagePassword()) return false;
    setSnapshotWebDAVBusy("upload");
    setSnapshotWebDAVError(null);
    try {
      const remote = await uploadSnapshotWebDAVPackage(target, selectedSnapshot.id, packagePassword);
      setRemoteSnapshots((current) => [remote, ...current.filter((item) => item.path !== remote.path)]);
      recordSnapshotWebDAVActivity({ type: "upload", status: "success", target: remote.path, message: t("backup.snapshotUploaded") });
      setSnapshotWebDAVStatus(t("backup.snapshotUploaded"));
      toast(t("backup.snapshotUploaded"), "success");
      return true;
    } catch (e) {
      const message = errorText(e);
      recordSnapshotWebDAVActivity({ type: "upload", status: "failure", target: selectedSnapshot.id, message });
      setSnapshotWebDAVError(message);
      reportError({ title: t("backup.webdavOperationFailed"), message, detail: message });
      return false;
    } finally {
      setSnapshotWebDAVBusy(null);
    }
  };

  const importRemoteSnapshot = async (remote: RemoteSnapshotWebDAVPackage): Promise<boolean> => {
    const target = requireSnapshotWebDAVTarget();
    if (!target || !requirePackagePassword()) return false;
    setSnapshotWebDAVBusy("import");
    setSnapshotWebDAVError(null);
    try {
      const imported = await importSnapshotWebDAVPackage(target, remote.path, packagePassword);
      recordSnapshotWebDAVActivity({ type: "import", status: "success", target: remote.path, message: t("backup.snapshotImported") });
      setSnapshotWebDAVStatus(t("backup.snapshotImported"));
      toast(t("backup.snapshotImported"), "success");
      await loadSnapshots();
      setSelectedSnapshot(imported);
      return true;
    } catch (e) {
      const message = errorText(e);
      recordSnapshotWebDAVActivity({ type: "import", status: "failure", target: remote.path, message });
      setSnapshotWebDAVError(message);
      reportError({ title: t("backup.webdavOperationFailed"), message, detail: message });
      return false;
    } finally {
      setSnapshotWebDAVBusy(null);
    }
  };

  const packageBusy = snapshotWebDAVBusy === "upload" || snapshotWebDAVBusy === "import";

  const openUploadDialog = () => {
    if (!selectedSnapshot) return;
    setPackagePassword("");
    setSnapshotWebDAVError(null);
    setPackageDialog({ kind: "upload" });
  };

  const openImportDialog = (remote: RemoteSnapshotWebDAVPackage) => {
    setPackagePassword("");
    setSnapshotWebDAVError(null);
    setPackageDialog({ kind: "import", remote });
  };

  const closePackageDialog = () => {
    if (packageBusy) return;
    setPackageDialog(null);
    setPackagePassword("");
    setSnapshotWebDAVError(null);
  };

  const confirmPackageDialog = async () => {
    if (!packageDialog) return;
    const ok = packageDialog.kind === "upload" ? await uploadSelectedSnapshot() : await importRemoteSnapshot(packageDialog.remote);
    if (ok) {
      setPackageDialog(null);
      setPackagePassword("");
      setSnapshotWebDAVError(null);
    }
  };

  const packageModalRef = useRef<HTMLDivElement>(null);
  const packageOverlayDismiss = useOverlayDismiss(closePackageDialog);
  useDialogFocus({ active: packageDialog !== null, containerRef: packageModalRef });
  useEscape(packageDialog !== null, closePackageDialog, EscapePriority.confirm);

  const selectedStats = selectedSnapshot ? getSnapshotStats(selectedSnapshot) : null;
  const jumpToDiff = (snapshot: Snapshot, config: ConfigSnapshot) => {
    if (!onNavigateToDiff) return;
    onNavigateToDiff({
      snapshot,
      config,
      sourceConnectionId: snapshot.source.connectionId,
      sourceConnectionName: snapshot.source.connectionName,
      snapshotPath: snapshot.path,
      namespace: snapshotNamespaceForDiff(snapshot),
      group: config.group || "DEFAULT_GROUP",
      dataId: config.dataId,
    });
  };
  const startApply = (snapshot: Snapshot, config: ConfigSnapshot) => {
    onStartApply?.(buildBackupApplyPayload(snapshot, config));
  };

  const normalizedQuery = searchQuery.trim().toLowerCase();
  // 先按当前选定顺序排好，再套搜索过滤：过滤只做筛选，不改变相对顺序。
  const sortedSnapshots = useMemo(() => sortSnapshots(snapshots, snapshotSortOrder), [snapshots, snapshotSortOrder]);
  const visibleSnapshots = normalizedQuery
    ? sortedSnapshots.filter((snap) => {
        const haystack = [
          formatSnapshotName(snap),
          snap.source?.connectionName ?? "",
          snap.source?.namespace ?? "",
          snap.source?.namespaceId ?? "",
        ]
          .join(" ")
          .toLowerCase();
        return haystack.includes(normalizedQuery);
      })
    : sortedSnapshots;

  const toggleSnapshotSortOrder = () => {
    const next: SnapshotSortOrder = snapshotSortOrderRef.current === "newest" ? "oldest" : "newest";
    snapshotSortOrderRef.current = next;
    setSnapshotSortOrder(next);
  };
  const sortActionLabel = snapshotSortOrder === "newest" ? t("backup.sortToOldest") : t("backup.sortToNewest");
  const sortVisibleLabel = snapshotSortOrder === "newest" ? t("backup.sortNewestFirst") : t("backup.sortOldestFirst");

  return (
    <div className="page-surface data-page backup-view dm-redesign" {...busyProps(loading)}>
      <div className="page-header">
        <div>
          <h3>{t("app.backup")}</h3>
          <div className="page-subtitle">
            {snapshots.length > 0 ? t("backup.snapshotCount", { count: snapshots.length }) : t("backup.pageSubtitle")}
          </div>
        </div>
        <div className="page-actions data-summary">
          <button type="button" className="btn btn-ghost btn-sm backup-webdav-open" onClick={() => setWebdavDrawerOpen(true)}>
            {t("backup.webdavEntry")}
          </button>
          <span className="data-pill">
            {t("backup.totalConfigs", { count: snapshots.reduce((sum, snap) => sum + (snap.configs?.length ?? 0), 0) })}
          </span>
          <button className="btn btn-ghost btn-sm" onClick={loadSnapshots} disabled={loading} title={t("backup.refresh")}>
            ⟳ {t("backup.refresh")}
          </button>
        </div>
      </div>

      {error && <InlineError title={t("backup.loadFailed")} message={error} />}

      {loading && (
        <div className="pad-msg" role="status" aria-live="polite">
          {t("common.loading")}
        </div>
      )}

      {!loading && !error && snapshots.length === 0 && (
        <div className="data-empty-state page-empty">
          <div>{t("backup.empty")}</div>
          <span>{t("backup.emptyHint")}</span>
        </div>
      )}

      {snapshots.length > 0 && (
        <div className="data-split backup-content">
          <div className="data-list backup-list" ref={listScroll.ref} onScroll={listScroll.onScroll}>
            <div className="backup-search-row">
              <input
                type="text"
                className="backup-search-input"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t("backup.searchPlaceholder")}
                aria-label={t("backup.searchPlaceholder")}
              />
              <button
                type="button"
                className="backup-sort-toggle"
                onClick={toggleSnapshotSortOrder}
                aria-label={sortActionLabel}
                title={sortActionLabel}
                aria-pressed={snapshotSortOrder === "oldest"}
                data-sort-order={snapshotSortOrder}
              >
                <SnapshotSortIcon order={snapshotSortOrder} />
                <span className="backup-sort-toggle-label">{sortVisibleLabel}</span>
              </button>
            </div>
            {visibleSnapshots.length === 0 && (
              <div className="backup-search-empty" role="status">
                <span>{t("backup.searchEmpty")}</span>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSearchQuery("")}>
                  {t("backup.clearSearch")}
                </button>
              </div>
            )}
            {visibleSnapshots.map((snap) => {
              const stats = getSnapshotStats(snap);
              const isActive = selectedSnapshot?.id === snap.id;
              return (
                <div
                  key={snap.id}
                  className={`data-list-item backup-item${isActive ? " active" : ""}`}
                  onClick={() => setSelectedSnapshot(snap)}
                  {...clickableRowProps(() => setSelectedSnapshot(snap), { role: "group", selected: isActive })}
                >
                  <span className="data-item-accent backup" />
                  <div className="backup-item-name" title={formatSnapshotName(snap)}>
                    {formatSnapshotName(snap)}
                  </div>
                  <div className="backup-item-meta">
                    <span className="backup-item-count">{t("backup.configCount", { count: stats.totalConfigs })}</span>
                    <span className="backup-item-time">{formatTime(snap.createdAt)}</span>
                  </div>
                  <div className="backup-item-source">{snapshotSourceLabel(snap)}</div>
                  {/* R80：这里不挂 .btn-sm——它的两条声明在这颗按钮上恒被
                      .backup-item-delete 覆盖，留着只会造出「同特异度赌文档顺序」的冲突。 */}
                  <button
                    className="btn btn-ghost backup-item-delete"
                    onClick={(e) => {
                      e.stopPropagation();
                      setShowDeleteConfirm(snap.id);
                    }}
                    title={t("backup.delete")}
                    aria-label={t("backup.delete")}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>

          {selectedSnapshot && (
            <div className="data-detail backup-detail">
              <div className="data-detail-header backup-detail-header">
                <div>
                  <div className="backup-detail-title-row">
                    <h3 className="data-detail-title backup-detail-title">{formatSnapshotName(selectedSnapshot)}</h3>
                    <span className="backup-local-chip">{t("backup.localChip")}</span>
                  </div>
                  <div className="data-detail-subtitle">{snapshotSourceLabel(selectedSnapshot)}</div>
                </div>
                <div className="backup-detail-actions">
                  <button type="button" className="btn btn-ghost btn-sm backup-detail-upload" onClick={openUploadDialog}>
                    {t("backup.uploadSelectedSnapshot")}
                  </button>
                  <CopyButton text={JSON.stringify(selectedSnapshot, null, 2)} label={t("backup.copySnapshot")} />
                </div>
              </div>

              <div className="backup-metrics backup-detail-info">
                <div className="backup-metric">
                  <span>{t("backup.configTotal")}</span>
                  <strong>{selectedStats?.totalConfigs ?? selectedSnapshot.configs?.length ?? 0}</strong>
                </div>
                <div className="backup-metric">
                  <span>{t("backup.groupsCount")}</span>
                  <strong>{selectedStats?.totalGroups ?? 0}</strong>
                </div>
                <div className="backup-metric">
                  <span>{t("backup.createdAt")}</span>
                  <strong className="backup-metric-small">{formatTime(selectedSnapshot.createdAt)}</strong>
                </div>
                <div className="backup-metric">
                  <span>{t("backup.sourceConnection")}</span>
                  <strong className="backup-metric-small">
                    {selectedSnapshot.source.connectionName} · {snapshotSourceNamespace(selectedSnapshot)}
                  </strong>
                </div>
              </div>

              <div className="backup-detail-configs">
                <div className="data-section-head">
                  <h4>{t("backup.configList")}</h4>
                  <span>{t("backup.configCount", { count: selectedSnapshot.configs?.length ?? 0 })}</span>
                </div>
                <div className="backup-configs-list">
                  {(selectedSnapshot.configs ?? []).map((cfg) => (
                    <div key={`${cfg.group}/${cfg.dataId}`} className="backup-config-item">
                      <div className="backup-config-main">
                        <span className="backup-config-dataid" title={cfg.dataId}>
                          {cfg.dataId}
                        </span>
                        <span className="backup-config-group">{cfg.group}</span>
                        <span className="backup-config-type">{cfg.configType}</span>
                      </div>
                      {onNavigateToDiff && (
                        <button
                          className="btn btn-ghost btn-sm backup-config-compare"
                          onClick={() => jumpToDiff(selectedSnapshot, cfg)}
                          disabled={!selectedSnapshot.path}
                          title={selectedSnapshot.path ? t("backup.compareWithCloud") : t("backup.snapshotPathMissing")}
                        >
                          {t("backup.compareWithCloud")}
                        </button>
                      )}
                      {onStartApply && (
                        <button className="btn btn-ghost btn-sm" onClick={() => startApply(selectedSnapshot, cfg)}>
                          {t("backup.startApply")}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {webdavDrawerOpen && (
        <div className="backup-drawer-layer">
          <button
            type="button"
            className="backup-drawer-scrim"
            aria-label={t("backup.webdavCloseScrim")}
            onClick={() => setWebdavDrawerOpen(false)}
          />
          <aside className="backup-drawer" role="region" aria-labelledby="backup-webdav-drawer-title" tabIndex={0}>
            <div className="backup-drawer-head">
              <div>
                <h4 id="backup-webdav-drawer-title" className="backup-drawer-title">
                  {t("backup.webdavDrawerTitle")}
                </h4>
                <span className="backup-drawer-subtitle">{t("backup.webdavDrawerSubtitle")}</span>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm backup-drawer-close"
                onClick={() => setWebdavDrawerOpen(false)}
                aria-label={t("backup.webdavClose")}
              >
                ✕
              </button>
            </div>

            <div className="backup-webdav-panel">
              <div className="data-section-head backup-webdav-head">
                <div>
                  <h4>{t("backup.webdavSettingsTitle")}</h4>
                </div>
                {snapshotWebDAVStatus && <span className="backup-webdav-status">{snapshotWebDAVStatus}</span>}
              </div>
              <p className="backup-required-hint">{t("backup.requiredHint")}</p>

              {snapshotWebDAVError && (
                <InlineError title={t("backup.webdavOperationFailed")} message={snapshotWebDAVError} extraClassName="backup-webdav-error" />
              )}

              <div className="backup-webdav-grid">
                <label className="field">
                  <span>
                    {t("backup.webdavUrl")}
                    <RequiredMark />
                  </span>
                  <input
                    type="text"
                    className="search-input"
                    aria-label={t("backup.webdavUrl")}
                    aria-required="true"
                    value={snapshotWebDAV.url}
                    onChange={(e) => setSnapshotWebDAV((current) => ({ ...current, url: e.target.value }))}
                  />
                </label>
                <label className="field">
                  <span>{t("backup.webdavUsername")}</span>
                  <input
                    type="text"
                    className="search-input"
                    value={snapshotWebDAV.username}
                    onChange={(e) => setSnapshotWebDAV((current) => ({ ...current, username: e.target.value }))}
                  />
                </label>
                <PasswordField
                  label={t("backup.webdavPassword")}
                  value={snapshotWebDAV.password}
                  name="snapshot-webdav-login-password"
                  autoComplete="current-password"
                  className="search-input"
                  onChange={(v) => setSnapshotWebDAV((current) => ({ ...current, password: v }))}
                />
                <label className="field">
                  <span>{t("backup.remoteFolder")}</span>
                  <input
                    type="text"
                    className="search-input"
                    value={snapshotWebDAV.rootPath}
                    onChange={(e) => setSnapshotWebDAV((current) => ({ ...current, rootPath: e.target.value }))}
                  />
                </label>
              </div>

              <div className="backup-webdav-actions">
                <button type="button" className="btn btn-ghost btn-sm" onClick={saveSnapshotWebDAVTarget}>
                  {t("backup.saveWebdavTarget")}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void testSnapshotWebDAVTarget()}
                  disabled={snapshotWebDAVBusy === "test"}
                >
                  {snapshotWebDAVBusy === "test" ? t("backup.testingWebdav") : t("backup.testWebdav")}
                </button>
              </div>

              <div className="data-section-head backup-webdav-head backup-webdav-remote-head">
                <div>
                  <h4>{t("backup.webdavListTitle")}</h4>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void refreshRemoteSnapshots()}
                  disabled={snapshotWebDAVBusy === "list"}
                >
                  {snapshotWebDAVBusy === "list" ? t("backup.refreshingRemote") : t("backup.refreshRemoteSnapshots")}
                </button>
              </div>

              <div className="backup-remote-list">
                {remoteSnapshots.length === 0 ? (
                  <div className="settings-empty">{t("backup.noRemoteSnapshots")}</div>
                ) : (
                  remoteSnapshots.map((remote) => (
                    <div key={remote.path} className="backup-remote-item">
                      <div className="backup-remote-main">
                        <strong>{remote.name}</strong>
                        <span>
                          {t("backup.remoteSnapshotMeta", {
                            provider: remote.provider || "-",
                            configCount: remote.configCount,
                            size: formatBytes(remote.size),
                            modifiedAt: formatDateTime(remote.modifiedAt, { fallback: "—" }),
                          })}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => openImportDialog(remote)}
                        disabled={snapshotWebDAVBusy === "import"}
                      >
                        {t("backup.importRemoteSnapshot", { name: remote.name })}
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          </aside>
        </div>
      )}

      {packageDialog && (
        <div className="modal-overlay backup-package-overlay" {...packageOverlayDismiss}>
          <div
            ref={packageModalRef}
            className="modal backup-package-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="backup-package-dialog-title"
          >
            <div className="modal-header">
              <h4 id="backup-package-dialog-title">
                {packageDialog.kind === "upload" ? t("backup.packageDialogUploadTitle") : t("backup.packageDialogImportTitle")}
              </h4>
              <button type="button" className="modal-x" onClick={closePackageDialog} aria-label={t("common.close")}>
                ✕
              </button>
            </div>
            <div className="modal-body backup-package-body">
              <p className="backup-package-desc">
                {packageDialog.kind === "upload" ? t("backup.packageDialogUploadDesc") : t("backup.packageDialogImportDesc")}
              </p>
              <p className="backup-required-hint">{t("backup.requiredHint")}</p>
              <div className="backup-package-summary">
                {packageDialog.kind === "upload" && selectedSnapshot ? (
                  <>
                    <strong>
                      {formatSnapshotName(selectedSnapshot)} · {t("backup.configCount", { count: selectedStats?.totalConfigs ?? 0 })}
                    </strong>
                    <span>
                      {t("backup.packageDialogUploadTarget", {
                        path: `${(snapshotWebDAV.rootPath || "/confscope/snapshots").replace(/\/+$/, "")}/${selectedSnapshot.name || selectedSnapshot.id}.cssnapshot`,
                      })}
                    </span>
                  </>
                ) : packageDialog.kind === "import" ? (
                  <>
                    <strong>{packageDialog.remote.name}</strong>
                    <span>{t("backup.packageDialogImportTarget", { path: packageDialog.remote.path })}</span>
                  </>
                ) : null}
              </div>
              <div className="backup-package-field">
                <PasswordField
                  label={t("backup.packagePassword")}
                  required
                  value={packagePassword}
                  name="snapshot-package-password"
                  autoComplete="new-password"
                  className="search-input"
                  onChange={setPackagePassword}
                />
              </div>
              {snapshotWebDAVError && <InlineError title={t("backup.webdavOperationFailed")} message={snapshotWebDAVError} />}
              <p className="backup-package-hint">{t("backup.packageDialogPasswordHint")}</p>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-ghost" onClick={closePackageDialog} disabled={packageBusy}>
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="btn btn-primary backup-package-confirm"
                onClick={() => void confirmPackageDialog()}
                disabled={packageBusy}
              >
                {packageDialog.kind === "upload"
                  ? snapshotWebDAVBusy === "upload"
                    ? t("backup.uploadingSnapshot")
                    : t("backup.packageDialogUploadConfirm")
                  : snapshotWebDAVBusy === "import"
                    ? t("backup.importingSnapshot")
                    : t("backup.packageDialogImportConfirm")}
              </button>
            </div>
          </div>
        </div>
      )}

      {showDeleteConfirm && (
        <ConfirmModal
          title={t("backup.deleteDialogTitle")}
          message={t("backup.deleteConfirm")}
          details={[t("backup.deleteDetailAffected"), t("backup.deleteDetailHistory"), t("backup.deleteDetailUnaffected")]}
          confirmLabel={t("common.delete")}
          cancelLabel={t("common.cancel")}
          onConfirm={() => handleDelete(showDeleteConfirm)}
          onCancel={() => setShowDeleteConfirm(null)}
        />
      )}
    </div>
  );
}
