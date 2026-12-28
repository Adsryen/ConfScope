import { beforeEach, describe, expect, it, vi } from "vitest";

const goApp = vi.hoisted(() => ({
  AIChat: vi.fn(),
  AIGetBuiltinCatalog: vi.fn(),
  AIListModels: vi.fn(),
  AITestConnection: vi.fn(),
  CCSwitchScanProviders: vi.fn(),
  CCSwitchImportProviders: vi.fn(),
}));

vi.mock("../../wailsjs/go/app/App", () => goApp);

import {
  chatWithAI,
  getAIBuiltinCatalog,
  importCCSwitchProviders,
  listAIModels,
  scanCCSwitchProviders,
  testAIConnection,
  type AIChatRequest,
  type AIChatResult,
  type AIChatTool,
  type AIListModelsRequest,
  type AIListModelsResult,
  type AIToolCall,
  type CCSwitchProvider,
  type CCSwitchScanResult,
} from "./ai";

function sampleRequest(): AIChatRequest {
  return {
    baseUrl: "https://relay.example.com/v1",
    apiKey: "sk-test-key",
    model: "gpt-4o-mini",
    systemPrompt: "你是 ConfScope 的配置管理助手。",
    temperature: 0.2,
    maxTokens: 2048,
    messages: [
      { role: "user", content: "解释一下这个报错" },
      { role: "assistant", content: "请把完整报错贴出来。" },
      { role: "user", content: "timeout after 3000ms" },
    ],
  };
}

beforeEach(() => {
  goApp.AIChat.mockReset();
  goApp.AIGetBuiltinCatalog.mockReset();
  goApp.AIListModels.mockReset();
  goApp.AITestConnection.mockReset();
  goApp.CCSwitchScanProviders.mockReset();
  goApp.CCSwitchImportProviders.mockReset();
});

