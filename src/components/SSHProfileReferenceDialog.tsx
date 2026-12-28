import { useId, useRef, useState } from "react";
import { useTranslation } from "../i18n";
import { connectionLabel } from "../lib/defaultNameCopy";
import { errorText } from "../lib/errorText";
import { EscapePriority, useEscape } from "../lib/useEscape";
import { useDialogFocus } from "../lib/useDialogFocus";
import { useOverlayDismiss } from "../lib/useOverlayDismiss";
import {
  SSHProfileReferenceError,
  type SSHProfileReferenceAction,
} from "../lib/sshProfileReferences";
import { statusMessageProps } from "../lib/statusSemantics";
import type { Connection } from "../store/connections";
import type { SSHProfile } from "../store/sshProfiles";

type Translate = (key: string, params?: Record<string, string | number>) => string;

interface Props {
  profile: SSHProfile;
  references: Connection[];
  profiles: SSHProfile[];
  /** 从哪个快捷操作打开：只决定初始高亮和焦点，不隐藏另一条出路。 */
  initialAction: SSHProfileReferenceAction;
  onClose: () => void;
  onResolveCancel: () => Promise<void>;
  onResolveSwitch: (targetProfileId: string) => Promise<void>;
}

function profileOptionLabel(profile: SSHProfile): string {
  return `${profile.name} (${profile.config.username}@${profile.config.host}:${profile.config.port || 22})`;
}

export function sshProfileReferenceErrorMessage(error: unknown, t: Translate): string {
  if (error instanceof SSHProfileReferenceError) {
    if (error.code === "profileNotFound") return t("ssh.referenceErrorProfileNotFound");
    if (error.code === "targetNotFound") return t("ssh.referenceErrorTargetNotFound");
    if (error.code === "targetCurrent") return t("ssh.referenceErrorTargetCurrent");
    const detail = error.detail === undefined ? t("ssh.referenceErrorUnknownDetail") : errorText(error.detail);
    const primary = t(
      error.code === "deleteFailed" ? "ssh.referenceErrorDeleteFailed" : "ssh.referenceErrorUpdateFailed",
      { detail }
    );
    if (error.rollbackFailures > 0) {
      return `${primary} ${t("ssh.referenceErrorRollbackIncomplete", { count: error.rollbackFailures })}`;
    }
    return primary;
  }
  return t("ssh.referenceErrorUnexpected", { detail: errorText(error) });
}

/**
 * 处理被连接引用的 SSH 档案：先取消引用连接的隧道或把它们切换到另一档案，再删除当前档案。
 * 这是独立弹层，不叠 ConfirmModal；焦点、Esc 层级与遮罩关闭都走全站共享 hook。
 */
