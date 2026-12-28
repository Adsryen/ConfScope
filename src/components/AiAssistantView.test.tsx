/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const apiMock = vi.hoisted(() => ({
  chatWithAI: vi.fn(),
  getAIBuiltinCatalog: vi.fn(),
  testAIConnection: vi.fn(),
  scanCCSwitchProviders: vi.fn(),
  importCCSwitchProviders: vi.fn(),
}));

vi.mock("../api/ai", () => apiMock);

const secretMock = vi.hoisted(() => ({
  writeAndVerifySecret: vi.fn(),
  resolveSecret: vi.fn(),
  deleteStoredSecret: vi.fn(),
}));

vi.mock("../lib/credentialSecrets", () => secretMock);

const executorMock = vi.hoisted(() => ({
  executeAITool: vi.fn(),
  parseAIToolArguments: vi.fn(),
  redactAIToolArgsForDisplay: vi.fn(),
  isAIToolAllowed: vi.fn(),
}));

vi.mock("../lib/aiToolExecutor", () => executorMock);

const titleMock = vi.hoisted(() => ({
  notifyAIConversationCompleted: vi.fn(),
  refreshAIConversationTitle: vi.fn(),
  isAIConversationTitleGenerating: vi.fn(),
  subscribeAIConversationTitleGeneration: vi.fn(),
}));
vi.mock("../lib/aiConversationTitle", () => titleMock);

import { act, clickOverlay, fireEvent, render, screen, waitFor, within } from "../test/react";
import { I18nProvider } from "../i18n";
import AiAssistantView, { MAX_TOOL_ROUNDS, maskBaseUrl, splitThinkContent } from "./AiAssistantView";
import {
  createAIModelConfig,
  loadSettings,
  setActiveAIProvider,
  updateAISettings,
  upsertAIProvider,
  type AIProvider,
} from "../store/settings";
import type { StoredSecretPointer } from "../lib/credentialSecrets";
import type { AIBuiltinTool } from "../api/ai";

function pointerFor(providerId: string): StoredSecretPointer {
  return {
    ref: `ai-provider.${providerId}.apiKey`,
    namespace: "ai-provider",
    ownerId: providerId,
    field: "apiKey",
    migratedAt: "2026-12-25T00:00:00.000Z",
    status: "stored",
  };
}

function seedProvider(input: {
  name: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
  description?: string;
  protocol?: AIProvider["protocol"];
  source?: AIProvider["source"];
  sourceKey?: string;
  sourceAppType?: string;
  models?: string[];
  modelConfigs?: AIProvider["modelConfigs"];
}): AIProvider {
  const base = {
    name: input.name,
    baseUrl: input.baseUrl,
    model: input.model,
    ...(input.protocol ? { protocol: input.protocol } : {}),
    ...(input.description ? { description: input.description } : {}),
    ...(input.source ? { source: input.source } : {}),
    ...(input.sourceKey ? { sourceKey: input.sourceKey } : {}),
    ...(input.sourceAppType ? { sourceAppType: input.sourceAppType } : {}),
    ...(input.models ? { models: input.models } : {}),
    ...(input.modelConfigs ? { modelConfigs: input.modelConfigs } : {}),
  };
  const created = upsertAIProvider(base);
  if (!input.apiKey) return created;
  return upsertAIProvider({ ...base, id: created.id, apiKeyRef: pointerFor(created.id) });
}

function chatProvider(): AIProvider {
  return seedProvider({
    name: "对话服务",
    baseUrl: "https://chat.example.com/v1",
    model: "chat-model",
    apiKey: "sk-chat",
  });
}

function q<T extends Element = HTMLElement>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

function qa<T extends Element = HTMLElement>(selector: string): T[] {
  return Array.from(document.querySelectorAll<T>(selector));
}

function renderView(onOpenSettings?: () => void) {
  return render(
    <I18nProvider>
      <AiAssistantView onOpenSettings={onOpenSettings} />
    </I18nProvider>
  );
}

function openModelMenu(): void {
  fireEvent.click(q<HTMLButtonElement>(".ai-composer-model")!);
}

function openPermissionMenu(): void {
  fireEvent.click(q<HTMLButtonElement>(".ai-composer-permission")!);
}

function choosePermission(mode: "readonly" | "full"): void {
  openPermissionMenu();
  fireEvent.click(screen.getByRole("menuitemradio", { name: mode === "full" ? "完全权限" : "只读" }));
}

function openThinkingMenu(): void {
  fireEvent.click(q<HTMLButtonElement>(".ai-composer-thinking")!);
}

function chooseReasoningLevel(label: string): void {
  openThinkingMenu();
  fireEvent.click(screen.getByRole("menuitemradio", { name: label }));
}

function localStorageDump(): string {
  const parts: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key) parts.push(`${key}=${localStorage.getItem(key) ?? ""}`);
  }
  return parts.join("\n");
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("locale", "zh-CN");
  apiMock.chatWithAI.mockReset();
  apiMock.getAIBuiltinCatalog.mockReset();
  apiMock.testAIConnection.mockReset();
  apiMock.scanCCSwitchProviders.mockReset();
  apiMock.importCCSwitchProviders.mockReset();
  secretMock.writeAndVerifySecret.mockReset();
  secretMock.resolveSecret.mockReset();
  secretMock.deleteStoredSecret.mockReset();
  executorMock.executeAITool.mockReset();
  executorMock.parseAIToolArguments.mockReset();
  executorMock.redactAIToolArgsForDisplay.mockReset();
  executorMock.isAIToolAllowed.mockReset();
  titleMock.notifyAIConversationCompleted.mockReset();
  titleMock.notifyAIConversationCompleted.mockResolvedValue({ ok: false, skipped: true, reason: "not-due" });
  titleMock.refreshAIConversationTitle.mockReset();
  titleMock.refreshAIConversationTitle.mockResolvedValue({ ok: false, skipped: true, reason: "not-due" });
  titleMock.isAIConversationTitleGenerating.mockReset();
  titleMock.isAIConversationTitleGenerating.mockReturnValue(false);
  titleMock.subscribeAIConversationTitleGeneration.mockReset();
  titleMock.subscribeAIConversationTitleGeneration.mockReturnValue(() => {});

  secretMock.writeAndVerifySecret.mockImplementation(async (input: { ownerId: string }) => pointerFor(input.ownerId));
  secretMock.resolveSecret.mockResolvedValue("sk-from-vault");
  secretMock.deleteStoredSecret.mockResolvedValue(undefined);
  apiMock.getAIBuiltinCatalog.mockImplementation(async (permission: string) => ({
    permission,
    systemPrompt: "",
    prompts: [],
    skills: [],
    tools: [],
  }));
  executorMock.executeAITool.mockResolvedValue({ ok: true, content: JSON.stringify({ ok: true }) });
  executorMock.parseAIToolArguments.mockImplementation((raw: string | Record<string, unknown> | undefined) => {
    if (typeof raw === "string") return JSON.parse(raw);
    return raw ?? {};
  });
  executorMock.redactAIToolArgsForDisplay.mockImplementation((_name: string, args: Record<string, unknown>) => {
    const redacted: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args ?? {})) {
      redacted[key] = /pass|secret|token|key/i.test(key) ? "***" : value;
    }
    return redacted;
  });
  executorMock.isAIToolAllowed.mockReturnValue(true);
});

describe("maskBaseUrl", () => {
  it("只保留协议、主机与路径：去掉 userinfo、查询串、片段与末尾斜杠", () => {
    expect(maskBaseUrl("https://relay.example.com/v1/")).toBe("https://relay.example.com/v1");
    expect(maskBaseUrl("https://user:pass@relay.example.com/v1?api-key=sk-leak#frag")).toBe("https://relay.example.com/v1");
    expect(maskBaseUrl("  http://127.0.0.1:11434/v1  ")).toBe("http://127.0.0.1:11434/v1");
    expect(maskBaseUrl("relay.example.com/v1?key=secret")).toBe("relay.example.com/v1");
    expect(maskBaseUrl("user:pass@relay.example.com/v1")).toBe("relay.example.com/v1");
    expect(maskBaseUrl("   ")).toBe("");
  });
});

