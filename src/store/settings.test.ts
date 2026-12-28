import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadSettings,
  saveSettings,
  subscribeSettings,
  updateCompareSettings,
  updateDuplicateCheckSettings,
  updateProxySettings,
  updateStartupSettings,
  updateMcpDiagnosticsSettings,
  updateUpdateSettings,
} from "./settings";

class MemoryStorage {
  private values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    this.values.set(key, value);
  }

  removeItem(key: string) {
    this.values.delete(key);
  }

  clear() {
    this.values.clear();
  }
}

describe("settings store", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", new MemoryStorage());
  });

  it("returns defaults when storage is empty or malformed", () => {
    expect(loadSettings()).toEqual({
      proxy: { httpProxy: "", httpsProxy: "", noProxy: "" },
      update: { skipVersion: "", lastCheckAt: "", lastSeenVersion: "", includePrerelease: false },
    mcpDiagnostics: { enabled: false, bind: "127.0.0.1", port: 17890, permission: "readonly", token: "", allowedConnectionIds: [], restrictConnections: false },
      compare: { sortConnections: true, sortNamespaces: true },
      startup: { lastOpenedVersion: "", lastShownWelcomeVersion: "", lastShownChangelogVersion: "" },
      duplicateCheck: { keyDupEnabled: true, exactBodyEnabled: true, ignoredKeyPatterns: [] },
      ignoreKeyRules: {
        presets: [{ id: "preset-default", name: "默认方案", rules: [], builtIn: true }],
        defaultPresetId: "preset-default",
        activePresetId: "",
        showIgnored: true,
      },
      ai: { providers: [], activeProviderId: "", systemPrompt: "你是 ConfScope 的配置管理助手。回答简洁、准确，优先给出可执行步骤；不要编造未提供的配置内容。", temperature: 0.2, maxTokens: 2048, permissionMode: "readonly" },
      connectionVariables: [],
    });

    localStorage.setItem("cs.settings", "{bad json");

    expect(loadSettings()).toEqual({
      proxy: { httpProxy: "", httpsProxy: "", noProxy: "" },
      update: { skipVersion: "", lastCheckAt: "", lastSeenVersion: "", includePrerelease: false },
    mcpDiagnostics: { enabled: false, bind: "127.0.0.1", port: 17890, permission: "readonly", token: "", allowedConnectionIds: [], restrictConnections: false },
      compare: { sortConnections: true, sortNamespaces: true },
      startup: { lastOpenedVersion: "", lastShownWelcomeVersion: "", lastShownChangelogVersion: "" },
      duplicateCheck: { keyDupEnabled: true, exactBodyEnabled: true, ignoredKeyPatterns: [] },
      ignoreKeyRules: {
        presets: [{ id: "preset-default", name: "默认方案", rules: [], builtIn: true }],
        defaultPresetId: "preset-default",
        activePresetId: "",
        showIgnored: true,
      },
      ai: { providers: [], activeProviderId: "", systemPrompt: "你是 ConfScope 的配置管理助手。回答简洁、准确，优先给出可执行步骤；不要编造未提供的配置内容。", temperature: 0.2, maxTokens: 2048, permissionMode: "readonly" },
      connectionVariables: [],
    });
  });

  it("persists global proxy settings", () => {
    updateProxySettings({
      httpProxy: "http://127.0.0.1:7890",
      httpsProxy: "http://127.0.0.1:7890",
      noProxy: "localhost,127.0.0.1",
    });

    expect(loadSettings().proxy).toEqual({
      httpProxy: "http://127.0.0.1:7890",
      httpsProxy: "http://127.0.0.1:7890",
      noProxy: "localhost,127.0.0.1",
    });
  });

  it("preserves unrelated settings when saving", () => {
    saveSettings({
      proxy: { httpProxy: "", httpsProxy: "", noProxy: "" },
      update: { skipVersion: "1.2.0", lastCheckAt: "2026-06-28T00:00:00Z", lastSeenVersion: "", includePrerelease: false },
    mcpDiagnostics: { enabled: false, bind: "127.0.0.1", port: 17890, permission: "readonly", token: "", allowedConnectionIds: [], restrictConnections: false },
      compare: { sortConnections: false, sortNamespaces: true },
      startup: { lastOpenedVersion: "1.2.0", lastShownWelcomeVersion: "", lastShownChangelogVersion: "1.2.0" },
      duplicateCheck: { keyDupEnabled: true, exactBodyEnabled: true, ignoredKeyPatterns: ["*.tmp"] },
      ignoreKeyRules: {
        presets: [{ id: "preset-default", name: "默认方案", rules: [], builtIn: true }],
        defaultPresetId: "preset-default",
        activePresetId: "",
        showIgnored: true,
      },
      ai: { providers: [], activeProviderId: "", systemPrompt: "", temperature: 0.2, maxTokens: 2048, permissionMode: "readonly" },
      connectionVariables: [],
    });

    updateProxySettings({ httpProxy: "http://proxy.local:8080" });

    expect(loadSettings()).toEqual({
      proxy: { httpProxy: "http://proxy.local:8080", httpsProxy: "", noProxy: "" },
      update: { skipVersion: "1.2.0", lastCheckAt: "2026-06-28T00:00:00Z", lastSeenVersion: "", includePrerelease: false },
    mcpDiagnostics: { enabled: false, bind: "127.0.0.1", port: 17890, permission: "readonly", token: "", allowedConnectionIds: [], restrictConnections: false },
      compare: { sortConnections: false, sortNamespaces: true },
      startup: { lastOpenedVersion: "1.2.0", lastShownWelcomeVersion: "", lastShownChangelogVersion: "1.2.0" },
      duplicateCheck: { keyDupEnabled: true, exactBodyEnabled: true, ignoredKeyPatterns: ["*.tmp"] },
      ignoreKeyRules: {
        presets: [{ id: "preset-default", name: "默认方案", rules: [], builtIn: true }],
        defaultPresetId: "preset-default",
        activePresetId: "",
        showIgnored: true,
      },
      ai: { providers: [], activeProviderId: "", systemPrompt: "你是 ConfScope 的配置管理助手。回答简洁、准确，优先给出可执行步骤；不要编造未提供的配置内容。", temperature: 0.2, maxTokens: 2048, permissionMode: "readonly" },
      connectionVariables: [],
    });
  });

  it("persists compare sorting preferences", () => {
    updateCompareSettings({ sortConnections: false, sortNamespaces: false });

    expect(loadSettings().compare).toEqual({
      sortConnections: false,
      sortNamespaces: false,
    });
  });

  it("persists startup dialog state", () => {
    updateStartupSettings({
      lastOpenedVersion: "1.3.0",
      lastShownWelcomeVersion: "1.3.0",
    });

    expect(loadSettings().startup).toEqual({
      lastOpenedVersion: "1.3.0",
      lastShownWelcomeVersion: "1.3.0",
      lastShownChangelogVersion: "",
    });
  });
});

