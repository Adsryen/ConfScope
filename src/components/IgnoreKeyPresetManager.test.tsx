/**
 * @vitest-environment jsdom
 */
import { fireEvent, render, screen, within } from "../test/react";
import { beforeEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../i18n";
import { getTranslation, interpolate } from "../locales";
import { loadConnections, upsertConnection } from "../store/connections";
import {
  addRuleToIgnorePreset,
  createIgnoreKeyPreset,
  DEFAULT_IGNORE_PRESET_ID,
  loadSettings,
  setGlobalDefaultIgnorePreset,
} from "../store/settings";
import IgnoreKeyPresetManager from "./IgnoreKeyPresetManager";

function tr(key: string, params?: Record<string, string | number>): string {
  return interpolate(getTranslation("zh-CN", key), params);
}

function renderManager() {
  localStorage.setItem("locale", "zh-CN");
  return render(
    <I18nProvider>
      <IgnoreKeyPresetManager />
    </I18nProvider>
  );
}

describe("IgnoreKeyPresetManager", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("默认选中全局默认预设，展示内置保护、空规则与解析顺序", () => {
    renderManager();
    const defaultPreset = loadSettings().ignoreKeyRules.presets[0];

    expect(screen.getByRole("heading", { level: 5, name: defaultPreset.name })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: defaultPreset.name })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(tr("ignorePresets.presetListTitle"))).toBeInTheDocument();
    expect(screen.getByText(tr("ignorePresets.builtInHint"))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: tr("ignorePresets.deletePreset") })).toBeDisabled();
    expect(screen.getByText(tr("ignorePresets.noRules"))).toBeInTheDocument();
    expect(screen.getByText(tr("ignorePresets.noReferences"))).toBeInTheDocument();
    expect(screen.getByText(tr("ignorePresets.priorityTitle"))).toBeInTheDocument();
    expect(screen.getByText(tr("ignorePresets.priorityManual"))).toBeInTheDocument();
    expect(screen.getByText(tr("ignorePresets.priorityTarget"))).toBeInTheDocument();
    expect(screen.getByText(tr("ignorePresets.prioritySource"))).toBeInTheDocument();
    expect(screen.getByText(tr("ignorePresets.priorityGlobal"))).toBeInTheDocument();
    expect(screen.getByText(tr("ignorePresets.matrixFallbackNote"))).toBeInTheDocument();
    expect(screen.getByText(tr("ignorePresets.globalDefaultCurrent", { name: defaultPreset.name }))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: tr("ignoreKeys.addRule") })).toBeDisabled();
    expect(screen.getByRole("button", { name: tr("ignorePresets.setAsGlobalDefault") })).toBeDisabled();
  });

  it("inline 新建预设后选中它，点击卡片切换选中且不改默认或 active", () => {
    renderManager();
    const before = loadSettings().ignoreKeyRules.presets.length;

    fireEvent.click(screen.getByRole("button", { name: tr("ignorePresets.newPreset") }));
    const input = screen.getByLabelText(tr("ignorePresets.newPresetPlaceholder"));
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(loadSettings().ignoreKeyRules.presets).toHaveLength(before);

    fireEvent.change(input, { target: { value: "生产通用" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const created = loadSettings().ignoreKeyRules.presets.find((preset) => preset.name === "生产通用");
    expect(created).toBeTruthy();
    expect(screen.getByRole("heading", { level: 5, name: "生产通用" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "生产通用" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "生产通用" })).toHaveAttribute("aria-label", "生产通用");
    expect(screen.getByText(tr("ignorePresets.editableHint"))).toBeInTheDocument();
    expect(screen.getByText(tr("ignorePresets.noRules"))).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "默认方案" }));
    expect(screen.getByRole("heading", { level: 5, name: "默认方案" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "默认方案" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "生产通用" })).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(screen.getByRole("button", { name: "生产通用" }));
    expect(screen.getByRole("heading", { level: 5, name: "生产通用" })).toBeInTheDocument();
    const settings = loadSettings().ignoreKeyRules;
    expect(settings.defaultPresetId).toBe(DEFAULT_IGNORE_PRESET_ID);
    expect(settings.activePresetId).toBe("");
  });

  it("添加规则写入 store 并清空输入，重复时提示且支持 Enter", () => {
    const preset = createIgnoreKeyPreset({ name: "生产通用" });
    renderManager();
    fireEvent.click(screen.getByRole("button", { name: "生产通用" }));

    const pattern = screen.getByLabelText(tr("ignoreKeys.patternAria"));
    const dataId = screen.getByLabelText(tr("ignoreKeys.dataIdAria"));
    const reason = screen.getByLabelText(tr("ignoreKeys.reasonAria"));
    const addButton = screen.getByRole("button", { name: tr("ignoreKeys.addRule") });
    expect(addButton).toBeDisabled();

    fireEvent.change(pattern, { target: { value: "  *.password  " } });
    fireEvent.change(dataId, { target: { value: "  application-prod.yaml  " } });
    fireEvent.change(reason, { target: { value: "  账号密码各环境不同  " } });
    expect(addButton).not.toBeDisabled();
    fireEvent.keyDown(pattern, { key: "Enter" });

    let saved = loadSettings().ignoreKeyRules.presets.find((item) => item.id === preset.id);
    expect(saved?.rules).toHaveLength(1);
    expect(saved?.rules[0]).toMatchObject({
      pattern: "*.password",
      onlyDataId: "application-prod.yaml",
      reason: "账号密码各环境不同",
      enabled: true,
    });
    expect(pattern).toHaveValue("");
    expect(dataId).toHaveValue("");
    expect(reason).toHaveValue("");

    const ruleCard = screen.getByText("*.password").closest(".ignore-key-card") as HTMLElement;
    expect(ruleCard).toHaveTextContent(tr("ignorePresets.ruleScopeOnly", { dataId: "application-prod.yaml" }));
    expect(ruleCard).toHaveTextContent("账号密码各环境不同");
    const card = screen.getByRole("button", { name: "生产通用" });
    expect(within(card).getByText(tr("ignorePresets.ruleCount", { count: 1 }))).toBeInTheDocument();
    expect(within(card).getByText(tr("ignorePresets.connectionDefaultCount", { count: 0 }))).toBeInTheDocument();

    fireEvent.change(pattern, { target: { value: "*.password" } });
    fireEvent.change(dataId, { target: { value: "application-prod.yaml" } });
    fireEvent.change(reason, { target: { value: "重复规则" } });
    fireEvent.click(screen.getByRole("button", { name: tr("ignoreKeys.addRule") }));
    expect(screen.getByText(tr("ignoreKeys.alreadyExists"))).toBeInTheDocument();
    saved = loadSettings().ignoreKeyRules.presets.find((item) => item.id === preset.id);
    expect(saved?.rules).toHaveLength(1);
    expect(pattern).toHaveValue("*.password");

    fireEvent.change(pattern, { target: { value: "*.secret" } });
    expect(screen.queryByText(tr("ignoreKeys.alreadyExists"))).not.toBeInTheDocument();
  });

  it("切换规则启用、编辑原因与删除规则都经 store helper 保存", () => {
    const preset = createIgnoreKeyPreset({ name: "生产通用" });
    const added = addRuleToIgnorePreset(preset.id, {
      pattern: "*.token",
      onlyDataId: "",
      reason: "旧原因",
    }).rule;
    expect(added).toBeTruthy();
    renderManager();
    fireEvent.click(screen.getByRole("button", { name: "生产通用" }));

    const enabledSwitch = screen.getByRole("switch", {
      name: tr("ignoreKeys.enabledAria", { pattern: "*.token" }),
    });
    expect(enabledSwitch).toBeChecked();
    fireEvent.click(enabledSwitch);
    expect(enabledSwitch).not.toBeChecked();
    let saved = loadSettings().ignoreKeyRules.presets.find((item) => item.id === preset.id);
    expect(saved?.rules[0].enabled).toBe(false);
    const card = screen.getByRole("button", { name: "生产通用" });
    expect(within(card).getByText(tr("ignorePresets.ruleCount", { count: 0 }))).toBeInTheDocument();
    const ruleCard = screen.getByText("*.token").closest(".ignore-key-card") as HTMLElement;
    expect(ruleCard).toHaveTextContent(tr("ignorePresets.ruleScopeAll"));
    expect(ruleCard).toHaveTextContent("旧原因");

    fireEvent.click(within(ruleCard).getByRole("button", { name: tr("common.edit") }));
    const reasonLabel = `${tr("ignoreKeys.reasonAria")} *.token`;
    const reasonInput = screen.getByLabelText(reasonLabel);
    fireEvent.change(reasonInput, { target: { value: "  新原因  " } });
    fireEvent.keyDown(reasonInput, { key: "Enter" });
    saved = loadSettings().ignoreKeyRules.presets.find((item) => item.id === preset.id);
    expect(saved?.rules[0].reason).toBe("新原因");
    expect(ruleCard).toHaveTextContent("新原因");
    expect(screen.queryByLabelText(reasonLabel)).not.toBeInTheDocument();

    const removeLabel = tr("ignoreKeys.removeAria", { pattern: "*.token" });
    const removeButton = within(ruleCard).getByRole("button", { name: removeLabel });
    expect(removeButton).toHaveAttribute("title", removeLabel);
    fireEvent.click(removeButton);
    let deleteDialog = screen.getByRole("dialog", { name: tr("ignorePresets.deleteRuleTitle") });
    expect(deleteDialog).toHaveTextContent("*.token");
    fireEvent.click(within(deleteDialog).getByRole("button", { name: tr("common.cancel") }));
    saved = loadSettings().ignoreKeyRules.presets.find((item) => item.id === preset.id);
    expect(saved?.rules).toHaveLength(1);

    fireEvent.click(removeButton);
    deleteDialog = screen.getByRole("dialog", { name: tr("ignorePresets.deleteRuleTitle") });
    fireEvent.click(within(deleteDialog).getByRole("button", { name: tr("common.delete") }));
    saved = loadSettings().ignoreKeyRules.presets.find((item) => item.id === preset.id);
    expect(saved?.rules).toHaveLength(0);
    expect(screen.queryByText("*.token")).not.toBeInTheDocument();
    expect(screen.getByText(tr("ignorePresets.noRules"))).toBeInTheDocument();
  });

  it("复制当前预设并切换到副本；重命名重名失败、成功则落库", () => {
    const preset = createIgnoreKeyPreset({ name: "生产通用" });
    const sourceRule = addRuleToIgnorePreset(preset.id, { pattern: "*.password", reason: "原因" }).rule;
    renderManager();
    fireEvent.click(screen.getByRole("button", { name: "生产通用" }));

    fireEvent.click(screen.getByRole("button", { name: tr("ignorePresets.duplicate") }));
    let presets = loadSettings().ignoreKeyRules.presets;
    expect(presets).toHaveLength(3);
    const copy = presets.find((item) => item.name.includes("副本"));
    expect(copy).toBeTruthy();
    expect(copy?.builtIn).not.toBe(true);
    expect(copy?.rules).toHaveLength(1);
    expect(copy?.rules[0].id).not.toBe(sourceRule?.id);
    expect(screen.getByRole("heading", { level: 5, name: copy?.name ?? "" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: copy?.name ?? "" })).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByRole("button", { name: tr("ignorePresets.rename") }));
    const input = screen.getByLabelText(tr("ignorePresets.renamePlaceholder"));
    fireEvent.change(input, { target: { value: "生产通用" } });
    fireEvent.click(screen.getByRole("button", { name: tr("ignorePresets.renameSave") }));
    expect(screen.getByRole("alert")).toHaveTextContent(tr("ignorePresets.renameFailed"));
    presets = loadSettings().ignoreKeyRules.presets;
    expect(presets.find((item) => item.id === copy?.id)?.name).toBe(copy?.name);

    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("alert")).toHaveTextContent(tr("ignorePresets.renameFailed"));

    fireEvent.change(input, { target: { value: "  预发宽松  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    presets = loadSettings().ignoreKeyRules.presets;
    expect(presets.find((item) => item.id === copy?.id)?.name).toBe("预发宽松");
    expect(screen.getByRole("heading", { level: 5, name: "预发宽松" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "预发宽松" })).toHaveAttribute("aria-pressed", "true");
  });

  it("设为全局默认后更新 badge、当前默认文案并禁用按钮", () => {
    const preset = createIgnoreKeyPreset({ name: "生产通用" });
    renderManager();
    fireEvent.click(screen.getByRole("button", { name: "生产通用" }));

    const setDefaultButton = screen.getByRole("button", { name: tr("ignorePresets.setAsGlobalDefault") });
    expect(setDefaultButton).not.toBeDisabled();
    fireEvent.click(setDefaultButton);

    expect(loadSettings().ignoreKeyRules.defaultPresetId).toBe(preset.id);
    expect(screen.getByRole("button", { name: tr("ignorePresets.setAsGlobalDefault") })).toBeDisabled();
    expect(screen.getByText(tr("ignorePresets.globalDefaultCurrent", { name: "生产通用" }))).toBeInTheDocument();
    const card = screen.getByRole("button", { name: "生产通用" });
    expect(within(card).getByText(tr("ignorePresets.globalDefaultBadge"))).toBeInTheDocument();
    expect(screen.getByText(tr("ignorePresets.globalDefaultHint"))).toBeInTheDocument();
  });

  it("删除被连接引用的预设先确认，再清理连接引用并回退默认预设", () => {
    const preset = createIgnoreKeyPreset({ name: "生产通用" });
    addRuleToIgnorePreset(preset.id, { pattern: "*.secret", reason: "密钥不入差异" });
    setGlobalDefaultIgnorePreset(preset.id);
    upsertConnection({
      name: "生产网关",
      baseUrl: "https://nacos.example.com",
      username: "",
      password: "",
      defaultNamespace: "public",
      projectName: "云上公网",
      environmentName: "生产",
      defaultIgnorePresetId: preset.id,
    });
    renderManager();

    expect(screen.getByRole("heading", { level: 5, name: "生产通用" })).toBeInTheDocument();
    const card = screen.getByRole("button", { name: "生产通用" });
    expect(within(card).getByText(tr("ignorePresets.connectionDefaultCount", { count: 1 }))).toBeInTheDocument();
    expect(within(card).getByText(tr("ignorePresets.globalDefaultBadge"))).toBeInTheDocument();
    expect(screen.getByText(tr("ignorePresets.referencedBy", { count: 1 }))).toBeInTheDocument();
    const referenceItem = screen.getByText("生产网关").closest("li") as HTMLElement;
    expect(referenceItem).toHaveTextContent("生产");
    expect(referenceItem).toHaveTextContent("云上公网");
    expect(screen.getByText(tr("ignorePresets.referencesHint"))).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: tr("ignorePresets.deletePreset") }));
    const dialog = screen.getByRole("dialog", { name: tr("ignorePresets.deleteTitle", { name: "生产通用" }) });
    expect(within(dialog).getByText(tr("ignorePresets.deleteAffected", { count: 1 }))).toBeInTheDocument();
    expect(within(dialog).getByText("生产网关")).toBeInTheDocument();
    expect(within(dialog).getByText(tr("ignorePresets.deleteFallbackNote", { name: "默认方案" }))).toBeInTheDocument();
    // 取消不会删除；重新打开并确认后才清理连接引用。
    fireEvent.click(within(dialog).getByRole("button", { name: tr("ignorePresets.renameCancel") }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(loadSettings().ignoreKeyRules.presets.some((item) => item.id === preset.id)).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: tr("ignorePresets.deletePreset") }));
    const reopenDialog = screen.getByRole("dialog", { name: tr("ignorePresets.deleteTitle", { name: "生产通用" }) });
    fireEvent.click(within(reopenDialog).getByRole("button", { name: tr("ignorePresets.deletePreset") }));
    const afterSettings = loadSettings().ignoreKeyRules;
    expect(afterSettings.presets.some((item) => item.id === preset.id)).toBe(false);
    expect(afterSettings.defaultPresetId).toBe(DEFAULT_IGNORE_PRESET_ID);
    expect(loadConnections().find((conn) => conn.name === "生产网关")?.defaultIgnorePresetId).toBeUndefined();

    expect(screen.getByRole("heading", { level: 5, name: "默认方案" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "默认方案" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("button", { name: "生产通用" })).not.toBeInTheDocument();
    expect(screen.getByText(tr("ignorePresets.noReferences"))).toBeInTheDocument();
  });

  it("搜索预设；新建重名即时校验、创建按钮禁用、Esc 取消；空预设显示引导入口", () => {
    createIgnoreKeyPreset({ name: "生产通用" });
    renderManager();

    const search = screen.getByLabelText(tr("ignorePresets.searchPlaceholder"));
    fireEvent.change(search, { target: { value: "生产" } });
    expect(screen.getByRole("button", { name: "生产通用" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "默认方案" })).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: "不存在" } });
    expect(screen.getByText(tr("ignorePresets.searchEmpty"))).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "" } });

    fireEvent.click(screen.getByRole("button", { name: tr("ignorePresets.newPreset") }));
    const createInput = screen.getByLabelText(tr("ignorePresets.newPresetPlaceholder"));
    fireEvent.change(createInput, { target: { value: "生产通用" } });
    expect(screen.getByRole("alert")).toHaveTextContent(tr("ignorePresets.nameExists"));
    expect(screen.getByRole("button", { name: tr("ignorePresets.createAction") })).toBeDisabled();
    fireEvent.keyDown(createInput, { key: "Escape" });
    expect(screen.queryByLabelText(tr("ignorePresets.newPresetPlaceholder"))).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "默认方案" }));
    expect(screen.getByRole("button", { name: tr("ignorePresets.addFirstRule") })).toBeInTheDocument();
  });
});