export default function SSHProfileReferenceDialog({
  profile,
  references,
  profiles,
  initialAction,
  onClose,
  onResolveCancel,
  onResolveSwitch,
}: Props) {
  const { t } = useTranslation();
  const modalRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const introId = useId();
  const cancelTitleId = useId();
  const switchTitleId = useId();
  const referencesLabelId = useId();
  const selectId = useId();

  const targets = profiles.filter((item) => item.id !== profile.id);
  const [selectedTargetId, setSelectedTargetId] = useState(() => targets[0]?.id ?? "");
  const [busy, setBusy] = useState<SSHProfileReferenceAction | null>(null);
  const [error, setError] = useState<string | null>(null);

  const targetId = targets.some((item) => item.id === selectedTargetId)
    ? selectedTargetId
    : targets[0]?.id ?? "";
  const canSwitch = targets.length > 0 && targets.some((item) => item.id === targetId);
  const focusSwitch = initialAction === "switch" && canSwitch;
  const focusCancel = initialAction === "cancel" || (initialAction === "switch" && !canSwitch);
  const focused = !busy;

  useEscape(focused, onClose, EscapePriority.confirm);
  useDialogFocus({ active: true, containerRef: modalRef });
  const overlayDismiss = useOverlayDismiss(onClose, !busy);

  const run = async (action: SSHProfileReferenceAction, task: () => Promise<void>) => {
    if (busy) return;
    setBusy(action);
    setError(null);
    try {
      await task();
    } catch (cause) {
      setError(sshProfileReferenceErrorMessage(cause, t));
    } finally {
      setBusy(null);
    }
  };

  const cancelTunnelsAndDelete = () => run("cancel", onResolveCancel);
  const switchTunnelsAndDelete = () => {
    if (!canSwitch) return;
    return run("switch", () => onResolveSwitch(targetId));
  };

  return (
    <div className="modal-overlay" {...overlayDismiss}>
      <div
        ref={modalRef}
        className="modal modal-md ssh-reference-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={introId}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <h3 id={titleId}>{t("ssh.referenceDialogTitle")}</h3>
          <button
            type="button"
            className="modal-x"
            onClick={onClose}
            disabled={!!busy}
            aria-label={t("common.close")}
          >
            ×
          </button>
        </div>
        <div className="modal-body ssh-reference-body">
          <p id={introId} className="ssh-reference-intro">
            {t("ssh.referenceDialogIntro", { name: profile.name, count: references.length })}
          </p>

          <section className="ssh-reference-affected" aria-labelledby={referencesLabelId}>
            <h4 id={referencesLabelId} className="ssh-reference-heading">
              {t("ssh.referenceAffectedConnections", { count: references.length })}
            </h4>
            <div
              className="ssh-reference-list"
              role="region"
              aria-labelledby={referencesLabelId}
              tabIndex={0}
            >
              <ul className="ssh-reference-items">
                {references.map((conn) => (
                  <li key={conn.id}>{connectionLabel(conn, t)}</li>
                ))}
              </ul>
            </div>
          </section>

          {error && (
            <div className="ssh-reference-error" {...statusMessageProps("error")}>
              {error}
            </div>
          )}

          <div className="ssh-reference-options">
            <section
              className={`ssh-reference-option${initialAction === "cancel" ? " is-highlighted" : ""}`}
              aria-labelledby={cancelTitleId}
            >
              <div className="ssh-reference-option-copy">
                <h4 id={cancelTitleId}>{t("ssh.referenceOptionCancelTitle")}</h4>
                <p>{t("ssh.referenceOptionCancelDescription", { count: references.length })}</p>
              </div>
              <div className="ssh-reference-option-action">
                <button
                  type="button"
                  className="btn btn-ghost btn-danger"
                  onClick={cancelTunnelsAndDelete}
                  disabled={!!busy}
                  {...(focusCancel ? { "data-dialog-autofocus": "" } : {})}
                >
                  {busy === "cancel" ? t("ssh.referenceWorking") : t("ssh.referenceCancelAndDelete")}
                </button>
              </div>
            </section>

            <section
              className={`ssh-reference-option${initialAction === "switch" ? " is-highlighted" : ""}`}
              aria-labelledby={switchTitleId}
            >
              <div className="ssh-reference-option-copy">
                <h4 id={switchTitleId}>{t("ssh.referenceOptionSwitchTitle")}</h4>
                <p>{t("ssh.referenceOptionSwitchDescription", { count: references.length })}</p>
              </div>
              <div className="ssh-reference-switch-row">
                <label className="ssh-reference-select-label" htmlFor={selectId}>
                  {t("ssh.referenceSwitchSelectLabel")}
                </label>
                <select
                  id={selectId}
                  name="ssh-reference-target"
                  className="search-input wide ssh-reference-select"
                  value={targetId}
                  onChange={(event) => {
                    setSelectedTargetId(event.target.value);
                    setError(null);
                  }}
                  disabled={!!busy || !canSwitch}
                  aria-label={t("ssh.referenceSwitchSelectLabel")}
                  {...(focusSwitch ? { "data-dialog-autofocus": "" } : {})}
                >
                  {!canSwitch && (
                    <option value="">{t("ssh.referenceSwitchPlaceholder")}</option>
                  )}
                  {targets.map((item) => (
                    <option key={item.id} value={item.id}>
                      {profileOptionLabel(item)}
                    </option>
                  ))}
                </select>
              </div>
              {!canSwitch && (
                <p className="ssh-reference-empty-note">{t("ssh.referenceSwitchNoTargets")}</p>
              )}
              <div className="ssh-reference-option-action">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={switchTunnelsAndDelete}
                  disabled={!!busy || !canSwitch}
                  {...(focusSwitch ? { "data-dialog-autofocus": "" } : {})}
                >
                  {busy === "switch" ? t("ssh.referenceWorking") : t("ssh.referenceSwitchAndDelete")}
                </button>
              </div>
            </section>
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={!!busy}>
            {t("common.cancel")}
          </button>
        </div>
      </div>
    </div>
  );
}