describe("AiAssistantView 未配置空态与设置跳转回调", () => {
  it("空态 CTA 与页头行为：页头不再有设置/参数/权限入口，CTA 只调用 onOpenSettings 回调，不自行弹窗", () => {
    const onOpenSettings = vi.fn();
    const first = renderView(onOpenSettings);
    expect(q(".ai-empty")).toBeTruthy();
    expect(q(".ai-empty-config-btn")).toBeTruthy();
    expect(q(".ai-chat")).toBeTruthy();
    expect(q(".ai-composer")).toBeTruthy();
    expect(q(".ai-composer-model")!.textContent).toContain("未配置 AI 服务");
    expect(q(".ai-open-settings-btn")).toBeNull();
    expect(q(".ai-open-params-btn")).toBeNull();
    expect(q(".ai-permission-toggle")).toBeNull();
    expect(q(".ai-provider-bar")).toBeNull();
    expect(q(".ai-provider-select")).toBeNull();
    expect(q(".page-actions .btn")).toBeNull();

    fireEvent.click(q<HTMLButtonElement>(".ai-empty-config-btn")!);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(q(".ai-settings-modal")).toBeNull();
    expect(q(".modal-overlay")).toBeNull();

    // 未传回调时点击为空操作，也不弹任何界面
    first.unmount();
    renderView();
    fireEvent.click(q<HTMLButtonElement>(".ai-empty-config-btn")!);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(q(".modal-overlay")).toBeNull();
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});

describe("AiAssistantView 对话", () => {
  it("发送/多轮：读取 secure secret，按契约调用 chatWithAI，历史只含 user/assistant；Shift+Enter 换行、空输入不发、对话不落盘", async () => {
    const provider = chatProvider();
    apiMock.chatWithAI
      .mockResolvedValueOnce({ content: "第一条回复", model: "chat-model", durationMs: 128, totalTokens: 42 })
      .mockResolvedValueOnce({ content: "第二条回复" });
    // 在页面挂载后直接改设置：每次发送都应重新读取最新参数。
    updateAISettings({ systemPrompt: "自定义系统提示", temperature: 0.7, maxTokens: 512 });

    renderView();
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    expect(textarea.tagName).toBe("TEXTAREA");
    expect(textarea.getAttribute("aria-label")).toBeTruthy();
    expect(q(".ai-welcome")).toBeTruthy();

    // 空输入不发：发送按钮禁用，Enter 也不触发
    expect(q<HTMLButtonElement>(".ai-send-btn")!.disabled).toBe(true);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(apiMock.chatWithAI).not.toHaveBeenCalled();

    // 快捷提示：3-4 个，点击只填入输入框、不自动发送
    const quick = qa<HTMLButtonElement>(".ai-quick-btn");
    expect(quick.length).toBeGreaterThanOrEqual(3);
    expect(quick.length).toBeLessThanOrEqual(4);
    fireEvent.click(quick[0]!);
    expect(textarea.value).toBe(quick[0]!.textContent);
    expect(document.activeElement).toBe(textarea);
    expect(apiMock.chatWithAI).not.toHaveBeenCalled();

    // Shift+Enter 不发送
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(apiMock.chatWithAI).not.toHaveBeenCalled();
    expect(q(".ai-welcome")).toBeTruthy();

    fireEvent.change(textarea, { target: { value: "第一问" } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });

    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));
    expect(q(".ai-message-user .ai-bubble-content")!.textContent).toBe("第一问");
    expect(q(".ai-message-assistant .ai-bubble-content")!.textContent).toBe("第一条回复");
    // 计量信息挂在 data 属性上，内容不依赖 locale 插值
    const meta = q(".ai-message-meta")!;
    expect(meta.getAttribute("data-model")).toBe("chat-model");
    expect(meta.getAttribute("data-duration-ms")).toBe("128");
    expect(meta.getAttribute("data-total-tokens")).toBe("42");
    expect(meta.querySelectorAll("span")).toHaveLength(3);
    expect(q(".ai-welcome")).toBeNull();
    expect(textarea.value).toBe("");

    expect(secretMock.resolveSecret).toHaveBeenCalledTimes(1);
    expect(secretMock.resolveSecret).toHaveBeenCalledWith(provider.apiKeyRef);
    const firstReq = apiMock.chatWithAI.mock.calls[0]![0];
    expect(firstReq).toEqual({
      baseUrl: "https://chat.example.com/v1",
      apiKey: "sk-from-vault",
      model: "chat-model",
      apiFormat: "openai-chat",
      permissionMode: "readonly",
      reasoningEffort: "",
      systemPrompt: "自定义系统提示",
      temperature: 0.7,
      maxTokens: 512,
      messages: [{ role: "user", content: "第一问" }],
    });

    // 第二轮：点发送按钮，历史里带上前一轮的 user + assistant
    fireEvent.change(textarea, { target: { value: "第二问" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-send-btn")!);
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(2));
    expect(q(".ai-message-user + .ai-message-assistant")?.textContent ?? "").toBeTruthy();
    expect(apiMock.chatWithAI).toHaveBeenCalledTimes(2);
    expect(apiMock.chatWithAI.mock.calls[1]![0].messages).toEqual([
      { role: "user", content: "第一问" },
      { role: "assistant", content: "第一条回复" },
      { role: "user", content: "第二问" },
    ]);
    expect(apiMock.chatWithAI.mock.calls[1]![0].messages.some((message: { role: string }) => message.role === "system")).toBe(false);

    // 对话写入会话历史存储，但不进入设置文件；API Key 等敏感信息不落盘
    const dump = localStorageDump();
    expect(dump).toContain("第一问");
    expect(dump).toContain("第一条回复");
    expect(dump).toContain("第二问");
    expect(localStorage.getItem("cs.aiConversations")).toContain("第一条回复");
    expect(localStorage.getItem("cs.settings") ?? "").not.toContain("第一问");
    expect(dump).not.toContain("sk-from-vault");

    // 清空对话
    fireEvent.click(q<HTMLButtonElement>(".ai-clear-btn")!);
    expect(qa(".ai-message")).toHaveLength(0);
    expect(q(".ai-welcome")).toBeTruthy();
  });

  it("发送中禁用发送并展示进行中状态、不重复调用；失败时红色错误条展示 errorText 并保留已有消息", async () => {
    chatProvider();
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "已成功的回复" });
    renderView();
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;

    fireEvent.change(textarea, { target: { value: "先成功一条" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));

    let rejectSecond: ((reason: unknown) => void) | undefined;
    apiMock.chatWithAI.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSecond = reject;
        })
    );
    fireEvent.change(textarea, { target: { value: "会失败的一问" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() => expect(q(".ai-message-pending")).toBeTruthy());
    expect(q(".ai-message-pending")!.getAttribute("role")).toBe("status");
    expect(q<HTMLButtonElement>(".ai-send-btn")!.disabled).toBe(true);
    expect(q(".ai-message-pending")!.textContent).toBeTruthy();

    // 进行中重复 Enter / 点击发送都不会再调后端
    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.click(q<HTMLButtonElement>(".ai-send-btn")!);
    expect(apiMock.chatWithAI).toHaveBeenCalledTimes(2);

    await act(async () => {
      rejectSecond?.(new Error("HTTP 500: upstream down"));
    });
    await waitFor(() => expect(q(".ai-error")).toBeTruthy());
    expect(q(".ai-error")!.getAttribute("role")).toBe("alert");
    expect(q(".ai-error-text")!.textContent).toBe("HTTP 500: upstream down");
    // 之前成功的消息原样保留；失败的那条用户消息撤回并把原文放回输入框，方便直接重试
    expect(qa(".ai-message-user")).toHaveLength(1);
    expect(qa(".ai-message-assistant")).toHaveLength(1);
    expect(q(".ai-message-user .ai-bubble-content")!.textContent).toBe("先成功一条");
    expect(q(".ai-message-assistant .ai-bubble-content")!.textContent).toBe("已成功的回复");
    expect(textarea.value).toBe("会失败的一问");
    expect(q(".ai-message-pending")).toBeNull();
    expect(q<HTMLButtonElement>(".ai-send-btn")!.disabled).toBe(false);
    expect(apiMock.chatWithAI).toHaveBeenCalledTimes(2);

    // 错误条可手动关闭
    fireEvent.click(q<HTMLButtonElement>(".ai-error-dismiss")!);
    expect(q(".ai-error")).toBeNull();

    // 重试成功：历史只带已成功的对话 + 本次问题
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "重试成功" });
    fireEvent.click(q<HTMLButtonElement>(".ai-send-btn")!);
    await waitFor(() => expect(qa(".ai-message-assistant")).toHaveLength(2));
    expect(apiMock.chatWithAI.mock.calls[2]![0].messages).toEqual([
      { role: "user", content: "先成功一条" },
      { role: "assistant", content: "已成功的回复" },
      { role: "user", content: "会失败的一问" },
    ]);
  });

  it("凭据读取失败（resolveSecret 抛错）：不调用 chatWithAI，错误条展示 errorText", async () => {
    chatProvider();
    secretMock.resolveSecret.mockRejectedValueOnce(new Error("vault entry missing"));
    renderView();
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: "读不到 Key 的问题" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() => expect(q(".ai-error")).toBeTruthy());
    expect(q(".ai-error-text")!.textContent).toBe("vault entry missing");
    expect(apiMock.chatWithAI).not.toHaveBeenCalled();
    expect(qa(".ai-message")).toHaveLength(0);
    expect(textarea.value).toBe("读不到 Key 的问题");
    expect(q<HTMLButtonElement>(".ai-send-btn")!.disabled).toBe(false);
  });

  it("通过输入区模型菜单切换当前服务：菜单列出全部服务与 aria-checked，写回设置后模型按钮与后续请求立即使用新服务", async () => {
    const first = seedProvider({ name: "服务甲", baseUrl: "https://a.example.com/v1", model: "model-a", apiKey: "ka" });
    const second = seedProvider({ name: "服务乙", baseUrl: "https://b.example.com/v1", model: "model-b" });
    setActiveAIProvider(first.id);
    apiMock.chatWithAI.mockResolvedValue({ content: "ok" });
    renderView();

    // 顶部服务条已移除，服务/模型信息集中在输入区模型选择器
    expect(q(".ai-provider-bar")).toBeNull();
    const modelBtn = q<HTMLButtonElement>(".ai-composer-model")!;
    expect(modelBtn.textContent).toContain("服务甲");
    expect(modelBtn.textContent).toContain("model-a");
    expect(modelBtn.getAttribute("aria-haspopup")).toBe("menu");
    expect(modelBtn.getAttribute("aria-expanded")).toBe("false");

    openModelMenu();
    expect(modelBtn.getAttribute("aria-expanded")).toBe("true");
    const items = screen.getAllByRole("menuitemradio");
    expect(items).toHaveLength(2);
    expect(items[0]!.getAttribute("aria-checked")).toBe("true");
    expect(items[0]!.textContent).toContain("服务甲");
    expect(items[0]!.textContent).toContain("model-a");
    expect(items[1]!.getAttribute("aria-checked")).toBe("false");
    expect(items[1]!.textContent).toContain("服务乙");
    expect(items[1]!.textContent).toContain("model-b");
    expect(q(".ai-model-open-config")).toBeNull();
    expect(q(".ai-model-open-params")).toBeNull();
    expect(screen.queryAllByRole("menuitem")).toHaveLength(0);

    fireEvent.click(items[1]!);
    expect(q(".ai-model-menu")).toBeNull();
    expect(modelBtn.getAttribute("aria-expanded")).toBe("false");
    await waitFor(() => expect(q(".ai-composer-model-name")!.textContent).toBe("model-b"));
    expect(q(".ai-composer-model-provider")!.textContent).toBe("服务乙");
    expect(loadSettings().ai.activeProviderId).toBe(second.id);

    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: "你好" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(apiMock.chatWithAI).toHaveBeenCalledTimes(1));
    const request = apiMock.chatWithAI.mock.calls[0]![0];
    expect(request.baseUrl).toBe("https://b.example.com/v1");
    expect(request.model).toBe("model-b");
    expect(request.apiKey).toBe("");
    expect(secretMock.resolveSecret).not.toHaveBeenCalled();
  });
});

describe("AiAssistantView 权限模式", () => {
  it("默认只读：权限下拉位于 composer 工具条，空态与对话页都显示只读；菜单两项带说明与 aria-checked，Esc/点外可关闭", () => {
    const first = renderView();
    expect(q(".ai-permission-toggle")).toBeNull();
    expect(q(".ai-composer")).toBeTruthy();
    expect(q(".ai-composer")!.getAttribute("data-permission-mode")).toBe("readonly");
    const trigger = q<HTMLButtonElement>(".ai-composer-permission")!;
    expect(trigger).toBeTruthy();
    expect(trigger.textContent).toContain("只读");
    expect(trigger.textContent).not.toContain("完全权限");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.classList.contains("is-full")).toBe(false);
    expect(q(".ai-empty")).toBeTruthy();
    expect(loadSettings().ai.permissionMode).toBe("readonly");

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const menu = q(".ai-permission-menu")!;
    expect(menu.getAttribute("role")).toBe("menu");
    expect(menu.getAttribute("aria-label")).toBe("AI 权限模式");
    const readonlyItem = screen.getByRole("menuitemradio", { name: "只读" });
    const fullItem = screen.getByRole("menuitemradio", { name: "完全权限" });
    expect(readonlyItem.getAttribute("aria-checked")).toBe("true");
    expect(fullItem.getAttribute("aria-checked")).toBe("false");
    expect(menu.textContent).toContain("仅问答与解读");
    expect(menu.textContent).toContain("可执行程序开放的操作");

    // Esc 关闭菜单并把焦点还给触发按钮
    fireEvent.keyDown(window, { key: "Escape" });
    expect(q(".ai-permission-menu")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);

    // 点菜单外部关闭
    fireEvent.click(trigger);
    expect(q(".ai-permission-menu")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(q(".ai-permission-menu")).toBeNull();
    first.unmount();

    chatProvider();
    renderView();
    expect(q(".ai-chat")).toBeTruthy();
    expect(q(".ai-composer")!.getAttribute("data-permission-mode")).toBe("readonly");
    expect(q(".ai-composer-permission")!.textContent).toContain("只读");
    expect(q(".ai-composer-permission")!.classList.contains("is-full")).toBe(false);
    expect(q(".ai-permission-toggle")).toBeNull();
  });

  it("在权限菜单里选「完全权限」：只打开危险确认框，不写设置；默认焦点在「保持只读」，详情列明风险", () => {
    chatProvider();
    renderView();
    choosePermission("full");

    expect(q(".ai-permission-menu")).toBeNull();
    expect(q(".ai-composer-permission")!.getAttribute("aria-expanded")).toBe("false");
    const dialog = screen.getByRole("dialog");
    expect(dialog.classList.contains("modal-sm")).toBe(true);
    const titleId = dialog.getAttribute("aria-labelledby")!;
    expect(document.getElementById(titleId)!.textContent).toBe("开启完全权限？");
    const cancel = screen.getByRole("button", { name: "保持只读" });
    const confirm = screen.getByRole("button", { name: "确认开启完全权限" });
    expect(confirm.className).toContain("btn-danger-fill");
    expect(document.activeElement).toBe(cancel);

    const details = Array.from(dialog.querySelectorAll(".confirm-details li")).map((item) => item.textContent ?? "");
    expect(details.length).toBeGreaterThanOrEqual(2);
    const detailText = details.join("\n");
    expect(detailText).toContain("只读模式仅用于问答与解读，不执行任何修改");
    expect(detailText).toContain("可能修改配置或数据");
    expect(detailText).toContain("切换立即生效，可随时切回只读");
    expect(dialog.querySelector(".confirm-msg")!.textContent).toContain("信任当前 AI 服务与中转站");

    // 未确认前绝不写设置，仍为只读
    expect(loadSettings().ai.permissionMode).toBe("readonly");
    const raw = localStorage.getItem("cs.settings") ?? "";
    expect(raw).toContain('"permissionMode":"readonly"');
    expect(raw).not.toContain('"permissionMode":"full"');
    expect(q(".ai-composer")!.getAttribute("data-permission-mode")).toBe("readonly");
    expect(q(".ai-composer-permission")!.textContent).toContain("只读");
    expect(q(".ai-composer-permission")!.classList.contains("is-full")).toBe(false);
  });

  it("确认框取消 / Esc / 点遮罩都只关闭确认框，权限保持只读且不写设置", () => {
    chatProvider();
    renderView();
    const raw = () => localStorage.getItem("cs.settings") ?? "";
    const expectReadonly = () => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(loadSettings().ai.permissionMode).toBe("readonly");
      expect(raw()).toContain('"permissionMode":"readonly"');
      expect(raw()).not.toContain('"permissionMode":"full"');
      expect(q(".ai-composer")!.getAttribute("data-permission-mode")).toBe("readonly");
      expect(q(".ai-composer-permission")!.textContent).toContain("只读");
      expect(q(".ai-composer-permission")!.classList.contains("is-full")).toBe(false);
    };

    choosePermission("full");
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "保持只读" }));
    expectReadonly();

    choosePermission("full");
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expectReadonly();

    choosePermission("full");
    expect(screen.getByRole("dialog")).toBeTruthy();
    clickOverlay(q(".modal-overlay")!);
    expectReadonly();

    // 取消后仍可再次打开确认框，状态未被污染
    choosePermission("full");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("确认开启完全权限：设置持久化 full、composer 权限按钮切到完全权限警示态；重新挂载后保持 full", () => {
    chatProvider();
    const first = renderView();
    choosePermission("full");
    fireEvent.click(screen.getByRole("button", { name: "确认开启完全权限" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(loadSettings().ai.permissionMode).toBe("full");
    expect(localStorage.getItem("cs.settings") ?? "").toContain('"permissionMode":"full"');
    expect(q(".ai-composer")!.getAttribute("data-permission-mode")).toBe("full");
    const trigger = q<HTMLButtonElement>(".ai-composer-permission")!;
    expect(trigger.textContent).toContain("完全权限");
    expect(trigger.classList.contains("is-full")).toBe(true);

    openPermissionMenu();
    expect(screen.getByRole("menuitemradio", { name: "完全权限" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitemradio", { name: "只读" }).getAttribute("aria-checked")).toBe("false");
    fireEvent.keyDown(window, { key: "Escape" });

    // 模拟刷新/切页回来：从设置读回 full
    first.unmount();
    renderView();
    expect(q(".ai-composer")!.getAttribute("data-permission-mode")).toBe("full");
    expect(q(".ai-composer-permission")!.textContent).toContain("完全权限");
    expect(q(".ai-composer-permission")!.classList.contains("is-full")).toBe(true);
  });

  it("完全权限：对话请求传 permissionMode full；发送中禁用权限/思考/模型下拉且点击不生效", async () => {
    chatProvider();
    updateAISettings({ permissionMode: "full" });
    renderView();
    expect(q(".ai-composer")!.getAttribute("data-permission-mode")).toBe("full");

    let resolveChat: ((value: { content: string }) => void) | undefined;
    apiMock.chatWithAI.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveChat = resolve;
        })
    );
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: "执行动作" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(q(".ai-message-pending")).toBeTruthy());
    expect(apiMock.chatWithAI).toHaveBeenCalledTimes(1);
    expect(apiMock.chatWithAI.mock.calls[0]![0]).toEqual(expect.objectContaining({ permissionMode: "full", reasoningEffort: "" }));

    const permissionBtn = q<HTMLButtonElement>(".ai-composer-permission")!;
    const thinkingBtn = q<HTMLButtonElement>(".ai-composer-thinking")!;
    const modelBtn = q<HTMLButtonElement>(".ai-composer-model")!;
    expect(permissionBtn.disabled).toBe(true);
    expect(thinkingBtn.disabled).toBe(true);
    expect(modelBtn.disabled).toBe(true);
    fireEvent.click(permissionBtn);
    expect(q(".ai-permission-menu")).toBeNull();
    expect(loadSettings().ai.permissionMode).toBe("full");
    expect(screen.queryByRole("dialog")).toBeNull();

    await act(async () => {
      resolveChat?.({ content: "已执行" });
    });
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));
    expect(permissionBtn.disabled).toBe(false);
    expect(thinkingBtn.disabled).toBe(false);
    expect(modelBtn.disabled).toBe(false);
  });

  it("已为完全权限时再选「完全权限」不弹框不写设置；选「只读」立即生效无需确认，后续请求回到 readonly", async () => {
    chatProvider();
    updateAISettings({ permissionMode: "full" });
    renderView();
    const rawBefore = localStorage.getItem("cs.settings");

    choosePermission("full");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(loadSettings().ai.permissionMode).toBe("full");
    expect(localStorage.getItem("cs.settings")).toBe(rawBefore);

    choosePermission("readonly");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(loadSettings().ai.permissionMode).toBe("readonly");
    expect(localStorage.getItem("cs.settings") ?? "").toContain('"permissionMode":"readonly"');
    expect(q(".ai-composer")!.getAttribute("data-permission-mode")).toBe("readonly");
    const trigger = q<HTMLButtonElement>(".ai-composer-permission")!;
    expect(trigger.textContent).toContain("只读");
    expect(trigger.classList.contains("is-full")).toBe(false);
    openPermissionMenu();
    expect(screen.getByRole("menuitemradio", { name: "只读" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitemradio", { name: "完全权限" }).getAttribute("aria-checked")).toBe("false");
    fireEvent.keyDown(window, { key: "Escape" });

    // 切回只读后，对话请求带 readonly
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "只读回答" });
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: "解释一下" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(apiMock.chatWithAI).toHaveBeenCalledTimes(1));
    expect(apiMock.chatWithAI.mock.calls[0]![0]).toEqual(expect.objectContaining({ permissionMode: "readonly", reasoningEffort: "" }));
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));
  });
});

