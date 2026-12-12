import { useEffect, useState } from "react";
import { useTranslation } from "../i18n";
import { copyText } from "../lib/clipboard";
import { PORT_MAX, PORT_MIN } from "../lib/ports";
import { errorText } from "../lib/errorText";
import { reportError } from "../lib/errorCenter";
import {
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
export function McpDiagnosticsPanel() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<McpDiagnosticsStatus | null>(null);
  const [bind, setBind] = useState<McpBind>("127.0.0.1");
  const [port, setPort] = useState(17890);
  const [permission, setPermission] = useState<McpPermission>("readonly");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void getMcpDiagnosticsStatus()
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);

  const run = async (action: () => Promise<McpDiagnosticsStatus>) => {
    setBusy(true);
    try {
      setStatus(await action());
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
