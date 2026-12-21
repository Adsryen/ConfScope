/**
 * @vitest-environment jsdom
 */
import { fireEvent, render, screen, within } from "../test/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { effectiveIgnoreKeyRules } from "../lib/ignoreKeyRules";
import type { IgnorePresetResolution } from "../lib/ignoreKeyPresets";
import type { IgnoreKeyPreset, IgnoreKeyRule } from "../store/settings";
import IgnorePresetSwitcher from "./IgnorePresetSwitcher";
import type { IgnorePresetSwitcherProps } from "./IgnorePresetSwitcher";

function makeRule(id: string, pattern: string, enabled = true): IgnoreKeyRule {
  return { id, pattern, onlyDataId: "", reason: "", enabled };
}

const presets: IgnoreKeyPreset[] = [
  {
    id: "preset-default",
    name: "默认方案",
    rules: [makeRule("d1", "*.token")],
    builtIn: true,
  },
  {
    id: "preset-prod",
    name: "生产通用",
    rules: [
      makeRule("p1", "*.password"),
      makeRule("p2", "spring.datasource.*"),
      makeRule("p3", "*.disabled", false),
      makeRule("p4", "   "),
    ],
  },
  {
    id: "preset-staging",
    name: "预发宽松",
    rules: [makeRule("s1", "debug.*")],
  },
];

const targetConnection: NonNullable<IgnorePresetResolution["sourceConnection"]> = {
  id: "conn-target",
  environmentName: "预发",
  name: "云上公网",
  defaultIgnorePresetId: "preset-prod",
};

const sourceConnection: NonNullable<IgnorePresetResolution["sourceConnection"]> = {
  id: "conn-source",
  name: "本地开发",
  defaultIgnorePresetId: "preset-staging",
};

function makeResolution(presetId: string, patch: Partial<IgnorePresetResolution> = {}): IgnorePresetResolution {
  const preset = presets.find((item) => item.id === presetId) ?? presets[0];
  const rules = effectiveIgnoreKeyRules(preset.rules);
  return {
    preset,
    rules,
    activeRuleCount: rules.length,
    source: "manual",
    auto: false,
    ...patch,
  };
}

function renderSwitcher(overrides: Partial<IgnorePresetSwitcherProps> = {}) {
  const onSelectPreset = vi.fn();
  const onManagePresets = vi.fn();
  const props: IgnorePresetSwitcherProps = {
    resolution: makeResolution("preset-prod"),
    presets,
    defaultPresetId: "preset-default",
    activePresetId: "preset-prod",
    onSelectPreset,
    onManagePresets,
    ...overrides,
  };
  const view = render(
    <I18nProvider>
      <IgnorePresetSwitcher {...props} />
    </I18nProvider>
  );
  return { ...view, props, onSelectPreset, onManagePresets };
}

/** 按选项类名与名称定位预设列表项，避开自动项解析文案里也可能出现的预设名。 */
function presetItem(menu: HTMLElement, preset: IgnoreKeyPreset): HTMLElement {
  const item = within(menu)
    .getAllByRole("menuitemradio")
    .find(
      (candidate) =>
        candidate.classList.contains("ignore-preset-option") &&
        candidate.querySelector(".ignore-preset-item-name")?.textContent === preset.name
    );
  if (!item) throw new Error(`未找到预设项：${preset.name}`);
  return item;
}

