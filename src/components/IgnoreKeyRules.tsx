import { useState } from "react";
import { useTranslation } from "../i18n";
import { isRuleEffective, makeIgnoreKeyRule } from "../lib/ignoreKeyRules";
import type { IgnoreKeyRule } from "../store/settings";
import ConfirmModal from "./ConfirmModal";

export interface IgnoreKeyRulesPanelProps {
  rules: IgnoreKeyRule[];
  onRulesChange: (rules: IgnoreKeyRule[]) => void;
  showIgnored: boolean;
  onShowIgnoredChange: (checked: boolean) => void;
  /** 每条规则在当前对比里的命中键数，按 rule.id 索引。 */
  hitCounts?: Record<string, number>;
  variant?: "diff" | "matrix";
}

/**
 * 「忽略键规则」规则列表 + 新增表单（配置对比弹层 / 配置矩阵整行面板共用）。
 * 组件自身不读写存储：rules / showIgnored 全由调用方接到同一份 settings.ignoreKeyRules，
 * 所以在一处增删改或开关，另一处立即跟着变。
 */
export default function IgnoreKeyRulesPanel({
  rules,
  onRulesChange,
  showIgnored,
  onShowIgnoredChange,
  hitCounts,
  variant = "diff",
}: IgnoreKeyRulesPanelProps) {
  const { t } = useTranslation();
  const [pattern, setPattern] = useState("");
  const [onlyDataId, setOnlyDataId] = useState("");
  const [reason, setReason] = useState("");
  const [formNote, setFormNote] = useState("");
  const [pendingRemoveId, setPendingRemoveId] = useState("");

  const effectiveCount = rules.filter(isRuleEffective).length;
  const pendingRemoveRule = rules.find((rule) => rule.id === pendingRemoveId) ?? null;
  const updateRule = (id: string, patch: Partial<IgnoreKeyRule>) => {
    onRulesChange(rules.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)));
  };
  const removeRule = (id: string) => {
    setFormNote("");
    onRulesChange(rules.filter((rule) => rule.id !== id));
  };
  const addRule = () => {
    const trimmedPattern = pattern.trim();
    if (!trimmedPattern) return;
    const trimmedDataId = onlyDataId.trim();
    if (rules.some((rule) => rule.pattern === trimmedPattern && rule.onlyDataId === trimmedDataId)) {
      setFormNote(t("ignoreKeys.alreadyExists"));
      return;
    }
    onRulesChange([
      ...rules,
      makeIgnoreKeyRule({ pattern: trimmedPattern, onlyDataId: trimmedDataId, reason: reason.trim(), enabled: true }),
    ]);
    setPattern("");
    setOnlyDataId("");
    setReason("");
    setFormNote("");
  };

  return (
    <div className={`ignore-key-panel ignore-key-panel-${variant}`}>
      <div className="ignore-key-head">
        <div className="ignore-key-head-main">
          <strong className="ignore-key-title">{t("ignoreKeys.title")}</strong>
          <span className="ignore-key-active-count">{t("ignoreKeys.activeSummary", { count: effectiveCount })}</span>
        </div>
        <label className="check-row ignore-key-show">
          <input type="checkbox" checked={showIgnored} onChange={(e) => onShowIgnoredChange(e.target.checked)} />
          <span>{t("ignoreKeys.showIgnored")}</span>
        </label>
      </div>
      <p className="ignore-key-desc">{variant === "matrix" ? t("ignoreKeys.matrixSummary", { count: effectiveCount }) : t("ignoreKeys.subtitle")}</p>

      {rules.length > 0 ? (
        <div className="ignore-key-list">
          {rules.map((rule) => {
            const meta: string[] = [rule.onlyDataId ? t("ignoreKeys.onlyDataId", { dataId: rule.onlyDataId }) : t("ignoreKeys.allDataIds")];
            if (hitCounts && typeof hitCounts[rule.id] === "number") meta.push(t("ignoreKeys.hitCount", { count: hitCounts[rule.id] }));
            if (rule.reason) meta.push(rule.reason);
            return (
              <div className={`ignore-key-card${rule.enabled ? "" : " is-disabled"}`} key={rule.id}>
                <div className="ignore-key-card-main">
                  <div className="ignore-key-card-top">
                    <code className="ignore-key-pattern" title={rule.pattern}>{rule.pattern}</code>
                    <button
                      type="button"
                      className="ignore-key-remove"
                      aria-label={t("ignoreKeys.removeAria", { pattern: rule.pattern })}
                      title={t("ignoreKeys.removeAria", { pattern: rule.pattern })}
                      onClick={() => setPendingRemoveId(rule.id)}
                    >
                      ×
                    </button>
                  </div>
                  <div className="ignore-key-meta" title={meta.join(" · ")}>
                    {meta.join(" · ")}
                  </div>
                </div>
                <label className="ignore-key-switch">
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label={t("ignoreKeys.enabledAria", { pattern: rule.pattern })}
                    checked={rule.enabled}
                    onChange={(e) => updateRule(rule.id, { enabled: e.target.checked })}
                  />
                  <span className="ignore-key-switch-track" aria-hidden="true" />
                </label>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="ignore-key-empty">{t("ignoreKeys.empty")}</div>
      )}

      <div className="ignore-key-form">
        <div className="ignore-key-form-row">
          <input
            type="text"
            className="search-input mono ignore-key-input-pattern"
            spellCheck={false}
            aria-label={t("ignoreKeys.patternAria")}
            placeholder={t("ignoreKeys.patternPlaceholder")}
            value={pattern}
            onChange={(e) => {
              setPattern(e.target.value);
              setFormNote("");
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addRule();
              }
            }}
          />
          <input
            type="text"
            className="search-input mono ignore-key-input-dataid"
            spellCheck={false}
            aria-label={t("ignoreKeys.dataIdAria")}
            placeholder={t("ignoreKeys.dataIdPlaceholder")}
            value={onlyDataId}
            onChange={(e) => setOnlyDataId(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addRule();
              }
            }}
          />
          <input
            type="text"
            className="search-input ignore-key-input-reason"
            aria-label={t("ignoreKeys.reasonAria")}
            placeholder={t("ignoreKeys.reasonPlaceholder")}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addRule();
              }
            }}
          />
          <button type="button" className="btn btn-primary btn-sm ignore-key-add" onClick={addRule} disabled={!pattern.trim()}>
            {t("ignoreKeys.addRule")}
          </button>
        </div>
        {formNote && <div className="ignore-key-form-note" role="status">{formNote}</div>}
        <div className="ignore-key-foot">{variant === "matrix" ? t("ignoreKeys.matrixFooter") : t("ignoreKeys.footer")}</div>
      </div>
      {pendingRemoveRule && (
        <ConfirmModal
          title={t("ignorePresets.deleteRuleTitle")}
          message={t("ignorePresets.deleteRuleMessage", {
            pattern: pendingRemoveRule.pattern,
            scope: pendingRemoveRule.onlyDataId
              ? t("ignoreKeys.onlyDataId", { dataId: pendingRemoveRule.onlyDataId })
              : t("ignoreKeys.allDataIds"),
          })}
          confirmLabel={t("common.delete")}
          cancelLabel={t("common.cancel")}
          danger
          onConfirm={() => {
            removeRule(pendingRemoveRule.id);
            setPendingRemoveId("");
          }}
          onCancel={() => setPendingRemoveId("")}
        />
      )}
    </div>
  );
}
