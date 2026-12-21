import { useEffect, useRef, useState } from "react";
import { useTranslation } from "../i18n";
import { effectiveIgnoreKeyRules } from "../lib/ignoreKeyRules";
import { EscapePriority, useEscape } from "../lib/useEscape";
import type { IgnorePresetResolution } from "../lib/ignoreKeyPresets";
import type { IgnoreKeyPreset } from "../store/settings";

export interface IgnorePresetSwitcherProps {
  resolution: IgnorePresetResolution;
  presets: IgnoreKeyPreset[];
  defaultPresetId: string;
  activePresetId: string;
  onSelectPreset: (presetId: string) => void;
  onManagePresets: () => void;
  className?: string;
  /** 本次页面会话是否临时启用忽略规则；默认启用。关闭只影响生效规则，不修改预设/规则/连接默认。 */
  rulesEnabled?: boolean;
  /** 提供后菜单顶部显示「启用忽略规则」开关；可选让宿主决定是否支持临时关闭。 */
  onToggleRulesEnabled?: (enabled: boolean) => void;
}

/** 连接展示名：环境名优先，其次连接名，最后回退连接 id。 */
function connectionDisplayLabel(connection: IgnorePresetResolution["sourceConnection"]): string {
  if (!connection) return "";
  return [connection.environmentName || connection.name || connection.id].filter(Boolean).join(" / ");
}

/**
 * 忽略键预设切换器：DiffView / AuditView 共用的菜单触发器。
 * 组件自身不读写存储，预设、当前解析结果与选择动作全部经 props 注入。
 */
