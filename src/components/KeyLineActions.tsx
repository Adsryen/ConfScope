import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "../i18n";
import { EscapePriority, useEscape } from "../lib/useEscape";
import { wildcardSuggestionsForKey } from "../lib/ignoreKeyRules";
import { subscribeClosePopovers } from "../lib/popoverBus";
import type { AddKeyToPresetRequest } from "./DiffPanel";

/** 行号 gutter 菜单的锚点与归属信息（x / y 为 viewport 坐标系）。 */
export interface KeyLineMenuState {
  key: string;
  dataId: string;
  side: "left" | "right";
  lineNo: number;
  x: number;
  y: number;
  /** 该侧（或整行）已在当前生效预设中：菜单提示状态，且不再重复发起添加。 */
  alreadyIgnored: boolean;
}

interface Props {
  menu: KeyLineMenuState;
  currentIgnorePresetName?: string;
  onAddKeyToPreset?: (request: AddKeyToPresetRequest) => void;
  /** 关闭菜单；restoreFocus=true 时由宿主把焦点还回触发行号按钮。 */
  onClose: (restoreFocus?: boolean) => void;
}

/**
 * 差异正文行号 gutter 的锚定菜单：把该行解析出的完整键路径加入当前忽略预设（仅本文件 / 全部配置），
 * 或只复制键名。只负责 UI 与回调，真正的 settings 写入与 toast 由 DiffView 负责。
 */