describe("duplicateCheck settings (r110)", () => {
  it("falls back to defaults when an old document lacks the section", () => {
    localStorage.setItem(
      "cs.settings",
      JSON.stringify({
        proxy: { httpProxy: "", httpsProxy: "", noProxy: "" },
        update: { skipVersion: "", lastCheckAt: "", lastSeenVersion: "", includePrerelease: false },
    mcpDiagnostics: { enabled: false, bind: "127.0.0.1", port: 17890, permission: "readonly", token: "", allowedConnectionIds: [], restrictConnections: false },
        compare: { sortConnections: true, sortNamespaces: true },
        startup: { lastOpenedVersion: "", lastShownWelcomeVersion: "", lastShownChangelogVersion: "" },
      })
    );

    expect(loadSettings().duplicateCheck).toEqual({
      keyDupEnabled: true,
      exactBodyEnabled: true,
      ignoredKeyPatterns: [],
    });
  });

  it("filters non-string patterns and keeps booleans from a malformed section", () => {
    localStorage.setItem(
      "cs.settings",
      JSON.stringify({
        duplicateCheck: {
          keyDupEnabled: false,
          ignoredKeyPatterns: ["db.*", 42, null, { pattern: "x" }],
        },
      })
    );

    expect(loadSettings().duplicateCheck).toEqual({
      keyDupEnabled: false,
      exactBodyEnabled: true,
      ignoredKeyPatterns: ["db.*"],
    });
  });

  it("persists a whole ignore-list patch and notifies subscribers once", () => {
    let notified = 0;
    const unsubscribe = subscribeSettings(() => {
      notified += 1;
    });

    updateDuplicateCheckSettings({ ignoredKeyPatterns: ["db.*", "redis.*"] });
    unsubscribe();

    expect(loadSettings().duplicateCheck.ignoredKeyPatterns).toEqual(["db.*", "redis.*"]);
    expect(notified).toBe(1);
  });

  it("keeps the other criteria when patching the ignore list", () => {
    updateDuplicateCheckSettings({ keyDupEnabled: false });
    updateDuplicateCheckSettings({ ignoredKeyPatterns: ["tmp.*"] });

    expect(loadSettings().duplicateCheck).toEqual({
      keyDupEnabled: false,
      exactBodyEnabled: true,
      ignoredKeyPatterns: ["tmp.*"],
    });
  });
});

describe("包含预览版开关", () => {
  it("默认关；写进去能读回来", () => {
    localStorage.clear();
    expect(loadSettings().update.includePrerelease).toBe(false);
    updateUpdateSettings({ includePrerelease: true });
    expect(loadSettings().update.includePrerelease).toBe(true);
  });

  it("老数据没有这个字段时按关处理", () => {
    localStorage.clear();
    localStorage.setItem("cs.settings", JSON.stringify({ update: { skipVersion: "1.2.0" } }));
    expect(loadSettings().update.includePrerelease).toBe(false);
  });
});

describe("本机诊断通道设置", () => {
  it("默认关、只听回环、只读；写进去能读回来", () => {
    localStorage.clear();
    const initial = loadSettings().mcpDiagnostics;
    expect(initial.enabled).toBe(false);
    expect(initial.bind).toBe("127.0.0.1");
    expect(initial.permission).toBe("readonly");

    updateMcpDiagnosticsSettings({ enabled: true, bind: "0.0.0.0", permission: "full", token: "A".repeat(64) });
    const saved = loadSettings().mcpDiagnostics;
    expect(saved.enabled).toBe(true);
    expect(saved.bind).toBe("0.0.0.0");
    expect(saved.permission).toBe("full");
    expect(saved.token).toHaveLength(64);
  });

  it("老数据缺这一段时按默认值补齐，不炸", () => {
    localStorage.clear();
    localStorage.setItem("cs.settings", JSON.stringify({ proxy: { httpProxy: "" } }));
    expect(loadSettings().mcpDiagnostics.bind).toBe("127.0.0.1");
  });
});
