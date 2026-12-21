/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { fireEvent, render, screen, within } from "../test/react";
import DiffPanel from "./DiffPanel";

const LEFT_TEXT = ["# 注释行", "spring:", "  datasource:", "    password: old-secret", "    url: jdbc:mysql://db-a/app"].join("\n");

const RIGHT_TEXT = ["# 注释行", "spring:", "  datasource:", "    password: new-secret", "    url: jdbc:mysql://db-b/app"].join("\n");

const LINE_KEYS = [undefined, "spring", "spring.datasource", "spring.datasource.password", "spring.datasource.url"];

const PASSWORD_RULE = {
  id: "rule-password",
  pattern: "spring.datasource.password",
  onlyDataId: "",
  reason: "",
  enabled: true,
};

function renderDiffPanel(props: Partial<Parameters<typeof DiffPanel>[0]> = {}, locale = "zh-CN") {
  localStorage.setItem("locale", locale);
  return render(
    <I18nProvider>
      <DiffPanel
        leftLabel="dev/svc-gateway.yaml"
        rightLabel="prod/svc-gateway.yaml"
        leftText={LEFT_TEXT}
        rightText={RIGHT_TEXT}
        format="YAML"
        leftLineKeys={LINE_KEYS}
        rightLineKeys={LINE_KEYS}
        {...props}
      />
    </I18nProvider>
  );
}

function row(index: number): HTMLElement {
  const el = document.querySelector<HTMLElement>(`.diff-row[data-row-index="${index}"]`);
  if (!el) throw new Error(`找不到第 ${index} 行`);
  return el;
}

function gutter(index: number, side: "left" | "right"): HTMLElement {
  const el = row(index).querySelector<HTMLElement>(`.diff-gutter-with-action[data-gutter-side="${side}"]`);
  if (!el) throw new Error(`找不到第 ${index} 行 ${side} gutter`);
  return el;
}

function addButton(index: number, side: "left" | "right"): HTMLButtonElement | null {
  return gutter(index, side).querySelector<HTMLButtonElement>(".diff-gutter-add");
}

