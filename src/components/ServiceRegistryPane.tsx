import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "../i18n";
import {
  getServiceForConnection,
  diagnoseServiceRegistry,
  listServicesForConnection,
} from "../api/nacos";
import type { ServiceDetail, ServiceInstance } from "../api/serviceRegistry";
import type { Connection } from "../store/connections";
import { reportError } from "../lib/errorCenter";
import { errorText } from "../lib/errorText";
import { copyText } from "../lib/clipboard";
import { formatClock, formatDateTime } from "../lib/formatDateTime";

/**
 * 服务注册（只读）三列：服务 → 实例 → 节点详情。
 *
 * 为什么是三列而不是「列表 + 弹窗」：服务、实例、节点是同一件事往下钻的三层，
 * 用户要能同时看到「这个服务有几台」「这一台在哪个集群」再决定看哪台。
 * 三列保持同一屏，切换服务时右列只重置选中，不清空上下文。
 *
 * 只读是硬约束：不提供下线、改权重、改元数据。写注册中心没有回退路径，
 * 不是这个客户端该做的事（设计稿与 issue 都只要求「显示」）。
 */
interface ServiceRegistryPaneProps {
  conn: Connection;
  namespace: string;
  group?: string;
  supported: boolean;
  onOpenConfig?: (serviceName: string) => void;
}