export default function KeyLineActions({ menu, currentIgnorePresetName, onAddKeyToPreset, onClose }: Props) {
  const { t } = useTranslation();
  const menuRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // 菜单自己吃 Esc（比页面/查找栏更内层），关闭后焦点由宿主还给触发按钮。
  useEscape(true, () => closeRef.current(true), EscapePriority.dropdown);
  // 路由/模式切换时统一收起 portal 菜单。
  useEffect(() => subscribeClosePopovers(() => closeRef.current(false)), []);

  // 打开或切换到另一行时把焦点放进首个可用菜单项，键盘可直接上下选择、Enter 触发。
  useEffect(() => {
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    const first = items ? Array.from(items).find((item) => item.getAttribute("aria-disabled") !== "true") : undefined;
    first?.focus();
  }, [menu.key, menu.side, menu.lineNo, menu.dataId]);

  // 外部点击关闭。监听 pointerdown / mousedown / click 三种口径（测试/旧 WebView 可能只派发其一）：
  // - 菜单自身内部的按下不关，否则点菜单项前菜单就先消失；
  // - 任意行号 ＋ 按钮带 data-diff-key-trigger，交给按钮自己的 click 做切换/换锚点。
  useEffect(() => {
    const handlePressOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (menuRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-diff-key-trigger]")) return;
      closeRef.current(false);
    };
    document.addEventListener("pointerdown", handlePressOutside, true);
    document.addEventListener("mousedown", handlePressOutside, true);
    document.addEventListener("click", handlePressOutside, true);
    return () => {
      document.removeEventListener("pointerdown", handlePressOutside, true);
      document.removeEventListener("mousedown", handlePressOutside, true);
      document.removeEventListener("click", handlePressOutside, true);
    };
  }, []);

  const alreadyIgnored = menu.alreadyIgnored;
  const dataIdLabel = menu.dataId || "-";
  const presetLabel = currentIgnorePresetName || "-";

  const addToScope = (scope: "current" | "all") => {
    if (alreadyIgnored) return;
    onAddKeyToPreset?.({
      key: menu.key,
      dataId: menu.dataId,
      side: menu.side,
      lineNo: menu.lineNo,
      scope,
    });
    closeRef.current(true);
  };

  const wildcardSuggestions = alreadyIgnored ? [] : wildcardSuggestionsForKey(menu.key);
  const addWildcard = (pattern: string) => {
    if (alreadyIgnored) return;
    onAddKeyToPreset?.({
      key: menu.key,
      pattern,
      // 通配只对「全部配置」提供：*.password / parent.* 的快速规则本身用于可复用预设，不绑定单个 dataId。
      dataId: menu.dataId,
      side: menu.side,
      lineNo: menu.lineNo,
      scope: "all",
    });
    closeRef.current(true);
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
    if (items.length === 0) return;
    event.preventDefault();
    const currentIndex = items.findIndex((item) => item === document.activeElement);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex = currentIndex < 0 ? (delta > 0 ? 0 : items.length - 1) : (currentIndex + delta + items.length) % items.length;
    items[nextIndex]?.focus();
  };

  const scopedTitle = t("ignoreLines.currentDataIdTitle");
  const scopedHint = t("ignoreLines.currentDataIdHint", { dataId: dataIdLabel });
  const allTitle = t("ignoreLines.allConfigsTitle");
  const allHint = t("ignoreLines.allConfigsHint");
  const suggestionSummary = (kind: "leaf" | "parent") =>
    t(kind === "leaf" ? "ignoreLines.wildcardLeafSummary" : "ignoreLines.wildcardParentSummary");

  return createPortal(
    <div
      ref={menuRef}
      className="diff-key-menu diff-key-menu-v2"
      role="menu"
      aria-label={t("ignoreLines.addTitle")}
      style={{ position: "fixed", left: menu.x, top: menu.y, zIndex: 60 }}
      data-side={menu.side}
      data-line-no={menu.lineNo}
      data-key={menu.key}
      onKeyDown={handleMenuKeyDown}
    >
      <div className="diff-key-menu-head">
        <span className="diff-key-menu-head-icon" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="8" cy="15" r="4" />
            <path d="m11 12 8-8M16 7l3 3M19 4l2 2" />
          </svg>
        </span>
        <span className="diff-key-menu-head-title">{t("ignoreLines.addTitle")}</span>
        <span className="diff-key-menu-esc" aria-hidden="true">Esc</span>
      </div>

      <div className="diff-key-menu-key-well">
        <code className="diff-key-menu-key">{menu.key}</code>
        <div className="diff-key-menu-meta">{t("ignoreLines.lineMeta", { line: menu.lineNo, dataId: dataIdLabel, preset: presetLabel })}</div>
      </div>
      {alreadyIgnored && <div className="diff-key-menu-status">{t("ignoreLines.alreadyIgnored")}</div>}

      <div className="diff-key-menu-section">
        <span>{t("ignoreLines.exactSection")}</span>
        <span className="diff-key-menu-section-hint">{t("ignoreLines.exactSectionHint")}</span>
      </div>
      <button
        type="button"
        role="menuitem"
        className="diff-key-menu-option is-default"
        data-action="add-scoped"
        aria-label={`${scopedTitle} · ${scopedHint}`}
        aria-disabled={alreadyIgnored || undefined}
        onClick={() => addToScope("current")}
      >
        <span className="diff-key-menu-option-icon" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </span>
        <span className="diff-key-menu-option-main">
          <span className="diff-key-menu-option-title">{scopedTitle}</span>
          <span className="diff-key-menu-option-hint">{scopedHint}</span>
        </span>
        <span className="diff-key-menu-option-badge">{t("ignoreLines.currentFileBadge")}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="diff-key-menu-option"
        data-action="add-all"
        aria-label={`${allTitle} · ${allHint}`}
        aria-disabled={alreadyIgnored || undefined}
        onClick={() => addToScope("all")}
      >
        <span className="diff-key-menu-option-icon is-muted" aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </span>
        <span className="diff-key-menu-option-main">
          <span className="diff-key-menu-option-title">{allTitle}</span>
          <span className="diff-key-menu-option-hint">{allHint}</span>
        </span>
        <span className="diff-key-menu-option-badge is-neutral">{t("ignoreLines.allConfigsBadge")}</span>
      </button>

      {wildcardSuggestions.length > 0 && (
        <>
          <div className="diff-key-menu-divider" role="separator" />
          <div className="diff-key-menu-section">
            <span>{t("ignoreLines.wildcardSection")}</span>
            <span className="diff-key-menu-section-hint">{t("ignoreLines.wildcardSectionHint")}</span>
          </div>
          {wildcardSuggestions.map((suggestion) => {
            const summary = suggestionSummary(suggestion.kind);
            return (
              <button
                key={`${suggestion.kind}-${suggestion.pattern}`}
                type="button"
                role="menuitem"
                className="diff-key-menu-wildcard"
                data-action={`add-wildcard-${suggestion.kind}`}
                data-pattern={suggestion.pattern}
                aria-label={`${suggestion.pattern} · ${summary}`}
                onClick={() => addWildcard(suggestion.pattern)}
              >
                <span className="diff-key-menu-pattern-chip" title={suggestion.pattern}>{suggestion.pattern}</span>
                <span className="diff-key-menu-wildcard-main">
                  <span className="diff-key-menu-option-title">{summary}</span>
                  <span className="diff-key-menu-option-hint">{t("ignoreLines.wildcardScopeHint")}</span>
                </span>
              </button>
            );
          })}
        </>
      )}
      <div className="diff-key-menu-footer-hint">{t("ignoreLines.menuKeyboardHint")}</div>
    </div>,
    document.body
  );
}