describe("AI Wails 绑定包装", () => {
  it("getAIBuiltinCatalog 按权限读取内置提示词/Skill/工具清单", async () => {
    const catalog = { permission: "readonly", systemPrompt: "prompt", prompts: [], skills: [], tools: [] };
    goApp.AIGetBuiltinCatalog.mockResolvedValue(catalog);
    await expect(getAIBuiltinCatalog("readonly")).resolves.toEqual(catalog);
    expect(goApp.AIGetBuiltinCatalog).toHaveBeenCalledWith("readonly");
  });

  it("chatWithAI 把请求原样交给 AIChat 并返回其结果", async () => {
    const req = sampleRequest();
    const result: AIChatResult = {
      content: "这是超时错误，建议先检查目标地址是否可达。",
      model: "gpt-4o-mini",
      durationMs: 812,
      promptTokens: 42,
      completionTokens: 18,
      totalTokens: 60,
    };
    goApp.AIChat.mockResolvedValue(result);

    await expect(chatWithAI(req)).resolves.toEqual(result);
    expect(goApp.AIChat).toHaveBeenCalledTimes(1);
    expect(goApp.AIChat).toHaveBeenCalledWith(req);
    // 包装层不得改写请求：引用同一对象，字段一个不少。
    expect(goApp.AIChat.mock.calls[0]![0]).toBe(req);
    expect(goApp.AITestConnection).not.toHaveBeenCalled();
  });

  it("testAIConnection 走 AITestConnection，不触发真实对话", async () => {
    const req = { ...sampleRequest(), messages: [{ role: "user" as const, content: "ping" }] };
    const result: AIChatResult = { content: "pong", model: "gpt-4o-mini", durationMs: 123 };
    goApp.AITestConnection.mockResolvedValue(result);

    await expect(testAIConnection(req)).resolves.toEqual(result);
    expect(goApp.AITestConnection).toHaveBeenCalledTimes(1);
    expect(goApp.AITestConnection).toHaveBeenCalledWith(req);
    expect(goApp.AIChat).not.toHaveBeenCalled();
  });

  it("底层绑定失败时把错误原样抛给调用方（交由界面 errorText 处理）", async () => {
    const upstream = new Error("HTTP 401: invalid api key");
    goApp.AIChat.mockRejectedValue(upstream);
    goApp.AITestConnection.mockRejectedValue(upstream);

    await expect(chatWithAI(sampleRequest())).rejects.toBe(upstream);
    await expect(testAIConnection(sampleRequest())).rejects.toBe(upstream);
  });

  it("apiFormat 随请求透传给 AIChat / AITestConnection；不传时不补字段，交给 Go 侧默认协议", async () => {
    goApp.AIChat.mockResolvedValue({ content: "ok" });
    goApp.AITestConnection.mockResolvedValue({ content: "pong" });

    for (const apiFormat of ["openai-responses", "anthropic"]) {
      const req: AIChatRequest = { ...sampleRequest(), apiFormat };
      await chatWithAI(req);
      expect(goApp.AIChat).toHaveBeenLastCalledWith(expect.objectContaining({ apiFormat }));
      expect(goApp.AIChat.mock.calls.at(-1)![0]).toBe(req);

      await testAIConnection(req);
      expect(goApp.AITestConnection).toHaveBeenLastCalledWith(expect.objectContaining({ apiFormat }));
      expect(goApp.AITestConnection.mock.calls.at(-1)![0]).toBe(req);
    }

    const legacy = sampleRequest();
    await chatWithAI(legacy);
    const legacyCall = goApp.AIChat.mock.calls.at(-1)![0];
    expect(legacyCall).toBe(legacy);
    expect("apiFormat" in legacyCall).toBe(false);
  });

  it("permissionMode 随请求透传给 AIChat / AITestConnection（不传时不补字段）", async () => {
    goApp.AIChat.mockResolvedValue({ content: "ok" });
    goApp.AITestConnection.mockResolvedValue({ content: "pong" });

    const req: AIChatRequest = { ...sampleRequest(), permissionMode: "full" };
    await chatWithAI(req);
    expect(goApp.AIChat).toHaveBeenLastCalledWith(expect.objectContaining({ permissionMode: "full" }));
    expect(goApp.AIChat.mock.calls.at(-1)![0]).toBe(req);

    await testAIConnection(req);
    expect(goApp.AITestConnection).toHaveBeenLastCalledWith(expect.objectContaining({ permissionMode: "full" }));
    expect(goApp.AITestConnection.mock.calls.at(-1)![0]).toBe(req);

    const legacy = sampleRequest();
    await chatWithAI(legacy);
    const legacyCall = goApp.AIChat.mock.calls.at(-1)![0];
    expect(legacyCall).toBe(legacy);
    expect("permissionMode" in legacyCall).toBe(false);
  });

  it("reasoningEffort 随请求透传给 AIChat / AITestConnection（不传时不补字段，由 Go 侧决定不发送）", async () => {
    goApp.AIChat.mockResolvedValue({ content: "ok" });
    goApp.AITestConnection.mockResolvedValue({ content: "pong" });

    const req: AIChatRequest = { ...sampleRequest(), reasoningEffort: "xhigh" };
    await chatWithAI(req);
    expect(goApp.AIChat).toHaveBeenLastCalledWith(expect.objectContaining({ reasoningEffort: "xhigh" }));
    expect(goApp.AIChat.mock.calls.at(-1)![0]).toBe(req);

    await testAIConnection(req);
    expect(goApp.AITestConnection).toHaveBeenLastCalledWith(expect.objectContaining({ reasoningEffort: "xhigh" }));
    expect(goApp.AITestConnection.mock.calls.at(-1)![0]).toBe(req);

    const legacy = sampleRequest();
    await chatWithAI(legacy);
    const legacyCall = goApp.AIChat.mock.calls.at(-1)![0];
    expect(legacyCall).toBe(legacy);
    expect("reasoningEffort" in legacyCall).toBe(false);
  });

  it("reasoningContent 随结果原样透传；不改变请求字段", async () => {
    const req = sampleRequest();
    const result: AIChatResult = {
      content: "最终回答",
      reasoningContent: "先分析问题，再给出答案。",
      model: "gpt-4o-mini",
    };
    goApp.AIChat.mockResolvedValue(result);
    goApp.AITestConnection.mockResolvedValue(result);

    await expect(chatWithAI(req)).resolves.toBe(result);
    expect(goApp.AIChat.mock.calls.at(-1)![0]).toBe(req);
    expect("reasoningContent" in req).toBe(false);
    await expect(testAIConnection(req)).resolves.toBe(result);
    expect(goApp.AITestConnection.mock.calls.at(-1)![0]).toBe(req);
    expect("reasoningContent" in req).toBe(false);
  });

  it("tools、assistant.toolCalls 与 role=tool 消息原样透传；结果 toolCalls 透传，不传 tools 时不补字段", async () => {
    const tools: AIChatTool[] = [
      {
        name: "list_connections",
        description: "List configured connections",
        inputSchema: { type: "object", properties: {} },
      },
    ];
    const toolCalls: AIToolCall[] = [{ id: "call_1", name: "list_connections", arguments: "{}" }];
    const messages = [
      { role: "user" as const, content: "列出连接" },
      { role: "assistant" as const, content: "", toolCalls },
      { role: "tool" as const, content: '{"ok":true,"content":"2 connections"}', toolCallId: "call_1", name: "list_connections" },
    ];
    const req: AIChatRequest = { ...sampleRequest(), messages, tools };
    const result: AIChatResult = { content: "已列出 2 个连接", toolCalls };
    goApp.AIChat.mockResolvedValue(result);
    goApp.AITestConnection.mockResolvedValue(result);

    await expect(chatWithAI(req)).resolves.toBe(result);
    expect(goApp.AIChat.mock.calls.at(-1)![0]).toBe(req);
    expect(goApp.AIChat.mock.calls.at(-1)![0].tools).toBe(tools);
    expect(goApp.AIChat.mock.calls.at(-1)![0].messages).toBe(messages);
    expect(goApp.AIChat.mock.calls.at(-1)![0].messages[1].toolCalls[0]).toBe(toolCalls[0]);
    await expect(testAIConnection(req)).resolves.toBe(result);
    expect(goApp.AITestConnection.mock.calls.at(-1)![0]).toBe(req);

    const legacy = sampleRequest();
    goApp.AIChat.mockResolvedValueOnce({ content: "ok" });
    await chatWithAI(legacy);
    const legacyCall = goApp.AIChat.mock.calls.at(-1)![0];
    expect(legacyCall).toBe(legacy);
    expect("tools" in legacyCall).toBe(false);
  });
});