describe("AiAssistantView DSH composer：布局、菜单、思考方式与附件", () => {
  it("composer 集中操作：输入卡/工具条/圆形发送按钮/隐藏文本附件 input；三个下拉菜单互斥、点外与 Esc 关闭", () => {
    chatProvider();
    renderView();

    expect(q(".ai-provider-bar")).toBeNull();
    expect(q(".page-actions .ai-permission-toggle")).toBeNull();
    expect(q(".page-header .page-actions .ai-open-settings-btn")).toBeNull();
    expect(q(".page-actions .ai-open-params-btn")).toBeNull();

    const composer = q(".ai-composer")!;
    const card = q(".ai-composer-card")!;
    expect(composer).toBeTruthy();
    expect(card).toBeTruthy();
    const input = q<HTMLTextAreaElement>('.ai-composer-card textarea[name="message"]')!;
    expect(input).toBeTruthy();
    expect(input.getAttribute("aria-label")).toBeTruthy();
    expect(q(".ai-composer-toolbar-left .ai-attach-btn")).toBeTruthy();
    expect(q(".ai-composer-toolbar-left .ai-composer-permission")).toBeTruthy();
    expect(q(".ai-composer-toolbar-left .ai-composer-thinking")).toBeTruthy();
    expect(q(".ai-composer-toolbar-right .ai-composer-model")).toBeTruthy();
    expect(q(".ai-composer-toolbar-right .ai-send-btn")).toBeTruthy();

    const attachBtn = q<HTMLButtonElement>(".ai-attach-btn")!;
    expect(attachBtn.getAttribute("aria-label")).toBe("添加附件");
    expect(attachBtn.getAttribute("title")).toBe("添加文本附件（最多 5 个，单个不超过 256KB）");
    const fileInput = q<HTMLInputElement>('input[type="file"]')!;
    expect(fileInput).toBeTruthy();
    expect(fileInput.multiple).toBe(true);
    expect(fileInput.getAttribute("aria-label")).toBe("选择要附加的文本文件");
    expect(fileInput.getAttribute("tabindex")).toBe("-1");
    expect(fileInput.getAttribute("accept")).toContain(".txt");
    expect(fileInput.getAttribute("accept")).toContain("text/*");
    expect(fileInput.className).toContain("ai-attach-input");

    const sendBtn = q<HTMLButtonElement>(".ai-send-btn")!;
    expect(sendBtn.getAttribute("aria-label")).toBe("发送");
    expect(sendBtn.disabled).toBe(true);
    expect(sendBtn.textContent).toBe("");
    expect(sendBtn.querySelector("svg")).toBeTruthy();
    fireEvent.change(input, { target: { value: "你好" } });
    expect(sendBtn.disabled).toBe(false);

    // 打开权限菜单 → 点思考按钮直接切到思考菜单（同一时刻只开一个）
    fireEvent.click(q<HTMLButtonElement>(".ai-composer-permission")!);
    expect(q(".ai-permission-menu")).toBeTruthy();
    expect(q(".ai-thinking-menu")).toBeNull();
    fireEvent.click(q<HTMLButtonElement>(".ai-composer-thinking")!);
    expect(q(".ai-permission-menu")).toBeNull();
    expect(q(".ai-thinking-menu")).toBeTruthy();
    expect(q(".ai-composer-thinking")!.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(q<HTMLButtonElement>(".ai-composer-model")!);
    expect(q(".ai-thinking-menu")).toBeNull();
    expect(q(".ai-model-menu")).toBeTruthy();
    expect(q(".ai-composer-model")!.getAttribute("aria-expanded")).toBe("true");
    expect(q(".ai-composer-thinking")!.getAttribute("aria-expanded")).toBe("false");
    expect(q(".ai-composer-permission")!.getAttribute("aria-expanded")).toBe("false");

    // 再点同一个触发按钮关闭
    fireEvent.click(q<HTMLButtonElement>(".ai-composer-model")!);
    expect(q(".ai-model-menu")).toBeNull();

    // 点菜单外部关闭
    fireEvent.click(q<HTMLButtonElement>(".ai-composer-model")!);
    expect(q(".ai-model-menu")).toBeTruthy();
    fireEvent.mouseDown(q(".ai-messages")!);
    expect(q(".ai-model-menu")).toBeNull();

    // Esc 关闭菜单并把焦点还给触发按钮
    fireEvent.click(q<HTMLButtonElement>(".ai-composer-permission")!);
    expect(q(".ai-permission-menu")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(q(".ai-permission-menu")).toBeNull();
    expect(document.activeElement).toBe(q(".ai-composer-permission"));
  });

  function attachFiles(files: File[]): void {
    const input = q<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, { target: { files } });
  }

  it("文本附件：选文件后显示 chip（长名 title + 移除按钮 aria-label）、input.value 归零；发送请求 user content 含附件文件名与内容，成功后清空 chips", async () => {
    chatProvider();
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "收到附件" });
    const { container } = renderView();
    const file = new File(["alpha line\nbeta line"], "notes.md", { type: "text/markdown" });
    expect(file.size).toBeGreaterThan(0);
    attachFiles([file]);

    await waitFor(() => expect(qa(".ai-attachment-chip")).toHaveLength(1));
    const chip = q(".ai-attachment-chip")!;
    expect(chip.getAttribute("title")).toBe("notes.md");
    expect(q(".ai-attachment-chip-name")!.textContent).toBe("notes.md");
    expect(q(".ai-attachment-chip-name")!.getAttribute("title")).toBe("notes.md");
    const removeBtn = q<HTMLButtonElement>(".ai-attachment-remove")!;
    expect(removeBtn.getAttribute("aria-label")).toBe("移除附件 notes.md");
    expect(q<HTMLInputElement>('input[type="file"]')!.value).toBe("");
    expect(q(".ai-error")).toBeNull();

    // 仅附件无文字也可发送
    const sendBtn = q<HTMLButtonElement>(".ai-send-btn")!;
    expect(sendBtn.disabled).toBe(false);
    fireEvent.click(sendBtn);
    await waitFor(() => expect(apiMock.chatWithAI).toHaveBeenCalledTimes(1));
    const req = apiMock.chatWithAI.mock.calls[0]![0];
    expect(req.messages[0]).toEqual({ role: "user", content: "【附件：notes.md】\nalpha line\nbeta line\n" });
    expect(req.reasoningEffort).toBe("");

    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));
    // 用户气泡展示附件名，界面不把附件正文冒充用户原文
    expect(q(".ai-message-user .ai-message-attachment")!.textContent).toBe("notes.md");
    expect(q(".ai-message-user .ai-bubble-content")!.textContent).toBe("");
    // 发送成功后附件清空，不写 localStorage / 日志
    await waitFor(() => expect(qa(".ai-attachment-chip")).toHaveLength(0));
    expect(q(".ai-attachment-chips")).toBeNull();
    expect(sendBtn.disabled).toBe(true);
    expect(localStorage.getItem("cs.aiConversations") ?? "").toContain("notes.md");
    expect(localStorage.getItem("cs.settings") ?? "").not.toContain("alpha line");
    expect(container.textContent).not.toContain("alpha line");
  });

  it("附件 + 用户问题：附件上下文排在问题前；多轮历史沿用 apiContent；用户气泡保留原文与附件名", async () => {
    chatProvider();
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "第一轮回复" }).mockResolvedValueOnce({ content: "第二轮回复" });
    renderView();
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;

    attachFiles([new File(["AAA content"], "a.txt", { type: "text/plain" })]);
    await waitFor(() => expect(qa(".ai-attachment-chip")).toHaveLength(1));
    fireEvent.change(textarea, { target: { value: "请看第一个附件" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(apiMock.chatWithAI).toHaveBeenCalledTimes(1));
    const firstContent = apiMock.chatWithAI.mock.calls[0]![0].messages[0].content as string;
    expect(firstContent.startsWith("【附件：a.txt】\nAAA content\n")).toBe(true);
    expect(firstContent).toContain("请看第一个附件");
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));
    expect(q(".ai-message-user .ai-bubble-content")!.textContent).toBe("请看第一个附件");
    expect(q(".ai-message-user .ai-message-attachment")!.textContent).toBe("a.txt");
    await waitFor(() => expect(qa(".ai-attachment-chip")).toHaveLength(0));

    // 第二轮：新附件 + 新问题；历史第一条 user 仍使用带附件上下文的 apiContent
    attachFiles([new File(["BBB content"], "b.json", { type: "application/json" })]);
    await waitFor(() => expect(qa(".ai-attachment-chip")).toHaveLength(1));
    fireEvent.change(textarea, { target: { value: "再看第二个" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(apiMock.chatWithAI).toHaveBeenCalledTimes(2));
    const secondCallMessages = apiMock.chatWithAI.mock.calls[1]![0].messages as Array<{ role: string; content: string }>;
    expect(secondCallMessages).toHaveLength(3);
    expect(secondCallMessages[0]!.role).toBe("user");
    expect(secondCallMessages[0]!.content.startsWith("【附件：a.txt】\nAAA content\n")).toBe(true);
    expect(secondCallMessages[0]!.content).toContain("请看第一个附件");
    expect(secondCallMessages[1]).toEqual({ role: "assistant", content: "第一轮回复" });
    expect(secondCallMessages[2]!.role).toBe("user");
    expect(secondCallMessages[2]!.content.startsWith("【附件：b.json】\nBBB content\n")).toBe(true);
    expect(secondCallMessages[2]!.content).toContain("再看第二个");
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(2));
    const userBubbles = qa(".ai-message-user .ai-bubble-content");
    expect(userBubbles[1]!.textContent).toBe("再看第二个");
    expect(qa(".ai-message-user")[1]!.querySelector(".ai-message-attachment")!.textContent).toBe("b.json");
  });

  it("移除附件与清空对话：移除后 chip 消失；清空对话同时清空消息、错误与附件并重置文件 input", async () => {
    chatProvider();
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "ok" });
    renderView();
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: "先发一条" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));

    attachFiles([new File(["one"], "one.txt", { type: "text/plain" }), new File(["two"], "two.txt", { type: "text/plain" })]);
    await waitFor(() => expect(qa(".ai-attachment-chip")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "移除附件 one.txt" }));
    expect(qa(".ai-attachment-chip")).toHaveLength(1);
    expect(qa(".ai-attachment-chip-name")[0]!.textContent).toBe("two.txt");

    const input = q<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "value", { configurable: true, writable: true, value: "C:\\fakepath\\two.txt" });
    fireEvent.click(q<HTMLButtonElement>(".ai-clear-btn")!);
    expect(qa(".ai-message")).toHaveLength(0);
    expect(q(".ai-attachment-chips")).toBeNull();
    expect(q(".ai-error")).toBeNull();
    expect(input.value).toBe("");
    expect(q<HTMLButtonElement>(".ai-send-btn")!.disabled).toBe(true);
    expect(q(".ai-welcome")).toBeTruthy();
  });

  it("发送失败保留附件并把原文退回输入框，重试成功后清空附件；失败请求同样带附件上下文", async () => {
    chatProvider();
    apiMock.chatWithAI.mockRejectedValueOnce(new Error("HTTP 500: upstream down")).mockResolvedValueOnce({ content: "重试成功" });
    renderView();
    attachFiles([new File(["retry body"], "retry.txt", { type: "text/plain" })]);
    await waitFor(() => expect(qa(".ai-attachment-chip")).toHaveLength(1));
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: "请重试" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-send-btn")!);

    await waitFor(() => expect(q(".ai-error")).toBeTruthy());
    expect(q(".ai-error-text")!.textContent).toBe("HTTP 500: upstream down");
    expect(qa(".ai-message-user")).toHaveLength(0);
    expect(textarea.value).toBe("请重试");
    expect(qa(".ai-attachment-chip")).toHaveLength(1);
    expect(q(".ai-attachment-chip-name")!.textContent).toBe("retry.txt");
    expect(apiMock.chatWithAI.mock.calls[0]![0].messages[0].content).toContain("【附件：retry.txt】\nretry body\n");
    expect(apiMock.chatWithAI.mock.calls[0]![0].messages[0].content).toContain("请重试");

    fireEvent.click(q<HTMLButtonElement>(".ai-send-btn")!);
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));
    expect(apiMock.chatWithAI).toHaveBeenCalledTimes(2);
    expect(apiMock.chatWithAI.mock.calls[1]![0].messages[0].content).toContain("【附件：retry.txt】\nretry body\n");
    await waitFor(() => expect(qa(".ai-attachment-chip")).toHaveLength(0));
    expect(textarea.value).toBe("");
  });

  it("附件校验：不支持的二进制/空文件/超单文件 256KB/读取失败都给出可见错误并保留空列表；最多 5 个、总大小 512KB 被拒", async () => {
    chatProvider();
    renderView();

    // 不支持的类型
    attachFiles([new File(["hello"], "data.bin", { type: "application/octet-stream" })]);
    await waitFor(() => expect(q(".ai-error-text")?.textContent).toContain("不支持的文件类型：data.bin"));
    expect(q(".ai-error")!.getAttribute("role")).toBe("alert");
    expect(qa(".ai-attachment-chip")).toHaveLength(0);
    expect(q<HTMLInputElement>('input[type="file"]')!.value).toBe("");

    // 空文件
    attachFiles([new File([""], "empty.txt", { type: "text/plain" })]);
    await waitFor(() => expect(q(".ai-error-text")?.textContent).toContain("文件 empty.txt 为空"));
    expect(qa(".ai-attachment-chip")).toHaveLength(0);

    // 含 NUL 的二进制内容
    attachFiles([new File(["abc\u0000def"], "weird.txt", { type: "text/plain" })]);
    await waitFor(() => expect(q(".ai-error-text")?.textContent).toContain("二进制文件"));
    expect(qa(".ai-attachment-chip")).toHaveLength(0);

    // 超单文件 256KB
    attachFiles([new File(["a".repeat(256 * 1024 + 1)], "big.txt", { type: "text/plain" })]);
    await waitFor(() => expect(q(".ai-error-text")?.textContent).toContain("超过单文件 256KB 上限"));
    expect(qa(".ai-attachment-chip")).toHaveLength(0);

    // 读取失败：展示 errorText 原因
    const broken = new File(["x"], "broken.txt", { type: "text/plain" });
    Object.defineProperty(broken, "text", { value: () => Promise.reject(new Error("disk read failed")) });
    attachFiles([broken]);
    await waitFor(() => expect(q(".ai-error-text")?.textContent).toContain("读取文件 broken.txt 失败：disk read failed"));
    expect(qa(".ai-attachment-chip")).toHaveLength(0);

    // 最多 5 个：一次选 6 个，只收前 5 个并提示上限
    attachFiles(Array.from({ length: 6 }, (_, index) => new File([`file ${index}`], `n${index}.txt`, { type: "text/plain" })));
    await waitFor(() => expect(qa(".ai-attachment-chip")).toHaveLength(5));
    expect(q(".ai-error-text")!.textContent).toContain("最多只能添加 5 个附件");
    expect(qa(".ai-attachment-chip-name").map((node) => node.textContent)).toEqual(["n0.txt", "n1.txt", "n2.txt", "n3.txt", "n4.txt"]);

    // 已经有 5 个时再选一个仍被拒
    attachFiles([new File(["extra"], "n6.txt", { type: "text/plain" })]);
    await waitFor(() => expect(q(".ai-error-text")?.textContent).toContain("最多只能添加 5 个附件"));
    expect(qa(".ai-attachment-chip")).toHaveLength(5);
  });

  it("附件总大小上限 512KB：累计将超过上限的文件被拒并提示，已接受的小文件保留", async () => {
    chatProvider();
    renderView();
    const part = (name: string) => new File(["a".repeat(200 * 1024)], name, { type: "text/plain" });
    attachFiles([part("p1.txt"), part("p2.txt"), part("p3.txt")]);
    await waitFor(() => expect(qa(".ai-attachment-chip")).toHaveLength(2));
    expect(q(".ai-error-text")!.textContent).toContain("添加 p3.txt 后附件总大小将超过 512KB 上限");
    expect(qa(".ai-attachment-chip-name").map((node) => node.textContent)).toEqual(["p1.txt", "p2.txt"]);
    expect(q<HTMLInputElement>('input[type="file"]')!.value).toBe("");
  });
});

