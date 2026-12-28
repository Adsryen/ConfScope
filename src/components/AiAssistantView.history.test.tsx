/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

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

import { act, fireEvent, render, screen, waitFor } from "../test/react";
import { I18nProvider } from "../i18n";
import AiAssistantView from "./AiAssistantView";
import { createAIModelConfig, updateAISettings, upsertAIProvider, type AIProvider } from "../store/settings";
import {
  AI_CONVERSATIONS_KEY,
  createAIConversation,
  getAIConversationsSnapshot,
  getActiveAIConversationId,
  loadAIConversations,
  setAIConversationGeneratedTitle,
  updateAIConversation,
  type AIConversationMessage,
} from "../store/aiConversations";
import type { AIBuiltinTool } from "../api/ai";

function seedProvider(name = "对话服务"): AIProvider {
  return upsertAIProvider({
    name,
    baseUrl: "https://chat.example.com/v1",
    model: "chat-model",
    modelConfigs: [createAIModelConfig("chat-model")],
  });
}

function q<T extends Element = HTMLElement>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

function qa<T extends Element = HTMLElement>(selector: string): T[] {
  return Array.from(document.querySelectorAll<T>(selector));
}

function renderView() {
  return render(
    <I18nProvider>
      <AiAssistantView />
    </I18nProvider>
  );
}

function storageRaw(): string {
  return localStorage.getItem(AI_CONVERSATIONS_KEY) ?? "";
}

function conversations() {
  return getAIConversationsSnapshot();
}

function fillAndSend(text: string): void {
  const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
  fireEvent.change(textarea, { target: { value: text } });
  fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
}

async function sendAndWait(text: string, assistantCount: number): Promise<void> {
  fillAndSend(text);
  await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(assistantCount));
}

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

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("locale", "zh-CN");
  apiMock.chatWithAI.mockReset();
  apiMock.getAIBuiltinCatalog.mockReset();
  apiMock.testAIConnection.mockReset();
  secretMock.resolveSecret.mockReset();
  secretMock.resolveSecret.mockResolvedValue("sk-vault");
  executorMock.executeAITool.mockReset();
  executorMock.parseAIToolArguments.mockReset();
  executorMock.redactAIToolArgsForDisplay.mockReset();
  executorMock.isAIToolAllowed.mockReset();
  executorMock.executeAITool.mockResolvedValue({ ok: true, content: JSON.stringify({ ok: true }) });
  executorMock.parseAIToolArguments.mockImplementation((raw: string | Record<string, unknown> | undefined) =>
    typeof raw === "string" ? JSON.parse(raw) : (raw ?? {})
  );
  executorMock.redactAIToolArgsForDisplay.mockImplementation((_name: string, args: Record<string, unknown>) => {
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args ?? {})) copy[key] = /pass|secret|token|key/i.test(key) ? "***" : value;
    return copy;
  });
  executorMock.isAIToolAllowed.mockReturnValue(true);
  titleMock.notifyAIConversationCompleted.mockReset();
  titleMock.notifyAIConversationCompleted.mockResolvedValue({ ok: false, skipped: true, reason: "not-due" });
  titleMock.refreshAIConversationTitle.mockReset();
  titleMock.refreshAIConversationTitle.mockResolvedValue({ ok: false, skipped: true, reason: "not-due" });
  titleMock.isAIConversationTitleGenerating.mockReset();
  titleMock.isAIConversationTitleGenerating.mockReturnValue(false);
  titleMock.subscribeAIConversationTitleGeneration.mockReset();
  titleMock.subscribeAIConversationTitleGeneration.mockReturnValue(() => {});
  apiMock.getAIBuiltinCatalog.mockImplementation(async (permission: string) => ({
    permission,
    systemPrompt: "",
    prompts: [],
    skills: [],
    tools: [],
  }));
  // 触发 readState 重新按清空后的 localStorage 对齐，避免测试间串会话。
  loadAIConversations();
});

