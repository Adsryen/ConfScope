/**
 * @vitest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor, within } from "../test/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import ConnectionManager from "./ConnectionManager";
import { loadConnections, upsertConnection } from "../store/connections";
import { DEFAULT_IGNORE_PRESET_ID, loadSettings, saveSettings, type IgnoreKeyPreset, type IgnoreKeySettings } from "../store/settings";
import { IGNORE_PRESETS_SETTINGS_SECTION, OPEN_SETTINGS_SECTION_EVENT } from "../lib/ignorePresetNavigation";

const apiMocks = vi.hoisted(() => ({
  clearToken: vi.fn(),
  listNamespaces: vi.fn(),
  testConnection: vi.fn(),
}));

vi.mock("../api/nacos", () => apiMocks);

const vaultMocks = vi.hoisted(() => ({
  WriteSecureSecret: vi.fn(),
  ReadSecureSecret: vi.fn(),
  DeleteSecureSecret: vi.fn(),
  WriteLargeSecret: vi.fn(),
  ReadLargeSecret: vi.fn(),
  DeleteLargeSecret: vi.fn(),
}));

vi.mock("../../wailsjs/go/app/App", () => vaultMocks);

const clipboardMocks = vi.hoisted(() => ({
  copyText: vi.fn(),
}));

vi.mock("../lib/clipboard", () => clipboardMocks);

const appApiMocks = vi.hoisted(() => ({
  selectLocalSnapshotDirectory: vi.fn(),
  validateLocalSnapshotDirectory: vi.fn(),
}));

vi.mock("../api/app", () => appApiMocks);

const PRESETS: IgnoreKeyPreset[] = [
  { id: DEFAULT_IGNORE_PRESET_ID, name: "默认方案", rules: [], builtIn: true },
  {
    id: "preset-prod",
    name: "生产通用",
    rules: [
      { id: "r1", pattern: "*.password", onlyDataId: "", reason: "", enabled: true },
      { id: "r2", pattern: "spring.datasource.*", onlyDataId: "svc-gateway.yaml", reason: "", enabled: true },
      { id: "r3", pattern: "*.secret", onlyDataId: "", reason: "", enabled: false },
    ],
  },
  {
    id: "preset-staging",
    name: "预发宽松",
    rules: [{ id: "r4", pattern: "*.token", onlyDataId: "", reason: "", enabled: true }],
  },
];

function seedSettings(overrides: Partial<IgnoreKeySettings> = {}) {
  const current = loadSettings();
  saveSettings({
    ...current,
    ignoreKeyRules: {
      ...current.ignoreKeyRules,
      presets: PRESETS,
      defaultPresetId: DEFAULT_IGNORE_PRESET_ID,
      activePresetId: "",
      ...overrides,
    },
  });
}

function renderManager(onChange = vi.fn(), onClose = vi.fn()) {
  localStorage.setItem("locale", "zh-CN");
  return {
    onChange,
    onClose,
    ...render(
      <I18nProvider>
        <ConnectionManager onChange={onChange} onClose={onClose} />
      </I18nProvider>
    ),
  };
}

function fieldByLabel(label: string): HTMLInputElement {
  return screen.getByText(label).closest("label")!.querySelector("input")!;
}

function connectionList(): HTMLElement {
  return screen.getByText("已保存连接").closest(".conn-list") as HTMLElement;
}

function presetSelect(): HTMLSelectElement {
  return screen.getByRole("combobox", { name: "默认忽略键预设" }) as HTMLSelectElement;
}

async function openSeedConnection() {
  // 项目文件夹默认折叠：先展开「默认项目」再点击连接。
  fireEvent.click(within(connectionList()).getByText("默认项目"));
  const item = within(connectionList()).getByText("云端来源").closest(".conn-item") as HTMLElement;
  await act(async () => {
    fireEvent.click(item);
  });
}

function seedConnection(defaultIgnorePresetId?: string) {
  return upsertConnection({
    name: "svc-gateway",
    sourceName: "云端来源",
    projectName: "默认项目",
    environmentName: "预发",
    provider: "nacos",
    baseUrl: "https://gw.example.com/nacos",
    username: "nacos",
    password: "secret",
    defaultNamespace: "",
    ...(defaultIgnorePresetId ? { defaultIgnorePresetId } : {}),
  });
}

describe("ConnectionManager · 默认忽略键预设", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.spyOn(Math, "random").mockReturnValue(0.123456);
    vi.setSystemTime(new Date("2026-06-27T00:00:00Z"));
    apiMocks.clearToken.mockReset();
    apiMocks.listNamespaces.mockReset().mockResolvedValue([]);
    apiMocks.testConnection.mockReset();
    clipboardMocks.copyText.mockReset();
    appApiMocks.selectLocalSnapshotDirectory.mockReset();
    appApiMocks.validateLocalSnapshotDirectory.mockReset();
    for (const fn of Object.values(vaultMocks)) {
      fn.mockReset().mockRejectedValue(new Error("secure store unsupported"));
    }
  });

  it("编辑表单渲染默认预设下拉、全局默认标签、帮助文字与管理预设按钮", async () => {
    seedSettings();
    seedConnection("preset-staging");
    renderManager();

    await openSeedConnection();

    await waitFor(() => expect(presetSelect()).toHaveValue("preset-staging"));

    expect(screen.getByText("默认忽略键预设")).toBeInTheDocument();
    expect(
      screen.getByText(
        "仅对该连接生效；未手动选择预设时，对比按目标（右）连接 → 来源（左）连接 → 全局默认解析。连接只保存预设引用，不复制规则。"
      )
    ).toBeInTheDocument();

    const options = Array.from(presetSelect().options).map((opt) => ({ value: opt.value, text: opt.textContent }));
    expect(options).toEqual([
      { value: "", text: "跟随全局默认（默认方案）" },
      { value: "preset-default", text: "默认方案 · 全局默认" },
      { value: "preset-prod", text: "生产通用" },
      { value: "preset-staging", text: "预发宽松" },
    ]);

    const manage = screen.getByRole("button", { name: "管理预设…" });
    expect(manage).toHaveAttribute("type", "button");
    expect(manage).toHaveClass("btn", "btn-ghost", "btn-sm", "conn-preset-manage");

    const opened = vi.fn();
    window.addEventListener(OPEN_SETTINGS_SECTION_EVENT, opened);
    try {
      fireEvent.click(manage);
      expect(opened).toHaveBeenCalledTimes(1);
      expect((opened.mock.calls[0][0] as CustomEvent).detail).toBe(IGNORE_PRESETS_SETTINGS_SECTION);
    } finally {
      window.removeEventListener(OPEN_SETTINGS_SECTION_EVENT, opened);
    }
  });

  it("新建连接选择预设并保存：localStorage 与 loadConnections 均保留引用", async () => {
    seedSettings();
    const onChange = vi.fn();
    renderManager(onChange);

    fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "svc-gateway" } });
    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "云端来源" } });
    fireEvent.change(fieldByLabel("目标地址"), { target: { value: "https://gw.example.com/nacos" } });
    fireEvent.change(presetSelect(), { target: { value: "preset-prod" } });

    expect(presetSelect()).toHaveValue("preset-prod");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });

    await waitFor(() => expect(loadConnections()).toHaveLength(1));
    const saved = loadConnections()[0];
    expect(saved.defaultIgnorePresetId).toBe("preset-prod");

    const raw = JSON.parse(localStorage.getItem("cs.connections") || "[]") as Array<Record<string, unknown>>;
    expect(raw[0].defaultIgnorePresetId).toBe("preset-prod");
    // 只存引用，不复制预设规则。
    expect(JSON.stringify(raw)).not.toContain("spring.datasource.*");

    expect(onChange).toHaveBeenCalledWith([expect.objectContaining({ name: "svc-gateway", defaultIgnorePresetId: "preset-prod" })]);
    // 保存后表单停在编辑态，选中的预设保留。
    await waitFor(() => expect(presetSelect()).toHaveValue("preset-prod"));
  });

  it("编辑已有连接可改选预设，也可改回跟随全局默认并清除引用", async () => {
    seedSettings();
    seedConnection("preset-staging");
    renderManager();

    await openSeedConnection();
    await waitFor(() => expect(presetSelect()).toHaveValue("preset-staging"));

    fireEvent.change(presetSelect(), { target: { value: "preset-prod" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });
    await waitFor(() => expect(loadConnections()[0].defaultIgnorePresetId).toBe("preset-prod"));

    await waitFor(() => expect(presetSelect()).toHaveValue("preset-prod"));
    fireEvent.change(presetSelect(), { target: { value: "" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });
    await waitFor(() => expect(loadConnections()[0].defaultIgnorePresetId).toBeUndefined());
    expect("defaultIgnorePresetId" in loadConnections()[0]).toBe(false);
  });

  it("草稿引用已删除的预设时显示占位项，不落到空选中", async () => {
    seedSettings();
    seedConnection("preset-deleted");
    renderManager();

    await openSeedConnection();
    await waitFor(() => expect(presetSelect()).toHaveValue("preset-deleted"));

    const option = presetSelect().querySelector('option[value="preset-deleted"]');
    expect(option).not.toBeNull();
    expect(option?.textContent).toBe("预设已删除（跟随全局默认）");

    // 仍可改回跟随全局默认，占位项随之消失。
    fireEvent.change(presetSelect(), { target: { value: "" } });
    expect(presetSelect()).toHaveValue("");
    expect(presetSelect().querySelector('option[value="preset-deleted"]')).toBeNull();
  });
});
