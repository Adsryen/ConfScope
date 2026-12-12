import { useEffect, useState } from "react";
import { useTranslation } from "../i18n";
import { copyText } from "../lib/clipboard";
import { PORT_MAX, PORT_MIN } from "../lib/ports";
import { errorText } from "../lib/errorText";
import { reportError } from "../lib/errorCenter";
import { loadSettings, updateMcpDiagnosticsSettings } from "../store/settings";
import { loadConnections, type Connection } from "../store/connections";
import {
  setMcpAllowedConnections,
  type McpPermission,
  getMcpDiagnosticsStatus,
  resetMcpDiagnosticsToken,
  startMcpDiagnostics,
  stopMcpDiagnostics,
  type McpBind,
  type McpDiagnosticsStatus,
} from "../api/mcpDiagnostics";

/**
 * 本机诊断通道（MCP over HTTP）。
 *
 * 为什么要有这块：生产环境的地址与凭据不能发出来，但「为什么服务列表是空的」必须能查。
 * 通道只提供只读工具，令牌可重置；默认只监听回环，切到 0.0.0.0 需要用户明确点一下。
 */

/** 同名连接很多（MSE / 本地快照 / 云上公网都会重名），所以每行必须带可辨认的细节。 */
export function connectionDetail(item: Connection): string {
  const parts: string[] = [];
  const kind = item.sourceType === "local-snapshot" || item.provider === "local" ? "本地快照" : (item.provider ?? "nacos");
  parts.push(kind);
  if (item.distribution === "aliyun-mse") parts.push("MSE");
  const host = hostOf(item.baseUrl) || hostOf(item.localPath ?? "");
  if (host) parts.push(host);
  if (item.defaultNamespace) parts.push(`ns:${shortId(item.defaultNamespace)}`);
  if (item.defaultGroup && item.defaultGroup !== "DEFAULT_GROUP") parts.push(item.defaultGroup);
  if (item.envRole) parts.push(item.envRole);
  return parts.join(" · ");
}

function hostOf(value: string | undefined): string {
  if (!value) return "";
  try {
    const parsed = new URL(value);
    return parsed.host || parsed.pathname;
  } catch {
    return value;
  }
}

function shortId(value: string): string {
  return value.length > 10 ? `${value.slice(0, 8)}…` : value;
}