describe("CC Switch 绑定包装", () => {
  function sampleProvider(overrides: Partial<CCSwitchProvider> = {}): CCSwitchProvider {
    return {
      key: "claude:provider-1",
      appType: "claude",
      id: "provider-1",
      name: "Claude 中转",
      protocol: "anthropic",
      baseUrl: "https://relay.example.com",
      model: "claude-sonnet-4-5",
      models: ["claude-sonnet-4-5", "claude-opus-4-1"],
      isCurrent: true,
      hasApiKey: true,
      importable: true,
      ...overrides,
    };
  }

  it("scanCCSwitchProviders 调用 CCSwitchScanProviders 并原样返回扫描结果", async () => {
    const result: CCSwitchScanResult = {
      found: true,
      sourcePath: "C:\\Users\\demo\\.cc-switch\\cc-switch.db",
      format: "sqlite",
      providers: [sampleProvider()],
    };
    goApp.CCSwitchScanProviders.mockResolvedValue(result);

    await expect(scanCCSwitchProviders()).resolves.toBe(result);
    expect(goApp.CCSwitchScanProviders).toHaveBeenCalledTimes(1);
    expect(goApp.CCSwitchScanProviders).toHaveBeenCalledWith();
    expect(goApp.CCSwitchImportProviders).not.toHaveBeenCalled();
    expect(goApp.AIChat).not.toHaveBeenCalled();
  });

  it("importCCSwitchProviders 把选中的 key 数组交给 CCSwitchImportProviders，并返回含 apiKey 的明细", async () => {
    const keys = ["claude:provider-1", "codex:provider-2"];
    const imported: CCSwitchProvider[] = [
      sampleProvider({ apiKey: "sk-ant-imported" }),
      sampleProvider({
        key: "codex:provider-2",
        appType: "codex",
        id: "provider-2",
        name: "Codex 官方",
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-5-codex",
        hasApiKey: false,
        apiKey: "",
      }),
    ];
    goApp.CCSwitchImportProviders.mockResolvedValue(imported);

    await expect(importCCSwitchProviders(keys)).resolves.toBe(imported);
    expect(goApp.CCSwitchImportProviders).toHaveBeenCalledTimes(1);
    expect(goApp.CCSwitchImportProviders).toHaveBeenCalledWith(keys);
    expect(goApp.CCSwitchScanProviders).not.toHaveBeenCalled();
  });

  it("扫描/导入绑定失败时错误原样抛给调用方（由界面 errorText 处理，不吞成空结果）", async () => {
    const scanError = new Error("CC Switch 数据文件读取失败");
    const importError = new Error("CC Switch 数据库被占用");
    goApp.CCSwitchScanProviders.mockRejectedValue(scanError);
    goApp.CCSwitchImportProviders.mockRejectedValue(importError);

    await expect(scanCCSwitchProviders()).rejects.toBe(scanError);
    await expect(importCCSwitchProviders(["claude:provider-1"])).rejects.toBe(importError);
  });
});

