/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  chatWithAI: vi.fn(),
  getAIBuiltinCatalog: vi.fn(),
  testAIConnection: vi.fn(),
  scanCCSwitchProviders: vi.fn(),
  importCCSwitchProviders: vi.fn(),
}));
vi.mock("../api/ai", () => apiMock);

const executorMock = vi.hoisted(() => ({
  executeAITool: vi.fn(),
  parseAIToolArguments: vi.fn(),
  redactAIToolArgsForDisplay: vi.fn(),
  isAIToolAllowed: vi.fn(),
}));
vi.mock("../lib/aiToolExecutor", () => executorMock);

import { fireEvent, render, screen, waitFor } from "../test/react";
import { I18nProvider } from "../i18n";
import AiAssistantView from "./AiAssistantView";
import { createAIModelConfig, updateAISettings, upsertAIProvider } from "../store/settings";
import { AI_CONVERSATIONS_KEY, getAIConversationsSnapshot, getActiveAIConversationId, loadAIConversations } from "../store/aiConversations";
import { resetAIConversationTitleGenerationForTests } from "../lib/aiConversationTitle";

function seedProvider() {
  return upsertAIProvider({
    name: "对话服务",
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

function send(text: string): void {
  const textarea = q<HTMLTextAreaElement>('textarea[name="message"]')!;
  fireEvent.change(textarea, { target: { value: text } });
  fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
}

function titleChatCalls() {
  return apiMock.chatWithAI.mock.calls.filter((call) => (call[0] as { purpose?: string }).purpose === "title");
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("locale", "zh-CN");
  apiMock.chatWithAI.mockReset();
  apiMock.getAIBuiltinCatalog.mockReset();
  apiMock.getAIBuiltinCatalog.mockImplementation(async (permission: string) => ({
    permission,
    systemPrompt: "",
    prompts: [],
    skills: [],
    tools: [],
  }));
  executorMock.executeAITool.mockReset();
  executorMock.parseAIToolArguments.mockReset();
  executorMock.redactAIToolArgsForDisplay.mockReset();
  executorMock.isAIToolAllowed.mockReset();
  executorMock.isAIToolAllowed.mockReturnValue(true);
  resetAIConversationTitleGenerationForTests();
  loadAIConversations();
});

afterEach(() => {
  resetAIConversationTitleGenerationForTests();
});

describe("AiAssistantView AI 摘要标题（真实调度器 + mock 模型响应）", () => {
  it("首轮回复持久化后触发 purpose=title 摘要标题：未返回前默认新对话/生成中，返回后 sanitize 短标题更新当前列表，不阻塞 composer", async () => {
    seedProvider();
    updateAISettings({ permissionMode: "full" });
    let resolveMain!: (value: { content: string }) => void;
    let resolveTitle!: (value: { content: string }) => void;
    const mainPending = new Promise<{ content: string }>((resolve) => {
      resolveMain = resolve;
    });
    const titlePending = new Promise<{ content: string }>((resolve) => {
      resolveTitle = resolve;
    });
    const mainQueue: Array<Promise<{ content: string }>> = [mainPending];
    const titleQueue: Array<Promise<{ content: string }>> = [titlePending];
    apiMock.chatWithAI.mockImplementation((req: { purpose?: string }) => {
      const item = (req.purpose === "title" ? titleQueue : mainQueue).shift();
      return item ?? Promise.reject(new Error("unexpected chat call"));
    });
    renderView();
    const longQuestion = "这是一条非常非常长的问题，不应该被直接截断成会话标题，请帮我检查 Nacos 连接配置和访问密钥轮换风险";
    send(longQuestion);
    await waitFor(() => expect(apiMock.chatWithAI).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(q(".ai-history-item")).toBeTruthy());

    // 发送中：标题保持默认「新对话」，旧启发式 autoTitle 不再截断首问；发送中禁用重新生成
    const convId = getActiveAIConversationId()!;
    expect(q(".ai-history-title")!.textContent).toBe("新对话");
    expect(q(".ai-messages")!.textContent).toContain(longQuestion);
    expect(q(".ai-message-pending")).toBeTruthy();
    const regeneratingDuringSend = screen.getByRole("button", { name: "重新生成标题：新对话" }) as HTMLButtonElement;
    expect(regeneratingDuringSend.disabled).toBe(true);
    expect(titleChatCalls()).toHaveLength(0);
    const pendingConv = getAIConversationsSnapshot().find((item) => item.id === convId)!;
    expect(pendingConv.title).toBe("新对话");
    expect(pendingConv.titleSource).toBe("default");
    expect(pendingConv.messages).toHaveLength(1);

    resolveMain({ content: "**最终回答**：建议检查连接配置并轮换密钥。" });
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));
    await waitFor(() => expect(titleChatCalls()).toHaveLength(1));
    const titleReq = titleChatCalls()[0]![0] as { purpose?: string; tools?: unknown; messages: Array<{ role: string; content: string }> };
    expect(titleReq.purpose).toBe("title");
    expect(titleReq.tools).toBeUndefined();
    expect(titleReq.messages.some((message) => message.content.includes(longQuestion))).toBe(true);

    // 标题生成中：默认标题仍在、列表显示弱状态/spinner、按钮禁用；发送已结束，composer 不被标题生成阻塞
    await waitFor(() => expect(q(".ai-history-meta-generating")).toBeTruthy());
    expect(q(".ai-history-meta-generating")!.textContent).toContain("正在生成标题…");
    expect(q(".ai-history-meta-generating")!.getAttribute("aria-label")).toBe("正在生成标题…");
    expect(q(".ai-history-title-spinner")).toBeTruthy();
    expect(q(".ai-history-title")!.textContent).toBe("新对话");
    const regeneratingWhileTitle = screen.getByRole("button", { name: "重新生成标题：新对话" }) as HTMLButtonElement;
    expect(regeneratingWhileTitle.disabled).toBe(true);
    expect(q<HTMLTextAreaElement>('textarea[name="message"]')!.disabled).toBe(false);
    expect(apiMock.chatWithAI.mock.calls[0]![0].purpose).toBeUndefined();

    resolveTitle({ content: "“Nacos 连接与密钥排查”" });
    await waitFor(() => expect(q(".ai-history-title")!.textContent).toBe("Nacos 连接与密钥排查"));
    expect(q(".ai-history-title")!.textContent).not.toBe(longQuestion);
    expect(q(".ai-history-meta-generating")).toBeNull();
    const regenerated = screen.getByRole("button", { name: "重新生成标题：Nacos 连接与密钥排查" }) as HTMLButtonElement;
    expect(regenerated.disabled).toBe(false);
    const convs = getAIConversationsSnapshot();
    expect(convs).toHaveLength(1);
    expect(convs[0]!.title).toBe("Nacos 连接与密钥排查");
    expect(convs[0]!.titleSource).toBe("auto");
    expect(convs[0]!.titleGeneratedMessageCount).toBe(2);
    expect(typeof convs[0]!.titleGeneratedAt).toBe("string");
    expect(convs[0]!.messages).toHaveLength(2);
    expect(titleChatCalls()).toHaveLength(1);
  });

  it("手动重命名后自动通知不覆盖；点击重新生成 force 覆盖为 auto；失败保留旧标题并提示，重试成功且不阻塞", async () => {
    seedProvider();
    updateAISettings({ permissionMode: "full" });
    let titleRequests = 0;
    const mainResponses = [{ content: "第一轮最终回复" }, { content: "第二轮最终回复" }];
    const titleResponses: Array<{ content: string } | { reject: string } | Promise<{ content: string }>> = [
      { content: "初始 AI 标题" },
      { reject: "upstream down" },
    ];
    apiMock.chatWithAI.mockImplementation((req: { purpose?: string }) => {
      if (req.purpose === "title") {
        titleRequests += 1;
        const next = titleResponses.shift();
        if (!next) return Promise.reject(new Error("unexpected title call"));
        if ("reject" in next && typeof next.reject === "string") return Promise.reject(new Error(next.reject));
        return Promise.resolve(next);
      }
      const next = mainResponses.shift();
      return next ? Promise.resolve(next) : Promise.reject(new Error("unexpected chat call"));
    });
    renderView();
    send("帮我梳理连接配置");
    await waitFor(() => expect(q(".ai-history-title")!.textContent).toBe("初始 AI 标题"));
    expect(titleRequests).toBe(1);

    // 手动重命名 -> manual
    fireEvent.click(screen.getByRole("button", { name: "重命名会话：初始 AI 标题" }));
    const renameInput = q<HTMLInputElement>(".ai-history-rename-input")!;
    fireEvent.change(renameInput, { target: { value: "我的手动标题" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    await waitFor(() => expect(q(".ai-history-title")!.textContent).toBe("我的手动标题"));
    let conv = getAIConversationsSnapshot()[0]!;
    expect(conv.titleSource).toBe("manual");

    // 第二轮完成：manual 自动跳过，不调用标题模型、不覆盖标题
    send("第二轮问题");
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(titleRequests).toBe(1);
    expect(q(".ai-history-title")!.textContent).toBe("我的手动标题");
    conv = getAIConversationsSnapshot()[0]!;
    expect(conv.titleSource).toBe("manual");
    expect(conv.messages).toHaveLength(4);
    const updatedAtBeforeRegenerate = conv.updatedAt;

    // 手动重新生成：force 允许覆盖 manual；第一次失败保留旧标题并显示错误
    const retitleButton = screen.getByRole("button", { name: "重新生成标题：我的手动标题" }) as HTMLButtonElement;
    expect(retitleButton.disabled).toBe(false);
    fireEvent.click(retitleButton);
    expect(await screen.findByRole("alert")).toHaveTextContent("生成标题失败：");
    expect(screen.getByRole("alert").textContent).toContain("upstream down");
    expect(q(".ai-history-title")!.textContent).toBe("我的手动标题");
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "重新生成标题：我的手动标题" }) as HTMLButtonElement).disabled).toBe(false)
    );
    expect(q(".ai-history-meta-generating")).toBeNull();
    conv = getAIConversationsSnapshot()[0]!;
    expect(conv.titleSource).toBe("manual");
    expect(conv.title).toBe("我的手动标题");
    expect(conv.messages).toHaveLength(4);

    // 第二次强制重试：显示生成中状态，完成后覆盖为 auto 且不改 updatedAt/消息/会话数
    let resolveRetry!: (value: { content: string }) => void;
    titleResponses.push(
      new Promise<{ content: string }>((resolve) => {
        resolveRetry = resolve;
      })
    );
    fireEvent.click(screen.getByRole("button", { name: "重新生成标题：我的手动标题" }));
    await waitFor(() => expect(q(".ai-history-meta-generating")).toBeTruthy());
    expect((screen.getByRole("button", { name: "重新生成标题：我的手动标题" }) as HTMLButtonElement).disabled).toBe(true);
    expect(q<HTMLTextAreaElement>('textarea[name="message"]')!.disabled).toBe(false);
    resolveRetry({ content: "AI 强制重命名后的主题" });
    await waitFor(() => expect(q(".ai-history-title")!.textContent).toBe("AI 强制重命名后的主题"));
    expect(q(".ai-history-meta-generating")).toBeNull();
    expect(titleRequests).toBe(3);
    conv = getAIConversationsSnapshot()[0]!;
    expect(conv.title).toBe("AI 强制重命名后的主题");
    expect(conv.titleSource).toBe("auto");
    expect(conv.titleGeneratedMessageCount).toBe(4);
    expect(conv.updatedAt).toBe(updatedAtBeforeRegenerate);
    expect(conv.messages).toHaveLength(4);
    expect(getAIConversationsSnapshot()).toHaveLength(1);
  });

  it("legacy auto 旧标题（无生成计数）在下次 completed 后自动刷新，随后按新计数判断", async () => {
    seedProvider();
    // 旧数据没有 titleSource/titleGeneratedMessageCount：normalize 推断为 legacy auto
    localStorage.setItem(
      AI_CONVERSATIONS_KEY,
      JSON.stringify({
        version: 1,
        activeId: "legacy_1",
        conversations: [
          {
            id: "legacy_1",
            title: "旧版自动标题",
            createdAt: "2026-12-28T10:00:00.000Z",
            updatedAt: "2026-12-28T10:00:00.000Z",
            messages: [
              { id: "old_u", role: "user", content: "旧的用户问题" },
              { id: "old_a", role: "assistant", content: "旧的最终回复" },
            ],
          },
        ],
      })
    );
    loadAIConversations();
    const legacy = getAIConversationsSnapshot()[0]!;
    expect(legacy.title).toBe("旧版自动标题");
    expect(legacy.titleSource).toBe("auto");
    expect(legacy.titleGeneratedMessageCount).toBeUndefined();

    const mainResponses = [{ content: "新的最终回复" }];
    const titleResponses = [{ content: "旧会话的新主题" }];
    apiMock.chatWithAI.mockImplementation((req: { purpose?: string }) => {
      if (req.purpose === "title") {
        const next = titleResponses.shift();
        return next ? Promise.resolve(next) : Promise.reject(new Error("unexpected title call"));
      }
      const next = mainResponses.shift();
      return next ? Promise.resolve(next) : Promise.reject(new Error("unexpected chat call"));
    });
    renderView();
    await waitFor(() => expect(qa(".ai-message-assistant:not(.ai-message-pending)")).toHaveLength(1));
    expect(q(".ai-history-title")!.textContent).toBe("旧版自动标题");
    send("新的用户问题");
    await waitFor(() => expect(q(".ai-history-title")!.textContent).toBe("旧会话的新主题"));
    expect(titleChatCalls()).toHaveLength(1);
    const updated = getAIConversationsSnapshot()[0]!;
    expect(updated.titleSource).toBe("auto");
    expect(updated.titleGeneratedMessageCount).toBe(4);
    expect(updated.messages).toHaveLength(4);
  });
});
