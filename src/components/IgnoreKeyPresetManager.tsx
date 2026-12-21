import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "../i18n";
import { effectiveIgnoreKeyRules } from "../lib/ignoreKeyRules";
import { environmentLabel, projectLabel } from "../lib/defaultNameCopy";
import { openConnectionsManager } from "../lib/ignorePresetNavigation";
import { toast } from "../lib/toast";
import { useOverlayDismiss } from "../lib/useOverlayDismiss";
import ConfirmModal from "./ConfirmModal";
import { useSettings } from "../lib/useSettings";
import { EscapePriority, useEscape } from "../lib/useEscape";
import {
  clearIgnorePresetReferences,
  loadConnections,
  type Connection,
} from "../store/connections";
import {
  addRuleToIgnorePreset,
  createIgnoreKeyPreset,
  DEFAULT_IGNORE_PRESET_ID,
  deleteIgnoreKeyPreset,
  duplicateIgnoreKeyPreset,
  loadSettings,
  MAX_IGNORE_PRESET_NAME_LENGTH,
  renameIgnoreKeyPreset,
  setGlobalDefaultIgnorePreset,
  setIgnoreKeyPresetRules,
  type IgnoreKeyPreset,
  type IgnoreKeyRule,
} from "../store/settings";

function connectionsUsingPreset(connections: Connection[], presetId: string): Connection[] {
  return connections.filter((conn) => conn.defaultIgnorePresetId === presetId);
}

function isBuiltInPreset(preset: IgnoreKeyPreset): boolean {
  return preset.builtIn === true || preset.id === DEFAULT_IGNORE_PRESET_ID;
}

interface IgnoreKeyPresetManagerProps {
  /** 由独立页面页头「新建预设」递增；每次变化都打开左栏行内创建表单并聚焦。 */
  createRequest?: number;
  /** 独立页把新建主按钮放在页头时传 false；组件单测/嵌入式默认保留内部按钮。 */
  showCreateButton?: boolean;
}