export function McpDiagnosticsPanel() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<McpDiagnosticsStatus | null>(null);
  // 初值在 useState 的惰性初始化里读盘（只在首次挂载读一次），不在渲染体里裸读：
  // 渲染期读盘会让"读到的是现场还是上一帧回声"无法判定。
  const [bind, setBind] = useState<McpBind>(() => (loadSettings().mcpDiagnostics.bind as McpBind) || "127.0.0.1");
  const [port, setPort] = useState(() => loadSettings().mcpDiagnostics.port || 17890);
  const [permission, setPermission] = useState<McpPermission>(
    () => (loadSettings().mcpDiagnostics.permission as McpPermission) || "readonly"
  );
  const [restrict, setRestrict] = useState(() => loadSettings().mcpDiagnostics.restrictConnections);
  const [allowed, setAllowed] = useState<string[]>(() => loadSettings().mcpDiagnostics.allowedConnectionIds);
  // effect 里读一次即可：面板不是高频界面，连接增删在切回本页时会重新挂载。
  const [connections, setConnections] = useState<Connection[]>([]);
  const [filter, setFilter] = useState("");
  const visibleConnections = connections.filter((item) => {
    if (!filter.trim()) return true;
    const needle = filter.trim().toLowerCase();
    return (
      item.name.toLowerCase().includes(needle) ||
      connectionDetail(item).toLowerCase().includes(needle) ||
      item.id.toLowerCase().includes(needle)
    );
  });
  useEffect(() => {
    setConnections(loadConnections());
  }, []);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void getMcpDiagnosticsStatus()
      .then((value) => {
        setStatus(value);
        const saved = loadSettings().mcpDiagnostics;
        // 通道没在跑但设置里是「已开启」：按盘上的参数拉起来（effect 里读盘是允许的）。
        if (!value.running && saved.enabled) {
          void startMcpDiagnostics(
            (saved.bind as McpBind) || "127.0.0.1",
            saved.port || 17890,
            (saved.permission as McpPermission) || "readonly",
            saved.token
          )
            .then(setStatus)
            .catch(() => setStatus(null));
        }
      })
      .catch(() => setStatus(null));
  }, []);

  const run = async (action: () => Promise<McpDiagnosticsStatus>) => {
    setBusy(true);
    try {
      const next = await action();
      setStatus(next);
      updateMcpDiagnosticsSettings({
        enabled: next.running,
        bind: next.bind || bind,
        port: next.port || port,
        permission: next.permission || permission,
        token: next.token ?? "",
      });
    } catch (error) {
      reportError({ title: t("settings.mcpTitle"), message: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-section">
      <h3>{t("settings.mcpTitle")}</h3>
      <p className="field-hint">{t("settings.mcpHint")}</p>

      <div className="mcp-row">
        <label className="field">
          <span>{t("settings.mcpBind")}</span>
          <select
            value={bind}
            disabled={status?.running || busy}
            onChange={(e) => setBind(e.target.value as McpBind)}
          >
            <option value="127.0.0.1">{t("settings.mcpBindLoopback")}</option>
            <option value="0.0.0.0">{t("settings.mcpBindAny")}</option>
          </select>
        </label>
        <label className="field">
          <span>{t("settings.mcpPort")}</span>
          <input
            type="number"
            className="search-input"
            value={port}
            min={PORT_MIN}
            max={PORT_MAX}
            disabled={status?.running || busy}
            onChange={(e) => setPort(Number(e.target.value) || 17890)}
          />
        </label>
      </div>

      <fieldset className="mcp-permission">
        <legend>{t("settings.mcpPermission")}</legend>
        <label>
          <input
            type="radio"
            name="mcp-permission"
            value="readonly"
            checked={permission === "readonly"}
            disabled={status?.running || busy}
            onChange={() => setPermission("readonly")}
          />
          <span>{t("settings.mcpPermissionReadonly")}</span>
        </label>
        <label>
          <input
            type="radio"
            name="mcp-permission"
            value="full"
            checked={permission === "full"}
            disabled={status?.running || busy}
            onChange={() => setPermission("full")}
          />
          <span>{t("settings.mcpPermissionFull")}</span>
        </label>
        <p className="field-hint">
          {permission === "full" ? t("settings.mcpPermissionFullHint") : t("settings.mcpPermissionReadonlyHint")}
        </p>
      </fieldset>

      <fieldset className="mcp-permission">
        <legend>{t("settings.mcpConnections")}</legend>
        <label>
          <input
            type="checkbox"
            checked={restrict}
            onChange={(e) => {
              const next = e.target.checked;
              setRestrict(next);
              updateMcpDiagnosticsSettings({ restrictConnections: next });
              void setMcpAllowedConnections(next ? allowed : []);
            }}
          />
          <span>{t("settings.mcpRestrictConnections")}</span>
        </label>
        {restrict && (
          <div className="mcp-conn-list">
            {connections.length === 0 && <p className="field-hint">{t("settings.mcpNoConnections")}</p>}
            <input
              type="text"
              className="search-input"
              placeholder={t("settings.mcpFilterConnections")}
              aria-label={t("settings.mcpFilterConnections")}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              spellCheck={false}
            />
            {visibleConnections.map((item: Connection) => (
              <label key={item.id} className="mcp-conn-item" title={item.id}>
                <input
                  type="checkbox"
                  checked={allowed.includes(item.id)}
                  onChange={(e) => {
                    const next = e.target.checked
                      ? [...allowed, item.id]
                      : allowed.filter((id) => id !== item.id);
                    setAllowed(next);
                    updateMcpDiagnosticsSettings({ allowedConnectionIds: next });
                    void setMcpAllowedConnections(next);
                  }}
                />
                <span className="mcp-conn-text">
                  <span className="mcp-conn-name">{item.name}</span>
                  <span className="mcp-conn-meta mono">{connectionDetail(item)}</span>
                </span>
              </label>
            ))}
            <p className="field-hint">{t("settings.mcpRestrictHint")}</p>
          </div>
        )}
      </fieldset>

      {bind === "0.0.0.0" && <p className="field-hint warn">{t("settings.mcpAnyWarn")}</p>}

      <div className="mcp-actions">
        {status?.running ? (
          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void run(stopMcpDiagnostics)}>
            {t("settings.mcpStop")}
          </button>
        ) : (
          <button
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={() => void run(() => startMcpDiagnostics(bind, port, permission))}
          >
            {t("settings.mcpStart")}
          </button>
        )}
        {status?.running && (
          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void run(resetMcpDiagnosticsToken)}>
            {t("settings.mcpResetToken")}
          </button>
        )}
      </div>

      <p className="field-hint">
        {status?.running ? t("settings.mcpRunning", { address: status.address }) : t("settings.mcpStopped")}
      </p>

      {status?.running && (
        <>
          <label className="field">
            <span>{t("settings.mcpToken")}</span>
            <input type="text" className="search-input mono" readOnly value={status.token} spellCheck={false} autoCorrect="off" autoCapitalize="off" />
          </label>
          <div className="mcp-actions">
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                void (async () => {
                  if (await copyText(status.token)) return;
                  reportError({ title: t("settings.mcpCopyToken"), message: t("common.copyFailed") });
                })();
              }}
            >
              {t("settings.mcpCopyToken")}
            </button>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                void (async () => {
                  if (await copyText(status.clientConfig)) return;
                  reportError({ title: t("settings.mcpCopyConfig"), message: t("common.copyFailed") });
                })();
              }}
            >
              {t("settings.mcpCopyConfig")}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