describe("IgnorePresetSwitcher", () => {
  beforeEach(() => {
    localStorage.setItem("locale", "zh-CN");
  });

  afterEach(() => {
    localStorage.clear();
  });

  it("手动模式：触发器显示生效预设与生效规则数，菜单列出全部预设、规则数和徽标", () => {
    renderSwitcher();

    const trigger = screen.getByRole("button", { name: "忽略键规则 · 生产通用（2）" });
    expect(trigger).toHaveClass("btn", "btn-ghost", "btn-sm", "ignore-preset-trigger");
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveTextContent("忽略键规则 · 生产通用（2）");
    expect(trigger.querySelector(".ignore-preset-caret")).toHaveAttribute("aria-hidden", "true");

    fireEvent.click(trigger);

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const menu = screen.getByRole("menu", { name: "当前忽略预设" });
    expect(within(menu).getByText("当前忽略预设")).toBeInTheDocument();
    expect(within(menu).getAllByRole("separator")).toHaveLength(2);

    const autoItem = within(menu).getByRole("menuitemradio", { name: /跟随连接默认/ });
    expect(autoItem).toHaveAttribute("aria-checked", "false");
    expect(autoItem).toHaveTextContent("自动模式：按目标连接 → 来源连接 → 全局默认解析");
    expect(within(menu).queryByText(/当前解析：/)).not.toBeInTheDocument();

    const prod = presetItem(menu, presets[1]);
    expect(prod).toHaveAttribute("aria-checked", "true");
    expect(prod).toHaveClass("is-selected");
    expect(prod).toHaveTextContent("2 条规则");
    expect(prod).not.toHaveTextContent("3 条规则");

    const defaultItem = presetItem(menu, presets[0]);
    expect(defaultItem).toHaveAttribute("aria-checked", "false");
    expect(defaultItem).toHaveTextContent("1 条规则");
    expect(within(defaultItem).getByText("全局默认")).toBeInTheDocument();

    const staging = presetItem(menu, presets[2]);
    expect(staging).toHaveAttribute("aria-checked", "false");
    expect(staging).toHaveTextContent("1 条规则");

    const manage = within(menu).getByRole("menuitem", { name: /管理预设…/ });
    for (const item of [autoItem, prod, defaultItem, staging, manage]) {
      expect(item.tagName).toBe("BUTTON");
      expect(item).toHaveAttribute("type", "button");
      expect(item.tabIndex).toBe(0);
    }
  });

  it("自动模式目标连接：解析副文案包含环境名，自动项打勾而有效列表项不重复打勾", () => {
    const resolution = makeResolution("preset-prod", {
      source: "target-connection",
      sourceConnection: targetConnection,
      auto: true,
    });
    renderSwitcher({ resolution, activePresetId: "" });

    const trigger = screen.getByRole("button", { name: "忽略键规则 · 生产通用（2）" });
    expect(trigger).toHaveAttribute("title", "当前解析：生产通用 · 来自目标连接「预发」");
    fireEvent.click(trigger);

    const menu = screen.getByRole("menu", { name: "当前忽略预设" });
    const autoItem = within(menu).getByRole("menuitemradio", { name: /跟随连接默认/ });
    expect(autoItem).toHaveAttribute("aria-checked", "true");
    expect(autoItem).toHaveClass("is-selected");
    expect(autoItem).toHaveTextContent("当前解析：生产通用 · 来自目标连接「预发」");

    const prod = presetItem(menu, presets[1]);
    expect(prod).toHaveAttribute("aria-checked", "false");
    expect(prod).toHaveClass("is-effective");
    expect(within(prod).getByText("当前生效")).toBeInTheDocument();
    expect(within(prod).getByText("目标连接默认")).toBeInTheDocument();
    expect(within(prod).queryByText("全局默认")).not.toBeInTheDocument();

    const defaultItem = presetItem(menu, presets[0]);
    expect(defaultItem).toHaveAttribute("aria-checked", "false");
    expect(within(defaultItem).getByText("全局默认")).toBeInTheDocument();
    expect(within(defaultItem).queryByText("当前生效")).not.toBeInTheDocument();
  });

  it.each([
    {
      label: "来源连接",
      presetId: "preset-staging",
      source: "source-connection" as const,
      connection: sourceConnection,
      expectedText: "当前解析：预发宽松 · 来自来源连接「本地开发」",
      expectedBadge: "来源连接默认",
    },
    {
      label: "矩阵共同默认",
      presetId: "preset-prod",
      source: "matrix-common" as const,
      connection: undefined,
      expectedText: "当前解析：生产通用 · 各环境连接默认一致",
      expectedBadge: "各环境共同默认",
    },
    {
      label: "全局默认",
      presetId: "preset-default",
      source: "global-default" as const,
      connection: undefined,
      expectedText: "当前解析：默认方案 · 来自全局默认",
      expectedBadge: undefined,
    },
    {
      label: "保底回退",
      presetId: "preset-default",
      source: "fallback" as const,
      connection: undefined,
      expectedText: "自动模式：按目标连接 → 来源连接 → 全局默认解析",
      expectedBadge: undefined,
    },
  ])("自动模式解析来源：$label", ({ presetId, source, connection, expectedText, expectedBadge }) => {
    const resolution = makeResolution(presetId, {
      source,
      auto: true,
      ...(connection ? { sourceConnection: connection } : {}),
    });
    renderSwitcher({ resolution, activePresetId: "" });
    fireEvent.click(screen.getByRole("button", { name: /忽略键规则 ·/ }));

    const menu = screen.getByRole("menu", { name: "当前忽略预设" });
    const autoItem = within(menu).getByRole("menuitemradio", { name: /跟随连接默认/ });
    expect(autoItem).toHaveAttribute("aria-checked", "true");
    expect(autoItem).toHaveTextContent(expectedText);

    const effectivePreset = presets.find((item) => item.id === presetId) ?? presets[0];
    const effectiveItem = presetItem(menu, effectivePreset);
    expect(effectiveItem).toHaveClass("is-effective");
    expect(effectiveItem).toHaveAttribute("aria-checked", "false");
    expect(within(effectiveItem).getByText("当前生效")).toBeInTheDocument();
    if (expectedBadge) {
      expect(within(effectiveItem).getByText(expectedBadge)).toBeInTheDocument();
    }
  });

  it("点击预设调用 onSelectPreset(id) 并关闭菜单", () => {
    const { onSelectPreset } = renderSwitcher();
    fireEvent.click(screen.getByRole("button", { name: /忽略键规则 ·/ }));

    const menu = screen.getByRole("menu", { name: "当前忽略预设" });
    fireEvent.click(presetItem(menu, presets[2]));

    expect(onSelectPreset).toHaveBeenCalledTimes(1);
    expect(onSelectPreset).toHaveBeenCalledWith("preset-staging");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /忽略键规则 ·/ })).toHaveAttribute("aria-expanded", "false");
  });

  it("点击跟随连接默认调用 onSelectPreset('') 并关闭菜单", () => {
    const resolution = makeResolution("preset-prod", {
      source: "target-connection",
      sourceConnection: targetConnection,
      auto: true,
    });
    const { onSelectPreset } = renderSwitcher({ resolution, activePresetId: "" });
    fireEvent.click(screen.getByRole("button", { name: /忽略键规则 ·/ }));

    fireEvent.click(screen.getByRole("menuitemradio", { name: /跟随连接默认/ }));

    expect(onSelectPreset).toHaveBeenCalledTimes(1);
    expect(onSelectPreset).toHaveBeenCalledWith("");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("点击管理预设调用 onManagePresets 并关闭菜单", () => {
    const { onManagePresets, onSelectPreset } = renderSwitcher();
    fireEvent.click(screen.getByRole("button", { name: /忽略键规则 ·/ }));

    const manage = screen.getByRole("menuitem", { name: /管理预设…/ });
    expect(manage).toHaveTextContent("管理预设…");
    expect(manage).toHaveTextContent("打开设置");
    fireEvent.click(manage);

    expect(onManagePresets).toHaveBeenCalledTimes(1);
    expect(onSelectPreset).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("支持内部点击不误关、外部 mousedown 关闭、Escape 关闭并归还焦点、再次点击触发器收起", () => {
    renderSwitcher();
    const trigger = screen.getByRole("button", { name: /忽略键规则 ·/ });
    fireEvent.click(trigger);

    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole("menu"));
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    fireEvent.click(trigger);
    fireEvent.click(trigger);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("关闭或卸载时清理 document 上的 mousedown 监听器（Escape 交给分层 useEscape 统一清理）", () => {
    const { unmount } = renderSwitcher();
    const trigger = screen.getByRole("button", { name: /忽略键规则 ·/ });
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");

    fireEvent.click(trigger);
    const added = addSpy.mock.calls.filter(([type]) => type === "mousedown");
    expect(added.map(([type]) => type)).toEqual(["mousedown"]);

    fireEvent.keyDown(document, { key: "Escape" });
    for (const [type, listener] of added) {
      expect(removeSpy).toHaveBeenCalledWith(type, listener);
    }

    addSpy.mockClear();
    removeSpy.mockClear();
    fireEvent.click(trigger);
    const reopened = addSpy.mock.calls.filter(([type]) => type === "mousedown");
    expect(reopened).toHaveLength(1);

    unmount();
    for (const [type, listener] of reopened) {
      expect(removeSpy).toHaveBeenCalledWith(type, listener);
    }
  });

  it("使用 I18nProvider 当前语言：en-US 下渲染英文文案，目标连接缺环境名时回退连接名", () => {
    localStorage.setItem("locale", "en-US");
    const nameOnlyTarget: NonNullable<IgnorePresetResolution["sourceConnection"]> = {
      id: "conn-target",
      name: "Cloud Public",
      defaultIgnorePresetId: "preset-prod",
    };
    const resolution = makeResolution("preset-prod", {
      source: "target-connection",
      sourceConnection: nameOnlyTarget,
      auto: true,
    });
    renderSwitcher({ resolution, activePresetId: "" });

    const trigger = screen.getByRole("button", { name: "Ignore key rules · 生产通用 (2)" });
    fireEvent.click(trigger);

    const menu = screen.getByRole("menu", { name: "Current ignore preset" });
    const autoItem = within(menu).getByRole("menuitemradio", { name: /Follow connection default/ });
    expect(autoItem).toHaveTextContent('Resolved: 生产通用 · from target connection "Cloud Public"');

    const prod = presetItem(menu, presets[1]);
    expect(within(prod).getByText("Currently effective")).toBeInTheDocument();
    expect(within(prod).getByText("Target connection default")).toBeInTheDocument();
    expect(within(presetItem(menu, presets[0])).getByText("Global default")).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: /Manage presets…/ })).toHaveTextContent("Open settings");
  });

  it("可临时关闭 / 恢复忽略规则：菜单总开关不改预设，关闭后触发器显示已关闭状态", () => {
    const onToggleRulesEnabled = vi.fn();
    const first = renderSwitcher({ onToggleRulesEnabled });
    fireEvent.click(screen.getByRole("button", { name: "忽略键规则 · 生产通用（2）" }));
    const master = screen.getByRole("menuitemcheckbox", { name: /启用忽略规则/ });
    expect(master).toHaveAttribute("aria-checked", "true");
    expect(master).toHaveTextContent("预设生效中");
    fireEvent.click(master);
    expect(onToggleRulesEnabled).toHaveBeenLastCalledWith(false);
    first.unmount();

    renderSwitcher({ onToggleRulesEnabled, rulesEnabled: false });
    const offTrigger = screen.getByRole("button", { name: "忽略键规则 · 已关闭" });
    expect(offTrigger).toHaveClass("is-disabled");
    expect(offTrigger).toHaveAttribute("title", "忽略规则已临时关闭");
    fireEvent.click(offTrigger);
    const offMaster = screen.getByRole("menuitemcheckbox", { name: /启用忽略规则/ });
    expect(offMaster).toHaveAttribute("aria-checked", "false");
    expect(offMaster).toHaveTextContent("已临时关闭");
    fireEvent.click(offMaster);
    expect(onToggleRulesEnabled).toHaveBeenLastCalledWith(true);
  });
});