describe("AiAssistantView 模型与推理档位", () => {
  it("推理菜单由当前模型配置驱动：默认 off 显示关闭思考，菜单仅列 off/low/medium/high 且无旧内置三档；对话请求传 reasoningEffort 空串", async () => {
    chatProvider();
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "默认回复" }).mockResolvedValueOnce({ content: "low 回复" });
    renderView();

    const trigger = q<HTMLButtonElement>(".ai-composer-thinking")!;
    expect(trigger.disabled).toBe(false);
    expect(trigger.textContent).toContain("关闭思考");
    expect(trigger.getAttribute("data-reasoning-label")).toBe("off");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    openThinkingMenu();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const menu = q(".ai-thinking-menu")!;
    expect(menu.getAttribute("role")).toBe("menu");
    expect(menu.getAttribute("aria-label")).toBe("推理等级 · chat-model");
    expect(menu.querySelector(".ai-composer-menu-label")!.textContent).toBe("推理等级 · chat-model");
    const options = qa<HTMLButtonElement>('.ai-thinking-menu [role="menuitemradio"]');
    expect(options.map((item) => item.getAttribute("aria-label"))).toEqual(["off", "low", "medium", "high"]);
    expect(options.map((item) => item.getAttribute("aria-checked"))).toEqual(["true", "false", "false", "false"]);
    expect(menu.textContent).toContain("不发送参数");
    expect(menu.textContent).toContain("API 参数：low");
    // 旧内置三档彻底消失
    expect(menu.textContent).not.toContain("自动思考");
    expect(menu.textContent).not.toContain("快速回答");
    expect(menu.textContent).not.toContain("深度思考");
    expect(screen.queryByRole("menuitemradio", { name: "自动思考" })).toBeNull();
    expect(screen.queryByRole("menuitemradio", { name: "快速回答" })).toBeNull();
    expect(screen.queryByRole("menuitemradio", { name: "深度思考" })).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(q(".ai-thinking-menu")).toBeNull();

    // 默认 off：apiValue 为空串，仍按契约传 reasoningEffort；不再发送 reasoningMode
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: "你好" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(apiMock.chatWithAI).toHaveBeenCalledTimes(1));
    const firstReq = apiMock.chatWithAI.mock.calls[0]![0];
    expect(firstReq).toEqual(
      expect.objectContaining({
        model: "chat-model",
        apiFormat: "openai-chat",
        permissionMode: "readonly",
        reasoningEffort: "",
      })
    );
    expect("reasoningMode" in firstReq).toBe(false);
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));

    // 选择 low 档位：保存到该模型的 reasoningSelections，按钮显示 label，下一次请求带 low
    chooseReasoningLevel("low");
    expect(loadSettings().ai.providers[0]!.reasoningSelections?.["chat-model"]).toBe("low");
    expect(q(".ai-composer-thinking")!.textContent).toContain("low");
    expect(q(".ai-composer-thinking")!.getAttribute("data-reasoning-label")).toBe("low");
    fireEvent.change(textarea, { target: { value: "再来一次" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(apiMock.chatWithAI).toHaveBeenCalledTimes(2));
    expect(apiMock.chatWithAI.mock.calls[1]![0].reasoningEffort).toBe("low");
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(2));
  });

  it("多模型与多服务：模型菜单列出每个服务下的全部模型（协议/输入类型）并可切换；各模型推理档位独立，禁用推理的模型显示无推理档位", async () => {
    const modelA = createAIModelConfig("model-a");
    modelA.inputTypes = ["text"];
    modelA.reasoningLevels = [
      { id: "a-off", label: "off", apiValue: "" },
      { id: "a-low", label: "low", apiValue: "low-a" },
    ];
    const modelB = createAIModelConfig("model-b");
    modelB.inputTypes = ["text", "image"];
    modelB.reasoningEnabled = false;
    modelB.reasoningLevels = [{ id: "b-high", label: "high", apiValue: "b-high" }];
    const modelC = createAIModelConfig("model-c");
    modelC.inputTypes = ["image"];
    modelC.reasoningLevels = [
      { id: "c-xhigh", label: "xhigh", apiValue: "xhigh-c" },
      { id: "c-high", label: "high", apiValue: "high-c" },
    ];
    const multi = seedProvider({
      name: "多模型服务",
      baseUrl: "https://multi.example.com/v1",
      model: "model-a",
      apiKey: "k",
      modelConfigs: [modelA, modelB, modelC],
    });
    const second = seedProvider({ name: "第二服务", baseUrl: "https://second.example.com/v1", model: "second-model" });
    setActiveAIProvider(multi.id);
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "ok" });
    renderView();

    expect(q(".ai-composer-model-name")!.textContent).toBe("model-a");
    expect(q(".ai-composer-model-provider")!.textContent).toBe("多模型服务");
    openModelMenu();
    const items = screen.getAllByRole("menuitemradio");
    expect(items).toHaveLength(4);
    expect(items.map((item) => item.querySelector(".ai-composer-menu-name")!.textContent)).toEqual([
      "多模型服务 · model-a",
      "多模型服务 · model-b",
      "多模型服务 · model-c",
      "第二服务 · second-model",
    ]);
    expect(items.map((item) => item.getAttribute("aria-checked"))).toEqual(["true", "false", "false", "false"]);
    expect(items[0]!.textContent).toContain("Chat");
    expect(items[0]!.textContent).toContain("文本");
    expect(items[1]!.textContent).toContain("文本");
    expect(items[1]!.textContent).toContain("图片");
    expect(items[2]!.textContent).toContain("图片");
    expect(items[3]!.textContent).toContain("Chat");
    // 模型菜单不再有底部设置入口/分隔线
    expect(q(".ai-model-open-config")).toBeNull();
    expect(q(".ai-model-open-params")).toBeNull();
    expect(q(".ai-composer-menu-divider")).toBeNull();
    expect(screen.queryAllByRole("menuitem")).toHaveLength(0);

    // 切到关闭推理的 model-b：推理按钮 disabled、显示无推理档位、点击不会展开菜单
    fireEvent.click(items[1]!);
    await waitFor(() => expect(q(".ai-composer-model-name")!.textContent).toBe("model-b"));
    expect(loadSettings().ai.providers.find((provider) => provider.id === multi.id)!.model).toBe("model-b");
    const thinking = q<HTMLButtonElement>(".ai-composer-thinking")!;
    expect(thinking.disabled).toBe(true);
    expect(thinking.textContent).toContain("无推理档位");
    expect(thinking.getAttribute("data-reasoning-label")).toBe("");
    fireEvent.click(thinking);
    expect(q(".ai-thinking-menu")).toBeNull();

    // 切到 model-c：菜单标题带 model-c，显示它自己的 xhigh/high 两档
    openModelMenu();
    fireEvent.click(screen.getAllByRole("menuitemradio").find((item) => item.textContent?.includes("多模型服务 · model-c"))!);
    await waitFor(() => expect(q(".ai-composer-model-name")!.textContent).toBe("model-c"));
    expect(thinking.disabled).toBe(false);
    expect(thinking.textContent).toContain("xhigh");
    openThinkingMenu();
    const thinkingMenu = q(".ai-thinking-menu")!;
    expect(thinkingMenu.getAttribute("aria-label")).toBe("推理等级 · model-c");
    const levelOptions = qa<HTMLButtonElement>('.ai-thinking-menu [role="menuitemradio"]');
    expect(levelOptions.map((item) => item.getAttribute("aria-label"))).toEqual(["xhigh", "high"]);
    expect(levelOptions.map((item) => item.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    expect(thinkingMenu.textContent).toContain("API 参数：xhigh-c");
    fireEvent.click(levelOptions[1]!);
    expect(q(".ai-composer-thinking")!.textContent).toContain("high");
    expect(q(".ai-composer-thinking")!.getAttribute("data-reasoning-label")).toBe("high");
    expect(loadSettings().ai.providers.find((provider) => provider.id === multi.id)!.reasoningSelections?.["model-c"]).toBe("c-high");

    // 发送请求：model-c + 该档位的 apiValue high-c
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: "复杂问题" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(apiMock.chatWithAI).toHaveBeenCalledTimes(1));
    expect(apiMock.chatWithAI.mock.calls[0]![0]).toEqual(expect.objectContaining({ model: "model-c", reasoningEffort: "high-c" }));
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));

    // 切到另一个服务的模型：active provider 与 active model 一并更新，推理菜单回到该模型自己的默认档位
    openModelMenu();
    fireEvent.click(screen.getAllByRole("menuitemradio").find((item) => item.textContent?.includes("第二服务 · second-model"))!);
    await waitFor(() => expect(q(".ai-composer-model-provider")!.textContent).toBe("第二服务"));
    expect(q(".ai-composer-model-name")!.textContent).toBe("second-model");
    expect(loadSettings().ai.activeProviderId).toBe(second.id);
    expect(loadSettings().ai.providers.find((provider) => provider.id === second.id)!.model).toBe("second-model");
    expect(q<HTMLButtonElement>(".ai-composer-thinking")!.disabled).toBe(false);
    expect(q(".ai-composer-thinking")!.textContent).toContain("关闭思考");
  });

  it("模型菜单不再显示 CC Switch 来源文案：仅协议 + 输入类型，保留服务名/模型名与切换；页面无任何设置入口/设置弹层", async () => {
    const codex = createAIModelConfig("gpt-5-codex");
    codex.inputTypes = ["text"];
    const vision = createAIModelConfig("vision-pro");
    vision.inputTypes = ["text", "image"];
    const provider = seedProvider({
      name: "中转服务",
      baseUrl: "https://relay.example.com/v1",
      model: "gpt-5-codex",
      protocol: "openai-responses",
      apiKey: "k",
      source: "cc-switch",
      sourceKey: "codex:1",
      sourceAppType: "codex",
      modelConfigs: [codex, vision],
    });
    setActiveAIProvider(provider.id);
    renderView();

    openModelMenu();
    const menu = q(".ai-model-menu")!;
    const items = screen.getAllByRole("menuitemradio");
    expect(items).toHaveLength(2);
    expect(items.map((item) => item.querySelector(".ai-composer-menu-name")!.textContent)).toEqual([
      "中转服务 · gpt-5-codex",
      "中转服务 · vision-pro",
    ]);
    expect(items[0]!.getAttribute("aria-checked")).toBe("true");
    expect(items[1]!.getAttribute("aria-checked")).toBe("false");
    expect(items[0]!.querySelector(".ai-composer-menu-desc")!.textContent).toBe("Responses · 文本");
    expect(items[1]!.querySelector(".ai-composer-menu-desc")!.textContent).toBe("Responses · 文本 · 图片");
    expect(menu.textContent).not.toContain("CC Switch");
    expect(menu.textContent).not.toContain("来自 CC Switch");
    expect(menu.textContent).not.toContain("Codex");
    expect(menu.textContent).not.toContain("AI 配置…");
    expect(menu.textContent).not.toContain("AI 参数…");
    expect(q(".ai-model-open-config")).toBeNull();
    expect(q(".ai-model-open-params")).toBeNull();
    expect(q(".ai-composer-menu-divider")).toBeNull();
    expect(menu.querySelectorAll('[role="menuitem"]')).toHaveLength(0);
    expect(screen.queryByRole("menuitem", { name: /AI 配置/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /AI 参数/ })).toBeNull();
    // 页头无设置入口、无设置弹层
    expect(q(".ai-open-settings-btn")).toBeNull();
    expect(q(".ai-open-params-btn")).toBeNull();
    expect(q(".modal-overlay")).toBeNull();

    // 选择第二个模型切换当前模型并关闭菜单；对话请求使用 provider.protocol 作为 apiFormat
    fireEvent.click(items[1]!);
    expect(q(".ai-model-menu")).toBeNull();
    await waitFor(() => expect(q(".ai-composer-model-name")!.textContent).toBe("vision-pro"));
    expect(loadSettings().ai.providers[0]!.model).toBe("vision-pro");
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "ok" });
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: "你好" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(apiMock.chatWithAI).toHaveBeenCalledTimes(1));
    expect(apiMock.chatWithAI.mock.calls[0]![0]).toEqual(
      expect.objectContaining({ model: "vision-pro", apiFormat: "openai-responses", reasoningEffort: "" })
    );
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));
  });
});

