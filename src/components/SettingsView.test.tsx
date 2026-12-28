/**
 * @vitest-environment jsdom
 */
import { fireEvent, render, screen, waitFor, within } from "../test/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { clearViewState, readViewState } from "../lib/viewState";
import { consumePendingSettingsSection, openAISettingsSection, openIgnorePresetSettings } from "../lib/ignorePresetNavigation";
import SettingsView from "./SettingsView";
import type { ConfigRevisionPolicyView } from "../../wailsjs/go/app/App";

const credentialMocks = vi.hoisted(() => ({
  countMigratableStoredCredentials: vi.fn(() => 0),
  migrateStoredCredentials: vi.fn(),
}));

vi.mock("../lib/credentialSecrets", async () => {
  const actual = await vi.importActual<typeof import("../lib/credentialSecrets")>("../lib/credentialSecrets");
  return {
    ...actual,
    countMigratableStoredCredentials: credentialMocks.countMigratableStoredCredentials,
    migrateStoredCredentials: credentialMocks.migrateStoredCredentials,
  };
});

const cacheMocks = vi.hoisted(() => ({
  clearAppCache: vi.fn(),
}));

vi.mock("../lib/cacheCleanup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/cacheCleanup")>();
  return {
    ...actual,
    clearAppCache: cacheMocks.clearAppCache,
  };
});

/*
 * 轮72B 新增的三个出口（都在被测组件的下游）：
 * - toast：设置页原先没有任何一条轻提示，「清空跳过版本」这种屏幕上不挪的动作点完没人应答；
 * - clipboard：CopyButton 的复制动作要能断言（jsdom 没有剪贴板权限，走不到兜底那条路）；
 * - getAppDataDocInfo：jsdom 里 appBindings() 为空 ⇒ 真实实现恒返回 null ⇒ 备份节那一行根本不渲染，
 *   想钉「主数据文件路径可复制」必须先把这份信息喂进来。
 */
const toastMocks = vi.hoisted(() => ({ toast: vi.fn() }));

vi.mock("../lib/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/toast")>();
  return { ...actual, toast: toastMocks.toast };
});

const clipboardMocks = vi.hoisted(() => ({ copyText: vi.fn(async () => true) }));

vi.mock("../lib/clipboard", () => ({ copyText: clipboardMocks.copyText }));

const docInfoMocks = vi.hoisted(() => ({ getAppDataDocInfo: vi.fn() }));

vi.mock("../lib/appDataDoc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/appDataDoc")>();
  return { ...actual, getAppDataDocInfo: docInfoMocks.getAppDataDocInfo };
});

const historyMocks = vi.hoisted(() => ({
  clearOperationHistory: vi.fn(),
}));

vi.mock("../store/operationHistory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../store/operationHistory")>();
  return {
    ...actual,
    clearOperationHistory: historyMocks.clearOperationHistory,
  };
});

const dataLocMocks = vi.hoisted(() => ({
  GetDataLocations: vi.fn(),
  OpenDataFolder: vi.fn(),
  // 轮62：数据根运行形态与换根迁移
  GetRuntimeLayout: vi.fn(),
  SelectDataRootDirectory: vi.fn(),
  PlanDataRootMigration: vi.fn(),
  MigrateDataRoot: vi.fn(),
  CheckDataRootRollback: vi.fn(),
  RollbackDataRoot: vi.fn(),
  // 轮67 R57-WP14：本机版本历史的体量与清除
  GetConfigRevisionFacts: vi.fn(),
  ClearConfigRevisions: vi.fn(),
}));

// 清除本机版本历史必须连前端那份 md5 记忆一起清（否则清完再也攒不起历史）。
// 这里把出口换成可断言的替身，其余导出保持真实实现。
const revisionOutletMocks = vi.hoisted(() => ({
  resetConfigRevisionAccelerator: vi.fn(),
  // 读体量与清除前都要等在途追加落地（真机 LH-04）：默认立刻放行，个别用例自己改成可控的闸。
  flushPendingRevisionAppends: vi.fn(() => Promise.resolve()),
  // 轮99：配额编辑器与「按新上限清理」都走这一层出口，替身让它们各自可控。
  // 存在性探测默认「不可用」——jsdom 里根本没有 window.go，这就是真的降级环境；
  // 需要看到配额行的用例在自己的 beforeEach 里把它打开。
  revisionPolicyStoreAvailable: vi.fn(() => false),
  getConfigRevisionPolicy: vi.fn(),
  saveRevisionKeepPerKey: vi.fn(),
  pruneConfigRevisionsByPolicy: vi.fn(),
}));

vi.mock("../lib/configRevisions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/configRevisions")>();
  return {
    ...actual,
    resetConfigRevisionAccelerator: revisionOutletMocks.resetConfigRevisionAccelerator,
    flushPendingRevisionAppends: revisionOutletMocks.flushPendingRevisionAppends,
    revisionPolicyStoreAvailable: revisionOutletMocks.revisionPolicyStoreAvailable,
    getConfigRevisionPolicy: revisionOutletMocks.getConfigRevisionPolicy,
    saveRevisionKeepPerKey: revisionOutletMocks.saveRevisionKeepPerKey,
    pruneConfigRevisionsByPolicy: revisionOutletMocks.pruneConfigRevisionsByPolicy,
  };
});

vi.mock("../../wailsjs/go/app/App", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../wailsjs/go/app/App")>();
  return {
    ...actual,
    GetDataLocations: dataLocMocks.GetDataLocations,
    OpenDataFolder: dataLocMocks.OpenDataFolder,
    GetRuntimeLayout: dataLocMocks.GetRuntimeLayout,
    SelectDataRootDirectory: dataLocMocks.SelectDataRootDirectory,
    PlanDataRootMigration: dataLocMocks.PlanDataRootMigration,
    MigrateDataRoot: dataLocMocks.MigrateDataRoot,
    CheckDataRootRollback: dataLocMocks.CheckDataRootRollback,
    RollbackDataRoot: dataLocMocks.RollbackDataRoot,
    GetConfigRevisionFacts: dataLocMocks.GetConfigRevisionFacts,
    ClearConfigRevisions: dataLocMocks.ClearConfigRevisions,
  };
});

const testDataLocations = {
  dataRoot: "/tmp/confscope-retest/data",
  entries: [
    { key: "dataRoot", path: "/tmp/confscope-retest/data", isFile: false, exists: true },
    { key: "appDataFile", path: "/tmp/confscope-retest/data/app-data/confscope-data.json", isFile: true, exists: true },
    { key: "webview", path: "/tmp/confscope-retest/data/webview", isFile: false, exists: true },
    { key: "snapshots", path: "/tmp/confscope-retest/data/snapshots", isFile: false, exists: false },
    { key: "recoveryPoints", path: "/tmp/confscope-retest/data/app-data-recovery-points", isFile: false, exists: false },
    { key: "audit", path: "/tmp/confscope-retest/data/audit-trail.jsonl", isFile: true, exists: true },
  ],
};

// 轮67 R57-WP14：版本历史那条位置与它的体量替身。
const testRevisionEntry = {
  key: "revisions",
  path: "/tmp/confscope-retest/data/app-data/config-revisions.jsonl",
  isFile: true,
  exists: true,
};
const testRevisionFacts = {
  path: testRevisionEntry.path,
  exists: true,
  records: 12,
  sizeBytes: 20480,
  keys: 3,
  keepPerKey: 50,
  // 轮99：这两项是新字段。pinnedCount 为 0 时界面不摆「已钉住 0 版」，
  // 所以下面那条「没钉住时不出现」的判据就靠这份默认替身钉住。
  keepSource: "policy",
  pinnedCount: 0,
};

// 轮62：运行形态替身。installed + os-user-data 是最常出问题的组合（deb/rpm 装完写不出主数据文件），
// 所以默认让它命中「系统用户数据目录」这一档，界面必须把判定依据讲清楚。
const testRuntimeLayout = {
  mode: "installed",
  dataRoot: "/home/ryen/.local/share/confscope",
  source: "os-user-data",
  exeDir: "/usr/bin",
  exeDirWritable: false,
  pointerPath: "",
  previousRoot: "",
  osDataDir: "/home/ryen/.local/share/confscope",
  notes: [],
  error: "",
};

const testRollbackUnavailable = {
  available: false,
  currentRoot: testRuntimeLayout.dataRoot,
  previousRoot: "",
  currentDoc: { exists: true, path: `${testRuntimeLayout.dataRoot}/app-data/confscope-data.json`, savedAt: "", sizeBytes: 0, sha256: "" },
  previousDoc: { exists: false, path: "", savedAt: "", sizeBytes: 0, sha256: "" },
  reason: "no previous root",
};

const testRollbackAvailable = {
  ...testRollbackUnavailable,
  available: true,
  previousRoot: "/opt/confscope/ConfScopeData",
  currentDoc: {
    exists: true,
    path: `${testRuntimeLayout.dataRoot}/app-data/confscope-data.json`,
    savedAt: "2026-10-22T01:02:03.000Z",
    sizeBytes: 2048,
    sha256: "a",
  },
  previousDoc: {
    exists: true,
    path: "/opt/confscope/ConfScopeData/app-data/confscope-data.json",
    savedAt: "2026-10-01T08:00:00.000Z",
    sizeBytes: 4096,
    sha256: "b",
  },
  reason: "",
};

const testMigrationPlan = {
  source: testRuntimeLayout.dataRoot,
  target: "/mnt/bigdisk/confscope-data",
  mode: "installed",
  itemCount: 5,
  totalBytes: 1572864,
  hasSourceData: true,
  resumable: false,
  reusedItems: 0,
  warnings: [],
  requiresRestart: true,
  valid: true,
  error: "",
};

