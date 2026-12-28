import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "../i18n";
import { useDialogFocus } from "../lib/useDialogFocus";
import { useOverlayDismiss } from "../lib/useOverlayDismiss";
import { EscapePriority, useEscape } from "../lib/useEscape";
import { errorText } from "../lib/errorText";
import {
  deleteConnectionVariable,
  loadConnectionVariables,
  saveConnectionVariable,
  validateConnectionVariableKey,
  type ConnectionVariable,
} from "../lib/connectionVariables";
import PasswordField from "./PasswordField";
import "./ConnectionVariablesDialog.css";

interface Props {
  open: boolean;
  onClose: () => void;
  /** 保存或删除成功之后通知宿主（宿主据此刷新连接列表并清理已缓存的连接令牌）。 */
  onChanged?: () => void;
}

function keyProblemMessage(t: (key: string) => string, problem: "empty" | "invalid" | "reserved"): string {
  if (problem === "empty") return t("connection.varsKeyEmpty");
  if (problem === "invalid") return t("connection.varsKeyInvalid");
  return t("connection.varsKeyReserved");
}

function variablePlaceholder(key: string): string {
  return `\${${key}}`;
}

/**
 * 连接全局变量管理弹层（1.15.0）。
 *
 * - 敏感值只经 `saveConnectionVariable` 写入系统凭据库，组件内存里只在输入时短暂持有；
 *   列表只显示「已保存在系统凭据库 / 未设置」，从不回填明文。
 * - 弹层自己登记 Esc（confirm 层，压过下层的连接管理弹层）；行内删除确认再叠一层同优先级、
 *   后注册的 Esc，一次 Esc 只撤销确认，不会顺手关掉整个变量弹层。
 */