export default function IgnorePresetSwitcher({
  resolution,
  presets,
  defaultPresetId,
  activePresetId,
  onSelectPreset,
  onManagePresets,
  className,
  rulesEnabled = true,
  onToggleRulesEnabled,
}: IgnorePresetSwitcherProps): JSX.Element {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const isAutoMode = activePresetId === "";

  const triggerLabel = rulesEnabled
    ? t("ignorePresets.trigger", {
        preset: resolution.preset.name,
        count: resolution.activeRuleCount,
      })
    : t("ignorePresets.triggerDisabled");

  // 自动模式显示解析来源；手动模式只说明「跟随连接默认」的含义。
  const autoDescription = (() => {
    if (!isAutoMode) return t("ignorePresets.followConnectionDefaultHint");
    const preset = resolution.preset.name;
    switch (resolution.source) {
      case "target-connection":
        return t("ignorePresets.resolvedFromTarget", {
          preset,
          connection: connectionDisplayLabel(resolution.sourceConnection),
        });
      case "source-connection":
        return t("ignorePresets.resolvedFromSource", {
          preset,
          connection: connectionDisplayLabel(resolution.sourceConnection),
        });
      case "matrix-common":
        return t("ignorePresets.resolvedMatrix", { preset });
      case "global-default":
        return t("ignorePresets.resolvedGlobal", { preset });
      case "manual":
      case "fallback":
      default:
        return t("ignorePresets.followConnectionDefaultHint");
    }
  })();

  useEscape(open, () => {
    setOpen(false);
    triggerRef.current?.focus();
  }, EscapePriority.dropdown);
  useEffect(() => {
    if (!open) return;
    const handleMouseDown = (event: MouseEvent) => {
      const root = rootRef.current;
      if (root && !(event.target instanceof Node && root.contains(event.target))) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handleMouseDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
    };
  }, [open]);

  const choosePreset = (presetId: string) => {
    onSelectPreset(presetId);
    setOpen(false);
  };

  const openPresetSettings = () => {
    onManagePresets();
    setOpen(false);
  };

  return (
    <div className={`ignore-preset-switcher${className ? ` ${className}` : ""}`} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`btn btn-ghost btn-sm ignore-preset-trigger${rulesEnabled ? "" : " is-disabled"}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={rulesEnabled ? (isAutoMode ? autoDescription : triggerLabel) : t("ignorePresets.disabledHint")}
        onClick={() => setOpen((current) => !current)}
      >
        {triggerLabel}
        <span className="ignore-preset-caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div className="ignore-preset-menu" role="menu" aria-label={t("ignorePresets.currentLabel")}>
          {onToggleRulesEnabled && (
            <>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={rulesEnabled}
                className="ignore-preset-master-row"
                onClick={() => onToggleRulesEnabled(!rulesEnabled)}
              >
                <span className="ignore-preset-item-main">
                  <span className="ignore-preset-item-name">{t("ignorePresets.enableRules")}</span>
                  <span className="ignore-preset-item-hint">
                    {t(rulesEnabled ? "ignorePresets.enableRulesHintOn" : "ignorePresets.enableRulesHintOff")}
                  </span>
                </span>
                <span className={`ignore-preset-master-switch${rulesEnabled ? " is-on" : ""}`} aria-hidden="true">
                  <span className="ignore-preset-master-knob" />
                </span>
              </button>
              <div className="ignore-preset-divider" role="separator" />
            </>
          )}
          <div className="ignore-preset-menu-label">{t("ignorePresets.currentLabel")}</div>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={activePresetId === ""}
            className={`ignore-preset-item ignore-preset-auto-item${isAutoMode ? " is-selected" : ""}`}
            onClick={() => choosePreset("")}
          >
            <span className="ignore-preset-item-main">
              <span className="ignore-preset-item-name">{t("ignorePresets.followConnectionDefault")}</span>
              <span className="ignore-preset-item-hint">{autoDescription}</span>
            </span>
          </button>
          <div className="ignore-preset-divider" role="separator" />
          {presets.map((preset) => {
            const ruleCount = effectiveIgnoreKeyRules(preset.rules).length;
            const checked = activePresetId === preset.id;
            const isEffective = isAutoMode && resolution.preset.id === preset.id;
            const isGlobalDefault = preset.id === defaultPresetId;
            const isConnectionDefault = resolution.sourceConnection?.defaultIgnorePresetId === preset.id;
            const connectionBadge =
              resolution.source === "target-connection"
                ? t("ignorePresets.targetConnectionDefaultBadge")
                : resolution.source === "source-connection"
                  ? t("ignorePresets.sourceConnectionDefaultBadge")
                  : t("ignorePresets.connectionDefaultBadge");
            const isMatrixCommon = resolution.source === "matrix-common" && preset.id === resolution.preset.id;
            const hasBadges = isEffective || isGlobalDefault || isConnectionDefault || isMatrixCommon;
            return (
              <button
                key={preset.id}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                className={`ignore-preset-item ignore-preset-option${checked ? " is-selected" : ""}${isEffective ? " is-effective" : ""}`}
                onClick={() => choosePreset(preset.id)}
              >
                <span className="ignore-preset-item-main">
                  <span className="ignore-preset-item-name">{preset.name}</span>
                  <span className="ignore-preset-item-meta">{t("ignorePresets.ruleCountShort", { count: ruleCount })}</span>
                </span>
                {hasBadges && (
                  <span className="ignore-preset-badges">
                    {isEffective && (
                      <span className="ignore-preset-badge ignore-preset-badge-effective">{t("ignorePresets.effectiveHint")}</span>
                    )}
                    {isGlobalDefault && (
                      <span className="ignore-preset-badge ignore-preset-badge-global">{t("ignorePresets.globalDefaultBadge")}</span>
                    )}
                    {isConnectionDefault && <span className="ignore-preset-badge ignore-preset-badge-connection">{connectionBadge}</span>}
                    {isMatrixCommon && (
                      <span className="ignore-preset-badge ignore-preset-badge-matrix">{t("ignorePresets.matrixCommonBadge")}</span>
                    )}
                  </span>
                )}
              </button>
            );
          })}
          <div className="ignore-preset-divider" role="separator" />
          <button type="button" role="menuitem" className="ignore-preset-item ignore-preset-manage" onClick={openPresetSettings}>
            <span className="ignore-preset-item-main">
              <span className="ignore-preset-item-name">{t("ignorePresets.manage")}</span>
              <span className="ignore-preset-item-hint">{t("ignorePresets.openSettings")}</span>
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