const testMigrationResult = {
  source: testMigrationPlan.source,
  target: testMigrationPlan.target,
  itemsCopied: 5,
  itemsReused: 0,
  pointerPath: "/home/ryen/.config/ConfScope/data-root.json",
  migratedMarker: `${testMigrationPlan.source}/MIGRATED-20261022T010203.marker`,
  requiresRestart: true,
  restartReason: "Data location moved. Restart to apply it.",
  notes: [],
  error: "",
};

// 轮72B：备份节那一行的数据来源（真实实现在 jsdom 里恒空，见上面的 mock 说明）。
const testDocInfo = {
  path: "/tmp/confscope-retest/data/app-data/confscope-data.json",
  savedAt: "2026-10-22T01:02:03.000Z",
  corruptFile: "",
  sizeBytes: 2048,
};

class MemoryStorage {
  private values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
}

const RAIL_LABELS: Record<string, { "zh-CN": string; "en-US": string }> = {
  "settings-general": { "zh-CN": "基础信息", "en-US": "General" },
  "settings-network": { "zh-CN": "网络", "en-US": "Network" },
  "settings-compare": { "zh-CN": "智能对比", "en-US": "Smart Compare" },
  "settings-ai": { "zh-CN": "AI 设置", "en-US": "AI settings" },
  "settings-credentials": { "zh-CN": "凭据", "en-US": "Credentials" },
  "settings-backup": { "zh-CN": "备份", "en-US": "Backup" },
  "settings-data-locations": { "zh-CN": "数据位置", "en-US": "Data Locations" },
  "settings-diagnostics": { "zh-CN": "MCP 服务", "en-US": "MCP server" },
  "settings-developer": { "zh-CN": "开发者", "en-US": "Developer" },
};

function goToSection(sectionId: string, locale: "zh-CN" | "en-US" = "en-US") {
  fireEvent.click(screen.getByRole("tab", { name: RAIL_LABELS[sectionId]![locale] }));
}

function renderSettings(locale: "zh-CN" | "en-US" = "en-US", sectionId: string = "settings-general") {
  vi.stubGlobal("localStorage", new MemoryStorage());
  localStorage.setItem("locale", locale);
  const result = render(
    <I18nProvider>
      <SettingsView />
    </I18nProvider>
  );
  if (sectionId !== "settings-general") goToSection(sectionId, locale);
  return result;
}

/**
 * 屏幕上此刻真正可见的那档文案（轮74 A3）。
 * BusyLabel 把静息与忙态两档都留在 DOM 里叠进同一格（这是「宽度不跳」的代价），
 * 所以 textContent 读到的是两档串联；jsdom 又不做外链样式表的级联，
 * 判「用户此刻看到什么」只能走 data-shown。
 */
const visibleLabel = (el: Element | null | undefined): string => {
  const shown = el?.querySelector<HTMLElement>('.busy-label-option[data-shown="true"]');
  return (shown?.textContent ?? el?.textContent ?? "").trim();
};

