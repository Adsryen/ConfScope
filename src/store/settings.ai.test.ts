/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  deleteAIProvider,
  deleteConnectionVariableMeta,
  loadSettings,
  setActiveAIProvider,
  updateAISettings,
  upsertAIProvider,
  upsertConnectionVariableMeta,
  createAIModelConfig,
  setAIProviderReasoningLevel,
  resolveAIModelReasoning,
} from "./settings";

describe("AI 与连接全局变量设置", () => {
  beforeEach(() => localStorage.clear());

  it("AI 服务提供方可增改删、设为当前，参数被钳制到合法区间", () => {
    const defaults = loadSettings();
    expect(defaults.ai.providers).toEqual([]);
    expect(defaults.ai.activeProviderId).toBe("");
    expect(defaults.ai.permissionMode).toBe("readonly");
    expect(defaults.connectionVariables).toEqual([]);
    const first = upsertAIProvider({ name: "官方", baseUrl: "https://api.example.com/v1", model: "gpt-x" });
    expect(loadSettings().ai.activeProviderId).toBe(first.id);
    const second = upsertAIProvider({ name: "中转站", baseUrl: "https://relay.example.com/v1", model: "deepseek-chat", description: "公司中转" });
    expect(loadSettings().ai.providers).toHaveLength(2);
    setActiveAIProvider(second.id);
    expect(loadSettings().ai.activeProviderId).toBe(second.id);
    const renamed = upsertAIProvider({ ...second, name: "中转 A", apiKeyRef: { namespace: "ai-provider", ownerId: second.id, field: "apiKey", ref: `ai-provider.${second.id}.apiKey`, migratedAt: "2026-12-25T00:00:00Z", status: "stored" } });
    expect(renamed.name).toBe("中转 A");
    expect(loadSettings().ai.providers.find((item) => item.id === second.id)?.apiKeyRef?.status).toBe("stored");
    updateAISettings({ systemPrompt: "简短回答", temperature: 3, maxTokens: 99999 });
    expect(loadSettings().ai).toMatchObject({ systemPrompt: "简短回答", temperature: 2, maxTokens: 8192 });
    updateAISettings({ temperature: -1, maxTokens: 0 });
    expect(loadSettings().ai).toMatchObject({ temperature: 0, maxTokens: 1, permissionMode: "readonly" });
    updateAISettings({ permissionMode: "full" });
    expect(loadSettings().ai.permissionMode).toBe("full");
    updateAISettings({ permissionMode: "readonly" });
    expect(loadSettings().ai.permissionMode).toBe("readonly");
    deleteAIProvider(second.id);
    expect(loadSettings().ai.providers.map((item) => item.id)).toEqual([first.id]);
    expect(loadSettings().ai.activeProviderId).toBe(first.id);
  });

  it("连接全局变量元数据增改删并支持普通与凭据引用两种形态", () => {
    upsertConnectionVariableMeta({ id: "v1", key: "NACOS_USER", value: "admin", secret: false, description: "共享账号" });
    upsertConnectionVariableMeta({ id: "v2", key: "NACOS_PASSWORD", value: "", secret: true, secretRef: { namespace: "connection-variable", ownerId: "v2", field: "value", ref: "connection-variable.v2.value", migratedAt: "2026-12-25T00:00:00Z", status: "stored" } });
    upsertConnectionVariableMeta({ id: "v1", key: "NACOS_USER", value: "changed", secret: false });
    expect(loadSettings().connectionVariables).toHaveLength(2);
    expect(loadSettings().connectionVariables[0]).toMatchObject({ id: "v1", key: "NACOS_USER", value: "changed", secret: false });
    expect(loadSettings().connectionVariables[1]).toMatchObject({ id: "v2", key: "NACOS_PASSWORD", secret: true, value: "" });
    deleteConnectionVariableMeta("v1");
    expect(loadSettings().connectionVariables.map((item) => item.key)).toEqual(["NACOS_PASSWORD"]);
  });

  it("旧 AI 配置默认按 OpenAI Chat 协议读取；导入协议的来源与模型在编辑后保留", () => {
    localStorage.setItem("cs.settings", JSON.stringify({ ai: { providers: [{ id: "legacy", name: "旧服务", baseUrl: "https://api.example.com/v1", model: "old-model" }] } }));
    const legacy = loadSettings().ai.providers[0];
    expect(legacy.protocol).toBe("openai-chat");
    const imported = upsertAIProvider({
      name: "Codex 中转",
      baseUrl: "https://relay.example.com/v1",
      model: "gpt-5",
      protocol: "openai-responses",
      models: ["gpt-5", "gpt-5-mini", "gpt-5"],
      description: "CC Switch · Codex",
      source: "cc-switch",
      sourceKey: "codex:relay-1",
      sourceAppType: "codex",
    });
    expect(imported).toMatchObject({ protocol: "openai-responses", source: "cc-switch", sourceKey: "codex:relay-1", sourceAppType: "codex" });
    expect(imported.modelConfigs.map((c) => c.name)).toEqual(["gpt-5", "gpt-5-mini"]);
    const edited = upsertAIProvider({ ...imported, name: "Codex 中转（已编辑）", protocol: "anthropic" });
    expect(edited).toMatchObject({ protocol: "anthropic", source: "cc-switch", sourceKey: "codex:relay-1", sourceAppType: "codex" });
    expect(edited.modelConfigs.map((c) => c.name)).toEqual(["gpt-5", "gpt-5-mini"]);
    expect(loadSettings().ai.providers.find((item) => item.id === imported.id)).toMatchObject({ name: "Codex 中转（已编辑）", protocol: "anthropic", sourceKey: "codex:relay-1" });
  });

  it("AI 权限默认只读，旧配置或非法持久化值都回落只读", () => {
    expect(loadSettings().ai.permissionMode).toBe("readonly");
    localStorage.setItem("cs.settings", JSON.stringify({ ai: { permissionMode: "admin", providers: [], temperature: 0.2, maxTokens: 2048 } }));
    expect(loadSettings().ai.permissionMode).toBe("readonly");
    localStorage.setItem("cs.settings", JSON.stringify({ ai: { permissionMode: "full", providers: [], temperature: 0.2, maxTokens: 2048 } }));
    expect(loadSettings().ai.permissionMode).toBe("full");
  });

  it("旧模型列表迁移为每个模型独立配置；推理档位与输入类型按模型保存", () => {
    localStorage.setItem(
      "cs.settings",
      JSON.stringify({ ai: { providers: [{ id: "legacy-ai", name: "旧服务", baseUrl: "https://api.example.com/v1", model: "model-b", models: ["model-a", "model-b"], protocol: "openai-chat" }] } })
    );
    const legacy = loadSettings().ai.providers[0];
    expect(legacy.modelConfigs.map((c) => c.name)).toEqual(["model-b", "model-a"]);
    expect(legacy.modelConfigs[0]).toMatchObject({ inputTypes: ["text"], reasoningEnabled: true });
    expect(legacy.modelConfigs[0].reasoningLevels.map((l) => l.label)).toEqual(["off", "low", "medium", "high"]);
    const base = createAIModelConfig("model-a");
    base.contextWindow = "272K";
    base.maxOutputTokens = "128K";
    base.inputTypes = ["text", "image"];
    base.reasoningLevels = [...base.reasoningLevels, { id: "xhigh", label: "xhigh", apiValue: "xhigh" }];
    const second = createAIModelConfig("model-c");
    second.inputTypes = ["image"];
    second.reasoningEnabled = false;
    const saved = upsertAIProvider({ ...legacy, model: "model-a", modelConfigs: [base, second] });
    expect(saved.model).toBe("model-a");
    expect(saved.modelConfigs.find((c) => c.name === "model-a")).toMatchObject({ contextWindow: "272K", maxOutputTokens: "128K", inputTypes: ["text", "image"] });
    expect(saved.modelConfigs.find((c) => c.name === "model-c")).toMatchObject({ inputTypes: ["image"], reasoningEnabled: false });
    setAIProviderReasoningLevel(saved.id, "model-a", "xhigh");
    const resolved = resolveAIModelReasoning(loadSettings().ai.providers.find((p) => p.id === saved.id), "model-a");
    expect(resolved.level?.label).toBe("xhigh");
    expect(resolved.apiValue).toBe("xhigh");
    const disabled = resolveAIModelReasoning(loadSettings().ai.providers.find((p) => p.id === saved.id), "model-c");
    expect(disabled.apiValue).toBe("");
    // 重载后逐模型配置与选中档位仍在
    const reloaded = loadSettings().ai.providers.find((p) => p.id === saved.id)!;
    expect(reloaded.reasoningSelections?.["model-a"]).toBe("xhigh");
    expect(reloaded.modelConfigs.find((c) => c.name === "model-a")?.reasoningLevels.some((l) => l.apiValue === "xhigh")).toBe(true);
  });
});
