import { useEffect, useState } from "react";
import { useTranslation } from "../i18n";
import { copyText } from "../lib/clipboard";
import { PORT_MAX, PORT_MIN } from "../lib/ports";
import { errorText } from "../lib/errorText";
import { reportError } from "../lib/errorCenter";
import { loadSettings, updateMcpDiagnosticsSettings } from "../store/settings";
import { loadConnections, type Connection } from "../store/connections";
import { clearVisible, invertVisible, normalizeAllowed, selectAllVisible } from "../lib/mcpSelection";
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
 * MCP 服务（MCP over HTTP）。
 *
 * ConfScope 在这里当一个 MCP 服务器：Claude Desktop / Cursor / DeepSeek Harness 这类客户端
 * 连上来就能列出连接、读配置、看服务实例。默认只监听回环，切到 0.0.0.0 要用户明确点一下；
 * 令牌可随时重置（重置即踢掉旧客户端）；只读档在 tools/list 里根本不出现写工具。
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
  const [revealToken, setRevealToken] = useState(false);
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
    // 起来之后重读一次真实状态：启动冲突（例如开机自启刚占住端口）时，
    // 直接把 status 置空会让「其实在跑」显示成「未启动」，用户下一次点启动反而报错。
    const refresh = (delayMs = 0) => {
      const read = () => void getMcpDiagnosticsStatus().then(setStatus).catch(() => setStatus(null));
      if (delayMs > 0) window.setTimeout(read, delayMs);
      else read();
    };
    void getMcpDiagnosticsStatus()
      .then((value) => {
        setStatus(value);
        const saved = loadSettings().mcpDiagnostics;
        // 服务没在跑但设置里是「已开启」：按盘上的参数拉起来（effect 里读盘是允许的）。
        if (!value.running && saved.enabled) {
          void startMcpDiagnostics(
            (saved.bind as McpBind) || "127.0.0.1",
            saved.port || 17890,
            (saved.permission as McpPermission) || "readonly",
            saved.token
          )
            .then(setStatus)
            .catch(() => refresh(600));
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

  const copyWithFallback = (value: string, titleKey: string) => {
    void (async () => {
      if (await copyText(value)) return;
      reportError({ title: t(titleKey), message: t("common.copyFailed") });
    })();
  };

  const running = Boolean(status?.running);
  // 端点优先用后端给的（绑 0.0.0.0 时它已经把本机网卡地址换进去了），没跑时给个「将要」的地址。
  const endpoint = status?.endpoint || `http://${bind}:${port}/mcp`;
  const maskedToken = status?.token ? "•".repeat(32) : "";
  const checkedCount = connections.filter((item) => allowed.includes(item.id)).length;
  // 全选/反选/清空只作用于**当前过滤出来的这些**：用户先搜「测试」再点全选，
  // 意图是「这几条都勾上」，不是「把没显示的也一起勾了」。口径在 lib/mcpSelection。

  /** 一次性落盘 + 推给 Go：批量操作只发一次请求，别逐条打通道。 */
  const applyAllowed = (next: string[]) => {
    const normalized = normalizeAllowed(next, connections.map((item) => item.id));
    setAllowed(normalized);
    updateMcpDiagnosticsSettings({ allowedConnectionIds: normalized });
    void setMcpAllowedConnections(normalized);
  };
  const visibleIdList = visibleConnections.map((item) => item.id);

  return (
    <div className="mcp-panel">
      <div className={`mcp-head ${running ? "is-on" : "is-off"}`}>
        <div className="mcp-head-main">
          <span className="mcp-pill">
            <span className="mcp-pill-dot" aria-hidden="true" />
            {running ? t("settings.mcpStatusRunning") : t("settings.mcpStatusStopped")}
          </span>
          <code className="mcp-endpoint" title={t("settings.mcpEndpointHint")}>
            {endpoint}
          </code>
        </div>
        <div className="mcp-head-actions">
          {running ? (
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
          {running && (
            <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void run(resetMcpDiagnosticsToken)}>
              {t("settings.mcpResetToken")}
            </button>
          )}
        </div>
      </div>

      {!running && (
        <div className="mcp-grid">
          <label className="field">
            <span>{t("settings.mcpBind")}</span>
            <select value={bind} disabled={busy} onChange={(e) => setBind(e.target.value as McpBind)}>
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
              disabled={busy}
              onChange={(e) => setPort(Number(e.target.value) || 17890)}
            />
          </label>
        </div>
      )}

      {bind === "0.0.0.0" && <p className="field-hint warn">{t("settings.mcpAnyWarn")}</p>}

      <div className="mcp-block">
        <div className="mcp-block-title">{t("settings.mcpPermission")}</div>
        <div className="mcp-choices" role="radiogroup" aria-label={t("settings.mcpPermission")}>
          {(["readonly", "full"] as const).map((level) => (
            <label key={level} className={`mcp-choice ${permission === level ? "is-active" : ""}`}>
              <input
                type="radio"
                name="mcp-permission"
                value={level}
                checked={permission === level}
                disabled={running || busy}
                onChange={() => setPermission(level)}
              />
              <span className="mcp-choice-body">
                <span className="mcp-choice-title">
                  {level === "readonly" ? t("settings.mcpPermissionReadonly") : t("settings.mcpPermissionFull")}
                </span>
                <span className="mcp-choice-hint">
                  {level === "readonly" ? t("settings.mcpPermissionReadonlyHint") : t("settings.mcpPermissionFullHint")}
                </span>
              </span>
            </label>
          ))}
        </div>
      </div>

      <div className="mcp-block">
        <div className="mcp-block-title">
          {t("settings.mcpConnections")}
          <span className="mcp-count">{restrict ? `${checkedCount}/${connections.length}` : t("settings.mcpAllConnections")}</span>
        </div>
        <label className="mcp-toggle">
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
        {restrict ? (
          <div className="mcp-conn-list">
            <div className="mcp-conn-toolbar">
              <input
                type="text"
                className="search-input"
                placeholder={t("settings.mcpFilterConnections")}
                aria-label={t("settings.mcpFilterConnections")}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                spellCheck={false}
              />
              <div className="mcp-conn-bulk">
                <button
                  className="btn btn-ghost btn-sm"
                  disabled={visibleConnections.length === 0}
                  onClick={() => applyAllowed(selectAllVisible(allowed, visibleIdList))}
                >
                  {t("settings.mcpSelectAll")}
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  disabled={visibleConnections.length === 0}
onClick={() => applyAllowed(invertVisible(allowed, visibleIdList))}
                >
                  {t("settings.mcpInvertSelection")}
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  disabled={visibleConnections.length === 0 || !visibleConnections.some((item) => allowed.includes(item.id))}
                  onClick={() => applyAllowed(clearVisible(allowed, visibleIdList))}
                >
                  {t("settings.mcpClearSelection")}
                </button>
              </div>
            </div>
            <p className="field-hint mcp-conn-scope">
              {filter.trim()
                ? t("settings.mcpSelectionScopeFiltered", { visible: visibleConnections.length, selected: checkedCount, total: connections.length })
                : t("settings.mcpSelectionScopeAll", { selected: checkedCount, total: connections.length })}
            </p>
            {connections.length === 0 && <p className="field-hint">{t("settings.mcpNoConnections")}</p>}
            <div className="mcp-conn-scroll">
              {visibleConnections.map((item: Connection) => (
                <label key={item.id} className={`mcp-conn-item ${allowed.includes(item.id) ? "is-checked" : ""}`} title={item.id}>
                  <input
                    type="checkbox"
                    checked={allowed.includes(item.id)}
                    onChange={(e) => {
                      applyAllowed(e.target.checked ? [...allowed, item.id] : allowed.filter((id) => id !== item.id));
                    }}
                  />
                  <span className="mcp-conn-text">
                    <span className="mcp-conn-name">{item.name}</span>
                    <span className="mcp-conn-meta mono">{connectionDetail(item)}</span>
                  </span>
                </label>
              ))}
              {visibleConnections.length === 0 && connections.length > 0 && (
                <p className="field-hint">{t("settings.mcpNoMatch")}</p>
              )}
            </div>
            <p className="field-hint">{t("settings.mcpRestrictHint")}</p>
          </div>
        ) : (
          <p className="field-hint">{t("settings.mcpUnrestrictedHint")}</p>
        )}
      </div>

      {running && status && (
        <div className="mcp-block">
          <div className="mcp-block-title">{t("settings.mcpClientSection")}</div>
          <div className="mcp-token-row">
            <span className="mcp-field-label">{t("settings.mcpToken")}</span>
            <code className="mcp-token mono" title={revealToken ? status.token : maskedToken}>{revealToken ? status.token : maskedToken}</code>
            <button className="btn btn-ghost btn-sm" aria-pressed={revealToken} onClick={() => setRevealToken((value) => !value)}>
              {revealToken ? t("settings.mcpHideToken") : t("settings.mcpShowToken")}
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => copyWithFallback(status.token, "settings.mcpCopyToken")}>
              {t("settings.mcpCopyToken")}
            </button>
          </div>
          <div className="mcp-config-head">
            <span className="mcp-field-label">{t("settings.mcpConfigLabel")}</span>
            <button className="btn btn-ghost btn-sm" onClick={() => copyWithFallback(status.clientConfig, "settings.mcpCopyConfig")}>
              {t("settings.mcpCopyConfig")}
            </button>
          </div>
          <pre className="mcp-config mono" tabIndex={0} role="region" aria-label={t("settings.mcpConfigLabel")}>{status.clientConfig}</pre>
          <p className="field-hint">{t("settings.mcpConfigHint")}</p>
        </div>
      )}
    </div>
  );
}