export default function ConnectionVariablesDialog({ open, onClose, onChanged }: Props) {
  const { t } = useTranslation();
  const titleId = useId();
  const descId = useId();
  const listTitleId = useId();
  const keyErrorId = useId();
  const formErrorId = useId();
  const keyInputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const [variables, setVariables] = useState<ConnectionVariable[]>(() => loadConnectionVariables());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [keyValue, setKeyValue] = useState("");
  const [value, setValue] = useState("");
  const [secret, setSecret] = useState(false);
  const [description, setDescription] = useState("");
  const [keyError, setKeyError] = useState("");
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState("");

  const editingVariable = editingId ? (variables.find((item) => item.id === editingId) ?? null) : null;
  const editingStoredSecret = !!editingVariable?.secret && editingVariable.secretRef?.status === "stored";
  const editingWasSecret = !!editingVariable?.secret;

  const resetForm = () => {
    setEditingId(null);
    setKeyValue("");
    setValue("");
    setSecret(false);
    setDescription("");
    setKeyError("");
    setFormError("");
  };

  const refreshVariables = () => {
    setVariables(loadConnectionVariables());
  };

  // 每次打开都从设置里重读（弹层可能被宿主保活在 DOM 里，不能依赖挂载时的旧快照）。
  useEffect(() => {
    if (!open) return;
    setVariables(loadConnectionVariables());
    setEditingId(null);
    setKeyValue("");
    setValue("");
    setSecret(false);
    setDescription("");
    setKeyError("");
    setFormError("");
    setSaving(false);
    setNotice("");
    setConfirmDeleteId(null);
    setDeletingId(null);
    setDeleteError("");
  }, [open]);

  useEscape(open, onClose, EscapePriority.confirm);
  // 行内删除确认：同优先级但后注册，叠在变量弹层之上——Esc 先撤销确认。
  useEscape(
    open && confirmDeleteId !== null,
    () => {
      if (deletingId) return;
      setConfirmDeleteId(null);
      setDeleteError("");
    },
    EscapePriority.confirm
  );
  useDialogFocus({ active: open, containerRef: panelRef });
  const overlayDismiss = useOverlayDismiss(onClose);

  if (!open) return null;

  const beginEdit = (variable: ConnectionVariable) => {
    setEditingId(variable.id);
    setKeyValue(variable.key);
    setValue(variable.secret ? "" : variable.value);
    setSecret(variable.secret);
    setDescription(variable.description ?? "");
    setKeyError("");
    setFormError("");
    setNotice("");
    setConfirmDeleteId(null);
    setDeleteError("");
    // 行内按钮点完就换成了别的控件，把焦点交给表单第一个输入框，键盘用户可以直接改。
    keyInputRef.current?.focus();
  };

  const askDelete = (id: string) => {
    setConfirmDeleteId(id);
    setDeleteError("");
    setNotice("");
  };

  const cancelDelete = () => {
    if (deletingId) return;
    setConfirmDeleteId(null);
    setDeleteError("");
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving) return;

    const trimmedKey = keyValue.trim();
    const problem = validateConnectionVariableKey(trimmedKey);
    if (problem) {
      setKeyError(keyProblemMessage(t, problem));
      setFormError("");
      setNotice("");
      keyInputRef.current?.focus();
      return;
    }
    if (trimmedKey !== keyValue) setKeyValue(trimmedKey);
    if (variables.some((item) => item.id !== editingId && item.key === trimmedKey)) {
      setKeyError(t("connection.varsKeyDuplicate", { key: trimmedKey }));
      setFormError("");
      setNotice("");
      keyInputRef.current?.focus();
      return;
    }

    setKeyError("");
    setFormError("");
    setNotice("");
    setSaving(true);
    try {
      await saveConnectionVariable({
        id: editingId ?? undefined,
        key: trimmedKey,
        value,
        secret,
        description: description.trim() || undefined,
      });
      refreshVariables();
      resetForm();
      setNotice(t("connection.varsSaved"));
      setConfirmDeleteId(null);
      onChanged?.();
    } catch (error) {
      setFormError(t("connection.varsSaveFailed", { error: errorText(error) }));
    } finally {
      setSaving(false);
    }
  };

  const removeVariable = async (id: string) => {
    if (deletingId) return;
    setDeletingId(id);
    setDeleteError("");
    setNotice("");
    try {
      await deleteConnectionVariable(id);
      refreshVariables();
      if (editingId === id) resetForm();
      setConfirmDeleteId(null);
      setNotice(t("connection.varsDeleted"));
      onChanged?.();
    } catch (error) {
      setDeleteError(t("connection.varsDeleteFailed", { error: errorText(error) }));
    } finally {
      setDeletingId(null);
    }
  };

  const valuePlaceholder = secret
    ? editingStoredSecret
      ? t("connection.varsSecretKeepPlaceholder")
      : t("connection.varsSecretPlaceholder")
    : t("connection.varsValuePlaceholder");

  return (
    <div className="modal-overlay" {...overlayDismiss}>
      <div
        ref={panelRef}
        className="modal conn-vars-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3 id={titleId}>{t("connection.varsTitle")}</h3>
          <button type="button" className="modal-x" onClick={onClose} title={t("common.close")} aria-label={t("common.close")}>
            ×
          </button>
        </div>

        <div className="modal-body conn-vars-body">
          <p id={descId} className="conn-vars-desc">
            {t("connection.varsDescription")}
          </p>

          <section className="conn-vars-list" aria-labelledby={listTitleId}>
            <div id={listTitleId} className="conn-vars-section-title">
              {t("connection.varsListTitle")}
            </div>
            {deleteError && (
              <div className="field-error conn-vars-error" role="alert">
                {deleteError}
              </div>
            )}
            {variables.length === 0 ? (
              <div className="conn-vars-empty">{t("connection.varsEmpty")}</div>
            ) : (
              <ul className="conn-vars-rows">
                {variables.map((variable) => {
                  const confirming = confirmDeleteId === variable.id;
                  const deleting = deletingId === variable.id;
                  const storedSecret = variable.secret && variable.secretRef?.status === "stored";
                  return (
                    <li
                      key={variable.id}
                      className={`conn-vars-row${editingId === variable.id ? " editing" : ""}${confirming ? " confirming" : ""}`}
                    >
                      <div className="conn-vars-row-main">
                        <div className="conn-vars-row-top">
                          <span className="conn-vars-key mono">{variablePlaceholder(variable.key)}</span>
                          {variable.secret && <span className="conn-vars-badge">{t("connection.varsSecretBadge")}</span>}
                        </div>
                        {variable.description?.trim() && <div className="conn-vars-row-desc">{variable.description}</div>}
                        <div className="conn-vars-row-value">
                          {variable.secret ? (
                            <span className={`conn-vars-status${storedSecret ? " set" : ""}`}>
                              {storedSecret ? t("connection.varsStoredInKeychain") : t("connection.varsNotSet")}
                            </span>
                          ) : variable.value !== "" ? (
                            <span className="conn-vars-plain mono" title={variable.value}>
                              {variable.value}
                            </span>
                          ) : (
                            <span className="conn-vars-status">{t("connection.varsNotSet")}</span>
                          )}
                        </div>
                      </div>
                      <div className="conn-vars-row-actions">
                        {confirming ? (
                          <>
                            <span className="conn-vars-confirm-text" role="alert">
                              {t("connection.varsDeletePrompt", { key: variable.key })}
                            </span>
                            <button
                              type="button"
                              className="btn btn-ghost conn-vars-action"
                              onClick={cancelDelete}
                              disabled={deleting}
                              autoFocus
                            >
                              {t("common.cancel")}
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger-fill conn-vars-action"
                              onClick={() => void removeVariable(variable.id)}
                              disabled={deleting}
                            >
                              {deleting ? t("connection.varsDeleting") : t("connection.varsDeleteConfirm")}
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="btn btn-ghost conn-vars-action"
                              onClick={() => beginEdit(variable)}
                              aria-label={`${t("common.edit")} ${variable.key}`}
                              disabled={deleting}
                            >
                              {t("common.edit")}
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost conn-vars-action"
                              onClick={() => askDelete(variable.id)}
                              aria-label={`${t("common.delete")} ${variable.key}`}
                              disabled={deleting}
                            >
                              {t("common.delete")}
                            </button>
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <form className="conn-vars-form" onSubmit={(event) => void submit(event)} noValidate>
            <div className="conn-vars-form-title">{editingId ? t("connection.varsEdit") : t("connection.varsNew")}</div>

            <div className="conn-vars-field">
              <label className="conn-vars-label" htmlFor={`${keyErrorId}-key`}>
                {t("connection.varsKeyLabel")}
              </label>
              <input
                ref={keyInputRef}
                id={`${keyErrorId}-key`}
                type="text"
                className="field-input mono conn-vars-key-input"
                name="connection-variable-key"
                value={keyValue}
                onChange={(e) => {
                  setKeyValue(e.target.value);
                  if (keyError) setKeyError("");
                }}
                placeholder={t("connection.varsKeyPlaceholder")}
                autoComplete="off"
                spellCheck={false}
                data-dialog-autofocus
                aria-invalid={keyError ? "true" : undefined}
                aria-describedby={keyError ? keyErrorId : undefined}
                disabled={saving}
              />
              {keyError && (
                <div id={keyErrorId} className="field-error" role="alert">
                  {keyError}
                </div>
              )}
            </div>

            {secret ? (
              <PasswordField
                label={t("connection.varsValueLabel")}
                value={value}
                onChange={setValue}
                name="connection-variable-value"
                autoComplete="off"
                className="search-input wide mono"
                labelClassName="conn-vars-pwd"
                placeholder={valuePlaceholder}
                disabled={saving}
              />
            ) : (
              <div className="conn-vars-field">
                <label className="conn-vars-label" htmlFor={`${keyErrorId}-value`}>
                  {t("connection.varsValueLabel")}
                </label>
                <input
                  id={`${keyErrorId}-value`}
                  type="text"
                  className="field-input mono conn-vars-value-input"
                  name="connection-variable-value-plain"
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  placeholder={valuePlaceholder}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={saving}
                />
              </div>
            )}

            <label className="conn-vars-check">
              <input type="checkbox" checked={secret} onChange={(e) => setSecret(e.target.checked)} disabled={saving} />
              <span>{t("connection.varsSecretLabel")}</span>
            </label>

            {secret && <div className="conn-vars-hint-block">{t("connection.varsSecretHint")}</div>}
            {!secret && editingWasSecret && <div className="conn-vars-hint-block warn">{t("connection.varsUnsecretHint")}</div>}

            <div className="conn-vars-field">
              <label className="conn-vars-label" htmlFor={`${keyErrorId}-desc`}>
                {t("connection.varsDescLabel")}
              </label>
              <input
                id={`${keyErrorId}-desc`}
                type="text"
                className="field-input conn-vars-desc-input"
                name="connection-variable-description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t("connection.varsDescPlaceholder")}
                autoComplete="off"
                maxLength={200}
                disabled={saving}
              />
            </div>

            {formError && (
              <div id={formErrorId} className="field-error conn-vars-error" role="alert">
                {formError}
              </div>
            )}

            <div className="conn-vars-form-actions">
              {editingId && (
                <button type="button" className="btn btn-ghost conn-vars-action" onClick={resetForm} disabled={saving}>
                  {t("connection.varsCancelEdit")}
                </button>
              )}
              {notice && (
                <span className="conn-vars-notice" role="status">
                  {notice}
                </span>
              )}
              <button type="submit" className="btn btn-primary conn-vars-action conn-vars-submit" disabled={saving}>
                {saving ? t("connection.varsSaving") : t("connection.varsSave")}
              </button>
            </div>
          </form>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-ghost conn-vars-action" onClick={onClose}>
            {t("common.close")}
          </button>
        </div>
      </div>
    </div>
  );
}