export function ServiceRegistryPane({
  conn,
  namespace,
  group = "",
  supported,
  onOpenConfig,
}: ServiceRegistryPaneProps) {
  const { t } = useTranslation();
  const [keyword, setKeyword] = useState("");
  const [services, setServices] = useState<string[]>([]);
  // 服务所属分组：非 DEFAULT_GROUP 时列表要标出来，查实例也要用它。
  const [serviceGroups, setServiceGroups] = useState<Record<string, string>>({});
  // 列表行右侧的「健康/总数」摘要：Nacos catalog 与 MSE OpenAPI 会随服务列表一起带回。
  // 按组列的老接口没有这两项，此时不显示（而不是显示 0/0）。
  const [serviceCounts, setServiceCounts] = useState<Record<string, { healthy: number; total: number }>>({});
  const [selectedGroup, setSelectedGroup] = useState("");
  const [serviceTotal, setServiceTotal] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState("");
  const [selectedService, setSelectedService] = useState("");
  const [detail, setDetail] = useState<ServiceDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [selectedInstanceId, setSelectedInstanceId] = useState("");
  const [healthyOnly, setHealthyOnly] = useState(false);
  // 上次成功刷新的时刻：注册中心是别人在跑的服务，列表会变，
  // 用户需要知道「这一屏是什么时候的快照」，而不是对着可能过期的列表做判断。
  const [lastLoadedAt, setLastLoadedAt] = useState<number | null>(null);
  const requestSeq = useRef(0);

  const loadServices = useCallback(async () => {
    if (!supported) return;
    const seq = ++requestSeq.current;
    setListLoading(true);
    setListError("");
    try {
      const page = await listServicesForConnection(conn, namespace, group);
      if (seq !== requestSeq.current) return;
      setServices(page.names);
      const nextGroups: Record<string, string> = {};
      const nextCounts: Record<string, { healthy: number; total: number }> = {};
      (page.entries ?? []).forEach((entry) => {
        nextGroups[entry.name] = entry.group;
        if (typeof entry.healthyCount === "number" && typeof entry.instanceCount === "number") {
          nextCounts[entry.name] = { healthy: entry.healthyCount, total: entry.instanceCount };
        }
      });
      setServiceGroups(nextGroups);
      setServiceCounts(nextCounts);
      setServiceTotal(page.totalCount);
      setTruncated(page.truncated);
      setLastLoadedAt(Date.now());
    } catch (error) {
      if (seq !== requestSeq.current) return;
      const message = errorText(error);
      setServices([]);
      setServiceGroups({});
      setServiceCounts({});
      setListError(message);
      // 403 之类要留痕迹，而不是静默变成空列表。
      reportError({
        title: t("serviceRegistry.loadFailed"),
        message,
        source: t("serviceRegistry.tab"),
      });
    } finally {
      if (seq === requestSeq.current) setListLoading(false);
    }
  }, [conn, group, namespace, supported, t]);

  useEffect(() => {
    void loadServices();
  }, [loadServices]);

  // 换服务：清空实例选中与右列内容，但不重拉服务列表。
  useEffect(() => {
    if (!supported || !selectedService) {
      setDetail(null);
      setSelectedInstanceId("");
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError("");
    setSelectedInstanceId("");
    void (async () => {
      try {
        const next = await getServiceForConnection(
          conn,
          namespace,
          selectedGroup || group,
          selectedService,
          { healthyOnly }
        );
        if (cancelled) return;
        setDetail(next);
      } catch (error) {
        if (cancelled) return;
        const message = errorText(error);
        setDetail(null);
        setDetailError(message);
        reportError({
          title: t("serviceRegistry.detailFailed"),
          message,
          source: t("serviceRegistry.tab"),
        });
      } finally {
        if (!cancelled) setDetailLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [conn, namespace, group, selectedGroup, selectedService, healthyOnly, supported, t]);

  const visibleServices = useMemo(() => {
    const term = keyword.trim().toLowerCase();
    if (!term) return services;
    return services.filter((name) => name.toLowerCase().includes(term));
  }, [keyword, services]);

  const selectedInstance = useMemo<ServiceInstance | null>(() => {
    if (!detail) return null;
    return detail.instances.find((item, index) => instanceKey(item, index) === selectedInstanceId) ?? null;
  }, [detail, selectedInstanceId]);

  if (!supported) {
    return (
      <div className="svc-pane svc-pane-unsupported">
        <div className="pad-msg big">
          <strong>{t("serviceRegistry.unsupportedTitle")}</strong>
          <span className="svc-hint">{t("serviceRegistry.unsupportedHint")}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="svc-pane">
      <div className="svc-col svc-col-services">
        <div className="svc-col-head">
          <span>{t("serviceRegistry.columnService")}</span>
          <span className="svc-count">
            {truncated
              ? t("serviceRegistry.serviceCountTruncated", {
                  count: serviceTotal,
                  loaded: services.length,
                })
              : t("serviceRegistry.serviceCount", { count: serviceTotal })}
          </span>
        </div>
        <div className="svc-stamp">
          {lastLoadedAt
            ? t("serviceRegistry.refreshedAt", { time: formatClock(new Date(lastLoadedAt)) })
            : t("serviceRegistry.neverRefreshed")}
        </div>
        <div className="svc-search">
          <input
            type="search"
            className="search-input"
            value={keyword}
            placeholder={t("serviceRegistry.searchPlaceholder")}
            aria-label={t("serviceRegistry.searchPlaceholder")}
            onChange={(event) => setKeyword(event.target.value)}
          />
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={listLoading}
            onClick={() => void loadServices()}
          >
            {t("serviceRegistry.refresh")}
          </button>
        </div>
        {listError ? (
          <div className="svc-error" role="alert">
            <span>{t("serviceRegistry.loadFailed")}</span>
            <span className="svc-error-detail">{listError}</span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void loadServices()}>
              {t("serviceRegistry.retry")}
            </button>
            {/* 生产环境往往不能把地址与凭据发出来，所以给一份「已脱敏」的诊断文本：
                主机只剩首字母 + 域名后缀，查询串只留键名，凭据只报有没有配。 */}
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                void (async () => {
                  try {
                    const diag = await diagnoseServiceRegistry(conn, namespace, group);
                    if (await copyText(diag.clipboard)) return;
                    reportError({
                      title: t("serviceRegistry.copyDiagnostics"),
                      message: t("common.copyFailed"),
                    });
                  } catch (error) {
                    reportError({ title: t("serviceRegistry.diagnoseFailed"), message: errorText(error) });
                  }
                })();
              }}
            >
              {t("serviceRegistry.copyDiagnostics")}
            </button>
          </div>
        ) : listLoading ? (
          <div className="pad-msg" role="status">
            {t("common.loading")}
          </div>
        ) : visibleServices.length === 0 ? (
          <div className="pad-msg">
            <strong>{t("serviceRegistry.emptyTitle")}</strong>
            <span className="svc-hint">{t("serviceRegistry.emptyHint")}</span>
          </div>
        ) : (
          <div
            className="svc-list"
            role="region"
            aria-label={t("serviceRegistry.columnService")}
            tabIndex={0}
          >
            {visibleServices.map((name) => (
              <button
                key={name}
                type="button"
                aria-current={name === selectedService ? "true" : undefined}
                className={`svc-row${name === selectedService ? " active" : ""}`}
                onClick={() => {
                  setSelectedService(name);
                  setSelectedGroup(serviceGroups[name] ?? "");
                }}
              >
                <span className="svc-row-name mono" title={name}>
                  {name}
                </span>
                {serviceGroups[name] && serviceGroups[name] !== "DEFAULT_GROUP" ? (
                  <span className="svc-chip" title={serviceGroups[name]}>
                    {serviceGroups[name]}
                  </span>
                ) : null}
                {serviceCounts[name] ? (
                  <span
                    className="svc-row-count mono"
                    title={t("serviceRegistry.instanceSummary", {
                      healthy: serviceCounts[name].healthy,
                      total: serviceCounts[name].total,
                    })}
                  >
                    {serviceCounts[name].healthy}/{serviceCounts[name].total}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="svc-col svc-col-instances">
        <div className="svc-col-head">
          <span>{t("serviceRegistry.columnInstance")}</span>
          {detail ? (
            <span className="svc-count">
              {t("serviceRegistry.instanceSummary", {
                healthy: detail.healthyCount,
                total: detail.instanceCount,
              })}
            </span>
          ) : null}
          <label className="svc-toggle">
            <input
              type="checkbox"
              checked={healthyOnly}
              onChange={(event) => setHealthyOnly(event.target.checked)}
            />
            {t("serviceRegistry.healthyOnly")}
          </label>
        </div>
        {!selectedService ? (
          <div className="pad-msg">{t("serviceRegistry.selectService")}</div>
        ) : detailError ? (
          <div className="svc-error" role="alert">
            <span>{t("serviceRegistry.detailFailed")}</span>
            <span className="svc-error-detail">{detailError}</span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setSelectedService((value) => value)}
            >
              {t("serviceRegistry.retry")}
            </button>
          </div>
        ) : detailLoading ? (
          <div className="pad-msg" role="status">
            {t("common.loading")}
          </div>
        ) : !detail || detail.instances.length === 0 ? (
          <div className="pad-msg">{t("serviceRegistry.noInstances")}</div>
        ) : (
          <div
            className="svc-list"
            role="region"
            aria-label={t("serviceRegistry.columnInstance")}
            tabIndex={0}
          >
            {detail.instances.map((instance, index) => {
              const key = instanceKey(instance, index);
              const active = key === selectedInstanceId;
              return (
                <button
                  key={key}
                  type="button"
                  aria-current={active ? "true" : undefined}
                  className={`svc-row svc-instance${active ? " active" : ""}`}
                  onClick={() => setSelectedInstanceId(key)}
                >
                  <span className={`svc-dot${instance.healthy ? " ok" : " bad"}`} aria-hidden="true" />
                  <span className="svc-row-main">
                    <span className="svc-row-name mono" title={`${instance.ip}:${instance.port}`}>
                      {instance.ip}:{instance.port}
                    </span>
                    <span
                      className="svc-row-meta"
                      title={`${instance.clusterName} · ${t("serviceRegistry.fieldWeight")} ${instance.weight}`}
                    >
                      {instance.clusterName} · {t("serviceRegistry.fieldWeight")} {instance.weight}
                      {instance.ephemeral ? ` · ${t("serviceRegistry.fieldEphemeral")}` : ""}
                    </span>
                  </span>
                  <span className={`svc-state${instance.healthy ? "" : " bad"}`}>
                    {instance.healthy
                      ? t("serviceRegistry.fieldHealthy")
                      : t("serviceRegistry.fieldUnhealthy")}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="svc-col svc-col-detail">
        <div className="svc-col-head">
          <span>{t("serviceRegistry.columnDetail")}</span>
          {detail?.reachesProtectionThreshold ? (
            <span className="svc-badge warn">{t("serviceRegistry.protectionTriggered")}</span>
          ) : null}
        </div>
        {!selectedInstance ? (
          <div className="pad-msg">{t("serviceRegistry.selectInstance")}</div>
        ) : (
          <div
            className="svc-detail"
            role="region"
            aria-label={t("serviceRegistry.columnDetail")}
            tabIndex={0}
          >
            <div className="svc-detail-head">
              <span className="mono svc-detail-title">
                {selectedInstance.ip}:{selectedInstance.port}
              </span>
              <span className={`svc-badge${selectedInstance.healthy ? " ok" : " bad"}`}>
                {t("serviceRegistry.fieldHealthy")}
              </span>
              <span className={`svc-badge${selectedInstance.enabled ? "" : " warn"}`}>
                {t("serviceRegistry.fieldEnabled")}
              </span>
              <span className="svc-badge">{t("serviceRegistry.fieldEphemeral")}</span>
            </div>
            <dl className="svc-fields">
              <Field label={t("serviceRegistry.fieldIpPort")} value={`${selectedInstance.ip}:${selectedInstance.port}`} mono />
              <Field label={t("serviceRegistry.fieldCluster")} value={selectedInstance.clusterName} mono />
              <Field label={t("serviceRegistry.fieldWeight")} value={String(selectedInstance.weight)} mono />
              {selectedInstance.heartbeatIntervalMs > 0 ? (
                <Field
                  label={t("serviceRegistry.fieldHeartbeat")}
                  value={t("serviceRegistry.heartbeatValue", {
                    seconds: Math.round(selectedInstance.heartbeatIntervalMs / 1000),
                  })}
                  mono
                />
              ) : null}
              <Field
                label={t("serviceRegistry.fieldEnabled")}
                value={selectedInstance.enabled ? "true" : "false"}
                hint={t("serviceRegistry.enabledHint")}
                mono
              />
              <Field
                label={t("serviceRegistry.fieldInstanceId")}
                value={instanceIdentity(selectedInstance)}
                mono
              />
            </dl>
            <div className="svc-section">
              <span className="svc-section-title">{t("serviceRegistry.metadataTitle")}</span>
              {Object.keys(selectedInstance.metadata).length === 0 ? (
                <span className="svc-hint">{t("serviceRegistry.metadataEmpty")}</span>
              ) : (
                <dl className="svc-fields">
                  {Object.entries(selectedInstance.metadata).map(([key, value]) => (
                    <Field key={key} label={key} value={value} mono />
                  ))}
                </dl>
              )}
            </div>
            {detail ? (
              <div className="svc-summary">
                <Field
                  label={t("serviceRegistry.protectThreshold")}
                  value={String(detail.protectThreshold)}
                  mono
                />
                <Field
                  label={t("serviceRegistry.snapshotTime")}
                  value={detail.snapshotTime ? formatDateTime(new Date(detail.snapshotTime)) : "—"}
                  mono
                />
              </div>
            ) : null}
            <p className="svc-note">{t("serviceRegistry.endpointsNote")}</p>
            <p className="svc-note">{t("serviceRegistry.readonlyNote")}</p>
            {onOpenConfig && selectedService ? (
              <button
                type="button"
                className="btn btn-ghost btn-sm svc-open-config"
                onClick={() => onOpenConfig(selectedService)}
              >
                {t("serviceRegistry.followConfig", { name: selectedService })}
              </button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

function Field({
  label,
  value,
  hint,
  mono = false,
}: {
  label: string;
  value: string;
  hint?: string;
  mono?: boolean;
}) {
  return (
    <div className="svc-field">
      <dt className="svc-field-label">{label}</dt>
      <dd className={`svc-field-value${mono ? " mono" : ""}`}>
        {value}
        {hint ? <span className="svc-field-hint">{hint}</span> : null}
      </dd>
    </div>
  );
}

function instanceKey(instance: ServiceInstance, index: number): string {
  if (instance.instanceId) return instance.instanceId;
  return `${instance.ip}:${instance.port}#${index}`;
}

function instanceIdentity(instance: ServiceInstance): string {
  if (instance.instanceId) return instance.instanceId;
  return `${instance.ip}#${instance.port}#${instance.clusterName}`;
}