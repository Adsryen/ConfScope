import { useEffect, useRef, useState } from "react";
import { useTranslation } from "../i18n";
import type { IgnoreCommentMode } from "../lib/ignoreComments";
import { EscapePriority, useEscape } from "../lib/useEscape";

interface Props {
  value: IgnoreCommentMode;
  onChange: (mode: IgnoreCommentMode) => void;
  disabled?: boolean;
  disabledReason?: string;
  className?: string;
}

const OPTIONS: IgnoreCommentMode[] = ["off", "pure", "all"];

/** 配置对比的注释处理控制：参与对比 / 忽略纯注释行 / 忽略注释（含行尾注释）。 */
export default function IgnoreCommentsControl({ value, onChange, disabled, disabledReason, className }: Props): JSX.Element {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const active = value !== "off";
  const label =
    value === "pure"
      ? t("ignoreComments.triggerPure")
      : value === "all"
        ? t("ignoreComments.triggerAll")
        : t("ignoreComments.trigger");

  useEscape(open, () => {
    setOpen(false);
    triggerRef.current?.focus();
  }, EscapePriority.dropdown);
  useEffect(() => {
    if (!open) return;
    const handleMouseDown = (event: MouseEvent) => {
      const root = rootRef.current;
      if (root && !(event.target instanceof Node && root.contains(event.target))) setOpen(false);
    };
    document.addEventListener("mousedown", handleMouseDown);
    return () => document.removeEventListener("mousedown", handleMouseDown);
  }, [open]);
  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  const choose = (mode: IgnoreCommentMode) => {
    onChange(mode);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const triggerClass = `btn btn-ghost btn-sm ignore-comment-trigger${active ? " is-active" : ""}`;
  const triggerContent = (
    <>
      <span className="ignore-comment-hash" aria-hidden="true">#</span>
      <span>{label}</span>
      <span className="ignore-comment-caret" aria-hidden="true">▾</span>
    </>
  );

  return (
    <div className={`ignore-comment-control${className ? ` ${className}` : ""}`} ref={rootRef}>
      {disabled ? (
        <span className="ignore-comment-disabled-guard" title={disabledReason}>
          <button type="button" className={triggerClass} aria-haspopup="menu" disabled>
            {triggerContent}
          </button>
        </span>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          className={triggerClass}
          aria-haspopup="menu"
          aria-expanded={open}
          title={t("ignoreComments.triggerTitle")}
          onClick={() => setOpen((current) => !current)}
        >
          {triggerContent}
        </button>
      )}
      {open && (
        <div className="ignore-comment-menu" role="menu" aria-label={t("ignoreComments.title")}>
          <div className="ignore-comment-menu-title">{t("ignoreComments.title")}</div>
          {OPTIONS.map((mode) => {
            const checked = value === mode;
            return (
              <button
                key={mode}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                className={`ignore-comment-option${checked ? " is-selected" : ""}`}
                onClick={() => choose(mode)}
              >
                <span className="ignore-comment-radio" aria-hidden="true">{checked ? "●" : "○"}</span>
                <span className="ignore-comment-option-main">
                  <span className="ignore-comment-option-name">{t(`ignoreComments.option.${mode}`)}</span>
                  <span className="ignore-comment-option-desc">{t(`ignoreComments.option.${mode}Hint`)}</span>
                </span>
              </button>
            );
          })}
          <div className="ignore-comment-menu-note">{t("ignoreComments.scopeNote")}</div>
        </div>
      )}
    </div>
  );
}