describe("DiffPanel 行号 gutter 加入忽略预设菜单", () => {
  it("只为有键路径且该侧未被忽略的 gutter 渲染可聚焦的 ＋ 按钮（默认在 DOM 中）", () => {
    renderDiffPanel({
      ignoreRules: [PASSWORD_RULE],
      leftIgnoredRules: [undefined, undefined, undefined, PASSWORD_RULE, undefined],
      rightIgnoredRules: [undefined, undefined, undefined, undefined, undefined],
      ignoreDataId: "svc-gateway.yaml",
      currentIgnorePresetName: "生产通用",
      onAddKeyToPreset: vi.fn(),
    });

    // 原行号文本与原有 gutter 类全部保留：包了一层 .diff-gutter-with-action + .diff-gutter-no。
    const rightGutter = gutter(3, "right");
    expect(rightGutter).toHaveClass("diff-gutter", "diff-gutter-with-action");
    expect(rightGutter.querySelector(".diff-gutter-no")).toHaveTextContent("4");

    // 注释/空行（行为 undefined）两侧都没有按钮。
    expect(addButton(0, "left")).toBeNull();
    expect(addButton(0, "right")).toBeNull();
    expect(row(0).querySelectorAll(".diff-gutter-add")).toHaveLength(0);

    // 有键路径的行两侧都有按钮；右侧 modify 行未被忽略，保留可添加。
    expect(addButton(1, "left")).not.toBeNull();
    expect(addButton(1, "right")).not.toBeNull();
    const rightAdd = addButton(3, "right")!;
    expect(rightAdd.tagName).toBe("BUTTON");
    expect(rightAdd).toHaveAttribute("type", "button");
    expect(rightAdd).toHaveAttribute("aria-label", "将 spring.datasource.password 加入忽略预设");
    expect(rightAdd).toHaveAttribute("title", "将 spring.datasource.password 加入忽略预设");
    expect(rightAdd).toHaveClass("diff-gutter-add");

    // 左侧 password 行已被忽略（单侧忽略的 modify 行）：仅该侧不显示 ＋，右侧仍可添加。
    expect(addButton(3, "left")).toBeNull();
    expect(row(3).querySelectorAll(".diff-gutter-add")).toHaveLength(1);
  });

  it("整行被忽略（两侧都命中）时两侧都不显示 ＋，右键仍可看到「已在当前预设中」状态", () => {
    renderDiffPanel({
      ignoreRules: [PASSWORD_RULE],
      leftIgnoredRules: [undefined, undefined, undefined, PASSWORD_RULE, undefined],
      rightIgnoredRules: [undefined, undefined, undefined, PASSWORD_RULE, undefined],
      ignoreDataId: "svc-gateway.yaml",
      currentIgnorePresetName: "生产通用",
      onAddKeyToPreset: vi.fn(),
    });

    expect(row(3)).toHaveClass("ignored");
    expect(row(3).querySelectorAll(".diff-gutter-add")).toHaveLength(0);
    // 其他未忽略行不受影响。
    expect(addButton(1, "left")).not.toBeNull();

    fireEvent.contextMenu(gutter(3, "right"), { clientX: 90, clientY: 70 });
    const menu = screen.getByRole("menu", { name: "加入忽略键规则" });
    expect(within(menu).getByText("已在当前预设中")).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "仅当前 dataId · 只忽略 svc-gateway.yaml 中的此键" })).toHaveAttribute("aria-disabled", "true");
    expect(within(menu).getByRole("menuitem", { name: "全部配置 · 所有 dataId 中的同一键名都按无差异" })).toHaveAttribute("aria-disabled", "true");
  });

  it("点击 ＋ 打开菜单，默认范围回调 current，重开选全部回调 all，并关闭菜单、还原焦点", () => {
    const onAddKeyToPreset = vi.fn();
    renderDiffPanel({
      ignoreDataId: "svc-gateway.yaml",
      currentIgnorePresetName: "生产通用",
      onAddKeyToPreset,
    });

    const addBtn = addButton(3, "right")!;
    fireEvent.click(addBtn);

    const menu = screen.getByRole("menu", { name: "加入忽略键规则" });
    expect(menu).toHaveClass("diff-key-menu");
    expect(menu).toHaveStyle({ position: "fixed" });
    expect(within(menu).getByText("加入忽略键规则")).toHaveClass("diff-key-menu-head-title");
    expect(within(menu).getByText("spring.datasource.password")).toHaveClass("diff-key-menu-key");
    expect(within(menu).getByText("第 4 行 · svc-gateway.yaml · 当前预设「生产通用」")).toHaveClass("diff-key-menu-meta");

    const scoped = within(menu).getByRole("menuitem", { name: "仅当前 dataId · 只忽略 svc-gateway.yaml 中的此键" });
    expect(scoped).toHaveAccessibleName("仅当前 dataId · 只忽略 svc-gateway.yaml 中的此键");
    expect(scoped).toHaveTextContent("只忽略 svc-gateway.yaml 中的此键");
    const all = within(menu).getByRole("menuitem", { name: "全部配置 · 所有 dataId 中的同一键名都按无差异" });
    expect(all).toHaveTextContent("所有 dataId 中的同一键名都按无差异");
    expect(within(menu).queryByRole("menuitem", { name: "复制键名" })).toBeNull();
    const dividers = within(menu).getAllByRole("separator");
    expect(dividers.length).toBeGreaterThanOrEqual(1);
    dividers.forEach((divider) => expect(divider).toHaveClass("diff-key-menu-divider"));
    // 菜单打开后焦点进入首个可用项。
    expect(document.activeElement).toBe(scoped);

    fireEvent.click(scoped);
    expect(onAddKeyToPreset).toHaveBeenCalledTimes(1);
    expect(onAddKeyToPreset).toHaveBeenCalledWith({
      key: "spring.datasource.password",
      dataId: "svc-gateway.yaml",
      side: "right",
      lineNo: 4,
      scope: "current",
    });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(addBtn);

    // 重开同一个按钮，选择「全部配置」。
    fireEvent.click(addBtn);
    const reopened = screen.getByRole("menu", { name: "加入忽略键规则" });
    fireEvent.click(within(reopened).getByRole("menuitem", { name: "全部配置 · 所有 dataId 中的同一键名都按无差异" }));
    expect(onAddKeyToPreset).toHaveBeenCalledTimes(2);
    expect(onAddKeyToPreset).toHaveBeenLastCalledWith({
      key: "spring.datasource.password",
      dataId: "svc-gateway.yaml",
      side: "right",
      lineNo: 4,
      scope: "all",
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("左侧 gutter 打开时 side=left、dataId 取 ignoreDataId，范围回调正确", () => {
    const onAddKeyToPreset = vi.fn();
    renderDiffPanel({ ignoreDataId: "svc-gateway.yaml", onAddKeyToPreset });

    fireEvent.click(addButton(4, "left")!);
    const menu = screen.getByRole("menu");
    // 未传 currentIgnorePresetName / dataId 时文案有合理占位，不抛错。
    expect(within(menu).getByText("第 5 行 · svc-gateway.yaml · 当前预设「-」")).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /仅当前 dataId · 只忽略 svc-gateway\.yaml/ }));
    expect(onAddKeyToPreset).toHaveBeenCalledWith({
      key: "spring.datasource.url",
      dataId: "svc-gateway.yaml",
      side: "left",
      lineNo: 5,
      scope: "current",
    });
  });

  it("右键 gutter 打开同一菜单；无 key 的 gutter、正文单元格右键不打开", () => {
    const onAddKeyToPreset = vi.fn();
    renderDiffPanel({
      ignoreDataId: "svc-gateway.yaml",
      currentIgnorePresetName: "生产通用",
      onAddKeyToPreset,
    });

    // 正文右键不受行号交互影响。
    fireEvent.contextMenu(row(3).querySelector(".diff-cell.right")!, { clientX: 400, clientY: 200 });
    expect(screen.queryByRole("menu")).toBeNull();

    // 无 key 的注释行 gutter：不拦截、不打开。
    const commentGutter = gutter(0, "left");
    fireEvent.contextMenu(commentGutter, { clientX: 12, clientY: 20 });
    expect(screen.queryByRole("menu")).toBeNull();

    // 有 key 的 gutter：右键打开同一菜单，锚点为指针坐标，回调归属到该侧该行。
    fireEvent.contextMenu(gutter(3, "right"), { clientX: 120, clientY: 80 });
    const menu = screen.getByRole("menu", { name: "加入忽略键规则" });
    expect(within(menu).getByText("spring.datasource.password")).toBeInTheDocument();
    expect(within(menu).getByText("第 4 行 · svc-gateway.yaml · 当前预设「生产通用」")).toBeInTheDocument();
    expect(menu).toHaveStyle({ position: "fixed", left: "120px", top: "80px" });
    expect(menu).toHaveAttribute("data-side", "right");
    expect(menu).toHaveAttribute("data-line-no", "4");

    fireEvent.click(within(menu).getByRole("menuitem", { name: "全部配置 · 所有 dataId 中的同一键名都按无差异" }));
    expect(onAddKeyToPreset).toHaveBeenCalledWith({
      key: "spring.datasource.password",
      dataId: "svc-gateway.yaml",
      side: "right",
      lineNo: 4,
      scope: "all",
    });

    // 左 gutter 右键同样可用（side=left）。
    fireEvent.contextMenu(gutter(1, "left"), { clientX: 16, clientY: 30 });
    const leftMenu = screen.getByRole("menu", { name: "加入忽略键规则" });
    expect(within(leftMenu).getByText("spring")).toBeInTheDocument();
    expect(leftMenu).toHaveAttribute("data-side", "left");
  });

  it("Escape 关闭并把焦点还给触发按钮；外部 mousedown / pointerdown 关闭；多个行号按钮可切换", () => {
    const onAddKeyToPreset = vi.fn();
    renderDiffPanel({ ignoreDataId: "svc-gateway.yaml", onAddKeyToPreset });

    const passwordBtn = addButton(3, "right")!;
    fireEvent.click(passwordBtn);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    // 菜单内部 mousedown 不触发外部关闭。
    fireEvent.mouseDown(screen.getByRole("menuitem", { name: /所有同名键都按无差异/ }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(passwordBtn);

    // 外部点击（mousedown / pointerdown）都能关闭。
    fireEvent.click(passwordBtn);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(passwordBtn);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(passwordBtn);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.click(document.body);
    expect(screen.queryByRole("menu")).toBeNull();

    // 菜单已开时点另一行的 ＋：切换到新键，不残留旧菜单。
    fireEvent.click(passwordBtn);
    expect(within(screen.getByRole("menu")).getByText("spring.datasource.password")).toBeInTheDocument();
    const urlBtn = addButton(4, "right")!;
    fireEvent.mouseDown(urlBtn);
    fireEvent.click(urlBtn);
    const switched = screen.getAllByRole("menu");
    expect(switched).toHaveLength(1);
    expect(within(switched[0]).getByText("spring.datasource.url")).toBeInTheDocument();
    expect(within(switched[0]).queryByText("spring.datasource.password")).toBeNull();

    // 再点同一个按钮 = 收起。
    fireEvent.mouseDown(urlBtn);
    fireEvent.click(urlBtn);
    expect(screen.queryByRole("menu")).toBeNull();

    // 键盘 ArrowDown 在菜单项间移动焦点。
    fireEvent.click(passwordBtn);
    const scoped = screen.getByRole("menuitem", { name: "仅当前 dataId · 只忽略 svc-gateway.yaml 中的此键" });
    const all = screen.getByRole("menuitem", { name: "全部配置 · 所有 dataId 中的同一键名都按无差异" });
    expect(document.activeElement).toBe(scoped);
    fireEvent.keyDown(scoped, { key: "ArrowDown" });
    expect(document.activeElement).toBe(all);
    fireEvent.keyDown(all, { key: "ArrowUp" });
    expect(document.activeElement).toBe(scoped);
  });

  it("未传 onAddKeyToPreset / ignoreDataId / currentIgnorePresetName 时仍显示 ＋ 与菜单，点击不报错", () => {
    renderDiffPanel();

    const addBtn = addButton(3, "right")!;
    expect(addBtn).toHaveAttribute("aria-label", "将 spring.datasource.password 加入忽略预设");
    fireEvent.click(addBtn);
    const menu = screen.getByRole("menu", { name: "加入忽略键规则" });
    expect(within(menu).getByText("第 4 行 · - · 当前预设「-」")).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "仅当前 dataId · 只忽略 - 中的此键" })).toBeInTheDocument();
    expect(() => fireEvent.click(within(menu).getByRole("menuitem", { name: "仅当前 dataId · 只忽略 - 中的此键" }))).not.toThrow();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("英文 locale 使用 en-US 文案与无障碍名", () => {
    renderDiffPanel({ ignoreDataId: "svc-gateway.yaml", currentIgnorePresetName: "Prod common" }, "en-US");

    const addBtn = addButton(3, "right")!;
    expect(addBtn).toHaveAttribute("aria-label", "Add spring.datasource.password to ignore preset");
    fireEvent.click(addBtn);
    const menu = screen.getByRole("menu", { name: "Add ignore key rule" });
    expect(within(menu).getByText('Line 4 · svc-gateway.yaml · current preset "Prod common"')).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "Current dataId only · Ignore this key only in svc-gateway.yaml" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "All configs · Treat the same key as no difference in every dataId" })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: "Copy key name" })).toBeNull();
  });

  it("悬浮菜单支持快速添加通配符：*.password 与 spring.datasource.* 均按全部配置提交 pattern", () => {
    const onAddKeyToPreset = vi.fn();
    renderDiffPanel({ ignoreDataId: "svc-gateway.yaml", currentIgnorePresetName: "生产通用", onAddKeyToPreset });

    fireEvent.click(addButton(3, "right")!);
    const leaf = screen.getByRole("menuitem", { name: "*.password · 所有同名键都按无差异" });
    const parent = screen.getByRole("menuitem", { name: "spring.datasource.* · 当前父节点下所有键" });
    expect(leaf).toHaveAttribute("data-action", "add-wildcard-leaf");
    expect(parent).toHaveAttribute("data-action", "add-wildcard-parent");
    expect(within(leaf).getByText("不限当前 dataId")).toBeInTheDocument();

    fireEvent.click(leaf);
    expect(onAddKeyToPreset).toHaveBeenLastCalledWith({
      key: "spring.datasource.password",
      pattern: "*.password",
      dataId: "svc-gateway.yaml",
      side: "right",
      lineNo: 4,
      scope: "all",
    });
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(addButton(3, "right")!);
    fireEvent.click(screen.getByRole("menuitem", { name: "spring.datasource.* · 当前父节点下所有键" }));
    expect(onAddKeyToPreset).toHaveBeenLastCalledWith({
      key: "spring.datasource.password",
      pattern: "spring.datasource.*",
      dataId: "svc-gateway.yaml",
      side: "right",
      lineNo: 4,
      scope: "all",
    });
  });

  it("靠右/靠下的行号菜单按新尺寸夹在 viewport 内，不再被右/下边裁掉；通配 chip 保留完整 title", () => {
    const originalWidth = window.innerWidth;
    const originalHeight = window.innerHeight;
    renderDiffPanel({ ignoreDataId: "svc-gateway.yaml", onAddKeyToPreset: vi.fn() });
    Object.defineProperty(window, "innerWidth", { value: 800, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });
    try {
      fireEvent.contextMenu(gutter(3, "right"), { clientX: 790, clientY: 590 });
      const menu = screen.getByRole("menu", { name: "加入忽略键规则" });
      expect(menu).toHaveStyle({ position: "fixed", left: "392px", top: "100px" });
      expect(document.querySelector(".ignore-key-anchor")).toBeNull();
      expect(screen.getByText("*.password")).toHaveAttribute("title", "*.password");
    } finally {
      Object.defineProperty(window, "innerWidth", { value: originalWidth, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: originalHeight, configurable: true });
    }
  });
});