describe("AiAssistantView 历史会话", () => {
  it("初始无历史：显示欢迎页/输入区与空历史提示，不创建空会话，列表可访问名齐全", () => {
    seedProvider();
    renderView();
    expect(q(".ai-welcome")).toBeTruthy();
    expect(q(".ai-composer")).toBeTruthy();
    const aside = q(".ai-history")!;
    expect(aside).toBeTruthy();
    expect(aside.getAttribute("aria-label")).toBe("历史会话");
    expect(q(".ai-history-empty")!.textContent).toBe("暂无历史会话");
    expect(screen.getByRole("button", { name: "新对话" })).toBeTruthy();
    expect(qa(".ai-history-item")).toHaveLength(0);
    expect(conversations()).toHaveLength(0);
  });

  it("发送消息先保留默认标题，最终回复持久化后通知 AI 生成摘要标题；持久化 user+assistant（含 reasoning/trace/model 元信息）；卸载重挂载恢复 Markdown/思考折叠/工具 trace", async () => {
    seedProvider();
    updateAISettings({ permissionMode: "full" });
    const readTool = builtinTool("list_connections", { title: "读取连接列表" });
    apiMock.getAIBuiltinCatalog.mockResolvedValue({ permission: "full", systemPrompt: "", prompts: [], skills: [], tools: [readTool] });
    executorMock.executeAITool.mockResolvedValueOnce({ ok: true, content: JSON.stringify({ ok: true, data: { count: 2 } }) });
    apiMock.chatWithAI
      .mockResolvedValueOnce({
        content: "我先检查一下",
        reasoningContent: "工具调用前的思考",
        toolCalls: [{ id: "call_1", name: "list_connections", arguments: '{"limit":2}' }],
      })
      .mockResolvedValueOnce({
        content: "最终 **回答**",
        reasoningContent: "整理最终结论",
        model: "chat-model",
        durationMs: 88,
        totalTokens: 33,
      });
    let observedBeforeTitle: { title: string; messages: number; lastRole: string } | null = null;
    titleMock.notifyAIConversationCompleted.mockImplementation(async (id: string) => {
      const conv = conversations().find((item) => item.id === id);
      const last = conv?.messages[conv.messages.length - 1];
      observedBeforeTitle = { title: conv?.title ?? "", messages: conv?.messages.length ?? 0, lastRole: last?.role ?? "" };
      const applied = setAIConversationGeneratedTitle(id, "连接诊断与修复", { messageCount: conv?.messages.length ?? 2 });
      return { ok: applied.applied, title: applied.title, skipped: !applied.applied, reason: applied.reason };
    });
    const first = renderView();
    await sendAndWait("请帮我检查连接配置", 1);
    await waitFor(() => expect(q(".ai-history-title")!.textContent).toBe("连接诊断与修复"));

    const list = conversations();
    expect(list).toHaveLength(1);
    expect(titleMock.notifyAIConversationCompleted).toHaveBeenCalledWith(list[0]!.id);
    expect(observedBeforeTitle).toEqual({ title: "新对话", messages: 2, lastRole: "assistant" });
    expect(list[0]!.title).toBe("连接诊断与修复");
    expect(list[0]!.titleSource).toBe("auto");
    expect(list[0]!.titleGeneratedMessageCount).toBe(2);
    expect(list[0]!.messages).toHaveLength(2);
    const [userMsg, assistantMsg] = list[0]!.messages as [AIConversationMessage, AIConversationMessage];
    expect(userMsg.role).toBe("user");
    expect(userMsg.content).toBe("请帮我检查连接配置");
    expect(userMsg.apiContent).toBe("请帮我检查连接配置");
    expect(assistantMsg.role).toBe("assistant");
    expect(assistantMsg.content).toBe("最终 **回答**");
    expect(assistantMsg.reasoning).toContain("工具调用前的思考");
    expect(assistantMsg.reasoning).toContain("整理最终结论");
    expect(assistantMsg.model).toBe("chat-model");
    expect(assistantMsg.durationMs).toBe(88);
    expect(assistantMsg.totalTokens).toBe(33);
    expect(assistantMsg.trace).toEqual([
      { title: "我先检查一下", status: "note", note: "我先检查一下" },
      { title: "读取连接列表", status: "done" },
    ]);
    const item = q(".ai-history-item")!;
    expect(item.textContent).toContain("连接诊断与修复");
    expect(item.textContent).not.toContain("请帮我检查连接配置");
    expect(item.textContent).toContain("2 条消息");
    expect(q(".ai-history-open")!.getAttribute("aria-current")).toBe("true");
    expect(q(".ai-history-open")!.hasAttribute("aria-disabled")).toBe(false);
    expect(q(".ai-history-item")!.getAttribute("title")).toBe("连接诊断与修复");

    first.unmount();
    const second = renderView();
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));
    expect(q(".ai-message-user .ai-bubble-content")!.textContent).toBe("请帮我检查连接配置");
    const assistant = q(".ai-message-assistant:not(.ai-message-pending)")!;
    expect(assistant.querySelector(".ai-bubble-content-assistant strong")!.textContent).toBe("回答");
    expect(assistant.querySelector(".ai-bubble-content-assistant")!.textContent).toBe("最终 回答");
    // 思考折叠默认收起，展开恢复 reasoning（含两轮累计）
    const toggle = assistant.querySelector<HTMLButtonElement>(".ai-thinking-toggle")!;
    expect(toggle).toBeTruthy();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(assistant.querySelector(".ai-thinking-body")).toBeNull();
    fireEvent.click(toggle);
    const thinkingText = assistant.querySelector(".ai-thinking-body")!.textContent ?? "";
    expect(thinkingText).toContain("工具调用前的思考");
    expect(thinkingText).toContain("整理最终结论");
    // 工具 trace 恢复，且不含原始参数/结果正文
    const trace = assistant.querySelector(".ai-tool-trace")!;
    expect(trace).toBeTruthy();
    expect(trace.textContent).toContain("我先检查一下");
    expect(trace.textContent).toContain("已执行工具：读取连接列表");
    expect(storageRaw()).not.toContain('{"limit":2}');
    expect(storageRaw()).not.toContain("call_1");
    // meta 恢复
    const meta = assistant.querySelector(".ai-message-meta")!;
    expect(meta.getAttribute("data-model")).toBe("chat-model");
    expect(meta.getAttribute("data-duration-ms")).toBe("88");
    expect(meta.getAttribute("data-total-tokens")).toBe("33");
    second.unmount();
  });

  it("发送失败回滚持久化：已有会话恢复到发送前消息；新会话首次失败不留下临时会话", async () => {
    seedProvider();
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "成功回复" });
    const first = renderView();
    await sendAndWait("第一问", 1);
    const convId = getActiveAIConversationId()!;
    expect(conversations()[0]!.messages).toHaveLength(2);

    apiMock.chatWithAI.mockRejectedValueOnce(new Error("network down"));
    fillAndSend("第二问会失败");
    await waitFor(() => expect(q(".ai-error")!.textContent).toContain("network down"));
    expect(q<HTMLTextAreaElement>('textarea[name="message"]')!.value).toBe("第二问会失败");
    expect(qa(".ai-message")).toHaveLength(2);
    const rolled = conversations().find((item) => item.id === convId)!;
    expect(rolled.messages.map((message) => message.content)).toEqual(["第一问", "成功回复"]);
    expect(storageRaw()).not.toContain("第二问会失败");

    // 新会话首次发送失败：临时会话回滚删除，不留下空会话/失败消息
    first.unmount();
    localStorage.clear();
    localStorage.setItem("locale", "zh-CN");
    loadAIConversations();
    seedProvider();
    apiMock.chatWithAI.mockReset();
    apiMock.chatWithAI.mockRejectedValueOnce(new Error("first send failed"));
    renderView();
    fillAndSend("新会话失败问");
    await waitFor(() => expect(q(".ai-error")!.textContent).toContain("first send failed"));
    expect(conversations()).toHaveLength(0);
    expect(getActiveAIConversationId()).toBeNull();
    expect(q(".ai-welcome")).toBeTruthy();
    expect(qa(".ai-message")).toHaveLength(0);
    expect(storageRaw()).not.toContain("新会话失败问");
  });

  it("新建会话与切换：新对话创建/复用空会话，旧会话仍保留并可切回恢复", async () => {
    seedProvider();
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "第一个回答" }).mockResolvedValueOnce({ content: "第二个回答" });
    titleMock.notifyAIConversationCompleted.mockImplementation(async (id: string) => {
      const conv = conversations().find((item) => item.id === id);
      const title = conv?.messages.some((message) => message.content === "第一个会话") ? "连接排查摘要" : "第二会话摘要";
      const applied = setAIConversationGeneratedTitle(id, title, { messageCount: conv?.messages.length ?? 2 });
      return { ok: applied.applied, title: applied.title };
    });
    renderView();
    await sendAndWait("第一个会话", 1);
    await waitFor(() => expect(q(".ai-history-title")!.textContent).toBe("连接排查摘要"));
    expect(conversations()).toHaveLength(1);
    const firstId = conversations()[0]!.id;

    fireEvent.click(screen.getByRole("button", { name: "新对话" }));
    expect(conversations()).toHaveLength(2);
    expect(getActiveAIConversationId()).not.toBe(firstId);
    expect(q(".ai-welcome")).toBeTruthy();
    expect(qa(".ai-message")).toHaveLength(0);
    const secondId = getActiveAIConversationId()!;
    expect(conversations().find((item) => item.id === secondId)!.messages).toHaveLength(0);

    // 当前 active 已是空会话：再次点击新对话复用，不产生无限空会话
    fireEvent.click(screen.getByRole("button", { name: "新对话" }));
    expect(conversations()).toHaveLength(2);
    expect(getActiveAIConversationId()).toBe(secondId);

    await sendAndWait("第二个会话", 1);
    await waitFor(() => expect(q(".ai-history-title")!.textContent).toBe("第二会话摘要"));
    expect(conversations()).toHaveLength(2);
    const secondConv = conversations().find((item) => item.id === secondId)!;
    expect(secondConv.title).toBe("第二会话摘要");
    expect(secondConv.messages.map((m) => m.content)).toEqual(["第二个会话", "第二个回答"]);

    // 历史列表按 updatedAt 倒序：第二个会话在第一个会话之前
    const titles = qa(".ai-history-title").map((el) => el.textContent);
    expect(titles).toEqual(["第二会话摘要", "连接排查摘要"]);
    expect(q(".ai-history-open[aria-current='true']")!.textContent).toContain("第二会话摘要");

    // 点击旧会话切回并恢复内容
    const firstButton = qa<HTMLButtonElement>(".ai-history-open").find((btn) => btn.textContent?.includes("连接排查摘要"))!;
    fireEvent.click(firstButton);
    await waitFor(() => expect(q(".ai-message-user .ai-bubble-content")!.textContent).toBe("第一个会话"));
    expect(q(".ai-message-assistant:not(.ai-message-pending) .ai-bubble-content-assistant")!.textContent).toBe("第一个回答");
    expect(getActiveAIConversationId()).toBe(firstId);
    expect(q(".ai-history-open[aria-current='true']")!.textContent).toContain("连接排查摘要");
    // 切换清空输入草稿
    fireEvent.change(q<HTMLTextAreaElement>('textarea[name="message"]')!, { target: { value: "切换草稿" } });
    const secondButton = qa<HTMLButtonElement>(".ai-history-open").find((btn) => btn.textContent?.includes("第二会话摘要"))!;
    fireEvent.click(secondButton);
    await waitFor(() => expect(q<HTMLTextAreaElement>('textarea[name="message"]')!.value).toBe(""));
    expect(q(".ai-message-user .ai-bubble-content")!.textContent).toBe("第二个会话");
  });

  it("重命名 inline：Enter 保存、失焦保存、Esc 取消、空标题不保存", async () => {
    seedProvider();
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "ok" });
    titleMock.notifyAIConversationCompleted.mockImplementation(async (id: string) => {
      const conv = conversations().find((item) => item.id === id);
      const title = conv?.messages.some((message) => message.content === "自动标题会话") ? "自动生成的摘要" : "不应覆盖手动标题";
      const applied = setAIConversationGeneratedTitle(id, title, { messageCount: conv?.messages.length ?? 2 });
      return { ok: applied.applied, title: applied.title, skipped: !applied.applied, reason: applied.reason };
    });
    renderView();
    await sendAndWait("自动标题会话", 1);
    await waitFor(() => expect(q(".ai-history-title")!.textContent).toBe("自动生成的摘要"));
    const original = conversations()[0]!.title;
    expect(original).toBe("自动生成的摘要");

    // Enter 保存
    fireEvent.click(screen.getByRole("button", { name: `重命名会话：${original}` }));
    let input = q<HTMLInputElement>(".ai-history-rename-input")!;
    expect(input.getAttribute("aria-label")).toBe(`会话标题：${original}`);
    expect(input.value).toBe(original);
    fireEvent.change(input, { target: { value: "  手动标题  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(q(".ai-history-rename-input")).toBeNull();
    expect(conversations()[0]!.title).toBe("手动标题");

    // Esc 取消
    fireEvent.click(screen.getByRole("button", { name: "重命名会话：手动标题" }));
    input = q<HTMLInputElement>(".ai-history-rename-input")!;
    fireEvent.change(input, { target: { value: "不保存的标题" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(q(".ai-history-rename-input")).toBeNull();
    expect(conversations()[0]!.title).toBe("手动标题");

    // 空标题不保存
    fireEvent.click(screen.getByRole("button", { name: "重命名会话：手动标题" }));
    input = q<HTMLInputElement>(".ai-history-rename-input")!;
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(q(".ai-history-rename-input")).toBeNull();
    expect(conversations()[0]!.title).toBe("手动标题");

    // 失焦保存
    fireEvent.click(screen.getByRole("button", { name: "重命名会话：手动标题" }));
    input = q<HTMLInputElement>(".ai-history-rename-input")!;
    fireEvent.change(input, { target: { value: "失焦保存标题" } });
    fireEvent.blur(input);
    expect(q(".ai-history-rename-input")).toBeNull();
    expect(conversations()[0]!.title).toBe("失焦保存标题");
    // 自动标题不会覆盖手动 rename
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "再回复" });
    await sendAndWait("第二条消息", 2);
    await waitFor(() => expect(titleMock.notifyAIConversationCompleted).toHaveBeenCalledTimes(2));
    expect(conversations()[0]!.title).toBe("失焦保存标题");
    expect(conversations()[0]!.titleSource).toBe("manual");
  });

  it("删除 inline 二次确认：取消保留；确认删除 active 后切到 recent；删除全部回欢迎空态", async () => {
    seedProvider();
    // 直接准备三个带消息、updatedAt 递增的会话
    const seedConversation = async (title: string, content: string) => {
      const conv = createAIConversation(title);
      updateAIConversation(conv.id, {
        messages: [
          { id: `${conv.id}-u`, role: "user", content },
          { id: `${conv.id}-a`, role: "assistant", content: `${title} 回复` },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 8));
      return conv.id;
    };
    await seedConversation("会话A", "A 内容");
    const convB = await seedConversation("会话B", "B 内容");
    const convC = await seedConversation("会话C", "C 内容");
    renderView();
    await waitFor(() => expect(q(".ai-message-assistant .ai-bubble-content-assistant")!.textContent).toBe("会话C 回复"));
    expect(getActiveAIConversationId()).toBe(convC);

    // 取消：行内确认，不删除
    fireEvent.click(screen.getByRole("button", { name: "删除会话：会话C" }));
    expect(q(".ai-history-delete-confirm")!.textContent).toContain("删除会话「会话C」？");
    expect(screen.getByRole("button", { name: "确认删除" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "取消" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(q(".ai-history-delete-confirm")).toBeNull();
    expect(conversations()).toHaveLength(3);

    // 确认删除 active C：切到 recent 的 B
    fireEvent.click(screen.getByRole("button", { name: "删除会话：会话C" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(conversations()).toHaveLength(2));
    expect(getActiveAIConversationId()).toBe(convB);
    await waitFor(() => expect(q(".ai-message-user .ai-bubble-content")!.textContent).toBe("B 内容"));
    expect(q(".ai-history-open[aria-current='true']")!.textContent).toContain("会话B");
    expect(q(".ai-tool-confirm")).toBeNull();

    // 删除非 active A：不影响当前 active B
    fireEvent.click(screen.getByRole("button", { name: "删除会话：会话A" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(conversations()).toHaveLength(1));
    expect(conversations()[0]!.id).toBe(convB);
    expect(getActiveAIConversationId()).toBe(convB);
    expect(q(".ai-message-user .ai-bubble-content")!.textContent).toBe("B 内容");

    // 删除最后一个 active 会话：回到欢迎空态与空历史
    fireEvent.click(screen.getByRole("button", { name: "删除会话：会话B" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(conversations()).toHaveLength(0));
    expect(getActiveAIConversationId()).toBeNull();
    expect(q(".ai-welcome")).toBeTruthy();
    expect(q(".ai-history-empty")!.textContent).toBe("暂无历史会话");
    expect(qa(".ai-message")).toHaveLength(0);
  });

  it("清空当前会话保留其它历史会话并重置标题；历史可切回其它会话", async () => {
    seedProvider();
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "第一会话回复" }).mockResolvedValueOnce({ content: "第二会话回复" });
    titleMock.notifyAIConversationCompleted.mockImplementation(async (id: string) => {
      const conv = conversations().find((item) => item.id === id);
      const title = conv?.messages.some((message) => message.content === "第一会话") ? "第一会话摘要" : "第二会话摘要";
      const applied = setAIConversationGeneratedTitle(id, title, { messageCount: conv?.messages.length ?? 2 });
      return { ok: applied.applied, title: applied.title };
    });
    renderView();
    await sendAndWait("第一会话", 1);
    await waitFor(() => expect(q(".ai-history-title")!.textContent).toBe("第一会话摘要"));
    const firstId = conversations()[0]!.id;
    fireEvent.click(screen.getByRole("button", { name: "新对话" }));
    await sendAndWait("第二会话", 1);
    await waitFor(() => expect(q(".ai-history-title")!.textContent).toBe("第二会话摘要"));
    const secondId = getActiveAIConversationId()!;
    expect(conversations()).toHaveLength(2);
    expect(q(".ai-message-user .ai-bubble-content")!.textContent).toBe("第二会话");

    fireEvent.click(q<HTMLButtonElement>(".ai-clear-btn")!);
    await waitFor(() => expect(q(".ai-welcome")).toBeTruthy());
    const afterClear = conversations();
    expect(afterClear).toHaveLength(2);
    const cleared = afterClear.find((item) => item.id === secondId)!;
    expect(cleared.messages).toEqual([]);
    expect(cleared.title).toBe("新对话");
    const untouched = afterClear.find((item) => item.id === firstId)!;
    expect(untouched.title).toBe("第一会话摘要");
    expect(untouched.messages).toHaveLength(2);
    expect(qa(".ai-history-item")).toHaveLength(2);
    // 切回第一会话仍能恢复此前消息
    const firstButton = qa<HTMLButtonElement>(".ai-history-open").find((btn) => btn.textContent?.includes("第一会话摘要"))!;
    fireEvent.click(firstButton);
    await waitFor(() => expect(q(".ai-message-user .ai-bubble-content")!.textContent).toBe("第一会话"));
    expect(q(".ai-message-assistant:not(.ai-message-pending) .ai-bubble-content-assistant")!.textContent).toBe("第一会话回复");
  });

  it("busy/待确认工具期间禁止切换、新建、重命名、删除；pending 不持久化且敏感参数不入存储；重挂载不显示确认卡", async () => {
    seedProvider();
    updateAISettings({ permissionMode: "full" });
    const writeTool = builtinTool("update_connection", { title: "更新连接", permission: "full", requiresConfirmation: true });
    apiMock.getAIBuiltinCatalog.mockResolvedValue({ permission: "full", systemPrompt: "", prompts: [], skills: [], tools: [writeTool] });
    const writeCall = {
      id: "write_1",
      name: "update_connection",
      arguments: '{"id":"conn-1","password":"HISTORY_SECRET_PASSWORD","name":"新名称"}',
    };
    apiMock.chatWithAI.mockResolvedValueOnce({ content: "", toolCalls: [writeCall] }).mockResolvedValueOnce({ content: "写操作已处理" });
    executorMock.executeAITool.mockResolvedValueOnce({ ok: true, content: JSON.stringify({ ok: true }) });
    // 预置一条已完成的旧会话，便于验证 busy 时无法切走
    const other = createAIConversation("旧会话");
    updateAIConversation(other.id, { messages: [{ id: "old-u", role: "user", content: "旧会话内容" }] });
    const first = renderView();
    await waitFor(() => expect(q(".ai-message-user .ai-bubble-content")!.textContent).toBe("旧会话内容"));
    fireEvent.click(q<HTMLButtonElement>(".ai-history-new-btn")!);
    expect(q(".ai-welcome")).toBeTruthy();
    fillAndSend("执行写操作");
    await waitFor(() => expect(q(".ai-tool-confirm")).toBeTruthy());

    // pending 期间仅持久化了 user 消息；不持久化 pending/assistant/tool 参数/原始密文
    const activeId = getActiveAIConversationId()!;
    const activeConv = conversations().find((item) => item.id === activeId)!;
    expect(activeConv.messages.map((m) => m.role)).toEqual(["user"]);
    expect(activeConv.messages[0]!.content).toBe("执行写操作");
    expect(storageRaw()).not.toContain("HISTORY_SECRET_PASSWORD");
    expect(storageRaw()).not.toContain("write_1");
    expect(storageRaw()).not.toContain("pending");
    // busy 时所有会话操作按钮禁用，并带 title 提示
    expect(q<HTMLButtonElement>(".ai-history-new-btn")!.disabled).toBe(true);
    expect(q(".ai-history")!.getAttribute("title")).toContain("暂时不能切换或修改会话");
    expect(q(".ai-history-item")!.getAttribute("title")).toContain("暂时不能切换或修改会话");
    for (const btn of qa<HTMLButtonElement>(".ai-history-open")) expect(btn.disabled).toBe(true);
    for (const btn of qa<HTMLButtonElement>(".ai-history-rename-btn")) expect(btn.disabled).toBe(true);
    for (const btn of qa<HTMLButtonElement>(".ai-history-delete-btn")) expect(btn.disabled).toBe(true);
    expect(q<HTMLButtonElement>(".ai-clear-btn")!.disabled).toBe(true);
    // 点击旧会话不会切换
    const oldButton = qa<HTMLButtonElement>(".ai-history-open").find((btn) => btn.textContent?.includes("旧会话"))!;
    expect(oldButton.disabled).toBe(true);
    fireEvent.click(oldButton);
    expect(getActiveAIConversationId()).toBe(activeId);
    expect(q(".ai-tool-confirm")).toBeTruthy();

    // 模拟刷新/卸载重挂载：pending 不持久化，不恢复确认卡，仅有已落盘 user 消息
    first.unmount();
    renderView();
    await waitFor(() => expect(q(".ai-message-user .ai-bubble-content")!.textContent).toBe("执行写操作"));
    expect(q(".ai-tool-confirm")).toBeNull();
    expect(q(".ai-message-pending")).toBeNull();
    expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(0);
    expect(storageRaw()).not.toContain("HISTORY_SECRET_PASSWORD");
    expect(storageRaw()).not.toContain("write_1");
    // 重挂载后会话操作恢复可用
    expect(q<HTMLButtonElement>(".ai-history-new-btn")!.disabled).toBe(false);
  });

  it("历史列表可键盘访问且滚动区含 overscroll CSS；附件名/apiContent 恢复显示", async () => {
    seedProvider();
    const conv = createAIConversation("带附件的会话");
    updateAIConversation(conv.id, {
      messages: [
        {
          id: "att-u",
          role: "user",
          content: "请看附件",
          apiContent: "【附件：notes.md】\nsecret attachment body\n\n请看附件",
          attachments: [{ id: "att-1", name: "notes.md", size: 12 }],
        },
        { id: "att-a", role: "assistant", content: "已阅" },
      ],
    });
    const { unmount } = renderView();
    await waitFor(() => expect(q(".ai-message-user .ai-bubble-content")!.textContent).toBe("请看附件"));
    expect(q(".ai-message-user .ai-message-attachment")!.textContent).toBe("notes.md");
    const list = q<HTMLUListElement>(".ai-history-list")!;
    expect(list.getAttribute("aria-label")).toBe("历史会话列表");
    expect(list.getAttribute("tabindex")).toBe("0");
    const styleText = Array.from(document.styleSheets)
      .flatMap((sheet) => {
        try {
          return Array.from(sheet.cssRules).map((rule) => rule.cssText);
        } catch {
          return [];
        }
      })
      .join("\n");
    if (styleText) expect(styleText).toContain("overscroll-behavior: contain");
    expect(q(".ai-history-item")!.getAttribute("title")).toBe("带附件的会话");
    expect(q(".ai-history-open")!.getAttribute("aria-current")).toBe("true");
    expect(q(".ai-history-rename-btn")!.getAttribute("aria-label")).toBe("重命名会话：带附件的会话");
    expect(q(".ai-history-delete-btn")!.getAttribute("aria-label")).toBe("删除会话：带附件的会话");
    unmount();
  });

  it("不同会话后台生成标题只更新对应历史项和生成状态，不串当前 active 的标题/消息", async () => {
    seedProvider();
    const convA = createAIConversation("会话A");
    await new Promise((resolve) => setTimeout(resolve, 5));
    updateAIConversation(convA.id, {
      messages: [
        { id: "a-u", role: "user", content: "A 的问题" },
        { id: "a-a", role: "assistant", content: "A 的回答" },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const convB = createAIConversation("会话B");
    updateAIConversation(convB.id, {
      messages: [
        { id: "b-u", role: "user", content: "B 的问题" },
        { id: "b-a", role: "assistant", content: "B 的回答" },
      ],
    });
    const listeners = new Set<() => void>();
    const generating = new Set<string>();
    titleMock.subscribeAIConversationTitleGeneration.mockImplementation((listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    titleMock.isAIConversationTitleGenerating.mockImplementation((id: string) => generating.has(id));
    const emit = () => {
      for (const listener of [...listeners]) listener();
    };
    renderView();
    await waitFor(() => expect(q(".ai-message-assistant .ai-bubble-content-assistant")!.textContent).toBe("B 的回答"));
    expect(getActiveAIConversationId()).toBe(convB.id);

    act(() => {
      generating.add(convA.id);
      emit();
    });
    await waitFor(() => expect(q<HTMLElement>(`[data-conversation-id="${convA.id}"] .ai-history-meta-generating`)).toBeTruthy());
    const itemA = () => q<HTMLElement>(`[data-conversation-id="${convA.id}"]`)!;
    const itemB = () => q<HTMLElement>(`[data-conversation-id="${convB.id}"]`)!;
    expect(itemA().querySelector(".ai-history-meta-generating")!.textContent).toContain("正在生成标题…");
    expect(itemA().querySelector(".ai-history-title")!.textContent).toBe("会话A");
    expect(itemB().querySelector(".ai-history-meta-generating")).toBeNull();
    expect(itemB().querySelector(".ai-history-title")!.textContent).toBe("会话B");
    expect(q(".ai-message-assistant .ai-bubble-content-assistant")!.textContent).toBe("B 的回答");

    // 后台生成完成 A：store 写入标题并清状态；只更新 A 历史项，不改当前 B 的消息/active
    act(() => {
      setAIConversationGeneratedTitle(convA.id, "A 的 AI 摘要", { messageCount: 2 });
      generating.delete(convA.id);
      emit();
    });
    await waitFor(() => expect(itemA().querySelector(".ai-history-title")!.textContent).toBe("A 的 AI 摘要"));
    expect(itemA().querySelector(".ai-history-meta-generating")).toBeNull();
    expect(itemB().querySelector(".ai-history-title")!.textContent).toBe("会话B");
    expect(getActiveAIConversationId()).toBe(convB.id);
    expect(q(".ai-message-assistant .ai-bubble-content-assistant")!.textContent).toBe("B 的回答");
    expect(q(".ai-message-user .ai-bubble-content")!.textContent).toBe("B 的问题");
  });
});