describe("AiAssistantView 思考内容与 Markdown 显示", () => {
  async function sendAndWait(text: string, assistantCount: number): Promise<void> {
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: text } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(assistantCount));
  }

  it("splitThinkContent：提取大小写不敏感、多个/跨行 think 块并从最终正文移除；纯正文保持原样", () => {
    expect(splitThinkContent("纯正文 **不变**")).toEqual({ content: "纯正文 **不变**", reasoning: "" });
    expect(splitThinkContent("前<think>思考一</think>后")).toEqual({ content: "前后", reasoning: "思考一" });
    expect(splitThinkContent("<THINK>第一行\n第二行</THINK>\n\n<think>第二个想法</think>\n\n最终正文")).toEqual({
      content: "最终正文",
      reasoning: "第一行\n第二行\n\n第二个想法",
    });
    expect(splitThinkContent("<think>只有思考</think>")).toEqual({ content: "", reasoning: "只有思考" });
    expect(splitThinkContent("没有闭合 <think>不算提取")).toEqual({ content: "没有闭合 <think>不算提取", reasoning: "" });
  });

  it("result.reasoningContent：上方显示默认收起的思考过程区，点击展开/收起并更新 aria-expanded，内容不混入最终回答且不落盘", async () => {
    chatProvider();
    const reasoning = "先分析配置 THOUGHT_ALPHA_SECRET\n再给出最终结论";
    apiMock.chatWithAI.mockResolvedValueOnce({
      content: "最终 **答复** ANSWER_BODY_SECRET",
      reasoningContent: reasoning,
    });
    renderView();
    await sendAndWait("问题一", 1);

    const bubble = q(".ai-message-assistant .ai-bubble")!;
    const thinking = bubble.querySelector(".ai-thinking") as HTMLElement;
    expect(thinking).toBeTruthy();
    expect(thinking.querySelector(".ai-thinking-title")!.textContent).toBe("思考过程");
    expect(thinking.querySelector(".ai-thinking-icon svg")).toBeTruthy();
    expect(thinking.querySelector(".ai-thinking-chevron")).toBeTruthy();
    const toggle = thinking.querySelector<HTMLButtonElement>(".ai-thinking-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("title")).toBe("展开思考过程");
    expect(toggle.getAttribute("aria-controls")).toBeTruthy();
    expect(thinking.querySelector(".ai-thinking-count")!.textContent).toBe(`${Array.from(reasoning).length} 字`);
    // 默认收起：原文不在可见 DOM 中，也不占内容
    const bodyId = toggle.getAttribute("aria-controls")!;
    expect(document.getElementById(bodyId)!.hidden).toBe(true);
    expect(thinking.querySelector(".ai-thinking-body")).toBeNull();
    expect(bubble.textContent).not.toContain("THOUGHT_ALPHA_SECRET");
    // 最终回答用 Markdown 渲染，思考不混入正文
    const answer = bubble.querySelector(".ai-bubble-content-assistant")!;
    expect(answer.querySelector("strong")!.textContent).toBe("答复");
    expect(answer.textContent).toBe("最终 答复 ANSWER_BODY_SECRET");
    expect(answer.textContent).not.toContain("先分析配置");

    // 点击展开：aria-expanded/标题提示切换，原文保留换行
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("title")).toBe("收起思考过程");
    expect(thinking.classList.contains("is-open")).toBe(true);
    const body = thinking.querySelector(".ai-thinking-body") as HTMLElement;
    expect(body.id).toBe(bodyId);
    expect(body.getAttribute("role")).toBe("region");
    expect(body.getAttribute("aria-label")).toBe("思考过程");
    expect(body.textContent).toBe(reasoning);
    expect(body.textContent).toContain("\n");
    expect(answer.textContent).not.toContain("THOUGHT_ALPHA_SECRET");
    // 思考与回答写入会话历史存储，不进入设置文件
    expect(localStorage.getItem("cs.aiConversations") ?? "").toContain("THOUGHT_ALPHA_SECRET");
    expect(localStorage.getItem("cs.aiConversations") ?? "").toContain("ANSWER_BODY_SECRET");
    expect(localStorage.getItem("cs.settings") ?? "").not.toContain("THOUGHT_ALPHA_SECRET");

    // 再点击收起
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("title")).toBe("展开思考过程");
    expect(thinking.querySelector(".ai-thinking-body")).toBeNull();
    expect(bubble.textContent).not.toContain("THOUGHT_ALPHA_SECRET");

    // 第二条消息的思考区独立展开
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "第二条回答", reasoningContent: "第二条思考" });
    await sendAndWait("问题二", 2);
    const assistantMessages = qa(".ai-message-assistant:not(.ai-message-pending)");
    const firstToggle = assistantMessages[0]!.querySelector<HTMLButtonElement>(".ai-thinking-toggle")!;
    const secondToggle = assistantMessages[1]!.querySelector<HTMLButtonElement>(".ai-thinking-toggle")!;
    expect(assistantMessages[1]!.querySelector(".ai-thinking-count")!.textContent).toBe("5 字");
    fireEvent.click(secondToggle);
    expect(secondToggle.getAttribute("aria-expanded")).toBe("true");
    expect(firstToggle.getAttribute("aria-expanded")).toBe("false");
    expect(assistantMessages[0]!.querySelector(".ai-thinking-body")).toBeNull();
    expect(assistantMessages[1]!.querySelector(".ai-thinking-body")!.textContent).toBe("第二条思考");
    fireEvent.click(firstToggle);
    expect(firstToggle.getAttribute("aria-expanded")).toBe("true");
    expect(secondToggle.getAttribute("aria-expanded")).toBe("true");
    expect(assistantMessages[0]!.querySelector(".ai-thinking-body")!.textContent).toBe(reasoning);
  });

  it("无 reasoning 不渲染思考区；正文 <think> 块被提取并从最终回答移除，与 reasoningContent 合并去重；仅有 think 时显示空回答 fallback 且仍可展开思考", async () => {
    chatProvider();
    apiMock.chatWithAI
      .mockResolvedValueOnce({
        content: "<THINK>正文内思考\n第二行</THINK>\n\n最终 **正文**",
        reasoningContent: "服务端思考",
      })
      .mockResolvedValueOnce({ content: "<think>重复思考</think>最终答复", reasoningContent: "重复思考" })
      .mockResolvedValueOnce({ content: "<think>只有思考内容</think>" })
      .mockResolvedValueOnce({ content: "没有思考的回答" });
    renderView();

    await sendAndWait("第一问", 1);
    let assistantMessages = qa(".ai-message-assistant:not(.ai-message-pending)");
    const first = assistantMessages[0]!;
    expect(first.querySelector(".ai-bubble-content-assistant")!.textContent).toBe("最终 正文");
    expect(first.querySelector(".ai-bubble-content-assistant strong")!.textContent).toBe("正文");
    expect(first.querySelector(".ai-bubble-content")!.textContent).not.toContain("think");
    expect(first.querySelector(".ai-bubble-content")!.textContent).not.toContain("正文内思考");
    expect(first.querySelector(".ai-bubble-content")!.textContent).not.toContain("服务端思考");
    const toggle = first.querySelector<HTMLButtonElement>(".ai-thinking-toggle")!;
    fireEvent.click(toggle);
    expect(first.querySelector(".ai-thinking-body")!.textContent).toBe("服务端思考\n\n正文内思考\n第二行");

    // 相同文本去重，只保留一份
    await sendAndWait("第二问", 2);
    assistantMessages = qa(".ai-message-assistant:not(.ai-message-pending)");
    const second = assistantMessages[1]!;
    expect(second.querySelector(".ai-bubble-content-assistant")!.textContent).toBe("最终答复");
    fireEvent.click(second.querySelector<HTMLButtonElement>(".ai-thinking-toggle")!);
    expect(second.querySelector(".ai-thinking-body")!.textContent).toBe("重复思考");
    expect(second.querySelector(".ai-bubble-content")!.textContent).not.toContain("<think>");

    // 仅 think 无最终正文：显示 emptyReply fallback，但思考仍可展开
    await sendAndWait("第三问", 3);
    assistantMessages = qa(".ai-message-assistant:not(.ai-message-pending)");
    const third = assistantMessages[2]!;
    expect(third.querySelector(".ai-bubble-content-assistant")!.textContent).toBe("（AI 返回了空内容）");
    expect(third.querySelector(".ai-bubble-content-assistant")!.textContent).not.toContain("只有思考内容");
    const thirdToggle = third.querySelector<HTMLButtonElement>(".ai-thinking-toggle")!;
    expect(thirdToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(thirdToggle);
    expect(third.querySelector(".ai-thinking-body")!.textContent).toBe("只有思考内容");
    expect(third.querySelector(".ai-bubble-content-assistant")!.textContent).toBe("（AI 返回了空内容）");

    // 无 reasoning 的助手消息不渲染思考区
    await sendAndWait("第四问", 4);
    assistantMessages = qa(".ai-message-assistant:not(.ai-message-pending)");
    const fourth = assistantMessages[3]!;
    expect(fourth.querySelector(".ai-bubble-content-assistant")!.textContent).toBe("没有思考的回答");
    expect(fourth.querySelector(".ai-thinking")).toBeNull();
    expect(fourth.querySelector(".ai-thinking-toggle")).toBeNull();
  });

  it("对话气泡中的助手回答实际渲染 Markdown（标题/粗体/行内代码/列表/代码块/表格/链接）；用户消息保持纯文本不渲染 HTML", async () => {
    chatProvider();
    const markdown = [
      "# 报告标题",
      "",
      "这是 **重点** 与 `inline`，以及 [链接](https://example.com/docs)。",
      "",
      "- 条目一",
      "- 条目二",
      "",
      "```js",
      "const value = 1;",
      "```",
      "",
      "| 列A | 列B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      '<img src=x onerror="window.xss=1">',
    ].join("\n");
    apiMock.chatWithAI.mockResolvedValueOnce({ content: markdown });
    renderView();
    const userText = "**用户原文** <script>alert(1)</script>";
    await sendAndWait(userText, 1);

    // 用户消息：纯文本，不渲染 Markdown/HTML
    const userBubble = q(".ai-message-user .ai-bubble-content")!;
    expect(userBubble.textContent).toBe(userText);
    expect(userBubble.querySelector("strong")).toBeNull();
    expect(userBubble.querySelector("script")).toBeNull();

    // 助手消息：实际 Markdown DOM
    const assistant = q(".ai-message-assistant:not(.ai-message-pending)")!;
    const md = assistant.querySelector(".ai-bubble-content-assistant .md-view")!;
    expect(md).toBeTruthy();
    expect(md.querySelector("h1")!.textContent).toBe("报告标题");
    expect(md.querySelector("p strong")!.textContent).toBe("重点");
    expect(md.querySelector("code.md-inline-code")!.textContent).toBe("inline");
    expect(Array.from(md.querySelectorAll("ul.md-list li")).map((li) => li.textContent)).toEqual(["条目一", "条目二"]);
    const pre = md.querySelector("pre.md-code-pre")!;
    expect(pre.textContent).toBe("const value = 1;");
    expect(pre.getAttribute("role")).toBe("region");
    expect(pre.getAttribute("tabindex")).toBe("0");
    expect(md.querySelector(".md-code-head .md-code-lang")!.textContent).toBe("js");
    expect(md.querySelector("table.md-table thead th")!.textContent).toBe("列A");
    expect(Array.from(md.querySelectorAll("table.md-table tbody td")).map((td) => td.textContent)).toEqual(["1", "2"]);
    const link = md.querySelector("a.md-link") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("https://example.com/docs");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    // 原始 HTML 只作为文本，不产生真实元素；Markdown 标记不在可见文本里裸露
    expect(md.querySelector("img")).toBeNull();
    expect(md.textContent).toContain('<img src=x onerror="window.xss=1">');
    expect(md.textContent).not.toContain("**重点**");
    expect(md.textContent).not.toContain("# 报告标题");
  });
});