describe("listAIModels 绑定包装", () => {
  it("把请求原样交给 AIListModels 并返回上游模型列表", async () => {
    const req: AIListModelsRequest = {
      baseUrl: "https://relay.example.com/v1",
      apiKey: "sk-test-key",
      apiFormat: "openai-responses",
    };
    const result: AIListModelsResult = {
      models: [{ id: "gpt-5-codex", name: "GPT-5 Codex" }, { id: "gpt-4o-mini" }],
      count: 2,
    };
    goApp.AIListModels.mockResolvedValue(result);

    await expect(listAIModels(req)).resolves.toBe(result);
    expect(goApp.AIListModels).toHaveBeenCalledTimes(1);
    expect(goApp.AIListModels).toHaveBeenCalledWith(req);
    expect(goApp.AIListModels.mock.calls[0]![0]).toBe(req);
    expect(goApp.AIChat).not.toHaveBeenCalled();
    expect(goApp.AITestConnection).not.toHaveBeenCalled();
  });

  it("不补写可选 apiFormat：调用方没传时保持原对象；底层失败原样抛出", async () => {
    const req: AIListModelsRequest = { baseUrl: "http://127.0.0.1:11434/v1", apiKey: "" };
    goApp.AIListModels.mockResolvedValueOnce({ models: [], count: 0 });
    await expect(listAIModels(req)).resolves.toEqual({ models: [], count: 0 });
    const passed = goApp.AIListModels.mock.calls[0]![0];
    expect(passed).toBe(req);
    expect("apiFormat" in passed).toBe(false);

    const upstream = new Error("HTTP 401: invalid api key");
    goApp.AIListModels.mockRejectedValueOnce(upstream);
    await expect(listAIModels(req)).rejects.toBe(upstream);
  });

  it("purpose 可选原样透传给 AIChat/AITestConnection；不传时不新增字段", async () => {
    goApp.AIChat.mockResolvedValue({ content: "ok" });
    goApp.AITestConnection.mockResolvedValue({ content: "ok" });
    const titleReq: AIChatRequest = { ...sampleRequest(), purpose: "title" };
    await chatWithAI(titleReq);
    expect(goApp.AIChat.mock.calls.at(-1)![0]).toBe(titleReq);
    expect(goApp.AIChat.mock.calls.at(-1)![0].purpose).toBe("title");
    await testAIConnection(titleReq);
    expect(goApp.AITestConnection.mock.calls.at(-1)![0]).toBe(titleReq);
    expect(goApp.AITestConnection.mock.calls.at(-1)![0].purpose).toBe("title");

    const legacyReq = sampleRequest();
    await chatWithAI(legacyReq);
    const legacyCall = goApp.AIChat.mock.calls.at(-1)![0];
    expect(legacyCall).toBe(legacyReq);
    expect("purpose" in legacyCall).toBe(false);
  });
});