describe("SettingsView", () => {
  beforeEach(() => {
    consumePendingSettingsSection();
    credentialMocks.countMigratableStoredCredentials.mockReset();
    credentialMocks.countMigratableStoredCredentials.mockReturnValue(0);
    credentialMocks.migrateStoredCredentials.mockReset();
    dataLocMocks.GetDataLocations.mockReset();
    dataLocMocks.GetDataLocations.mockResolvedValue(testDataLocations);
    dataLocMocks.OpenDataFolder.mockReset();
    dataLocMocks.OpenDataFolder.mockResolvedValue(undefined);
    dataLocMocks.GetRuntimeLayout.mockReset();
    dataLocMocks.GetRuntimeLayout.mockResolvedValue(testRuntimeLayout);
    dataLocMocks.CheckDataRootRollback.mockReset();
    dataLocMocks.CheckDataRootRollback.mockResolvedValue(testRollbackUnavailable);
    dataLocMocks.SelectDataRootDirectory.mockReset();
    dataLocMocks.SelectDataRootDirectory.mockResolvedValue("");
    dataLocMocks.PlanDataRootMigration.mockReset();
    dataLocMocks.PlanDataRootMigration.mockResolvedValue(testMigrationPlan);
    dataLocMocks.MigrateDataRoot.mockReset();
    dataLocMocks.MigrateDataRoot.mockResolvedValue(testMigrationResult);
    dataLocMocks.RollbackDataRoot.mockReset();
    dataLocMocks.RollbackDataRoot.mockResolvedValue(testMigrationResult);
    dataLocMocks.GetConfigRevisionFacts.mockReset();
    dataLocMocks.GetConfigRevisionFacts.mockResolvedValue(testRevisionFacts);
    dataLocMocks.ClearConfigRevisions.mockReset();
    dataLocMocks.ClearConfigRevisions.mockResolvedValue(undefined);
    revisionOutletMocks.resetConfigRevisionAccelerator.mockReset();
    revisionOutletMocks.flushPendingRevisionAppends.mockReset();
    revisionOutletMocks.flushPendingRevisionAppends.mockImplementation(() => Promise.resolve());
    revisionOutletMocks.revisionPolicyStoreAvailable.mockReset();
    revisionOutletMocks.revisionPolicyStoreAvailable.mockReturnValue(false);
    revisionOutletMocks.getConfigRevisionPolicy.mockReset();
    revisionOutletMocks.saveRevisionKeepPerKey.mockReset();
    revisionOutletMocks.pruneConfigRevisionsByPolicy.mockReset();
    historyMocks.clearOperationHistory.mockReset();
    cacheMocks.clearAppCache.mockReset();
    cacheMocks.clearAppCache.mockResolvedValue(0);
    toastMocks.toast.mockReset();
    clipboardMocks.copyText.mockReset();
    docInfoMocks.getAppDataDocInfo.mockReset();
    docInfoMocks.getAppDataDocInfo.mockResolvedValue(testDocInfo);
  });

  // ── 危险操作二次确认（2026-10-17 扫描 R3：不得用原生 confirm）──

  function confirmModal() {
    const overlay = document.querySelector(".modal-overlay") as HTMLElement;
    expect(overlay).toBeInTheDocument();
    return overlay;
  }

  it("asks in an app modal before clearing local operation history", async () => {
    const nativeConfirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderSettings("zh-CN", "settings-backup");

    fireEvent.click(screen.getByRole("button", { name: "清空本地历史" }));

    expect(await screen.findByText("确定清空所有本地操作记录？")).toBeInTheDocument();
    expect(nativeConfirm).not.toHaveBeenCalled();
    expect(historyMocks.clearOperationHistory).not.toHaveBeenCalled();

    fireEvent.click(within(confirmModal()).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByText("确定清空所有本地操作记录？")).not.toBeInTheDocument());
    expect(historyMocks.clearOperationHistory).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "清空本地历史" }));
    fireEvent.click(await screen.findByText("确定清空所有本地操作记录？"));
    fireEvent.click(within(confirmModal()).getByRole("button", { name: "确定" }));
    await waitFor(() => expect(historyMocks.clearOperationHistory).toHaveBeenCalledTimes(1));
  });

  it("asks in an app modal before clearing the local cache", async () => {
    const nativeConfirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderSettings("zh-CN", "settings-developer");

    fireEvent.click(screen.getByRole("button", { name: "清理缓存" }));

    expect(await screen.findByText(/确定清理缓存吗/)).toBeInTheDocument();
    expect(nativeConfirm).not.toHaveBeenCalled();
    expect(cacheMocks.clearAppCache).not.toHaveBeenCalled();

    fireEvent.click(within(confirmModal()).getByRole("button", { name: "确定" }));

    await waitFor(() => expect(cacheMocks.clearAppCache).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("缓存已清理")).toBeInTheDocument();
  });

  it("keeps dismissing the cache confirmation without any cleanup", async () => {
    renderSettings("zh-CN", "settings-developer");

    fireEvent.click(screen.getByRole("button", { name: "清理缓存" }));
    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => expect(screen.queryByText(/确定清理缓存吗/)).not.toBeInTheDocument());
    expect(cacheMocks.clearAppCache).not.toHaveBeenCalled();
  });

  // ── 轮67 R67-WP7：忙态文案与提示落点 ──

  it("清理缓存的忙态是完整文案，不塌成一个省略号", async () => {
    renderSettings("zh-CN", "settings-developer");
    let release!: () => void;
    cacheMocks.clearAppCache.mockReturnValue(
      new Promise<number>((resolve) => {
        release = () => resolve(0);
      })
    );

    fireEvent.click(screen.getByRole("button", { name: "清理缓存" }));
    fireEvent.click(await screen.findByText(/确定清理缓存吗/));
    fireEvent.click(within(confirmModal()).getByRole("button", { name: "确定" }));

    // 忙态字样来自 locale：真机量过，硬编码「…」只有 3px，按钮从 82 塌成一条缝，
    // 用户分不清是「在忙」还是「点坏了」。
    const busy = await screen.findByRole("button", { name: "清理中..." });
    expect(busy).toBeDisabled();
    expect(visibleLabel(busy)).toBe("清理中...");
    expect(screen.queryByRole("button", { name: "…" })).not.toBeInTheDocument();

    release();
    await waitFor(() => expect(screen.getByRole("button", { name: "清理缓存" })).not.toBeDisabled());
  });

  it("需重启提示出现就滚进可视区，且能被自己的关闭键收掉", async () => {
    dataLocMocks.SelectDataRootDirectory.mockResolvedValue(testMigrationPlan.target);
    const scrolled: Element[] = [];
    const spy = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      scrolled.push(this);
    });
    try {
      renderSettings("en-US", "settings-data-locations");
      fireEvent.click(await screen.findByRole("button", { name: "Change location..." }));
      fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));

      const text = await screen.findByText(testMigrationResult.restartReason);
      const notice = text.closest(".test-msg") as HTMLElement;
      expect(notice, "提示不在 .test-msg 容器里（形态被改过？）").toBeTruthy();
      // tone 一个字没动：琥珀 info 的播报语义还在，关闭键只是多一条「我看完了」的出口
      expect(notice).toHaveAttribute("role", "status");
      // 真机量过：面板滚到本节底部时提示顶边落在可视区外 86px，所以这里必须看到它被滚过
      expect(scrolled, "提示出现了却没把自己滚进可视区").toContain(notice);

      fireEvent.click(within(notice).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByText(testMigrationResult.restartReason)).not.toBeInTheDocument());
    } finally {
      spy.mockRestore();
    }
  });

  it("renders a vertical tablist rail: 9 tabs, default General selected, and only the active General panel is mounted", () => {
    renderSettings("en-US");

    expect(screen.getByRole("heading", { name: "Settings" })).toBeInTheDocument();
    const rail = screen.getByRole("tablist", { name: "Settings sections" });
    expect(rail).toHaveAttribute("aria-orientation", "vertical");
    const tabs = within(rail).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "General",
      "Network",
      "Smart Compare",
      "AI settings",
      "Credentials",
      "Backup",
      "Data Locations",
      "MCP server",
      "Developer",
    ]);
    expect(within(rail).queryByRole("button")).toBeNull();
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(tabs[0]).toHaveAttribute("id", "settings-general-tab");
    expect(tabs[0]).toHaveAttribute("aria-controls", "settings-general-panel");
    expect(tabs[0]).toHaveAttribute("tabindex", "0");
    expect(tabs[1]).toHaveAttribute("aria-selected", "false");
    expect(tabs[1]).toHaveAttribute("tabindex", "-1");

    // 一个 tab 一页：默认只渲染 General 面板，其它章节不在 DOM
    const sections = Array.from(document.querySelectorAll<HTMLElement>(".settings-panels section[id^='settings-']"));
    expect(sections.map((section) => section.id)).toEqual(["settings-general-panel"]);
    expect(document.getElementById("settings-backup-panel")).toBeNull();
    expect(document.getElementById("settings-ai-panel")).toBeNull();
    const general = document.getElementById("settings-general-panel") as HTMLElement;
    expect(general).toHaveAttribute("role", "tabpanel");
    expect(general).toHaveAttribute("aria-labelledby", "settings-general-title");
    expect(general).toHaveAttribute("tabindex", "-1");
    expect(general).toHaveAccessibleName("General");
    expect(screen.queryByRole("heading", { name: "Authentication" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Security" })).not.toBeInTheDocument();
  });

  it("renders AI settings as an in-page tab page: selecting AI settings mounts only that panel and embeds AiSettingsPanel with its own horizontal tabs", () => {
    renderSettings("en-US");
    const aiTab = screen.getByRole("tab", { name: "AI settings" });
    fireEvent.click(aiTab);
    expect(aiTab).toHaveAttribute("aria-selected", "true");
    expect(aiTab).toHaveAttribute("id", "settings-ai-tab");
    expect(aiTab).toHaveAttribute("aria-controls", "settings-ai-panel");
    expect(aiTab).toHaveAttribute("tabindex", "0");
    expect(aiTab).toHaveClass("settings-rail-item", "active");
    expect(aiTab).not.toHaveAttribute("aria-current");
    expect(document.getElementById("settings-general-panel")).toBeNull();

    const aiSection = document.getElementById("settings-ai-panel") as HTMLElement;
    expect(aiSection).toBeTruthy();
    expect(aiSection).toHaveAttribute("role", "tabpanel");
    expect(aiSection.getAttribute("aria-labelledby")).toBe("settings-ai-title");
    expect(aiSection).toHaveAttribute("tabindex", "-1");
    const heading = document.getElementById("settings-ai-title")!;
    expect(heading.tagName).toBe("H4");
    expect(heading.textContent).toBe("AI settings");
    expect(aiSection.textContent).toContain("Manage AI services, model configurations, reasoning levels, and global chat parameters.");
    const panel = aiSection.querySelector(".ai-settings-panel") as HTMLElement;
    expect(panel).toBeTruthy();
    expect(panel.getAttribute("data-mode")).toBe("providers");
    const innerTablist = within(panel).getByRole("tablist", { name: "AI settings tabs" });
    expect(innerTablist).toBeTruthy();
    expect(
      within(panel)
        .getAllByRole("tab")
        .map((tab) => tab.textContent)
    ).toEqual(["AI configuration", "AI parameters"]);
    expect(within(panel).getByRole("button", { name: "New service" })).toBeTruthy();
    // AI 设置页内横向 tab 仍可切换：AI parameters 只显示三参数，不卸载外层设置面板
    fireEvent.click(within(panel).getByRole("tab", { name: "AI parameters" }));
    expect(panel.getAttribute("data-mode")).toBe("params");
    expect(panel.querySelector('textarea[name="systemPrompt"]')).toBeTruthy();
    expect(panel.querySelector(".ai-provider-list")).toBeNull();
    expect(document.getElementById("settings-ai-panel")).toBe(aiSection);
    fireEvent.click(within(panel).getByRole("tab", { name: "AI configuration" }));
    expect(panel.getAttribute("data-mode")).toBe("providers");
    expect(panel.querySelector(".ai-provider-form")).toBeTruthy();
    expect(aiSection.querySelector(".modal")).toBeNull();
    expect(aiSection.querySelector(".modal-overlay")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("consumes pending settings-ai on mount (openAISettingsSection before SettingsView mounts), activates the tab and focuses its panel", async () => {
    consumePendingSettingsSection();
    openAISettingsSection();
    renderSettings("en-US");
    const aiTab = screen.getByRole("tab", { name: "AI settings" });
    await waitFor(() => expect(aiTab).toHaveAttribute("aria-selected", "true"));
    expect(aiTab).toHaveClass("settings-rail-item", "active");
    expect(aiTab).toHaveAttribute("tabindex", "0");
    expect(document.getElementById("settings-general-panel")).toBeNull();
    expect(document.getElementById("settings-ai-panel")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(document.getElementById("settings-ai-panel")));
    expect(consumePendingSettingsSection()).toBeNull();
  });

  it("jumps to settings-ai when OPEN_SETTINGS_SECTION_EVENT arrives while SettingsView is already mounted", async () => {
    renderSettings("en-US");
    const aiTab = screen.getByRole("tab", { name: "AI settings" });
    expect(aiTab).toHaveAttribute("aria-selected", "false");
    openAISettingsSection();
    await waitFor(() => expect(aiTab).toHaveAttribute("aria-selected", "true"));
    expect(aiTab).toHaveClass("settings-rail-item", "active");
    expect(document.getElementById("settings-general-panel")).toBeNull();
    expect(document.getElementById("settings-ai-panel")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(document.getElementById("settings-ai-panel")));
  });

  it("ignores pending non-section navigation modes (ignorePresets) instead of treating them as settings tabs", () => {
    consumePendingSettingsSection();
    openIgnorePresetSettings();
    renderSettings("en-US");
    // pending 被消费但不切页；默认仍是 General
    expect(consumePendingSettingsSection()).toBeNull();
    expect(screen.getByRole("tab", { name: "General" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "AI settings" })).toHaveAttribute("aria-selected", "false");
    expect(document.getElementById("settings-general-panel")).toBeTruthy();
    expect(document.getElementById("settings-ai-panel")).toBeNull();
    expect(document.activeElement).not.toBe(document.getElementById("settings-ai-panel"));
  });

  it("saves credentials to the app vault and refreshes the summary", async () => {
    credentialMocks.countMigratableStoredCredentials.mockReturnValueOnce(3).mockReturnValue(0);
    credentialMocks.migrateStoredCredentials.mockResolvedValue({
      migrated: 2,
      skipped: 4,
      unsupported: 1,
      failed: 0,
      items: [],
    });

    renderSettings("en-US", "settings-credentials");

    expect(screen.getByText("App Vault (encrypted locally)")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Use the locally encrypted app vault to store connection passwords, SSH private keys, and passphrases. It does not rely on the operating system's credential service, and the vault can be restored with an app data backup; the main data stores only encrypted-credential references."
      )
    ).toBeInTheDocument();
    expect(
      screen.getByText("The main data file stores only encrypted-credential references (secretRef), never plaintext credentials.")
    ).toBeInTheDocument();
    expect(screen.getByText("Connection passwords, SSH private keys, and passphrases are stored in the locally encrypted app vault.")).toBeInTheDocument();
    expect(screen.queryByText(/System Credential Store/i)).toBeNull();
    expect(screen.getByText("3 credentials to save to the app vault")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Save to App Vault" }));

    await waitFor(() => expect(credentialMocks.migrateStoredCredentials).toHaveBeenCalledTimes(1));
    expect(screen.getByText("Saved 2 · Unsupported 1 · Failed 0")).toBeInTheDocument();
    expect(screen.getByText("No plaintext credentials to save")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save to App Vault" })).toBeDisabled();
  });

  it("shows the empty app vault state and keeps the save button disabled when nothing is pending", () => {
    credentialMocks.countMigratableStoredCredentials.mockReturnValue(0);

    renderSettings("zh-CN", "settings-credentials");

    expect(screen.getByText("应用凭据库（本机加密）")).toBeInTheDocument();
    expect(
      screen.getByText(
        "使用本机加密凭据库保存连接口令、SSH 私钥与通行短语；不依赖操作系统的凭据服务，凭据可随应用数据备份恢复，主数据仅保存加密凭据引用。"
      )
    ).toBeInTheDocument();
    expect(screen.getByText(/使用本机加密凭据库保存连接口令、SSH 私钥与通行短语/)).toBeInTheDocument();
    expect(screen.getByText(/凭据可随应用数据备份恢复，主数据仅保存加密凭据引用/)).toBeInTheDocument();
    expect(screen.getByText("没有待加密保存的明文凭据")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "加密保存凭据" })).toBeDisabled();
    expect(screen.queryByText(/系统凭据/)).toBeNull();
  });

  it("surfaces a failed app vault save without pretending credentials were stored", async () => {
    credentialMocks.countMigratableStoredCredentials.mockReturnValue(3);
    credentialMocks.migrateStoredCredentials.mockRejectedValueOnce(new Error("vault locked"));

    renderSettings("en-US", "settings-credentials");
    fireEvent.click(screen.getByRole("button", { name: "Save to App Vault" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Saving credentials failed");
    expect(alert).toHaveTextContent("vault locked");
    expect(screen.getByText("3 credentials to save to the app vault")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save to App Vault" })).toBeEnabled();
  });

  it("keeps language, proxy, compare, and local data controls working", () => {
    renderSettings("en-US", "settings-compare");

    fireEvent.click(screen.getByLabelText("Sort connection dropdowns by name"));
    goToSection("settings-network", "en-US");
    // 代理的落库时机是「提交那一刻」（失焦 / Enter）：轮72 R-B2 之前是逐键写盘，
    // 半成品（空格没 trim、协议都敢乱填）直接进 cs.settings，Go 侧静默用不上代理。
    const httpInputs = screen.getByLabelText("HTTP Proxy");
    fireEvent.change(httpInputs, { target: { value: " http://127.0.0.1:7890 " } });
    fireEvent.blur(httpInputs);

    goToSection("settings-backup", "en-US");
    expect(screen.getByRole("button", { name: "Clear Local History" })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("cs.settings") || "{}")).toEqual(
      expect.objectContaining({
        compare: expect.objectContaining({ sortConnections: false }),
        proxy: expect.objectContaining({ httpProxy: "http://127.0.0.1:7890" }),
      })
    );
  });

  // ── 轮72B R-B2：代理只在提交那一刻写盘，且写的是 Go 侧认得的那串 ──

  it("代理失焦或 Enter 才落库，落库的是归一后的串", () => {
    renderSettings("en-US", "settings-network");

    const http = screen.getByLabelText("HTTP Proxy");
    fireEvent.change(http, { target: { value: "  HTTP://127.0.0.1:7890  " } });
    expect(localStorage.getItem("cs.settings"), "打字即落库的老路子被改回来了").toBeNull();

    fireEvent.keyDown(http, { key: "Enter" });
    expect(JSON.parse(localStorage.getItem("cs.settings") || "{}").proxy.httpProxy).toBe("http://127.0.0.1:7890");
    // 回显与盘上是同一串：用户看到的不是自己刚打的那串半成品，而是真正生效的那串
    expect(http).toHaveValue("http://127.0.0.1:7890");

    const https = screen.getByLabelText("HTTPS Proxy");
    fireEvent.change(https, { target: { value: "http://proxy.example.com:3128" } });
    fireEvent.blur(https);
    expect(JSON.parse(localStorage.getItem("cs.settings") || "{}").proxy.httpsProxy).toBe("http://proxy.example.com:3128");
  });

  it("三框各给各的示例，照着示例填的值一定生效", () => {
    renderSettings("en-US", "settings-network");

    expect(screen.getByLabelText("HTTP Proxy")).toHaveAttribute("placeholder", "http://127.0.0.1:7890");
    expect(screen.getByLabelText("HTTPS Proxy")).toHaveAttribute("placeholder", "http://proxy.example.com:3128");
    expect(screen.getByLabelText("No Proxy")).toHaveAttribute("placeholder", "localhost,127.0.0.1,.internal");
    // 「只管更新」这句原先是躺着的死键（真机整屏截出来根本没有它），现在必须落在网络上
    expect(screen.getByText(/proxy covers update checks and downloads only/i)).toBeInTheDocument();
    expect(screen.getByText(/Separate no-proxy entries with commas/)).toBeInTheDocument();
  });

  it("代理填了 Go 侧认不得的值就不落库，并在这框下面点名问题", () => {
    renderSettings("en-US", "settings-network");

    const https = screen.getByLabelText("HTTPS Proxy");
    fireEvent.change(https, { target: { value: "socks5://127.0.0.1:1080" } });
    fireEvent.blur(https);

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Only http / https proxies are supported");
    // 非法值留在框里让用户改，不许被悄悄清掉（清掉就成了「我刚才写的东西没了」）
    expect(https).toHaveValue("socks5://127.0.0.1:1080");
    expect(localStorage.getItem("cs.settings"), "非法代理值又被写进盘上").toBeNull();

    fireEvent.change(https, { target: { value: "http://127.0.0.1:7891" } });
    fireEvent.blur(https);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("cs.settings") || "{}").proxy.httpsProxy).toBe("http://127.0.0.1:7891");
  });

  it("「不走代理」逐项归一，出错那一项被点名而不是整框静默作废", () => {
    renderSettings("zh-CN", "settings-network");

    const noProxy = screen.getByLabelText("不走代理");
    fireEvent.change(noProxy, { target: { value: " *.corp.example.com , localhost , http://x " } });
    fireEvent.blur(noProxy);

    expect(screen.getByRole("alert")).toHaveTextContent("http://x 不能当「不走代理」的条目");
    expect(localStorage.getItem("cs.settings"), "有一项非法时整框都不该落库").toBeNull();

    fireEvent.change(noProxy, { target: { value: " *.corp.example.com , localhost " } });
    fireEvent.blur(noProxy);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // *.x 在 Go 的 noProxyMatch 里永远匹配不上，归一成 .x 才是同一个意思的有效写法
    expect(JSON.parse(localStorage.getItem("cs.settings") || "{}").proxy.noProxy).toBe(".corp.example.com,localhost");
    expect(noProxy).toHaveValue(".corp.example.com,localhost");
  });

  it("输入法组词期间的 Enter 是「选这个词」，不能当提交", () => {
    renderSettings("en-US", "settings-network");

    const http = screen.getByLabelText("HTTP Proxy");
    fireEvent.change(http, { target: { value: "http://127.0.0.1:7890" } });
    fireEvent.keyDown(http, { key: "Enter", isComposing: true });

    expect(localStorage.getItem("cs.settings"), "组词中的 Enter 被当成提交，把还没选完的词写上了盘").toBeNull();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // ── 轮72B R-B3/R-B4/R-B5/R-B6：危险行一种长相、整行可点、路径可抄、更新有出口 ──

  it("三颗不可逆删除共用同一种危险行长相", async () => {
    renderSettings("zh-CN", "settings-backup");
    const backupRow = screen
      .getByRole("button", { name: "清空本地历史" })
      .closest(".settings-setting-row.settings-danger-zone") as HTMLDivElement;

    // 版本历史与清理缓存两行都在「开发者」页，等 GetConfigRevisionFacts 回来才渲染版本行
    goToSection("settings-developer", "zh-CN");
    expect(await screen.findByRole("button", { name: "清除本机版本历史" })).toBeInTheDocument();
    const revisionRow = screen
      .getByRole("button", { name: "清除本机版本历史" })
      .closest(".settings-setting-row.settings-danger-zone") as HTMLDivElement;
    const cacheRow = screen
      .getByRole("button", { name: "清理缓存" })
      .closest(".settings-setting-row.settings-danger-zone") as HTMLDivElement;

    const rows = [backupRow, revisionRow, cacheRow];
    expect(rows.map((row) => visibleLabel(row.querySelector("button")))).toEqual(["清空本地历史", "清除本机版本历史", "清理缓存"]);
    for (const row of rows) {
      const button = row.querySelector("button");
      expect(button, "危险行右侧没有那颗键").toBeTruthy();
      // classList 而不是 toContain：轮74 A1 后 danger 有描边档与实心档两个类名，
      // 子串匹配会让 btn-danger-fill 蒙过「危险行必须是描边档」这条判据。
      expect(button!.classList.contains("btn-ghost"), button!.className).toBe(true);
      expect(button!.classList.contains("btn-danger"), button!.className).toBe(true);
      expect(button!.classList.contains("btn-danger-fill"), "危险行入口键不该抢确认键的红底").toBe(false);
    }
  });

  it("对比偏好整行可点，说明文字不进复选框的可访问名", () => {
    renderSettings("en-US", "settings-compare");

    const connections = screen.getByLabelText("Sort connection dropdowns by name");
    const namespaces = screen.getByLabelText("Sort namespace dropdowns by name");
    for (const box of [connections, namespaces]) {
      const row = box.closest("label") as HTMLElement;
      expect(row).toHaveClass("settings-setting-row-clickable");
      // 说明塞进 label 就等于每按一次复选框，读屏把整句说明书念一遍（可访问名被撑成一句话）
      expect(within(row).queryByText(/sorted by name/), "说明文字被包进了 label").not.toBeInTheDocument();
    }
    expect(screen.getByText(/both connection dropdowns in the compare view are sorted by name/)).toBeInTheDocument();
    expect(screen.getByText(/^When on, namespace dropdowns are sorted by name/)).toBeInTheDocument();
  });

  it("设置页不再重复「应用更新」：索引与面板里都没有这一节，更新只留在关于页", () => {
    renderSettings("en-US");

    expect(screen.queryByText("App Updates")).toBeNull();
    expect(screen.queryByRole("button", { name: "Check for Updates" })).toBeNull();
    expect(document.getElementById("settings-update")).toBeNull();
    expect(screen.queryByRole("tab", { name: /App Updates|更新/i })).toBeNull();
    // 相邻章节照旧：MCP 服务与开发者仍在 rail 的 tab 顺序里，没有被打乱
    const tabNames = screen.getAllByRole("tab").map((tab) => tab.textContent);
    expect(tabNames).toContain("MCP server");
    expect(tabNames).toContain("Developer");
    expect(tabNames).not.toContain("App Updates");
  });

  it("备份节的主数据文件路径带复制键", async () => {
    renderSettings("en-US", "settings-backup");

    const copy = await screen.findByRole("button", { name: "Copy Local Data File path" });
    // 数据位置那一节里也有同一个路径，所以这里按「复制键所在的那一行」取证：
    // 键必须贴着主数据文件路径，而不是挂在别的位置行上。
    const pathRow = copy.closest(".settings-data-file-path") as HTMLElement;
    expect(pathRow, "复制键不在主数据文件路径那一行里").toBeTruthy();
    expect(pathRow.textContent).toContain(testDocInfo.path);
    fireEvent.click(copy);

    const { copyText } = await import("../lib/clipboard");
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(testDocInfo.path));
  });

  it("主数据文件还没生成时不摆空复制键", async () => {
    docInfoMocks.getAppDataDocInfo.mockResolvedValue({ ...testDocInfo, path: "", savedAt: "" });
    renderSettings("en-US", "settings-backup");

    expect(await screen.findByText("Not created yet (auto-created on first data change)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy Local Data File path" })).not.toBeInTheDocument();
  });

  it("clears the saved indicator timeout when unmounted", () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
    const { unmount } = renderSettings("en-US", "settings-compare");

    fireEvent.click(screen.getByLabelText("Sort connection dropdowns by name"));
    expect(screen.getByText("Settings saved")).toBeInTheDocument();

    unmount();

    expect(clearTimeoutSpy).toHaveBeenCalled();
    vi.useRealTimers();
  });

  // 轮73 R73-I2：徽章原先只画在页头右上角。真机量过，点「智能对比」里那颗开关时，反馈出现在被点控件
  // 上方约 340px 处、1.2s 就消失——用户读不到「保存」与「我刚点的东西」的因果，于是再点一次
  // （轮72 的实测记录里被投诉过）。现在它钉在被改动那一节的右上角，改动换节就跟着搬家。
  it("「设置已保存」落在被改动的那一节，换节时不留残影", () => {
    renderSettings("en-US", "settings-compare");

    fireEvent.click(screen.getByLabelText("Sort connection dropdowns by name"));

    const compare = document.getElementById("settings-compare-panel") as HTMLElement;
    const flag = within(compare).getByText("Settings saved");
    expect(flag).toHaveClass("test-msg", "ok", "settings-panel-flag");
    expect(document.querySelectorAll(".settings-panel-flag")).toHaveLength(1);
    expect(document.querySelector(".settings-saved-flag"), "点名了所在节就不该再落工作区兜底位").toBeNull();

    // 代理框失焦提交落在「网络」节：旧的节不许留着上一句「已保存」
    goToSection("settings-network", "en-US");
    expect(document.getElementById("settings-compare-panel")).toBeNull();
    const http = screen.getByLabelText("HTTP Proxy");
    fireEvent.change(http, { target: { value: "http://127.0.0.1:7890" } });
    fireEvent.blur(http);

    expect(document.querySelectorAll(".settings-panel-flag"), "两处徽章同时亮 = 说不清是哪一次改动存了盘").toHaveLength(1);
    expect(within(document.getElementById("settings-network-panel") as HTMLElement).getByText("Settings saved")).toBeInTheDocument();
    // 切回对比页：上一节的「已保存」不跟着搬过来
    goToSection("settings-compare", "en-US");
    expect(within(document.getElementById("settings-compare-panel") as HTMLElement).queryByText("Settings saved")).not.toBeInTheDocument();
  });

  it("switches to a single tab page from rail click; only the active panel lives inside the shared scroll container", () => {
    renderSettings("en-US");
    const panels = document.querySelector(".settings-panels") as HTMLDivElement;
    goToSection("settings-backup", "en-US");
    expect(screen.getByRole("tab", { name: "Backup" })).toHaveAttribute("aria-selected", "true");
    expect(document.getElementById("settings-general-panel")).toBeNull();
    expect(document.getElementById("settings-backup-panel")).toBeTruthy();
    const directSections = Array.from(panels.children).filter((el) => el.tagName === "SECTION");
    expect(directSections).toEqual([document.getElementById("settings-backup-panel")]);
  });

  it("shows data locations with copy and open actions", async () => {
    renderSettings("en-US", "settings-data-locations");

    expect(await screen.findByRole("heading", { name: "Data Locations" })).toBeInTheDocument();
    // 六个位置：根目录、主数据文件、WebView、快照、恢复点、审计
    expect(screen.getByText("Data root").closest(".settings-setting-row")).toHaveTextContent("/tmp/confscope-retest/data");
    expect(screen.getByText("Main data file (connections, plans, history, and all local data)")).toBeInTheDocument();
    expect(screen.getByText("Audit log")).toBeInTheDocument();
    // 未创建的位置标注“尚未创建”且打开按钮禁用
    const snapshotsRow = screen.getByText("Backup snapshots").closest(".settings-setting-row");
    expect(snapshotsRow).toHaveTextContent("(not created yet)");
    const openButtons = screen.getAllByRole("button", { name: /Open .* folder/ });
    expect(openButtons).toHaveLength(6);
    expect(openButtons[3]).toBeDisabled(); // snapshots
    expect(openButtons[0]).toBeEnabled(); // dataRoot
    // 点击「打开」调用 Go 绑定（按 key）
    fireEvent.click(openButtons[1]); // appDataFile
    await waitFor(() => expect(dataLocMocks.OpenDataFolder).toHaveBeenCalledWith("appDataFile"));
  });

  // 轮67 R67-WP5：真机量到 7 行 14 颗按钮的可访问名全是「复制」「打开」各刷 7 遍（aria-label 全 null），
  // 键盘走到第 34 颗听不出这是日志目录还是备份快照。这里钉「名字唯一 + 点名行 + 可见文字不动」。
  it("names each data-location action with the row it belongs to", async () => {
    renderSettings("en-US", "settings-data-locations");
    await screen.findByRole("heading", { name: "Data Locations" });

    // 第一行是「运行形态与数据根」，只有一个动作按钮，不是同名动作的来源
    const rows = Array.from(document.querySelectorAll<HTMLElement>("#settings-data-locations-panel .settings-setting-row")).filter((row) =>
      Boolean(row.querySelector(".settings-data-location-path"))
    );
    expect(rows, "替身给了 6 个位置，渲染出来的行数对不上").toHaveLength(6);

    const names: string[] = [];
    for (const row of rows) {
      const buttons = within(row).getAllByRole("button");
      expect(buttons).toHaveLength(2);
      expect(buttons.map(visibleLabel)).toEqual(["Copy", "Open"]);
      const rowName = (row.querySelector("strong")?.firstChild?.textContent ?? "").trim();
      for (const button of buttons) {
        const label = button.getAttribute("aria-label");
        expect(label, `${rowName} 这行的动作没有可访问名`).not.toBeNull();
        // WCAG 2.5.3：可见文字必须含在可访问名里，否则键盘念到的和看到的不是一回事
        expect(label).toContain(visibleLabel(button));
        names.push(label as string);
      }
      expect(names[names.length - 2], "名字里点的行和屏幕上那行不是同一行").toBe(`Copy ${rowName} path`);
      expect(names[names.length - 1]).toBe(`Open ${rowName} folder`);
    }

    expect(new Set(names).size, `${names.length} 颗按钮只念得出 ${new Set(names).size} 个名字`).toBe(names.length);
  });

  // 中文档也得点名：静态守卫只查「模板含可见文字」，M4 那种「zh 模板把「复制」两个字丢了」
  // 只有这条真渲染能抓住（en 档的组件用例挡不住 zh 的措辞漂移）。
  it("中文界面的数据位置动作同样按行点名", async () => {
    renderSettings("zh-CN", "settings-data-locations");
    await screen.findByRole("heading", { name: "数据位置" });

    expect(screen.getByRole("button", { name: "复制备份快照的路径" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "打开审计日志所在目录" })).toBeInTheDocument();

    // 只数带路径的行：第一行「运行形态与数据根」共用同一个动作容器类名，
    // 它那两颗按钮的可见文字本身就唯一（更改位置…/回退…），不下发 aria-label
    const names = Array.from(document.querySelectorAll<HTMLElement>("#settings-data-locations .settings-setting-row"))
      .filter((row) => Boolean(row.querySelector(".settings-data-location-path")))
      .flatMap((row) => Array.from(row.querySelectorAll<HTMLElement>(".settings-data-location-actions button")))
      .map((button) => button.getAttribute("aria-label"));
    expect(
      names.every((name) => Boolean(name)),
      "又有按钮没名字了"
    ).toBe(true);
    expect(new Set(names).size, `${names.length} 颗按钮只念得出 ${new Set(names).size} 个名字`).toBe(names.length);
  });

  it("shows an error message when opening a data location fails", async () => {
    dataLocMocks.OpenDataFolder.mockRejectedValueOnce(new Error("no file manager"));
    renderSettings("en-US", "settings-data-locations");

    const openButtons = await screen.findAllByRole("button", { name: /Open .* folder/ });
    fireEvent.click(openButtons[0]);

    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to open: no file manager");
  });

  it("falls back to an unavailable note when the binding is missing", async () => {
    dataLocMocks.GetDataLocations.mockRejectedValueOnce(new Error("binding missing"));
    renderSettings("en-US", "settings-data-locations");

    expect(await screen.findByText("Data locations are not available in this environment.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Open .* folder/ })).not.toBeInTheDocument();
  });

  it("falls back to an unavailable note when the binding method throws synchronously", async () => {
    // 模拟桥方法表缺失该方法（前后端版本错配）：调用本身同步抛错，需同样降级
    dataLocMocks.GetDataLocations.mockImplementation(() => {
      throw new Error("GetDataLocations is not a function");
    });
    renderSettings("en-US", "settings-data-locations");

    expect(await screen.findByText("Data locations are not available in this environment.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Open .* folder/ })).not.toBeInTheDocument();
  });
  // ── 轮62：数据根运行形态与换根迁移 ──
  it("shows runtime mode, decided source, and notes in the data locations panel", async () => {
    dataLocMocks.GetRuntimeLayout.mockResolvedValue({ ...testRuntimeLayout, notes: ["指针文件已损坏，已隔离为 data-root.json.corrupt-1"] });
    renderSettings("en-US", "settings-data-locations");

    expect(await screen.findByText("Runtime Mode & Data Root")).toBeInTheDocument();
    expect(screen.getByText("Installed (data belongs to the current user)")).toBeInTheDocument();
    expect(screen.getByText("OS per-user data directory")).toBeInTheDocument();
    expect(screen.getByText(/指针文件已损坏/)).toBeInTheDocument();
    // 无旧位置时不提供回退入口（点了也没有东西可退）
    expect(screen.queryByRole("button", { name: "Back to previous location" })).not.toBeInTheDocument();
  });

  it("asks for a target, shows the plan, and only migrates after confirming", async () => {
    dataLocMocks.SelectDataRootDirectory.mockResolvedValue(testMigrationPlan.target);
    renderSettings("en-US", "settings-data-locations");

    fireEvent.click(await screen.findByRole("button", { name: "Change location..." }));

    const dialog = await screen.findByRole("dialog");
    // 确认框必须把「从哪到哪、复制多少、旧位置留不留、要不要重启」摆出来
    expect(within(dialog).getByText(`From ${testMigrationPlan.source} to ${testMigrationPlan.target}`)).toBeInTheDocument();
    expect(within(dialog).getByText(/5 files to copy/)).toBeInTheDocument();
    expect(within(dialog).getByText(/The old location is kept/)).toBeInTheDocument();
    expect(within(dialog).getByText(/One restart is required/)).toBeInTheDocument();
    expect(dataLocMocks.MigrateDataRoot).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));

    await waitFor(() => expect(dataLocMocks.MigrateDataRoot).toHaveBeenCalledWith(testMigrationPlan.target));
    expect(await screen.findByText("Data location moved. Restart to apply it.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("does nothing when the directory picker is cancelled", async () => {
    dataLocMocks.SelectDataRootDirectory.mockResolvedValue("");
    renderSettings("en-US", "settings-data-locations");

    fireEvent.click(await screen.findByRole("button", { name: "Change location..." }));

    await waitFor(() => expect(dataLocMocks.SelectDataRootDirectory).toHaveBeenCalled());
    expect(dataLocMocks.PlanDataRootMigration).not.toHaveBeenCalled();
    expect(dataLocMocks.MigrateDataRoot).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the plan rejection inline instead of opening a confirm dialog", async () => {
    dataLocMocks.SelectDataRootDirectory.mockResolvedValue("/home/ryen/.local/share");
    dataLocMocks.PlanDataRootMigration.mockResolvedValue({
      ...testMigrationPlan,
      valid: false,
      error: "目标位置在当前数据位置内部，会造成递归嵌套",
    });
    renderSettings("en-US", "settings-data-locations");

    fireEvent.click(await screen.findByRole("button", { name: "Change location..." }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Operation failed: 目标位置在当前数据位置内部，会造成递归嵌套");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(dataLocMocks.MigrateDataRoot).not.toHaveBeenCalled();
  });

  it("surfaces a failed migration without pretending the move succeeded", async () => {
    dataLocMocks.SelectDataRootDirectory.mockResolvedValue(testMigrationPlan.target);
    dataLocMocks.MigrateDataRoot.mockResolvedValue({
      ...testMigrationResult,
      requiresRestart: false,
      restartReason: "",
      error: "目标位置已存在另一份主数据文件",
    });
    renderSettings("en-US", "settings-data-locations");

    fireEvent.click(await screen.findByRole("button", { name: "Change location..." }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("目标位置已存在另一份主数据文件");
    expect(screen.queryByText(testMigrationResult.restartReason)).not.toBeInTheDocument();
  });

  it("rolls back to the previous root with both data file summaries shown", async () => {
    dataLocMocks.CheckDataRootRollback.mockResolvedValue(testRollbackAvailable);
    renderSettings("en-US", "settings-data-locations");

    fireEvent.click(await screen.findByRole("button", { name: "Back to previous location" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Only points the data root back/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Main data file here/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Main data file there/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));

    await waitFor(() => expect(dataLocMocks.RollbackDataRoot).toHaveBeenCalled());
    expect(await screen.findByText(/Restart to apply it|需要重启/)).toBeInTheDocument();
  });

  // ── 轮67 R67-WP3a：左栏要回答「现在在哪一节」 ──

  it("点击 rail 的每个 tab 只渲染对应 section：aria-selected/aria-controls 联动，其它章节不在 DOM", () => {
    renderSettings("en-US");
    const rail = screen.getByRole("tablist", { name: "Settings sections" });
    const tabs = within(rail).getAllByRole("tab");
    const expected = [
      ["General", "settings-general"],
      ["Network", "settings-network"],
      ["Smart Compare", "settings-compare"],
      ["AI settings", "settings-ai"],
      ["Credentials", "settings-credentials"],
      ["Backup", "settings-backup"],
      ["Data Locations", "settings-data-locations"],
      ["MCP server", "settings-diagnostics"],
      ["Developer", "settings-developer"],
    ] as const;
    expect(tabs).toHaveLength(expected.length);
    expected.forEach(([label, id], index) => {
      const tab = tabs[index]!;
      if (index > 0) fireEvent.click(tab);
      expect(tab).toHaveAttribute("role", "tab");
      expect(tab).toHaveAttribute("id", `${id}-tab`);
      expect(tab).toHaveAttribute("aria-selected", "true");
      expect(tab).toHaveAttribute("aria-controls", `${id}-panel`);
      expect(tab).toHaveAttribute("tabindex", "0");
      expect(tab).toHaveClass("settings-rail-item", "active");
      expect(tab).not.toHaveAttribute("aria-current");
      expect(tab).toHaveTextContent(label);
      tabs.forEach((other, otherIndex) => {
        if (otherIndex === index) return;
        expect(other).toHaveAttribute("aria-selected", "false");
        expect(other).toHaveAttribute("tabindex", "-1");
        expect(other).not.toHaveClass("active");
      });
      const panels = Array.from(document.querySelectorAll<HTMLElement>(".settings-panels section[id^='settings-']"));
      expect(panels.map((panel) => panel.id)).toEqual([`${id}-panel`]);
      const panel = panels[0]!;
      expect(panel).toHaveAttribute("role", "tabpanel");
      expect(panel).toHaveAttribute("aria-labelledby", `${id}-title`);
      expect(panel).toHaveAttribute("tabindex", "-1");
      expect(document.getElementById(`${id}-title`)!.tagName).toBe("H4");
      expect(document.getElementById(`${id}-title`)!.textContent?.trim()).not.toBe("");
    });
  });

  it("rail 键盘 ArrowDown/ArrowUp/Home/End 在 tab 间移动焦点并立即激活对应面板，Enter/Space 仍走原生点击", () => {
    renderSettings("en-US");
    const rail = screen.getByRole("tablist", { name: "Settings sections" });
    const tabs = within(rail).getAllByRole("tab");
    expect(tabs).toHaveLength(9);
    const last = tabs.length - 1;

    tabs[0]!.focus();
    expect(tabs[0]).toHaveFocus();
    // preventDefault 生效：方向键不把页面滚走，而是切换 tab
    expect(fireEvent.keyDown(tabs[0]!, { key: "ArrowDown" })).toBe(false);
    expect(tabs[1]).toHaveFocus();
    expect(tabs[1]).toHaveAttribute("aria-selected", "true");
    expect(document.getElementById("settings-network-panel")).toBeTruthy();
    expect(document.getElementById("settings-general-panel")).toBeNull();

    expect(fireEvent.keyDown(tabs[1]!, { key: "ArrowUp" })).toBe(false);
    expect(tabs[0]).toHaveFocus();
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(document.getElementById("settings-general-panel")).toBeTruthy();

    // 首尾回环
    expect(fireEvent.keyDown(tabs[0]!, { key: "ArrowUp" })).toBe(false);
    expect(tabs[last]).toHaveFocus();
    expect(tabs[last]).toHaveAttribute("aria-selected", "true");
    expect(document.getElementById("settings-developer-panel")).toBeTruthy();
    expect(document.getElementById("settings-general-panel")).toBeNull();
    expect(fireEvent.keyDown(tabs[last]!, { key: "ArrowDown" })).toBe(false);
    expect(tabs[0]).toHaveFocus();
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");

    // End / Home 到端点并激活
    expect(fireEvent.keyDown(tabs[0]!, { key: "End" })).toBe(false);
    expect(tabs[last]).toHaveFocus();
    expect(tabs[last]).toHaveAttribute("aria-selected", "true");
    expect(document.getElementById("settings-developer-panel")).toBeTruthy();
    expect(fireEvent.keyDown(tabs[last]!, { key: "Home" })).toBe(false);
    expect(tabs[0]).toHaveFocus();
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(document.getElementById("settings-general-panel")).toBeTruthy();

    // 未处理按键不切换；Enter 激活聚焦 tab（原生 click）
    expect(fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" })).toBe(true);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    tabs[4]!.focus();
    fireEvent.keyDown(tabs[4]!, { key: "Enter" });
    fireEvent.click(tabs[4]!);
    expect(tabs[4]).toHaveAttribute("aria-selected", "true");
    expect(document.getElementById("settings-credentials-panel")).toBeTruthy();
  });

  it("不持久化设置页滚动位置：切走/重挂载回到默认 General 页，滚动容器只承载当前激活面板", () => {
    clearViewState();
    const first = renderSettings("en-US", "settings-data-locations");
    const panels = first.container.querySelector(".settings-panels") as HTMLElement;
    expect(
      Array.from((first.container.querySelector(".settings-panels") as HTMLElement).children).filter((el) => el.tagName === "SECTION")
    ).toHaveLength(1);
    expect(document.getElementById("settings-data-locations-panel")).toBeTruthy();
    panels.scrollTop = 800;
    fireEvent.scroll(panels);
    expect(readViewState("settings.scroll.panels"), "设置页不再用 viewState 记账本").toBeUndefined();

    first.unmount();
    const again = renderSettings("en-US");
    expect(screen.getByRole("tab", { name: "General" })).toHaveAttribute("aria-selected", "true");
    expect(document.getElementById("settings-general-panel")).toBeTruthy();
    expect(document.getElementById("settings-data-locations-panel")).toBeNull();
    expect((again.container.querySelector(".settings-panels") as HTMLElement).scrollTop).toBe(0);
    clearViewState();
  });

  it("每一节面板都是可聚焦 tabpanel、带 tabindex=-1 并通过 aria-labelledby 关联到自己的 H4 标题", () => {
    renderSettings("en-US");
    const rail = screen.getByRole("tablist", { name: "Settings sections" });
    const tabs = within(rail).getAllByRole("tab");
    tabs.forEach((tab) => {
      fireEvent.click(tab);
      const panelId = tab.getAttribute("aria-controls")!;
      const section = document.getElementById(panelId) as HTMLElement;
      expect(section, `${panelId} 不存在`).toBeTruthy();
      expect(section, `${section.id} 不能被设为焦点目标`).toHaveAttribute("tabindex", "-1");
      expect(section).toHaveAttribute("role", "tabpanel");
      const labelId = section.getAttribute("aria-labelledby");
      expect(labelId, `${section.id} 没有标题关联`).toBeTruthy();
      const heading = document.getElementById(labelId as string);
      expect(heading, `${section.id} 指向的 ${labelId} 不存在`).not.toBeNull();
      expect(heading!.tagName).toBe("H4");
      expect(heading!.textContent?.trim()).not.toBe("");
      expect(document.querySelectorAll(".settings-panels section[id^='settings-']")).toHaveLength(1);
    });
  });

  it("degrades without crashing when the runtime layout binding is absent", async () => {
    // 旧 Go 二进制没有新方法：调用同步抛错，界面仍要能列出数据位置
    dataLocMocks.GetRuntimeLayout.mockImplementation(() => {
      throw new Error("GetRuntimeLayout is not a function");
    });
    dataLocMocks.CheckDataRootRollback.mockImplementation(() => {
      throw new Error("CheckDataRootRollback is not a function");
    });
    renderSettings("en-US", "settings-data-locations");

    expect(await screen.findByText("Data root")).toBeInTheDocument();
    expect(screen.queryByText("Runtime Mode & Data Root")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change location..." })).not.toBeInTheDocument();
  });

  // 轮67 R57-WP14：本机版本历史在设置页的落点（体量 + 独立清除入口，R11 不与清理缓存混）

  describe("本机版本历史的体量与清除入口", () => {
    // 这一组要看到「本机版本历史」那条文件位置，所以只在本组里把它打进清单；
    // 公共 fixture 保持 6 条，否则「复制与打开」那几例的索引会被连带推移。
    beforeEach(() => {
      dataLocMocks.GetDataLocations.mockResolvedValue({
        ...testDataLocations,
        entries: [...testDataLocations.entries, testRevisionEntry],
      });
    });

    it("把体量说清楚：记了多少版、几个配置、多大、每键留几版", async () => {
      renderSettings("zh-CN", "settings-developer");

      const row = (await screen.findByRole("button", { name: "清除本机版本历史" })).closest(".settings-setting-row") as HTMLElement;
      expect(row).toHaveTextContent("已记录 12 版");
      expect(row).toHaveTextContent("涉及 3 个配置");
      expect(row).toHaveTextContent("每个配置最多留 50 版");
      // 文件位置那一行也在清单里（用户要能复制路径、在文件管理器里定位它）
      expect(screen.getByText(testRevisionEntry.path)).toBeInTheDocument();
    });

    it("在途的版本追加没落地就不读体量，落地后才把数说出来", async () => {
      // 追加是 fire-and-forget 的：抢先读到的只是中途快照，而这一行只在挂载时读一次，
      // 少的那几条永远不会自己补上——真机 LH-04 就是「桥内 3 版 / 界面 2 版」这样红的。
      let releaseFlush: () => void = () => undefined;
      revisionOutletMocks.flushPendingRevisionAppends.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseFlush = resolve;
          })
      );
      renderSettings("zh-CN", "settings-developer");

      // 其它数据面照常先出来，只有体量在等这道闸
      expect(await screen.findByText(testRevisionEntry.path)).toBeInTheDocument();
      expect(dataLocMocks.GetConfigRevisionFacts).not.toHaveBeenCalled();

      releaseFlush();
      expect(await screen.findByText("已记录 12 版")).toBeInTheDocument();
      expect(revisionOutletMocks.flushPendingRevisionAppends).toHaveBeenCalledTimes(1);
    });

    it("在途追加等不动也要把体量读出来：整块缺席比可能偏小的数更糟", async () => {
      revisionOutletMocks.flushPendingRevisionAppends.mockImplementationOnce(() => Promise.reject(new Error("binding gone")));
      renderSettings("zh-CN", "settings-developer");

      expect(await screen.findByText("已记录 12 版")).toBeInTheDocument();
    });

    it("清除前先在应用内确认，取消就一个字节都不动", async () => {
      renderSettings("zh-CN", "settings-developer");

      fireEvent.click(await screen.findByRole("button", { name: "清除本机版本历史" }));
      expect(await screen.findByText(/确定清除本机版本历史吗/)).toBeInTheDocument();
      expect(dataLocMocks.ClearConfigRevisions).not.toHaveBeenCalled();

      fireEvent.click(within(confirmModal()).getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByText(/确定清除本机版本历史吗/)).not.toBeInTheDocument());
      expect(dataLocMocks.ClearConfigRevisions).not.toHaveBeenCalled();
      expect(revisionOutletMocks.resetConfigRevisionAccelerator).not.toHaveBeenCalled();
    });

    it("确认后清文件、清前端 md5 记忆，并刷新清单", async () => {
      renderSettings("zh-CN", "settings-developer");

      const before = dataLocMocks.GetDataLocations.mock.calls.length;
      fireEvent.click(await screen.findByRole("button", { name: "清除本机版本历史" }));
      fireEvent.click(within(confirmModal()).getByRole("button", { name: "确定" }));

      await waitFor(() => expect(dataLocMocks.ClearConfigRevisions).toHaveBeenCalledTimes(1));
      // md5 记忆不清掉，同样的正文再读到会被跳过，本机历史从此攒不起来
      expect(revisionOutletMocks.resetConfigRevisionAccelerator).toHaveBeenCalledTimes(1);
      expect(await screen.findByText("本机版本历史已清除")).toBeInTheDocument();
      expect(dataLocMocks.GetDataLocations.mock.calls.length).toBeGreaterThan(before);
    });

    it("忙态是完整文案，失败把原因摊开还能抄走", async () => {
      renderSettings("zh-CN", "settings-developer");
      let release!: (error: unknown) => void;
      dataLocMocks.ClearConfigRevisions.mockReturnValue(
        new Promise<void>((_resolve, reject) => {
          release = reject;
        })
      );

      fireEvent.click(await screen.findByRole("button", { name: "清除本机版本历史" }));
      fireEvent.click(within(confirmModal()).getByRole("button", { name: "确定" }));

      const busy = await screen.findByRole("button", { name: "清除中..." });
      expect(busy).toBeDisabled();

      release(new Error("attempted to write a read-only file"));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("清除本机版本历史失败");
      expect(alert).toHaveTextContent("attempted to write a read-only file");
      expect(within(alert).getByRole("button", { name: /复制/ })).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole("button", { name: "清除本机版本历史" })).not.toBeDisabled());
    });

    it("旧 Go 二进制没有这颗绑定时不摆死按钮，只说一句不支持", async () => {
      dataLocMocks.GetConfigRevisionFacts.mockImplementation(() => {
        throw new Error("GetConfigRevisionFacts is not a function");
      });
      renderSettings("zh-CN", "settings-developer");

      expect(await screen.findByText("当前版本还不支持查看或清除本机版本历史。")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "清除本机版本历史" })).not.toBeInTheDocument();
      // 清单里那条文件位置照旧列出：路径仍是事实
      expect(screen.getByText(testRevisionEntry.path)).toBeInTheDocument();
    });
  });

  // ── 轮99：本机版本历史的保留配额可在设置页调整 ────────────────────────────────

  /** 一份典型的策略视图：区间、默认值与来源档都由 Go 回，测试里改这些数字就是在改磁盘事实。 */
  function policyView(patch: Partial<ConfigRevisionPolicyView> = {}): ConfigRevisionPolicyView {
    return {
      path: "/tmp/confscope-retest/data/app-data/config-revisions-policy.json",
      keepPerKey: 50,
      keepSource: "policy",
      minKeepPerKey: 10,
      maxKeepPerKey: 1000,
      defaultKeepPerKey: 50,
      pinned: [],
      pinnedCount: 0,
      unpinnedOverQuota: 0,
      ...patch,
    };
  }

  describe("本机版本历史的保留配额", () => {
    /*
     * 假磁盘一份：保存写进去的与策略读出来的必须是同一份事实。
     * 两份各说各话会让「保存成功后重拉策略」这条路在测试里被走成回滚，
     * 而那恰恰是界面上最难查的一类跳变（保存完数字自己弹回旧值）。
     */
    let diskKeep = 50;
    let diskSource = "policy";

    beforeEach(() => {
      diskKeep = 50;
      diskSource = "policy";
      // 配额行要看得见，得先满足「绑定存在」这个前提
      revisionOutletMocks.revisionPolicyStoreAvailable.mockReturnValue(true);
      revisionOutletMocks.getConfigRevisionPolicy.mockImplementation(async () =>
        policyView({ keepPerKey: diskKeep, keepSource: diskSource })
      );
      revisionOutletMocks.saveRevisionKeepPerKey.mockImplementation(async (raw: number) => {
        diskKeep = raw;
        diskSource = "policy";
        return policyView({ keepPerKey: diskKeep, keepSource: diskSource });
      });
      revisionOutletMocks.pruneConfigRevisionsByPolicy.mockReset();
    });

    it("绑定拿不到时整块不出现：绝不在读不到策略的事实上摆「保存」键", async () => {
      revisionOutletMocks.revisionPolicyStoreAvailable.mockReturnValue(false);
      renderSettings("zh-CN", "settings-developer");

      await screen.findByRole("button", { name: "清除本机版本历史" });
      expect(screen.queryByText("每配置保留版数")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "按新上限清理" })).not.toBeInTheDocument();
      expect(revisionOutletMocks.getConfigRevisionPolicy).not.toHaveBeenCalled();
    });

    it("还没设置过时念「用默认值」，不许念成「你保存的值生效了」", async () => {
      revisionOutletMocks.getConfigRevisionPolicy.mockResolvedValue(policyView({ keepSource: "default-missing" }));
      renderSettings("zh-CN", "settings-developer");

      const row = (await screen.findByText("每配置保留版数")).closest(".settings-setting-row") as HTMLElement;
      expect(row).toHaveTextContent("还没设置过，当前用默认值 50 版");
      expect(row).not.toHaveTextContent("已按你保存的策略生效");
      // 输入框回显生效配额，不是把默认值悄悄写回磁盘
      expect(within(row).getByRole("spinbutton", { name: "每配置保留版数" })).toHaveValue(50);
    });

    it("合法区间跟着策略视图走：改 Go 回的 min/max，界面立刻按新区间说话并挡下保存", async () => {
      revisionOutletMocks.getConfigRevisionPolicy.mockResolvedValue(policyView({ minKeepPerKey: 20, maxKeepPerKey: 80 }));
      renderSettings("zh-CN", "settings-developer");

      const row = (await screen.findByText("每配置保留版数")).closest(".settings-setting-row") as HTMLElement;
      expect(row).toHaveTextContent("合法区间 20–80");
      const input = within(row).getByRole("spinbutton", { name: "每配置保留版数" });
      const save = within(row).getByRole("button", { name: "保存" });

      fireEvent.change(input, { target: { value: "9" } });
      expect(await within(row).findByText("只能填 20–80 之间的整数")).toBeInTheDocument();
      expect(save).toBeDisabled();
      expect(revisionOutletMocks.saveRevisionKeepPerKey).not.toHaveBeenCalled();
    });

    it("保存成功回的是磁盘事实：成功文案与输入框都跟着它，不跟着刚才敲的那串", async () => {
      renderSettings("zh-CN", "settings-developer");
      const before = dataLocMocks.GetConfigRevisionFacts.mock.calls.length;

      const row = (await screen.findByText("每配置保留版数")).closest(".settings-setting-row") as HTMLElement;
      fireEvent.change(within(row).getByRole("spinbutton", { name: "每配置保留版数" }), { target: { value: "30" } });
      fireEvent.click(within(row).getByRole("button", { name: "保存" }));

      expect(await screen.findByText("保留数已保存，现在每个配置最多留 30 版")).toBeInTheDocument();
      expect(revisionOutletMocks.saveRevisionKeepPerKey).toHaveBeenCalledWith(30);
      expect(within(row).getByRole("spinbutton", { name: "每配置保留版数" })).toHaveValue(30);
      // 「每个配置最多留 N 版」那条事实来自另一颗绑定，保存完必须重拉一次
      await waitFor(() => expect(dataLocMocks.GetConfigRevisionFacts.mock.calls.length).toBeGreaterThan(before));
    });

    it("Go 回钳制档时只能说「已回落默认值」，不许报喜成保存成功", async () => {
      renderSettings("zh-CN", "settings-developer");
      // 只替这一把的保存出口：重拉回来的仍是「策略生效 + 磁盘那份」，屏幕上一句「已回落默认值」
      // 只可能来自保存的结果行，而不是同时出现在两处让人分不清是谁在说话。
      revisionOutletMocks.saveRevisionKeepPerKey.mockResolvedValue(policyView({ keepPerKey: 50, keepSource: "default-out-of-range" }));

      const row = (await screen.findByText("每配置保留版数")).closest(".settings-setting-row") as HTMLElement;
      fireEvent.click(within(row).getByRole("button", { name: "保存" }));

      const warn = await screen.findByText("刚才填的值超出区间，已回落默认值");
      expect(warn).toHaveClass("warn");
      expect(screen.queryByText(/保留数已保存/)).not.toBeInTheDocument();
    });

    it("保存失败把原因摊开，忙态解除后还能重填", async () => {
      renderSettings("zh-CN", "settings-developer");
      revisionOutletMocks.saveRevisionKeepPerKey.mockRejectedValue(new Error("attempted to write a read-only file"));

      const row = (await screen.findByText("每配置保留版数")).closest(".settings-setting-row") as HTMLElement;
      fireEvent.click(within(row).getByRole("button", { name: "保存" }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("保留数保存失败");
      expect(alert).toHaveTextContent("attempted to write a read-only file");
      await waitFor(() => expect(within(row).getByRole("button", { name: "保存" })).not.toBeDisabled());
      expect(screen.queryByText(/保留数已保存/)).not.toBeInTheDocument();
    });

    it("「按新上限清理」先在应用内确认，取消就一条历史都不动", async () => {
      revisionOutletMocks.getConfigRevisionPolicy.mockResolvedValue(policyView({ unpinnedOverQuota: 12 }));
      renderSettings("zh-CN", "settings-developer");

      const row = (await screen.findByText("每配置保留版数")).closest(".settings-setting-row") as HTMLElement;
      expect(row).toHaveTextContent("超出当前上限、待清理的未钉住版本：12 版");
      fireEvent.click(within(row).getByRole("button", { name: "按新上限清理" }));

      expect(await screen.findByText(/立即删除超出当前上限的未钉住版本/)).toBeInTheDocument();
      expect(revisionOutletMocks.pruneConfigRevisionsByPolicy).not.toHaveBeenCalled();
      fireEvent.click(within(confirmModal()).getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByText(/立即删除超出当前上限的未钉住版本/)).not.toBeInTheDocument());
      expect(revisionOutletMocks.pruneConfigRevisionsByPolicy).not.toHaveBeenCalled();
    });

    it("清理删了几版就说几版；一条都不超额时如实说无需清理", async () => {
      renderSettings("zh-CN", "settings-developer");
      revisionOutletMocks.pruneConfigRevisionsByPolicy.mockResolvedValue(4);

      const row = (await screen.findByText("每配置保留版数")).closest(".settings-setting-row") as HTMLElement;
      fireEvent.click(within(row).getByRole("button", { name: "按新上限清理" }));
      fireEvent.click(within(confirmModal()).getByRole("button", { name: "确定" }));
      expect(await screen.findByText("已清理 4 版超额历史")).toBeInTheDocument();

      revisionOutletMocks.pruneConfigRevisionsByPolicy.mockResolvedValue(0);
      fireEvent.click(within(row).getByRole("button", { name: "按新上限清理" }));
      fireEvent.click(within(confirmModal()).getByRole("button", { name: "确定" }));
      expect(await screen.findByText("没有超出上限的版本，无需清理")).toBeInTheDocument();
    });

    it("清理失败摊开原因，不拿「无需清理」冒充没事", async () => {
      renderSettings("zh-CN", "settings-developer");
      revisionOutletMocks.pruneConfigRevisionsByPolicy.mockRejectedValue(new Error("read boom"));

      const row = (await screen.findByText("每配置保留版数")).closest(".settings-setting-row") as HTMLElement;
      fireEvent.click(within(row).getByRole("button", { name: "按新上限清理" }));
      fireEvent.click(within(confirmModal()).getByRole("button", { name: "确定" }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("按新上限清理失败");
      expect(alert).toHaveTextContent("read boom");
      expect(screen.queryByText(/无需清理/)).not.toBeInTheDocument();
    });

    it("钉住数在配额行与清除行都说出来，一条没钉时不摆「已钉住 0 版」", async () => {
      const pinnedRef = { connectionId: "a", namespace: "public", group: "G", dataId: "d", hash: "h" };
      revisionOutletMocks.getConfigRevisionPolicy.mockResolvedValue(policyView({ pinned: [pinnedRef], pinnedCount: 3 }));
      dataLocMocks.GetConfigRevisionFacts.mockResolvedValue({ ...testRevisionFacts, pinnedCount: 3 });
      renderSettings("zh-CN", "settings-developer");

      const row = (await screen.findByText("每配置保留版数")).closest(".settings-setting-row") as HTMLElement;
      expect(row).toHaveTextContent("已钉住 3 版");
      const clearRow = (await screen.findByRole("button", { name: "清除本机版本历史" })).closest(".settings-setting-row") as HTMLElement;
      expect(clearRow).toHaveTextContent("已钉住 3 版");
    });

    it("策略读不出来时同样不摆编辑器：降级只体现在少了一块，不出空壳", async () => {
      revisionOutletMocks.getConfigRevisionPolicy.mockRejectedValue(new Error("保留策略读不出来：绑定回了空"));
      renderSettings("zh-CN", "settings-developer");

      await screen.findByRole("button", { name: "清除本机版本历史" });
      expect(screen.queryByText("每配置保留版数")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "按新上限清理" })).not.toBeInTheDocument();
    });
  });
});