describe("AiAssistantView 工具循环与写操作确认", () => {
  function builtinTool(name: string, overrides: Partial<AIBuiltinTool> = {}): AIBuiltinTool {
    return {
      name,
      title: overrides.title ?? name,
      description: overrides.description ?? `${name} description`,
      permission: overrides.permission ?? "readonly",
      category: overrides.category ?? "test",
      handler: overrides.handler ?? "test",
      requiresConfirmation: overrides.requiresConfirmation ?? false,
      auditKind: overrides.auditKind ?? "test",
      inputSchema: overrides.inputSchema ?? { type: "object", properties: {} },
    };
  }

  function catalogWith(tools: AIBuiltinTool[], permission = "readonly") {
    return { permission, systemPrompt: "", prompts: [], skills: [], tools };
  }

  async function sendAndWait(text: string, assistantCount: number): Promise<void> {
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: text } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(assistantCount));
  }

  it("无工具/空清单不传 tools 字段；catalog 失败按普通聊天降级；只把当前权限允许的工具映射进 tools", async () => {
    chatProvider();
    apiMock.chatWithAI
      .mockResolvedValueOnce({ content: "普通回答" })
      .mockResolvedValueOnce({ content: "降级回答" })
      .mockResolvedValueOnce({ content: "带工具回答" });
    renderView();

    await sendAndWait("第一问", 1);
    expect(apiMock.getAIBuiltinCatalog).toHaveBeenCalledWith("readonly");
    const firstReq = apiMock.chatWithAI.mock.calls[0]![0];
    expect(firstReq.permissionMode).toBe("readonly");
    expect("tools" in firstReq).toBe(false);

    // catalog 失败：不阻断聊天，不显示错误
    apiMock.getAIBuiltinCatalog.mockRejectedValueOnce(new Error("catalog unavailable"));
    await sendAndWait("第二问", 2);
    expect(apiMock.chatWithAI).toHaveBeenCalledTimes(2);
    const secondReq = apiMock.chatWithAI.mock.calls[1]![0];
    expect("tools" in secondReq).toBe(false);
    expect(q(".ai-error")).toBeNull();
    expect(qa(".ai-message-assistant:not(.ai-message-pending)")[1]!.textContent).toContain("降级回答");

    // 只读权限下即使 catalog 混入写工具，也只下发 allowed 的只读工具定义
    const readTool = builtinTool("read_connections", {
      title: "读取连接",
      description: "List connections",
      permission: "readonly",
      inputSchema: { type: "object", properties: { limit: { type: "number" } } },
    });
    const writeTool = builtinTool("update_connection", { title: "更新连接", permission: "full", requiresConfirmation: true });
    executorMock.isAIToolAllowed.mockImplementation((name: string, permission: string) =>
      permission === "readonly" ? name === "read_connections" : true
    );
    apiMock.getAIBuiltinCatalog.mockResolvedValueOnce(catalogWith([readTool, writeTool]));
    await sendAndWait("第三问", 3);
    const thirdReq = apiMock.chatWithAI.mock.calls[2]![0];
    expect(thirdReq.tools).toEqual([{ name: "read_connections", description: "List connections", inputSchema: readTool.inputSchema }]);
    expect(apiMock.getAIBuiltinCatalog.mock.calls.at(-1)).toEqual(["readonly"]);
  });

  it("只读工具自动执行：assistant toolCalls 与 role=tool 结果进入下一轮；trace/思考/最终 Markdown 显示，不落盘，清空对话清理 trace", async () => {
    const readTool = builtinTool("list_connections", { title: "读取连接列表", description: "List connections" });
    apiMock.getAIBuiltinCatalog.mockResolvedValue(catalogWith([readTool]));
    const firstToolCall = { id: "call_1", name: "list_connections", arguments: '{"limit":3}' };
    apiMock.chatWithAI
      .mockResolvedValueOnce({
        content: "我先查一下连接 TRACE_NOTE_SECRET",
        reasoningContent: "调用前的思考",
        toolCalls: [firstToolCall],
      })
      .mockResolvedValueOnce({
        content: "共有 **2** 个连接",
        reasoningContent: "FINAL_THOUGHT_SECRET",
      });
    const toolResultContent = JSON.stringify({ ok: true, data: { count: 2 } });
    executorMock.executeAITool.mockResolvedValueOnce({ ok: true, content: toolResultContent, data: { count: 2 } });
    chatProvider();
    renderView();
    await sendAndWait("列出连接", 1);

    expect(apiMock.getAIBuiltinCatalog).toHaveBeenCalledWith("readonly");
    expect(apiMock.chatWithAI).toHaveBeenCalledTimes(2);
    expect(apiMock.chatWithAI.mock.calls[0]![0].tools).toEqual([
      { name: "list_connections", description: "List connections", inputSchema: readTool.inputSchema },
    ]);
    expect(executorMock.executeAITool).toHaveBeenCalledTimes(1);
    expect(executorMock.executeAITool).toHaveBeenCalledWith("list_connections", '{"limit":3}', "readonly", { confirmed: false });

    const secondReq = apiMock.chatWithAI.mock.calls[1]![0];
    expect(secondReq.tools).toHaveLength(1);
    expect(secondReq.messages).toEqual([
      { role: "user", content: "列出连接" },
      { role: "assistant", content: "我先查一下连接 TRACE_NOTE_SECRET", toolCalls: [firstToolCall] },
      { role: "tool", content: toolResultContent, toolCallId: "call_1", name: "list_connections" },
    ]);
    // 历史消息里 assistant toolCalls 与 tool 结果字段完整
    expect(secondReq.messages[1].toolCalls).toEqual([firstToolCall]);
    expect(secondReq.messages[2].toolCallId).toBe("call_1");
    expect(secondReq.messages[2].name).toBe("list_connections");

    const trace = q(".ai-tool-trace")!;
    expect(trace).toBeTruthy();
    expect(trace.getAttribute("aria-label")).toBe("工具调用记录");
    expect(trace.textContent).toContain("我先查一下连接 TRACE_NOTE_SECRET");
    expect(trace.textContent).toContain("已执行工具：读取连接列表");
    expect(trace.textContent).not.toContain('{"limit":3}');

    const finalMessage = q(".ai-message-assistant:not(.ai-message-pending)")!;
    expect(finalMessage.querySelector(".ai-bubble-content-assistant strong")!.textContent).toBe("2");
    const thinkingToggle = finalMessage.querySelector<HTMLButtonElement>(".ai-thinking-toggle")!;
    expect(thinkingToggle).toBeTruthy();
    fireEvent.click(thinkingToggle);
    const thinkingBody = finalMessage.querySelector(".ai-thinking-body")!.textContent ?? "";
    expect(thinkingBody).toContain("调用前的思考");
    expect(thinkingBody).toContain("FINAL_THOUGHT_SECRET");
    const storedConversationRaw = localStorage.getItem("cs.aiConversations") ?? "";
    expect(storedConversationRaw).toContain("TRACE_NOTE_SECRET");
    expect(storedConversationRaw).toContain("FINAL_THOUGHT_SECRET");
    expect(storedConversationRaw).toContain("调用前的思考");
    // 持久化只保留 trace 摘要：不保存原始工具结果正文与参数
    expect(storedConversationRaw).not.toContain(toolResultContent);
    expect(storedConversationRaw).not.toContain("list_connections");
    expect(localStorage.getItem("cs.settings") ?? "").not.toContain("FINAL_THOUGHT_SECRET");

    fireEvent.click(q(".ai-clear-btn")!);
    expect(q(".ai-tool-trace")).toBeNull();
    expect(q(".ai-message")).toBeNull();
    expect(q(".ai-tool-confirm")).toBeNull();
  });

  it("写工具待确认：显示非 modal 确认卡片、脱敏参数、不自动执行；点击确认后按顺序 confirmed:true 执行并继续下一轮 final", async () => {
    const updateTool = builtinTool("update_connection", {
      title: "更新连接",
      permission: "full",
      requiresConfirmation: true,
      description: "Update a connection",
    });
    const publishTool = builtinTool("publish_report", {
      title: "发布报告",
      permission: "readonly",
      requiresConfirmation: true,
      description: "Publish report",
    });
    apiMock.getAIBuiltinCatalog.mockResolvedValue(catalogWith([updateTool, publishTool], "full"));
    executorMock.isAIToolAllowed.mockReturnValue(true);
    const updateCall = {
      id: "write_1",
      name: "update_connection",
      arguments: '{"id":"conn-1","password":"TOP_SECRET_PASSWORD","name":"新名称"}',
    };
    const publishCall = { id: "write_2", name: "publish_report", arguments: '{"report":"daily"}' };
    apiMock.chatWithAI
      .mockResolvedValueOnce({ content: "准备修改", toolCalls: [updateCall, publishCall] })
      .mockResolvedValueOnce({ content: "全部完成" });
    const updateResult = JSON.stringify({ ok: true, updated: 1 });
    const publishResult = JSON.stringify({ ok: true, published: 1 });
    executorMock.executeAITool
      .mockResolvedValueOnce({ ok: true, content: updateResult, data: { updated: 1 } })
      .mockResolvedValueOnce({ ok: true, content: publishResult, data: { published: 1 } });
    chatProvider();
    updateAISettings({ permissionMode: "full" });
    renderView();
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: "更新并发布" } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });

    await waitFor(() => expect(q(".ai-tool-confirm")).toBeTruthy());
    expect(apiMock.getAIBuiltinCatalog).toHaveBeenCalledWith("full");
    expect(apiMock.chatWithAI).toHaveBeenCalledTimes(1);
    expect(executorMock.executeAITool).not.toHaveBeenCalled();
    expect(q(".modal")).toBeNull();
    expect(q(".modal-overlay")).toBeNull();
    // 等待确认期间发送保持 busy，composer/菜单/清空按钮禁用
    expect(q(".ai-message-pending")).toBeTruthy();
    expect(q(".ai-message-pending")!.textContent).toContain("等待确认执行写操作");
    expect(q<HTMLButtonElement>(".ai-send-btn")!.disabled).toBe(true);
    expect(q<HTMLButtonElement>(".ai-composer-permission")!.disabled).toBe(true);
    expect(q<HTMLButtonElement>(".ai-composer-model")!.disabled).toBe(true);
    expect(q<HTMLButtonElement>(".ai-composer-thinking")!.disabled).toBe(true);
    expect(q<HTMLButtonElement>(".ai-clear-btn")!.disabled).toBe(true);

    const card = q(".ai-tool-confirm")!;
    expect(card.getAttribute("role")).toBe("group");
    expect(card.getAttribute("aria-labelledby")).toBe("ai-tool-confirm-title");
    expect(card.querySelector("#ai-tool-confirm-title")!.textContent).toBe("AI 请求执行写操作");
    expect(card.textContent).toContain("更新连接");
    expect(card.textContent).toContain("update_connection");
    expect(card.textContent).toContain("发布报告");
    expect(card.textContent).toContain("publish_report");
    const summaries = Array.from(card.querySelectorAll(".ai-tool-confirm-summary")).map((el) => el.textContent ?? "");
    expect(summaries).toHaveLength(2);
    expect(summaries[0]).toContain('id="conn-1"');
    expect(summaries[0]).toContain("字段 password, name");
    expect(summaries[1]).toContain("顶层字段 report");
    expect(card.querySelector(".ai-tool-confirm-args-value")).toBeNull();
    const confirmScroll = card.querySelector<HTMLElement>(".ai-tool-confirm-scroll")!;
    expect(confirmScroll.getAttribute("role")).toBe("region");
    expect(confirmScroll.getAttribute("tabindex")).toBe("0");
    expect(confirmScroll.getAttribute("aria-label")).toBe("待确认操作列表（可滚动）");
    const argToggles = within(card).getAllByRole("button", { name: "查看参数" });
    expect(argToggles).toHaveLength(2);
    for (const toggle of argToggles) {
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(toggle.getAttribute("aria-controls")).toBeTruthy();
    }
    fireEvent.click(argToggles[0]!);
    expect(argToggles[0]!.getAttribute("aria-expanded")).toBe("true");
    const argsPre = card.querySelector<HTMLElement>(".ai-tool-confirm-args-value")!;
    expect(argsPre.getAttribute("role")).toBe("region");
    expect(argsPre.getAttribute("tabindex")).toBe("0");
    expect(argsPre.getAttribute("aria-label")).toBe("更新连接 的参数");
    expect(argsPre.textContent).toContain('"password": "***"');
    expect(argsPre.textContent).toContain('"name": "新名称"');
    expect(argsPre.textContent).not.toContain("TOP_SECRET_PASSWORD");
    expect(within(card).getByRole("button", { name: "收起参数" })).toBe(argToggles[0]);
    fireEvent.click(argToggles[0]!);
    expect(card.querySelector(".ai-tool-confirm-args-value")).toBeNull();
    expect(argToggles[0]!.getAttribute("aria-expanded")).toBe("false");
    expect(card.textContent).not.toContain("TOP_SECRET_PASSWORD");
    expect(executorMock.redactAIToolArgsForDisplay).toHaveBeenCalledWith("update_connection", {
      id: "conn-1",
      password: "TOP_SECRET_PASSWORD",
      name: "新名称",
    });
    expect(document.body.textContent).not.toContain("TOP_SECRET_PASSWORD");

    fireEvent.click(within(card).getByRole("button", { name: "确认执行" }));
    await waitFor(() => expect(apiMock.chatWithAI).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));
    expect(q(".ai-tool-confirm")).toBeNull();
    expect(executorMock.executeAITool).toHaveBeenCalledTimes(2);
    expect(executorMock.executeAITool.mock.calls[0]).toEqual(["update_connection", updateCall.arguments, "full", { confirmed: true }]);
    expect(executorMock.executeAITool.mock.calls[1]).toEqual(["publish_report", publishCall.arguments, "full", { confirmed: true }]);
    const secondReq = apiMock.chatWithAI.mock.calls[1]![0];
    expect(secondReq.messages).toEqual([
      { role: "user", content: "更新并发布" },
      { role: "assistant", content: "准备修改", toolCalls: [updateCall, publishCall] },
      { role: "tool", content: updateResult, toolCallId: "write_1", name: "update_connection" },
      { role: "tool", content: publishResult, toolCallId: "write_2", name: "publish_report" },
    ]);
    expect(q(".ai-tool-trace")!.textContent).toContain("已执行工具：更新连接");
    expect(q(".ai-tool-trace")!.textContent).toContain("已执行工具：发布报告");
    const finalMessage = q(".ai-message-assistant:not(.ai-message-pending)")!;
    expect(finalMessage.querySelector(".ai-bubble-content-assistant")!.textContent).toBe("全部完成");
    const storedAfterConfirm = localStorage.getItem("cs.aiConversations") ?? "";
    expect(storedAfterConfirm).toContain("准备修改");
    expect(storedAfterConfirm).toContain("全部完成");
    expect(localStorageDump()).not.toContain("TOP_SECRET_PASSWORD");
    expect(localStorage.getItem("cs.settings") ?? "").not.toContain("准备修改");
    // 等待确认状态清除后 composer 恢复
    expect(q<HTMLButtonElement>(".ai-composer-permission")!.disabled).toBe(false);
  });

  it("取消写操作：不调用 executeAITool，给每个写调用返回用户取消执行结果并继续下一轮 final", async () => {
    const updateTool = builtinTool("update_connection", { title: "更新连接", permission: "full", requiresConfirmation: true });
    apiMock.getAIBuiltinCatalog.mockResolvedValue(catalogWith([updateTool], "full"));
    const writeCall = { id: "cancel_1", name: "update_connection", arguments: '{"id":"conn-1","name":"不应写入"}' };
    apiMock.chatWithAI
      .mockResolvedValueOnce({ content: "", toolCalls: [writeCall] })
      .mockResolvedValueOnce({ content: "已取消，未执行修改" });
    chatProvider();
    updateAISettings({ permissionMode: "full" });
    renderView();
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: "取消这次修改" } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(q(".ai-tool-confirm")).toBeTruthy());
    expect(executorMock.executeAITool).not.toHaveBeenCalled();

    fireEvent.click(within(q(".ai-tool-confirm")!).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(apiMock.chatWithAI).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));
    expect(executorMock.executeAITool).not.toHaveBeenCalled();
    expect(q(".ai-tool-confirm")).toBeNull();
    const secondReq = apiMock.chatWithAI.mock.calls[1]![0];
    expect(secondReq.messages).toHaveLength(3);
    expect(secondReq.messages[1]).toEqual({ role: "assistant", content: "", toolCalls: [writeCall] });
    expect(secondReq.messages[2]).toEqual({
      role: "tool",
      content: JSON.stringify({ ok: false, error: "用户取消执行" }),
      toolCallId: "cancel_1",
      name: "update_connection",
    });
    expect(q(".ai-tool-trace")!.textContent).toContain("已取消工具：更新连接");
    expect(JSON.parse(secondReq.messages[2].content as string)).toEqual({ ok: false, error: "用户取消执行" });
    expect(qa(".ai-message-assistant:not(.ai-message-pending)")[0]!.textContent).toContain("已取消，未执行修改");
  });

  it("只读权限下模型幻觉返回写工具被拒：不弹确认卡片、不执行，拒绝结果回给模型继续最终回答", async () => {
    apiMock.getAIBuiltinCatalog.mockResolvedValue(catalogWith([], "readonly"));
    executorMock.isAIToolAllowed.mockReturnValue(false);
    const writeCall = { id: "bad_write", name: "update_connection", arguments: '{"id":"conn-1"}' };
    apiMock.chatWithAI
      .mockResolvedValueOnce({ content: "", toolCalls: [writeCall] })
      .mockResolvedValueOnce({ content: "当前只读，不能修改" });
    chatProvider();
    renderView();
    await sendAndWait("帮我改连接", 1);

    expect(apiMock.getAIBuiltinCatalog).toHaveBeenCalledWith("readonly");
    expect(executorMock.executeAITool).not.toHaveBeenCalled();
    expect(q(".ai-tool-confirm")).toBeNull();
    expect(apiMock.chatWithAI).toHaveBeenCalledTimes(2);
    const secondReq = apiMock.chatWithAI.mock.calls[1]![0];
    expect(secondReq.messages).toHaveLength(3);
    expect(secondReq.messages[1]).toEqual({ role: "assistant", content: "", toolCalls: [writeCall] });
    const toolMessage = secondReq.messages[2];
    expect(toolMessage.role).toBe("tool");
    expect(toolMessage.toolCallId).toBe("bad_write");
    expect(toolMessage.name).toBe("update_connection");
    const parsedResult = JSON.parse(toolMessage.content as string);
    expect(parsedResult.ok).toBe(false);
    expect(parsedResult.error).toContain("update_connection");
    expect(parsedResult.error).toContain("已拒绝执行");
    expect(q(".ai-tool-trace")!.textContent).toContain("已拒绝工具：update_connection");
    expect(q(".ai-message-assistant:not(.ai-message-pending)")!.textContent).toContain("当前只读，不能修改");
  });

  it("参数解析失败与工具执行失败都作为 tool 错误结果回给模型继续；不中断后续调用与最终回答", async () => {
    const tool = builtinTool("get_connection", { title: "读取连接", description: "Get connection" });
    apiMock.getAIBuiltinCatalog.mockResolvedValue(catalogWith([tool]));
    const badArgsCall = { id: "parse_bad", name: "get_connection", arguments: "{not-json" };
    const failCall = { id: "exec_fail", name: "get_connection", arguments: '{"id":"conn-1"}' };
    apiMock.chatWithAI
      .mockResolvedValueOnce({ content: "", toolCalls: [badArgsCall, failCall] })
      .mockResolvedValueOnce({ content: "工具执行有问题，但流程继续完成" });
    const failureContent = JSON.stringify({ ok: false, error: "boom" });
    executorMock.executeAITool.mockResolvedValueOnce({ ok: false, content: failureContent, error: "boom" });
    chatProvider();
    renderView();
    await sendAndWait("读取连接", 1);

    // 解析失败不调用 executor；仅合法参数那次调用一次
    expect(executorMock.executeAITool).toHaveBeenCalledTimes(1);
    expect(executorMock.executeAITool).toHaveBeenCalledWith("get_connection", '{"id":"conn-1"}', "readonly", { confirmed: false });
    const secondReq = apiMock.chatWithAI.mock.calls[1]![0];
    expect(secondReq.messages).toHaveLength(4);
    expect(secondReq.messages[2]).toMatchObject({ role: "tool", toolCallId: "parse_bad", name: "get_connection" });
    expect(JSON.parse(secondReq.messages[2].content as string).ok).toBe(false);
    expect(secondReq.messages[3]).toEqual({
      role: "tool",
      content: failureContent,
      toolCallId: "exec_fail",
      name: "get_connection",
    });
    const traceText = q(".ai-tool-trace")!.textContent ?? "";
    expect(traceText).toContain("工具调用失败：读取连接");
    expect(q(".ai-message-assistant:not(.ai-message-pending)")!.textContent).toContain("工具执行有问题，但流程继续完成");
  });

  it("工具循环最多 8 轮：每轮都返回 toolCalls 时停止并显示上限错误", async () => {
    const tool = builtinTool("list_connections", { title: "读取连接列表" });
    apiMock.getAIBuiltinCatalog.mockResolvedValue(catalogWith([tool]));
    executorMock.executeAITool.mockResolvedValue({ ok: true, content: '{"ok":true}' });
    let calls = 0;
    apiMock.chatWithAI.mockImplementation(async () => {
      calls += 1;
      return { content: "", toolCalls: [{ id: `loop_${calls}`, name: "list_connections", arguments: "{}" }] };
    });
    chatProvider();
    renderView();
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: "无限工具" } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(q(".ai-error")).toBeTruthy());

    expect(MAX_TOOL_ROUNDS).toBe(8);
    expect(apiMock.chatWithAI).toHaveBeenCalledTimes(8);
    expect(executorMock.executeAITool).toHaveBeenCalledTimes(8);
    expect(q(".ai-error")!.textContent).toContain("8");
    expect(q(".ai-error")!.textContent).toContain("工具调用轮次已达上限");
    expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(0);
    expect(q(".ai-message-pending")).toBeNull();
    expect(q<HTMLButtonElement>(".ai-composer-permission")!.disabled).toBe(false);
    expect(q(".ai-tool-confirm")).toBeNull();
  });

  it("多调用长参数：确认卡默认只显示紧凑摘要，逐项独立展开脱敏 JSON，确认按序执行原始参数且新一组展开态复位", async () => {
    const bindTool = builtinTool("bind_variable_to_connections", {
      title: "批量绑定全局变量",
      permission: "full",
      requiresConfirmation: true,
    });
    apiMock.getAIBuiltinCatalog.mockResolvedValue(catalogWith([bindTool], "full"));
    executorMock.redactAIToolArgsForDisplay.mockImplementation((_name: string, args: Record<string, unknown>) => {
      const redact = (value: unknown, parentSecret = false): unknown => {
        if (Array.isArray(value)) return value.map((item) => redact(item, false));
        if (!value || typeof value !== "object") return value;
        const record = value as Record<string, unknown>;
        const secretHere = parentSecret || record.secret === true;
        const out: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(record)) {
          const lower = key.toLowerCase();
          if (
            /^(password|privatekey|passphrase|accesskeysecret|securitytoken|apollotoken|consultoken|apikey|authorization)$/.test(lower) ||
            (lower === "value" && secretHere)
          ) {
            out[key] = item === "" ? "" : "***";
            continue;
          }
          out[key] = redact(item, false);
        }
        return out;
      };
      return redact(args) as Record<string, unknown>;
    });
    const bindingsOne = Array.from({ length: 20 }, (_, index) => ({
      connectionId: `conn-${index}`,
      fields: ["accessKeyId"],
    }));
    const bindingsTwo = Array.from({ length: 4 }, (_, index) => ({
      connectionId: `other-${index}`,
      fields: ["accessKeyId", "password"],
    }));
    const bindOne = {
      id: "bind_1",
      name: "bind_variable_to_connections",
      arguments: JSON.stringify({ variableKey: "access-id-prl", bindings: bindingsOne }),
    };
    const bindTwo = {
      id: "bind_2",
      name: "bind_variable_to_connections",
      arguments: JSON.stringify({ variableKey: "secret-token-var", bindings: bindingsTwo }),
    };
    const nextBind = {
      id: "bind_next",
      name: "bind_variable_to_connections",
      arguments: JSON.stringify({
        variableKey: "next-var",
        bindings: [{ connectionId: "next-1", fields: ["username"] }],
      }),
    };
    apiMock.chatWithAI
      .mockResolvedValueOnce({ content: "准备批量绑定", toolCalls: [bindOne, bindTwo] })
      .mockResolvedValueOnce({ content: "", toolCalls: [nextBind] })
      .mockResolvedValueOnce({ content: "全部完成" });
    chatProvider();
    updateAISettings({ permissionMode: "full" });
    renderView();
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: "批量绑定变量" } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(q(".ai-tool-confirm")).toBeTruthy());
    expect(executorMock.executeAITool).not.toHaveBeenCalled();

    const card = q(".ai-tool-confirm")!;
    expect(card.getAttribute("role")).toBe("group");
    expect(card.querySelector(".ai-tool-confirm-meta")!.textContent).toBe("2 个待确认操作 · 可展开查看参数");
    const summaries = qa(".ai-tool-confirm-summary").map((el) => el.textContent);
    expect(summaries).toEqual([
      'variableKey="access-id-prl" · 20 个连接 · 字段 accessKeyId',
      'variableKey="secret-token-var" · 4 个连接 · 字段 accessKeyId, password',
    ]);
    expect(card.textContent).not.toContain("conn-0");
    expect(card.textContent).not.toContain("other-3");
    expect(card.querySelector(".ai-tool-confirm-args-value")).toBeNull();
    expect(q(".ai-messages")).toBeTruthy();
    expect(q(".ai-messages")!.textContent).toContain("批量绑定变量");
    expect(q(".ai-composer-card")).toBeTruthy();
    expect(q<HTMLButtonElement>(".ai-send-btn")!.disabled).toBe(true);
    const scrollRegion = q<HTMLElement>(".ai-tool-confirm-scroll")!;
    expect(scrollRegion.getAttribute("role")).toBe("region");
    expect(scrollRegion.getAttribute("tabindex")).toBe("0");
    expect(scrollRegion.getAttribute("aria-label")).toBe("待确认操作列表（可滚动）");
    expect(scrollRegion.contains(q(".ai-tool-confirm-list"))).toBe(true);
    const actions = q(".ai-tool-confirm-actions")!;
    expect(scrollRegion.contains(actions)).toBe(false);
    expect(within(card).getByRole("button", { name: "确认执行" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "取消" })).toBeTruthy();

    const toggles = within(card).getAllByRole("button", { name: "查看参数" });
    expect(toggles).toHaveLength(2);
    expect(toggles[0]!.getAttribute("aria-expanded")).toBe("false");
    expect(toggles[1]!.getAttribute("aria-expanded")).toBe("false");
    expect(toggles[0]!.getAttribute("aria-controls")).not.toBe(toggles[1]!.getAttribute("aria-controls"));
    fireEvent.click(toggles[0]!);
    expect(toggles[0]!.getAttribute("aria-expanded")).toBe("true");
    const firstPre = q<HTMLElement>(".ai-tool-confirm-args-value")!;
    expect(firstPre.getAttribute("role")).toBe("region");
    expect(firstPre.getAttribute("tabindex")).toBe("0");
    expect(firstPre.getAttribute("aria-label")).toBe("批量绑定全局变量 的参数");
    expect(firstPre.id).toBe(toggles[0]!.getAttribute("aria-controls"));
    expect(firstPre.textContent).toContain('"variableKey": "access-id-prl"');
    expect(firstPre.textContent).toContain('"connectionId": "conn-19"');
    expect(qa(".ai-tool-confirm-args-value")).toHaveLength(1);
    expect(toggles[1]!.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggles[1]!);
    expect(toggles[1]!.getAttribute("aria-expanded")).toBe("true");
    expect(qa(".ai-tool-confirm-args-value")).toHaveLength(2);
    fireEvent.click(toggles[0]!);
    expect(toggles[0]!.getAttribute("aria-expanded")).toBe("false");
    expect(qa(".ai-tool-confirm-args-value")).toHaveLength(1);
    expect(q(".ai-tool-confirm-args-value")!.id).toBe(toggles[1]!.getAttribute("aria-controls"));

    fireEvent.click(within(card).getByRole("button", { name: "确认执行" }));
    await waitFor(() => expect(apiMock.chatWithAI).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(q(".ai-tool-confirm-summary")!.textContent).toContain("next-var"));
    expect(executorMock.executeAITool).toHaveBeenCalledTimes(2);
    expect(executorMock.executeAITool.mock.calls[0]).toEqual([
      "bind_variable_to_connections",
      bindOne.arguments,
      "full",
      { confirmed: true },
    ]);
    expect(executorMock.executeAITool.mock.calls[1]).toEqual([
      "bind_variable_to_connections",
      bindTwo.arguments,
      "full",
      { confirmed: true },
    ]);
    const nextCard = q(".ai-tool-confirm")!;
    expect(nextCard.querySelector(".ai-tool-confirm-meta")!.textContent).toBe("1 个待确认操作 · 可展开查看参数");
    expect(q(".ai-tool-confirm-summary")!.textContent).toBe('variableKey="next-var" · 1 个连接 · 字段 username');
    expect(nextCard.querySelector(".ai-tool-confirm-args-value")).toBeNull();
    const nextToggles = within(nextCard).getAllByRole("button", { name: "查看参数" });
    expect(nextToggles).toHaveLength(1);
    expect(nextToggles[0]!.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(within(nextCard).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(apiMock.chatWithAI).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));
    expect(q(".ai-tool-confirm")).toBeNull();
    expect(executorMock.executeAITool).toHaveBeenCalledTimes(2);
    expect(qa(".ai-message-assistant:not(.ai-message-pending)")[0]!.textContent).toContain("全部完成");
  });

  it("写工具摘要不泄露敏感值：upsert_connection_variable 不显示 value，未知工具只显示顶层 key/字符数，展开 JSON 仍脱敏", async () => {
    const upsertTool = builtinTool("upsert_connection_variable", {
      title: "保存变量",
      permission: "full",
      requiresConfirmation: true,
    });
    const unknownTool = builtinTool("custom_write", {
      title: "自定义写操作",
      permission: "full",
      requiresConfirmation: true,
    });
    apiMock.getAIBuiltinCatalog.mockResolvedValue(catalogWith([upsertTool, unknownTool], "full"));
    executorMock.redactAIToolArgsForDisplay.mockImplementation((name: string, args: Record<string, unknown>) => {
      const redacted: Record<string, unknown> = { ...args };
      if (name === "upsert_connection_variable" && redacted.secret === true) redacted.value = "***";
      if ("password" in redacted) redacted.password = "***";
      return redacted;
    });
    const upsertCall = {
      id: "upsert_1",
      name: "upsert_connection_variable",
      arguments: JSON.stringify({ key: "API_TOKEN", value: "SUPER_SECRET_VALUE", secret: true, description: "说明" }),
    };
    const unknownCall = {
      id: "custom_1",
      name: "custom_write",
      arguments: JSON.stringify({
        alpha: "visible",
        password: "UNKNOWN_SECRET_VALUE",
        beta: "x".repeat(240),
      }),
    };
    apiMock.chatWithAI
      .mockResolvedValueOnce({ content: "准备写变量", toolCalls: [upsertCall, unknownCall] })
      .mockResolvedValueOnce({ content: "完成" });
    chatProvider();
    updateAISettings({ permissionMode: "full" });
    renderView();
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: "保存密钥变量" } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(q(".ai-tool-confirm")).toBeTruthy());
    const card = q(".ai-tool-confirm")!;
    const summaries = qa(".ai-tool-confirm-summary").map((el) => el.textContent);
    expect(summaries[0]).toBe('key="API_TOKEN" · 敏感值已隐藏');
    expect(summaries[1]).toContain("顶层字段 alpha, password, beta");
    expect(summaries[1]).toContain("字符");
    expect(card.textContent).not.toContain("SUPER_SECRET_VALUE");
    expect(card.textContent).not.toContain("UNKNOWN_SECRET_VALUE");
    expect(card.textContent).not.toContain("x".repeat(30));
    const upsertToggle = within(card).getAllByRole("button", { name: "查看参数" })[0]!;
    fireEvent.click(upsertToggle);
    expect(q(".ai-tool-confirm-args-value")!.textContent).toContain('"value": "***"');
    expect(q(".ai-tool-confirm-args-value")!.textContent).not.toContain("SUPER_SECRET_VALUE");
    fireEvent.click(within(card).getAllByRole("button", { name: "查看参数" })[0]!);
    const pres = qa(".ai-tool-confirm-args-value");
    expect(pres).toHaveLength(2);
    expect(pres[1]!.textContent).toContain('"password": "***"');
    expect(pres[1]!.textContent).not.toContain("UNKNOWN_SECRET_VALUE");
    expect(document.body.textContent).not.toContain("SUPER_SECRET_VALUE");
    expect(document.body.textContent).not.toContain("UNKNOWN_SECRET_VALUE");
    fireEvent.click(within(card).getByRole("button", { name: "确认执行" }));
    await waitFor(() => expect(apiMock.chatWithAI).toHaveBeenCalledTimes(2));
    expect(executorMock.executeAITool).toHaveBeenCalledTimes(2);
    expect(executorMock.executeAITool.mock.calls[0]).toEqual([
      "upsert_connection_variable",
      upsertCall.arguments,
      "full",
      { confirmed: true },
    ]);
    expect(executorMock.executeAITool.mock.calls[1]).toEqual(["custom_write", unknownCall.arguments, "full", { confirmed: true }]);
  });

  it("确认卡 CSS 受控高度、内部滚动、固定 footer 与参数 pre 独立滚动规则存在，且消息区布局不受影响", () => {
    const css = readFileSync(join(process.cwd(), "src/components/AiAssistantView.css"), "utf8");
    const rule = (selector: string): string => {
      const start = css.indexOf(`${selector} {`);
      expect(start, `缺少 ${selector}`).toBeGreaterThan(-1);
      const end = css.indexOf("}", start);
      return css.slice(start, end + 1);
    };
    const card = rule(".ai-tool-confirm");
    expect(card).toContain("flex: none;");
    expect(card).toContain("display: flex;");
    expect(card).toContain("flex-direction: column;");
    expect(card).toContain("max-height: min(46vh, 430px);");
    expect(card).toContain("min-height: 0;");
    expect(card).toContain("overflow: hidden;");
    expect(rule(".ai-tool-confirm-head")).toContain("flex: none;");
    const scroll = rule(".ai-tool-confirm-scroll");
    expect(scroll).toContain("flex: 1 1 auto;");
    expect(scroll).toContain("min-height: 0;");
    expect(scroll).toContain("overflow-y: auto;");
    expect(scroll).toContain("overscroll-behavior: contain;");
    expect(rule(".ai-tool-confirm-actions")).toContain("flex: none;");
    const pre = rule(".ai-tool-confirm-args-value");
    expect(pre).toContain("max-height: 180px;");
    expect(pre).toContain("overflow: auto;");
    expect(pre).toContain("overscroll-behavior: contain;");
    expect(css).toMatch(
      /\.ai-messages\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/s
    );
  });

  it("发送收尾仅在最终 assistant 持久化成功后 fire-and-forget 通知标题调度器；失败不通知、标题任务失败不阻塞 composer", async () => {
    chatProvider();
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "最终回复" });
    renderView();
    await sendAndWait("正常完成的问题", 1);
    await waitFor(() => expect(titleMock.notifyAIConversationCompleted).toHaveBeenCalledTimes(1));
    const completedConversationId = titleMock.notifyAIConversationCompleted.mock.calls[0]![0] as string;
    expect(typeof completedConversationId).toBe("string");
    expect(completedConversationId.length).toBeGreaterThan(0);
    // mock 调度器暂未写标题：旧启发式截断标题不再出现，等待 AI 结果前保持默认标题
    expect(q(".ai-history-title")!.textContent).toBe("新对话");
    expect(q<HTMLTextAreaElement>('textarea[name="message"]')!.disabled).toBe(false);

    // 失败发送不通知标题调度器
    apiMock.chatWithAI.mockRejectedValueOnce(new Error("network down"));
    const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
    fireEvent.change(textarea, { target: { value: "失败的问题" } });
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(q(".ai-error")).toBeTruthy());
    expect(titleMock.notifyAIConversationCompleted).toHaveBeenCalledTimes(1);

    // 标题调度器返回 rejected Promise：聊天收尾已 fire-and-forget 捕获，不产生未处理 rejection、不卡 composer
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "第二条最终回复" });
    titleMock.notifyAIConversationCompleted.mockReturnValueOnce(Promise.reject(new Error("title task failed")));
    await sendAndWait("标题任务失败但聊天成功", 2);
    await waitFor(() => expect(titleMock.notifyAIConversationCompleted).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(q<HTMLTextAreaElement>('textarea[name="message"]')!.disabled).toBe(false);
    expect(q<HTMLButtonElement>(".ai-send-btn")!.disabled).toBe(true);
  });
});