/** 侧边栏独立页面 / 受控嵌入的忽略键预设管理。 */
export default function IgnoreKeyPresetManager({ createRequest = 0, showCreateButton = true }: IgnoreKeyPresetManagerProps) {
  const { t } = useTranslation();
  const settings = useSettings();
  const { presets, defaultPresetId, activePresetId } = settings.ignoreKeyRules;

  const [connections, setConnections] = useState<Connection[]>(() => loadConnections());
  const [selectedId, setSelectedId] = useState<string>(() => settings.ignoreKeyRules.defaultPresetId);
  const [searchQuery, setSearchQuery] = useState("");

  const [creating, setCreating] = useState(false);
  const [newPresetName, setNewPresetName] = useState("");
  const [createError, setCreateError] = useState("");

  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameError, setRenameError] = useState("");

  const [pattern, setPattern] = useState("");
  const [onlyDataId, setOnlyDataId] = useState("");
  const [reason, setReason] = useState("");
  const [ruleFormNote, setRuleFormNote] = useState("");

  const [reasonEditRuleId, setReasonEditRuleId] = useState("");
  const [reasonDraft, setReasonDraft] = useState("");
  const [pendingDeleteId, setPendingDeleteId] = useState("");
  const [pendingDeleteRuleId, setPendingDeleteRuleId] = useState("");
  const patternInputRef = useRef<HTMLInputElement>(null);
  const deleteTitleId = useId();

  const selectedPreset =
    presets.find((preset) => preset.id === selectedId) ?? presets.find((preset) => preset.id === defaultPresetId) ?? presets[0] ?? null;
  const selectedPresetId = selectedPreset?.id ?? "";
  const defaultPreset = presets.find((preset) => preset.id === defaultPresetId) ?? presets[0] ?? null;
  const selectedBuiltIn = selectedPreset ? isBuiltInPreset(selectedPreset) : false;
  const selectedIsGlobalDefault = selectedPreset !== null && selectedPreset.id === defaultPresetId;
  const selectedIsActive = selectedPreset !== null && activePresetId !== "" && selectedPreset.id === activePresetId;
  const selectedEffectiveRuleCount = selectedPreset ? effectiveIgnoreKeyRules(selectedPreset.rules).length : 0;
  const selectedReferences = selectedPreset ? connectionsUsingPreset(connections, selectedPreset.id) : [];
  const filteredPresets = presets.filter((preset) => preset.name.toLowerCase().includes(searchQuery.trim().toLowerCase()));
  const createNameTaken =
    newPresetName.trim().length > 0 && presets.some((preset) => preset.name.trim().toLowerCase() === newPresetName.trim().toLowerCase());
  const pendingDeletePreset = pendingDeleteId ? presets.find((preset) => preset.id === pendingDeleteId) ?? null : null;
  const pendingDeleteReferences = pendingDeletePreset ? connectionsUsingPreset(connections, pendingDeletePreset.id) : [];
  const fallbackAfterDelete =
    presets.find((preset) => preset.id === DEFAULT_IGNORE_PRESET_ID && preset.id !== pendingDeleteId) ??
    presets.find((preset) => preset.id !== pendingDeleteId) ??
    defaultPreset;
  const pendingDeleteRule = selectedPreset?.rules.find((rule) => rule.id === pendingDeleteRuleId) ?? null;

  const refreshConnections = () => {
    setConnections(loadConnections());
  };

  // 全局默认变化（包括外部写入）时回到默认预设；用户点卡片只改 selectedId，不触发这里。
  useEffect(() => {
    setSelectedId(defaultPresetId);
  }, [defaultPresetId]);

  useEffect(() => {
    if (createRequest <= 0) return;
    setCreating(true);
    setNewPresetName("");
    setCreateError("");
  }, [createRequest]);

  // 当前选中的预设被删除或失效时，收敛到全局默认或第一个可用预设。
  useEffect(() => {
    if (selectedPresetId && selectedPresetId !== selectedId) {
      setSelectedId(selectedPresetId);
    }
  }, [selectedPresetId, selectedId]);

  // 切换选中的预设时，关闭只属于上一个预设的临时编辑态和表单提示。
  useEffect(() => {
    setRenaming(false);
    setRenameError("");
    setPattern("");
    setOnlyDataId("");
    setReason("");
    setRuleFormNote("");
    setReasonEditRuleId("");
    setReasonDraft("");
    setPendingDeleteRuleId("");
  }, [selectedPresetId]);

  const selectPreset = (id: string) => {
    setSelectedId(id);
    setCreating(false);
    setNewPresetName("");
    setCreateError("");
  };

  const submitCreatePreset = (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    const name = newPresetName.trim();
    if (!name) return;
    if (presets.some((preset) => preset.name.trim().toLowerCase() === name.toLowerCase())) {
      setCreateError(t("ignorePresets.nameExists"));
      return;
    }
    const created = createIgnoreKeyPreset({ name });
    setSelectedId(created.id);
    setNewPresetName("");
    setCreateError("");
    setCreating(false);
    refreshConnections();
    toast(t("ignorePresets.toastCreated", { name: created.name }), "success");
  };

  const submitRename = (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (!selectedPreset) return;
    if (!renameIgnoreKeyPreset(selectedPreset.id, renameDraft)) {
      setRenameError(t("ignorePresets.renameFailed"));
      return;
    }
    setRenaming(false);
    setRenameError("");
    refreshConnections();
    toast(t("ignorePresets.toastRenamed", { name: renameDraft.trim() }), "success");
  };

  const cancelRename = () => {
    setRenameDraft(selectedPreset?.name ?? "");
    setRenameError("");
    setRenaming(false);
  };

  const cancelCreate = () => {
    setCreating(false);
    setNewPresetName("");
    setCreateError("");
  };

  const handleDuplicate = () => {
    if (!selectedPreset) return;
    const copy = duplicateIgnoreKeyPreset(selectedPreset.id);
    if (!copy) return;
    setSelectedId(copy.id);
    refreshConnections();
    toast(t("ignorePresets.toastDuplicated", { name: copy.name }), "success");
  };

  const handleSetGlobalDefault = () => {
    if (!selectedPreset || selectedIsGlobalDefault) return;
    if (setGlobalDefaultIgnorePreset(selectedPreset.id)) {
      refreshConnections();
      toast(t("ignorePresets.toastGlobalDefault", { name: selectedPreset.name }), "success");
    }
  };

  const handleDeletePreset = () => {
    if (!selectedPreset || selectedBuiltIn) return;
    setPendingDeleteId(selectedPreset.id);
  };

  const cancelDeletePreset = () => {
    setPendingDeleteId("");
  };

  const deleteOverlayDismiss = useOverlayDismiss(cancelDeletePreset, Boolean(pendingDeleteId));

  const confirmDeletePreset = () => {
    const target = pendingDeletePreset;
    if (!target || isBuiltInPreset(target)) return;
    const affected = pendingDeleteReferences;
    const result = deleteIgnoreKeyPreset(target.id);
    if (!result.deleted) return;
    clearIgnorePresetReferences(target.id);
    setPendingDeleteId("");
    const fresh = loadSettings().ignoreKeyRules;
    const fallback = fresh.presets.find((preset) => preset.id === fresh.defaultPresetId) ?? fresh.presets[0] ?? null;
    setSelectedId(fallback?.id ?? "");
    setConnections(loadConnections());
    setRenaming(false);
    setRenameError("");
    setReasonEditRuleId("");
    setReasonDraft("");
    toast(
      affected.length > 0
        ? t("ignorePresets.toastDeletedReferenced", { count: affected.length })
        : t("ignorePresets.toastDeletedNoRefs", { name: target.name }),
      "success"
    );
  };

  const saveRules = (preset: IgnoreKeyPreset, rules: IgnoreKeyRule[]) => {
    setIgnoreKeyPresetRules(preset.id, rules);
    refreshConnections();
  };

  const toggleRule = (ruleId: string, enabled: boolean) => {
    if (!selectedPreset) return;
    saveRules(
      selectedPreset,
      selectedPreset.rules.map((rule) => (rule.id === ruleId ? { ...rule, enabled } : rule))
    );
  };

  const removeRule = (ruleId: string) => {
    if (!selectedPreset) return;
    saveRules(
      selectedPreset,
      selectedPreset.rules.filter((rule) => rule.id !== ruleId)
    );
    if (reasonEditRuleId === ruleId) {
      setReasonEditRuleId("");
      setReasonDraft("");
    }
  };

  const confirmDeleteRule = () => {
    const target = pendingDeleteRule;
    if (!target) return;
    removeRule(target.id);
    setPendingDeleteRuleId("");
    toast(t("ignorePresets.toastRuleDeleted", { pattern: target.pattern }), "success");
  };

  const submitAddRule = () => {
    if (!selectedPreset) return;
    const trimmedPattern = pattern.trim();
    if (!trimmedPattern) return;
    const result = addRuleToIgnorePreset(selectedPreset.id, {
      pattern: trimmedPattern,
      onlyDataId: onlyDataId.trim(),
      reason: reason.trim(),
    });
    if (result.status === "duplicate") {
      setRuleFormNote(t("ignoreKeys.alreadyExists"));
      return;
    }
    if (result.status === "missing-preset") return;
    setPattern("");
    setOnlyDataId("");
    setReason("");
    setRuleFormNote("");
    refreshConnections();
  };

  const handleRuleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submitAddRule();
  };

  const startEditReason = (rule: IgnoreKeyRule) => {
    setReasonEditRuleId(rule.id);
    setReasonDraft(rule.reason);
  };

  const cancelEditReason = () => {
    setReasonEditRuleId("");
    setReasonDraft("");
  };

  // 行内重命名 / 改原因属于瞬时编辑层：Escape 走分层注册，避免被外层捕获监听吞掉。
  useEscape(creating, cancelCreate, EscapePriority.page);
  useEscape(renaming, () => cancelRename(), EscapePriority.page);
  useEscape(Boolean(reasonEditRuleId), () => cancelEditReason(), EscapePriority.page);
  useEscape(Boolean(pendingDeleteId), cancelDeletePreset, EscapePriority.confirm);

  const saveReason = (ruleId: string) => {
    if (!selectedPreset) return;
    saveRules(
      selectedPreset,
      selectedPreset.rules.map((rule) => (rule.id === ruleId ? { ...rule, reason: reasonDraft.trim() } : rule))
    );
    setReasonEditRuleId("");
    setReasonDraft("");
  };

  return (
    <div className="ignore-preset-manager">
      <aside className="ignore-preset-sidebar" aria-label={t("ignorePresets.presetListTitle")}>
        <div className="ignore-preset-sidebar-head">
          <h5 className="ignore-preset-sidebar-title">{t("ignorePresets.presetListTitle")}</h5>
          <span className="ignore-preset-count-pill">{presets.length}</span>
        </div>
        <div className="ignore-preset-search">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            type="text"
            className="search-input ignore-preset-search-input"
            spellCheck={false}
            aria-label={t("ignorePresets.searchPlaceholder")}
            placeholder={t("ignorePresets.searchPlaceholder")}
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
          />
        </div>

        {showCreateButton && !creating && (
          <button
            type="button"
            className="btn btn-primary ignore-preset-new-btn"
            onClick={() => {
              setNewPresetName("");
              setCreateError("");
              setCreating(true);
            }}
          >
            {t("ignorePresets.newPreset")}
          </button>
        )}
        {creating && (
          <form className="ignore-preset-create-form" onSubmit={submitCreatePreset}>
            <input
              type="text"
              className={`search-input ignore-preset-name-input${createError || createNameTaken ? " is-invalid" : ""}`}
              autoFocus
              spellCheck={false}
              maxLength={MAX_IGNORE_PRESET_NAME_LENGTH}
              aria-label={t("ignorePresets.newPresetPlaceholder")}
              aria-invalid={Boolean(createError || createNameTaken) || undefined}
              placeholder={t("ignorePresets.newPresetPlaceholder")}
              value={newPresetName}
              onChange={(event) => {
                const value = event.target.value;
                setNewPresetName(value);
                const taken = value.trim().length > 0 && presets.some((preset) => preset.name.trim().toLowerCase() === value.trim().toLowerCase());
                setCreateError(taken ? t("ignorePresets.nameExists") : "");
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                submitCreatePreset();
              }}
            />
            <div className="ignore-preset-inline-actions">
              <button type="submit" className="btn btn-primary btn-sm ignore-preset-action" disabled={!newPresetName.trim() || createNameTaken}>
                {t("ignorePresets.createAction")}
              </button>
              <button type="button" className="btn btn-ghost btn-sm ignore-preset-action" onClick={cancelCreate}>
                {t("ignorePresets.renameCancel")}
              </button>
            </div>
            {createError && (
              <div className="ignore-preset-form-error" role="alert">
                {createError}
              </div>
            )}
            <div className="ignore-preset-create-hint">{t("ignorePresets.createHint")}</div>
          </form>
        )}

        <div className="ignore-preset-card-list">
          {filteredPresets.length === 0 ? (
            <div className="ignore-preset-search-empty">{t("ignorePresets.searchEmpty")}</div>
          ) : (
            filteredPresets.map((preset) => {
              const isSelected = preset.id === selectedPresetId;
              const effectiveCount = effectiveIgnoreKeyRules(preset.rules).length;
              const defaultConnectionCount = connectionsUsingPreset(connections, preset.id).length;
              const builtIn = isBuiltInPreset(preset);
              const isActive = activePresetId !== "" && preset.id === activePresetId;
              const isGlobalDefault = preset.id === defaultPresetId;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`ignore-preset-card${isSelected ? " is-selected" : ""}`}
                  aria-pressed={isSelected}
                  aria-label={preset.name}
                  onClick={() => selectPreset(preset.id)}
                >
                  <span className="ignore-preset-card-name">{preset.name}</span>
                  <span className="ignore-preset-card-stats">
                    <span className="ignore-preset-card-meta">{t("ignorePresets.ruleCount", { count: effectiveCount })}</span>
                    <span className="ignore-preset-card-dot" aria-hidden="true">·</span>
                    <span className="ignore-preset-card-meta">{t("ignorePresets.connectionDefaultCount", { count: defaultConnectionCount })}</span>
                  </span>
                  <span className="ignore-preset-card-foot">
                    {(isActive || isGlobalDefault || builtIn) && (
                      <span className="ignore-preset-badges">
                        {isActive && <span className="ignore-preset-badge is-current">{t("ignorePresets.currentInUseBadge")}</span>}
                        {isGlobalDefault && <span className="ignore-preset-badge is-global">{t("ignorePresets.globalDefaultBadge")}</span>}
                        {builtIn && <span className="ignore-preset-badge is-built-in">{t("ignorePresets.builtInBadge")}</span>}
                      </span>
                    )}
                    <span className="ignore-preset-card-hint">{builtIn ? t("ignorePresets.builtInHint") : t("ignorePresets.editableHint")}</span>
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="ignore-preset-resolution">
          <div className="ignore-preset-resolution-title">{t("ignorePresets.priorityTitle")}</div>
          <ol className="ignore-preset-priority-list">
            {[
              t("ignorePresets.priorityManual"),
              t("ignorePresets.priorityTarget"),
              t("ignorePresets.prioritySource"),
              t("ignorePresets.priorityGlobal"),
            ].map((label, index) => (
              <li key={label} className={`ignore-preset-priority-step${index === 0 ? " is-first" : ""}`}>
                <span className="ignore-preset-priority-number" aria-hidden="true">{index + 1}</span>
                <span>{label}</span>
              </li>
            ))}
          </ol>
          <p className="ignore-preset-hint ignore-preset-matrix-note">{t("ignorePresets.matrixFallbackNote")}</p>
        </div>

        <p className="ignore-preset-hint ignore-preset-list-hint">{t("ignorePresets.listHint")}</p>
      </aside>

      <div className="ignore-preset-detail">
        {!selectedPreset ? (
          <div className="ignore-key-empty">{t("ignorePresets.selectPresetHint")}</div>
        ) : (
          <>
            <div className="ignore-preset-detail-head">
              <div className="ignore-preset-detail-heading">
                {renaming ? (
                  <form className="ignore-preset-rename-form" onSubmit={submitRename}>
                    <input
                      type="text"
                      className={`search-input ignore-preset-name-input${renameError ? " is-invalid" : ""}`}
                      autoFocus
                      spellCheck={false}
                      maxLength={MAX_IGNORE_PRESET_NAME_LENGTH}
                      aria-label={t("ignorePresets.renamePlaceholder")}
                      aria-invalid={Boolean(renameError) || undefined}
                      placeholder={t("ignorePresets.renamePlaceholder")}
                      value={renameDraft}
                      onChange={(event) => {
                        setRenameDraft(event.target.value);
                        if (renameError) setRenameError("");
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        submitRename();
                      }}
                    />
                    <button type="submit" className="btn btn-primary btn-sm ignore-preset-action">
                      {t("ignorePresets.renameSave")}
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm ignore-preset-action" onClick={cancelRename}>
                      {t("ignorePresets.renameCancel")}
                    </button>
                  </form>
                ) : (
                  <div className="ignore-preset-title-row">
                    <h5 className="ignore-preset-title">{selectedPreset.name}</h5>
                    {selectedIsGlobalDefault && (
                      <span className="ignore-preset-badge is-global">{t("ignorePresets.globalDefaultBadge")}</span>
                    )}
                    {selectedIsActive && <span className="ignore-preset-badge is-current">{t("ignorePresets.currentInUseBadge")}</span>}
                  </div>
                )}

                {renameError && (
                  <div className="ignore-preset-form-error" role="alert">
                    {renameError}
                  </div>
                )}

                <div className="ignore-preset-summary">
                  {t("ignorePresets.detailSummary", {
                    rules: selectedEffectiveRuleCount,
                    connections: selectedReferences.length,
                    global: t("ignorePresets.globalDefaultBadge"),
                  })}
                </div>
              </div>

              {!renaming && (
                <div className="ignore-preset-actions">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm ignore-preset-action"
                    onClick={() => {
                      setRenameDraft(selectedPreset.name);
                      setRenameError("");
                      setRenaming(true);
                    }}
                  >
                    {t("ignorePresets.rename")}
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm ignore-preset-action" onClick={handleDuplicate}>
                    {t("ignorePresets.duplicate")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-danger btn-sm ignore-preset-action ignore-preset-delete-action"
                    disabled={selectedBuiltIn}
                    onClick={handleDeletePreset}
                  >
                    {t("ignorePresets.deletePreset")}
                  </button>
                </div>
              )}
            </div>

            <div className="ignore-preset-global-row">
              <svg className="ignore-preset-global-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
                <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9L12 3z" />
              </svg>
              <div className="ignore-preset-global-copy">
                <strong className="ignore-preset-global-title">{t("ignorePresets.setAsGlobalDefault")}</strong>
                <span className="ignore-preset-hint">{t("ignorePresets.globalDefaultHint")}</span>
                <span className="ignore-preset-hint">{t("ignorePresets.globalDefaultCurrent", { name: defaultPreset?.name ?? "" })}</span>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm ignore-preset-action ignore-preset-global-action"
                disabled={selectedIsGlobalDefault}
                onClick={handleSetGlobalDefault}
              >
                {t("ignorePresets.setAsGlobalDefault")}
              </button>
            </div>

            <div className="ignore-preset-section">
              <div className="ignore-preset-section-head">
                <div className="ignore-preset-section-heading">
                  <h6 className="ignore-preset-section-title">{t("ignorePresets.rulesTitle")}</h6>
                  <span className="ignore-preset-count-pill">{selectedEffectiveRuleCount}</span>
                  <span className="ignore-preset-hint">{t("ignorePresets.rulesEnabledCount", { count: selectedEffectiveRuleCount })}</span>
                </div>
                <span className="ignore-preset-hint">{t("ignorePresets.rulesHint")}</span>
              </div>

              {selectedPreset.rules.length > 0 ? (
                <div className="ignore-key-list ignore-preset-rule-list">
                  {selectedPreset.rules.map((rule) => {
                    const removeLabel = t("ignoreKeys.removeAria", { pattern: rule.pattern });
                    const scopeLabel = rule.onlyDataId
                      ? t("ignorePresets.ruleScopeOnly", { dataId: rule.onlyDataId })
                      : t("ignorePresets.ruleScopeAll");
                    const meta: string[] = [scopeLabel];
                    if (rule.reason) meta.push(rule.reason);
                    const editingReason = reasonEditRuleId === rule.id;
                    return (
                      <div className={`ignore-key-card ignore-preset-rule${rule.enabled ? "" : " is-disabled"}`} key={rule.id}>
                        <div className="ignore-key-card-main">
                          <div className="ignore-key-card-top">
                            <code className="ignore-key-pattern" title={rule.pattern}>
                              {rule.pattern}
                            </code>
                            {!rule.enabled && <span className="ignore-preset-disabled-tag">{t("ignorePresets.ruleDisabledTag")}</span>}
                          </div>
                          <div className="ignore-preset-rule-meta-row">
                            <div className="ignore-key-meta" title={meta.join(" · ")}>
                              <span className={`ignore-preset-scope${rule.onlyDataId ? " is-scoped" : " is-all"}`}>{scopeLabel}</span>
                              {rule.reason && !editingReason && <span className="ignore-preset-reason-text">{rule.reason}</span>}
                            </div>
                            {!editingReason && (
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm ignore-preset-action ignore-preset-reason-trigger"
                                onClick={() => startEditReason(rule)}
                              >
                                {t("common.edit")}
                              </button>
                            )}
                          </div>
                          {!rule.enabled && <div className="ignore-preset-rule-disabled-hint">{t("ignorePresets.ruleDisabledHint")}</div>}
                          {editingReason && (
                            <form
                              className="ignore-preset-reason-form"
                              onSubmit={(event) => {
                                event.preventDefault();
                                saveReason(rule.id);
                              }}
                            >
                              <input
                                type="text"
                                className="search-input ignore-preset-reason-input"
                                autoFocus
                                aria-label={`${t("ignoreKeys.reasonAria")} ${rule.pattern}`}
                                placeholder={t("ignoreKeys.reasonPlaceholder")}
                                value={reasonDraft}
                                onChange={(event) => setReasonDraft(event.target.value)}
                                onKeyDown={(event) => {
                                  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                                  event.preventDefault();
                                  saveReason(rule.id);
                                }}
                              />
                              <button type="submit" className="btn btn-primary btn-sm ignore-preset-action">
                                {t("common.save")}
                              </button>
                              <button type="button" className="btn btn-ghost btn-sm ignore-preset-action" onClick={cancelEditReason}>
                                {t("common.cancel")}
                              </button>
                            </form>
                          )}
                        </div>
                        <div className="ignore-preset-rule-controls">
                          <label className="ignore-key-switch ignore-preset-switch">
                            <input
                              type="checkbox"
                              role="switch"
                              aria-label={t("ignoreKeys.enabledAria", { pattern: rule.pattern })}
                              checked={rule.enabled}
                              onChange={(event) => toggleRule(rule.id, event.target.checked)}
                            />
                            <span className="ignore-key-switch-track" aria-hidden="true" />
                          </label>
                          <button
                            type="button"
                            className="ignore-key-remove ignore-preset-rule-remove"
                            aria-label={removeLabel}
                            title={removeLabel}
                            onClick={() => setPendingDeleteRuleId(rule.id)}
                          >
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v6M14 11v6" />
                            </svg>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="ignore-preset-empty">
                  <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M4 5h16v14H4zM4 13h5l2 3h2l2-3h5" />
                  </svg>
                  <strong>{t("ignorePresets.noRules")}</strong>
                  <span>{t("ignorePresets.emptyPresetHint")}</span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm ignore-preset-action ignore-preset-empty-action"
                    onClick={() => {
                      patternInputRef.current?.focus();
                      patternInputRef.current?.scrollIntoView?.({ block: "center" });
                    }}
                  >
                    {t("ignorePresets.addFirstRule")}
                  </button>
                </div>
              )}
            </div>

            <div className="ignore-preset-add-card">
              <div className="ignore-preset-add-head">
                <h6 className="ignore-preset-section-title">{t("ignorePresets.addRuleTitle")}</h6>
                <span className="ignore-preset-hint">{t("ignorePresets.addRuleHint")}</span>
              </div>
              <form
                className="ignore-key-form ignore-preset-add-rule"
                onSubmit={(event) => {
                  event.preventDefault();
                  submitAddRule();
                }}
              >
                <div className="ignore-key-form-row">
                  <input
                    ref={patternInputRef}
                    type="text"
                    className="search-input mono ignore-key-input-pattern"
                    spellCheck={false}
                    aria-label={t("ignoreKeys.patternAria")}
                    placeholder={t("ignoreKeys.patternPlaceholder")}
                    value={pattern}
                    onChange={(event) => {
                      setPattern(event.target.value);
                      setRuleFormNote("");
                    }}
                    onKeyDown={handleRuleKeyDown}
                  />
                  <input
                    type="text"
                    className="search-input mono ignore-key-input-dataid"
                    spellCheck={false}
                    aria-label={t("ignoreKeys.dataIdAria")}
                    placeholder={t("ignoreKeys.dataIdPlaceholder")}
                    value={onlyDataId}
                    onChange={(event) => setOnlyDataId(event.target.value)}
                    onKeyDown={handleRuleKeyDown}
                  />
                  <input
                    type="text"
                    className="search-input ignore-key-input-reason"
                    aria-label={t("ignoreKeys.reasonAria")}
                    placeholder={t("ignoreKeys.reasonPlaceholder")}
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    onKeyDown={handleRuleKeyDown}
                  />
                  <button type="submit" className="btn btn-primary btn-sm ignore-key-add ignore-preset-action" disabled={!pattern.trim()}>
                    {t("ignoreKeys.addRule")}
                  </button>
                </div>
                {ruleFormNote && (
                  <div className="ignore-key-form-note" role="status">
                    {ruleFormNote}
                  </div>
                )}
                <div className="ignore-key-foot">{t("ignoreKeys.footer")}</div>
              </form>
            </div>

            <div className="ignore-preset-references">
              <div className="ignore-preset-references-head">
                <div className="ignore-preset-section-heading">
                  <h6 className="ignore-preset-section-title">{t("ignorePresets.referencedBy", { count: selectedReferences.length })}</h6>
                </div>
                <button type="button" className="ignore-preset-link-btn" onClick={openConnectionsManager}>
                  {t("ignorePresets.goConnections")}
                </button>
              </div>
              {selectedReferences.length > 0 ? (
                <ul className="ignore-preset-reference-list">
                  {selectedReferences.map((conn) => (
                    <li key={conn.id} className="ignore-preset-reference">
                      <button type="button" className="ignore-preset-reference-btn" onClick={openConnectionsManager}>
                        <span className="ignore-preset-reference-env">{environmentLabel(conn, t)}</span>
                        <span className="ignore-preset-reference-name">{conn.name}</span>
                        <span className="ignore-preset-reference-meta">
                          {projectLabel(conn, t)} · {environmentLabel(conn, t)} · Nacos
                        </span>
                        <svg className="ignore-preset-reference-arrow" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="m9 18 6-6-6-6" />
                        </svg>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="ignore-key-empty">{t("ignorePresets.noReferences")}</div>
              )}
              <p className="ignore-preset-hint ignore-preset-references-hint">{t("ignorePresets.referencesHint")}</p>
            </div>
          </>
        )}
      </div>

      {pendingDeletePreset && (
        <div
          className="modal-overlay ignore-preset-modal-backdrop"
          {...deleteOverlayDismiss}
        >
          <div className="ignore-preset-modal" role="dialog" aria-modal="true" aria-labelledby={deleteTitleId}>
            <svg className="ignore-preset-modal-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 8v5M12 16h.01" />
            </svg>
            <h5 id={deleteTitleId} className="ignore-preset-modal-title">
              {t("ignorePresets.deleteTitle", { name: pendingDeletePreset.name })}
            </h5>
            {pendingDeleteReferences.length > 0 ? (
              <>
                <p className="ignore-preset-modal-copy">{t("ignorePresets.deleteAffected", { count: pendingDeleteReferences.length })}</p>
                <div className="ignore-preset-modal-connections">
                  {pendingDeleteReferences.map((conn) => (
                    <span key={conn.id} className="ignore-preset-modal-connection">{conn.name}</span>
                  ))}
                </div>
                <p className="ignore-preset-modal-copy">
                  {t("ignorePresets.deleteFallbackNote", { name: fallbackAfterDelete?.name ?? "" })}
                </p>
              </>
            ) : (
              <p className="ignore-preset-modal-copy">{t("ignorePresets.deleteConfirm", { name: pendingDeletePreset.name })}</p>
            )}
            <div className="ignore-preset-modal-actions">
              <button type="button" className="btn btn-ghost btn-sm" onClick={cancelDeletePreset} autoFocus>
                {t("ignorePresets.renameCancel")}
              </button>
              <button type="button" className="btn btn-danger btn-sm ignore-preset-modal-danger" onClick={confirmDeletePreset}>
                {t("ignorePresets.deletePreset")}
              </button>
            </div>
          </div>
        </div>
      )}
      {pendingDeleteRule && (
        <ConfirmModal
          title={t("ignorePresets.deleteRuleTitle")}
          message={t("ignorePresets.deleteRuleMessage", {
            pattern: pendingDeleteRule.pattern,
            scope: pendingDeleteRule.onlyDataId
              ? t("ignoreKeys.onlyDataId", { dataId: pendingDeleteRule.onlyDataId })
              : t("ignoreKeys.allDataIds"),
          })}
          confirmLabel={t("common.delete")}
          cancelLabel={t("common.cancel")}
          danger
          onConfirm={confirmDeleteRule}
          onCancel={() => setPendingDeleteRuleId("")}
        />
      )}
    </div>
  );
}
