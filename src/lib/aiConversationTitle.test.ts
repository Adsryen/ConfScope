/**
 * @vitest-environment jsdom
 *
 * AI 会话标题生成与调度测试：
 *   - 只 mock 最底层 Wails 绑定（AIChat / ReadSecureSecret）与审计出口，store / settings / credentialSecrets 全用真实实现；
 *   - 不触任何真实 Wails 运行时或真实网络，数据只落在 jsdom 的 localStorage。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const goApp = vi.hoisted(() => ({
  AIChat: vi.fn(),
  ReadSecureSecret: vi.fn(),
  WriteSecureSecret: vi.fn(),
  DeleteSecureSecret: vi.fn(),
  WriteLargeSecret: vi.fn(),
  ReadLargeSecret: vi.fn(),
  DeleteLargeSecret: vi.fn(),
}));

vi.mock("../../wailsjs/go/app/App", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    AIChat: goApp.AIChat,
    ReadSecureSecret: goApp.ReadSecureSecret,
    WriteSecureSecret: goApp.WriteSecureSecret,
    DeleteSecureSecret: goApp.DeleteSecureSecret,
    WriteLargeSecret: goApp.WriteLargeSecret,
    ReadLargeSecret: goApp.ReadLargeSecret,
    DeleteLargeSecret: goApp.DeleteLargeSecret,
  };
});

vi.mock("./operationAudit", () => ({ auditOperation: vi.fn() }));

import {
  AI_TITLE_GENERATION_MAX_TOKENS,
  AI_TITLE_GENERATION_TEMPERATURE,
  AI_TITLE_MAX_IMPORTED_MESSAGES,
  AI_TITLE_MAX_LENGTH,
  AI_TITLE_MAX_MESSAGE_CHARS,
  AI_TITLE_REFRESH_MESSAGE_DELTA,
  AI_TITLE_SYSTEM_PROMPT,
  buildConversationTitleMessages,
  generateConversationTitleFromAI,
  isAIConversationTitleGenerating,
  notifyAIConversationCompleted,
  refreshAIConversationTitle,
  resetAIConversationTitleGenerationForTests,
  sanitizeGeneratedTitle,
  shouldRefreshConversationTitle,
  subscribeAIConversationTitleGeneration,
} from "./aiConversationTitle";
import { auditOperation } from "./operationAudit";
import {
  AI_CONVERSATIONS_KEY,
  clearAIConversation,
  deleteAIConversation,
  loadAIConversations,
  renameAIConversation,
  updateAIConversation,
  type AIConversation,
  type AIConversationMessage,
} from "../store/aiConversations";
import { loadSettings, type AIProvider } from "../store/settings";
import type { StoredSecretPointer } from "./credentialSecrets";

// ───────────────────────────── 通用夹具 ─────────────────────────────

let msgSeq = 0;

function msg(role: "user" | "assistant", content: string, extra: Partial<AIConversationMessage> = {}): AIConversationMessage {
  msgSeq += 1;
  return { id: `m${msgSeq}`, role, content, ...extra };
}

function turn(userText: string, assistantText: string): AIConversationMessage[] {
  return [msg("user", userText), msg("assistant", assistantText)];
}

function conversationFixture(
  id: string,
  title: string,
  messages: AIConversationMessage[],
  overrides: Partial<AIConversation> = {}
): AIConversation {
  return {
    id,
    title,
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:00:00.000Z",
    messages,
    ...overrides,
  };
}

function writeConversations(conversations: AIConversation[], activeId: string | null = conversations[0]?.id ?? null): void {
  localStorage.setItem(AI_CONVERSATIONS_KEY, JSON.stringify({ version: 1, activeId, conversations }));
}

function seedConversation(messages: AIConversationMessage[], id = "conv-1", title = "新对话"): AIConversation {
  writeConversations([conversationFixture(id, title, messages)]);
  return getConv(id);
}

function getConv(id: string): AIConversation {
  const found = loadAIConversations().find((conversation) => conversation.id === id);
  if (!found) throw new Error(`conversation not found in test fixture: ${id}`);
  return found;
}

function appendMessages(id: string, extra: AIConversationMessage[]): AIConversation {
  const current = getConv(id);
  const updated = updateAIConversation(id, { messages: [...current.messages, ...extra] });
  if (!updated) throw new Error(`conversation not found: ${id}`);
  return updated;
}

const SECRET_POINTER: StoredSecretPointer = {
  ref: "ai-provider.p1.apiKey",
  namespace: "ai-provider",
  ownerId: "p1",
  field: "apiKey",
  migratedAt: "2026-01-01T00:00:00.000Z",
  status: "stored",
};

function makeProvider(overrides: Partial<AIProvider> = {}): AIProvider {
  return {
    id: "p1",
    name: "本地测试服务",
    baseUrl: "http://127.0.0.1:18080/v1",
    model: "gpt-title",
    protocol: "openai-chat",
    modelConfigs: [
      {
        id: "model-1",
        name: "gpt-title",
        contextWindow: "",
        maxOutputTokens: "",
        inputTypes: ["text"],
        reasoningEnabled: true,
        reasoningLevels: [],
      },
    ],
    ...overrides,
  };
}

/** 直接写 settings 的 localStorage 原始值（绕过 saveSettings 的审计），并故意把用户配置设成与标题生成不同的值。 */
function configureAI(providers: AIProvider[], activeProviderId: string = providers[0]?.id ?? ""): void {
  const current = loadSettings();
  localStorage.setItem(
    "cs.settings",
    JSON.stringify({
      ...current,
      ai: {
        ...current.ai,
        providers,
        activeProviderId,
        systemPrompt: "USER-CONFIGURED SYSTEM PROMPT SHOULD NEVER BE SENT",
        temperature: 1.4,
        maxTokens: 4096,
        permissionMode: "full",
      },
    })
  );
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.resetAllMocks();
  resetAIConversationTitleGenerationForTests();
  localStorage.clear();
  msgSeq = 0;
  configureAI([makeProvider()]);
  goApp.AIChat.mockResolvedValue({ content: "配置中心对比" });
  goApp.ReadSecureSecret.mockResolvedValue("vault-key-should-not-leak");
});

// ───────────────────────────── 常量 ─────────────────────────────

describe("AI 标题策略常量", () => {
  it("导出 UI/调度共用的阈值与上限", () => {
    expect(AI_TITLE_REFRESH_MESSAGE_DELTA).toBe(6);
    expect(AI_TITLE_MAX_LENGTH).toBe(28);
    expect(AI_TITLE_MAX_IMPORTED_MESSAGES).toBe(10);
    expect(AI_TITLE_MAX_MESSAGE_CHARS).toBe(800);
  });

  it("系统提示词是中文专用提示，不包含用户助手提示词", () => {
    expect(AI_TITLE_SYSTEM_PROMPT).toContain("你是会话标题生成器");
    expect(AI_TITLE_SYSTEM_PROMPT).toContain("最新话题优先");
    expect(AI_TITLE_SYSTEM_PROMPT).toContain("沿用对话");
    expect(AI_TITLE_SYSTEM_PROMPT).toContain("6-16");
    expect(AI_TITLE_SYSTEM_PROMPT).toContain("8 words");
    expect(AI_TITLE_SYSTEM_PROMPT).toContain("28");
    expect(AI_TITLE_SYSTEM_PROMPT).toContain("只输出标题正文一行");
    expect(AI_TITLE_SYSTEM_PROMPT).toContain("不要引号、Markdown、前缀、解释");
    expect(AI_TITLE_SYSTEM_PROMPT).toContain("不要编造");
    expect(AI_TITLE_SYSTEM_PROMPT).toContain("敏感信息");
  });
});

// ───────────────────────────── sanitizeGeneratedTitle ─────────────────────────────

describe("sanitizeGeneratedTitle", () => {
  it("去除成对引号、书名号/括号与反引号", () => {
    const cases: Array<[string, string]> = [
      ['"配置中心对比"', "配置中心对比"],
      ["'配置中心对比'", "配置中心对比"],
      ["“配置中心对比”", "配置中心对比"],
      ["‘配置中心对比’", "配置中心对比"],
      ["「配置中心对比」", "配置中心对比"],
      ["『配置中心对比』", "配置中心对比"],
      ["《配置中心对比》", "配置中心对比"],
      ["【配置中心对比】", "配置中心对比"],
      ["[配置中心对比]", "配置中心对比"],
      ["`配置中心对比`", "配置中心对比"],
      ['"配置中心对比。"', "配置中心对比"],
      ["“『Nacos 配置对比』”", "Nacos 配置对比"],
    ];
    for (const [input, expected] of cases) {
      expect(sanitizeGeneratedTitle(input), input).toBe(expected);
    }
  });

  it("去除 markdown 前缀（# / - / * / > / 反引号 / 粗体）", () => {
    const cases: Array<[string, string]> = [
      ["# 配置中心对比", "配置中心对比"],
      ["### 配置中心对比", "配置中心对比"],
      ["- 配置中心对比", "配置中心对比"],
      ["* 配置中心对比", "配置中心对比"],
      ["> 配置中心对比", "配置中心对比"],
      ["`配置中心对比`", "配置中心对比"],
      ["**配置中心对比**", "配置中心对比"],
      ["- **配置中心对比**", "配置中心对比"],
      ["## 会话标题：**配置审计**。", "配置审计"],
      ["**会话标题：** 配置审计", "配置审计"],
    ];
    for (const [input, expected] of cases) {
      expect(sanitizeGeneratedTitle(input), input).toBe(expected);
    }
  });

  it("去除中英文标签前缀（大小写不敏感），并剥掉其后成对引号与末尾标点", () => {
    const cases: Array<[string, string]> = [
      ["标题：配置中心对比", "配置中心对比"],
      ["标题: 配置中心对比", "配置中心对比"],
      ["会话标题：配置中心对比", "配置中心对比"],
      ["会话标题： '配置中心对比'。", "配置中心对比"],
      ["Title: Nacos Config Diff", "Nacos Config Diff"],
      ["TITLE：Nacos Config Diff", "Nacos Config Diff"],
      ["title: “配置搜索”", "配置搜索"],
      ["配置中心对比。", "配置中心对比"],
      ["配置中心对比：", "配置中心对比"],
      ["配置中心对比！！！", "配置中心对比"],
      ["配置中心对比...", "配置中心对比"],
      ["配置中心对比？", "配置中心对比"],
    ];
    for (const [input, expected] of cases) {
      expect(sanitizeGeneratedTitle(input), input).toBe(expected);
    }
  });

  it("只取首个非空正文行，跳过空行与纯代码围栏行", () => {
    expect(sanitizeGeneratedTitle("\n\n   第一个标题   \n第二个标题\n第三个标题")).toBe("第一个标题");
    expect(sanitizeGeneratedTitle("```markdown\n配置中心对比\n```")).toBe("配置中心对比");
    expect(sanitizeGeneratedTitle("```\n“Nacos 配置对比”\n```\n解释文字")).toBe("Nacos 配置对比");
    expect(sanitizeGeneratedTitle("   \n\t\n")).toBe("");
  });

  it("折叠空白并截断到 28 个 Unicode code points（不切坏 emoji）", () => {
    expect(sanitizeGeneratedTitle("  配置   中心\t对比  ")).toBe("配置 中心 对比");
    const exact = "a".repeat(28);
    expect(sanitizeGeneratedTitle(exact)).toBe(exact);
    expect(sanitizeGeneratedTitle("配".repeat(30))).toBe("配".repeat(28));
    const withEmoji = `🚀${"配".repeat(40)}`;
    const sanitized = sanitizeGeneratedTitle(withEmoji);
    expect(Array.from(sanitized)).toHaveLength(28);
    expect(sanitized).toBe(`🚀${"配".repeat(27)}`);
    // 截断后露出的末尾标点也要清掉
    expect(sanitizeGeneratedTitle(`${"配".repeat(27)}。多余文字`)).toBe("配".repeat(27));
  });

  it("丢弃空、纯符号、泛化标题与无效输出", () => {
    const invalids = [
      "",
      "   ",
      "\n\n",
      "——！！！",
      "***",
      "```",
      "🚀🚀🚀",
      "新对话",
      "新对话。",
      "标题：新对话",
      "标题：",
      "未命名",
      "无标题",
      "Untitled",
      "  UNTITLED  ",
      "Conversation",
      "conversation",
      "New Chat",
      "new conversation",
      "Title",
      "会话标题：",
    ];
    for (const input of invalids) {
      expect(sanitizeGeneratedTitle(input), JSON.stringify(input)).toBe("");
    }
  });

  it("剥离 think 标签：成对块、未闭合开标签、孤立闭合标签都只保留最终正文", () => {
    expect(sanitizeGeneratedTitle("<think>用户想比较配置，我先想一想</think>\n配置中心对比")).toBe("配置中心对比");
    expect(sanitizeGeneratedTitle("配置中心对比<think>未闭合的推理内容")).toBe("配置中心对比");
    expect(sanitizeGeneratedTitle("先分析一下…</think>配置中心对比")).toBe("配置中心对比");
    expect(sanitizeGeneratedTitle("<THINK>大写标签</THINK>「配置对比」")).toBe("配置对比");
    expect(sanitizeGeneratedTitle("<think>只有思考没有正文</think>")).toBe("");
    expect(sanitizeGeneratedTitle("<think>推理内容</think>")).not.toContain("think");
  });

  it("非字符串输入返回空串", () => {
    expect(sanitizeGeneratedTitle(null as unknown as string)).toBe("");
    expect(sanitizeGeneratedTitle(undefined as unknown as string)).toBe("");
    expect(sanitizeGeneratedTitle(123 as unknown as string)).toBe("");
  });
});

// ───────────────────────────── buildConversationTitleMessages ─────────────────────────────

describe("buildConversationTitleMessages", () => {
  it("仅使用 user/assistant 的最终 content，忽略 apiContent/attachments/reasoning/tool trace", () => {
    const messages: AIConversationMessage[] = [
      msg("user", "怎么对比 Nacos 配置", {
        apiContent: "API-CONTENT-SHOULD-NOT-APPEAR",
        reasoning: "REASONING-SHOULD-NOT-APPEAR",
        trace: [{ title: "TRACE-SHOULD-NOT-APPEAR", status: "done", note: "TRACE-NOTE" }],
        attachments: [{ name: "ATTACH-SHOULD-NOT-APPEAR", content: "ATTACH-CONTENT" }],
      }),
      msg("assistant", "可以使用配置对比功能", {
        apiContent: "API-CONTENT-2",
        reasoning: "REASONING-2",
        trace: [{ title: "TOOL-TRACE-2", status: "done" }],
        attachments: [{ name: "ATTACH-2", content: "ATTACH-CONTENT-2" }],
      }),
    ];
    const built = buildConversationTitleMessages(messages);
    expect(built).toEqual([
      { role: "user", content: "用户：怎么对比 Nacos 配置" },
      { role: "assistant", content: "助手：可以使用配置对比功能" },
    ]);
    const serialized = JSON.stringify(built);
    for (const secret of ["API-CONTENT", "REASONING", "TRACE", "ATTACH"]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("过滤空/未完成消息与非对话角色后，只取最近最多 10 条", () => {
    const valid: AIConversationMessage[] = [];
    for (let index = 1; index <= 12; index += 1) {
      valid.push(msg(index % 2 === 1 ? "user" : "assistant", `消息${index}`));
    }
    // 末尾的空 assistant 占位、纯空白 assistant、非对话角色都不应计入 10 条
    const noise = [
      msg("assistant", ""),
      msg("assistant", "   \n\t "),
      { id: "sys-1", role: "system", content: "系统提示不应进入标题片段" } as unknown as AIConversationMessage,
      { id: "tool-1", role: "tool", content: "工具结果不应进入标题片段" } as unknown as AIConversationMessage,
    ];
    const built = buildConversationTitleMessages([...valid, ...noise]);
    expect(built).toHaveLength(10);
    expect(built[0]).toEqual({ role: "user", content: "用户：消息3" });
    expect(built[9]).toEqual({ role: "assistant", content: "助手：消息12" });
    const serialized = JSON.stringify(built);
    expect(serialized).not.toContain("系统提示");
    expect(serialized).not.toContain("工具结果");
    const contents = built.map((message) => message.content);
    expect(contents).not.toContain("用户：消息1");
    expect(contents).not.toContain("助手：消息2");
  });

  it("每条消息折叠空白并按 code points 截断到 800 字符（标签不计入截断）", () => {
    const long = `${"甲".repeat(AI_TITLE_MAX_MESSAGE_CHARS - 1)}乙丙丁`;
    const built = buildConversationTitleMessages([msg("assistant", long), msg("user", "  多   行\n\n文本\t结束  ")]);
    expect(Array.from(built[0].content)).toHaveLength(3 + AI_TITLE_MAX_MESSAGE_CHARS);
    expect(built[0].content.startsWith("助手：")).toBe(true);
    expect(built[0].content.endsWith("甲乙")).toBe(true);
    expect(built[0].content).not.toContain("丙");
    expect(built[1]).toEqual({ role: "user", content: "用户：多 行 文本 结束" });
  });

  it("空列表 / 全部无效 / 非数组输入返回空数组", () => {
    expect(buildConversationTitleMessages([])).toEqual([]);
    expect(buildConversationTitleMessages([msg("user", "   "), msg("assistant", "")])).toEqual([]);
    expect(buildConversationTitleMessages([msg("assistant", "只有助手没有用户")])).toHaveLength(1);
    expect(buildConversationTitleMessages(null)).toEqual([]);
    expect(buildConversationTitleMessages(undefined)).toEqual([]);
  });
});

// ───────────────────────────── generateConversationTitleFromAI ─────────────────────────────

describe("generateConversationTitleFromAI", () => {
  const readyMessages = turn("怎么对比 Nacos 配置", "可以使用配置对比功能");

  it("按严格字段构造请求：专用系统提示、purpose=title、无 tools/reasoningEffort，vault key 临时解析", async () => {
    configureAI([
      makeProvider({
        baseUrl: "http://127.0.0.1:18080/v1/",
        model: "claude-title",
        protocol: "anthropic",
        apiKeyRef: SECRET_POINTER,
      }),
    ]);
    goApp.ReadSecureSecret.mockResolvedValue("vault-key-abc123");
    goApp.AIChat.mockResolvedValue({ content: "“配置中心对比”" });

    const result = await generateConversationTitleFromAI(readyMessages);
    expect(result).toEqual({ ok: true, title: "配置中心对比" });

    expect(goApp.AIChat).toHaveBeenCalledTimes(1);
    const request = goApp.AIChat.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(request).sort()).toEqual([
      "apiFormat",
      "apiKey",
      "baseUrl",
      "maxTokens",
      "messages",
      "model",
      "permissionMode",
      "purpose",
      "systemPrompt",
      "temperature",
    ]);
    expect(request.baseUrl).toBe("http://127.0.0.1:18080/v1/");
    expect(request.apiKey).toBe("vault-key-abc123");
    expect(request.model).toBe("claude-title");
    expect(request.apiFormat).toBe("anthropic");
    expect(request.systemPrompt).toBe(AI_TITLE_SYSTEM_PROMPT);
    expect(request.systemPrompt).not.toBe(loadSettings().ai.systemPrompt);
    expect(request.systemPrompt).not.toContain("USER-CONFIGURED");
    expect(request.temperature).toBe(AI_TITLE_GENERATION_TEMPERATURE);
    expect(request.temperature).toBe(0.2);
    expect(request.maxTokens).toBe(AI_TITLE_GENERATION_MAX_TOKENS);
    expect(request.maxTokens).toBe(96);
    expect(request.permissionMode).toBe("readonly");
    expect(request.purpose).toBe("title");
    expect(request).not.toHaveProperty("tools");
    expect(request).not.toHaveProperty("reasoningEffort");

    const sentMessages = request.messages as Array<{ role: string; content: string }>;
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].role).toBe("user");
    expect(sentMessages[0].content).toContain("用户：怎么对比 Nacos 配置");
    expect(sentMessages[0].content).toContain("助手：可以使用配置对比功能");
    expect(sentMessages[0].content.endsWith("请只输出最新标题")).toBe(true);

    // 凭据读取走系统凭据库指针（只传 namespace/ownerId/field），不读取用户配置的 profile 之外的密钥
    expect(goApp.ReadSecureSecret).toHaveBeenCalledTimes(1);
    expect(goApp.ReadSecureSecret).toHaveBeenCalledWith({
      namespace: "ai-provider",
      ownerId: "p1",
      field: "apiKey",
    });

    // 不落盘 API Key / 不改会话存储 / 不写审计
    expect(localStorage.getItem("cs.aiConversations")).toBeNull();
    expect(localStorage.getItem("cs.settings") ?? "").not.toContain("vault-key-abc123");
    expect(auditOperation).not.toHaveBeenCalled();
  });

  it("activeProviderId 匹配优先；匹配不到回退第一个 provider；protocol 缺失回退 openai-chat", async () => {
    const first = makeProvider({
      id: "p1",
      baseUrl: "http://first.local/v1",
      model: "",
      modelConfigs: [{ ...makeProvider().modelConfigs[0], name: "fallback-model" }],
      protocol: undefined as unknown as AIProvider["protocol"],
    });
    const second = makeProvider({ id: "p2", baseUrl: "http://second.local/v1", model: "second-model" });
    configureAI([first, second], "ghost-id");
    await generateConversationTitleFromAI(readyMessages);
    let request = goApp.AIChat.mock.calls[0][0] as Record<string, unknown>;
    expect(request.baseUrl).toBe("http://first.local/v1");
    expect(request.model).toBe("fallback-model");
    expect(request.apiFormat).toBe("openai-chat");

    vi.resetAllMocks();
    goApp.AIChat.mockResolvedValue({ content: "第二服务标题" });
    configureAI([first, second], "p2");
    const result = await generateConversationTitleFromAI(readyMessages);
    request = goApp.AIChat.mock.calls[0][0] as Record<string, unknown>;
    expect(request.baseUrl).toBe("http://second.local/v1");
    expect(request.model).toBe("second-model");
    expect(result).toEqual({ ok: true, title: "第二服务标题" });
    // 两个 provider 都未配置 apiKeyRef → 不读凭据库
    expect(goApp.ReadSecureSecret).not.toHaveBeenCalled();
  });

  it("无 apiKeyRef 的本地服务允许以空 apiKey 请求，不访问凭据库", async () => {
    configureAI([makeProvider({ apiKeyRef: undefined, baseUrl: "http://localhost:11434/v1" })]);
    const result = await generateConversationTitleFromAI(readyMessages);
    expect(result).toEqual({ ok: true, title: "配置中心对比" });
    const request = goApp.AIChat.mock.calls[0][0] as Record<string, unknown>;
    expect(request.apiKey).toBe("");
    expect(request.baseUrl).toBe("http://localhost:11434/v1");
    expect(goApp.ReadSecureSecret).not.toHaveBeenCalled();
  });

  it("resolveSecret 失败按空 key 处理，仍允许请求本地无鉴权服务", async () => {
    configureAI([makeProvider({ apiKeyRef: SECRET_POINTER })]);
    goApp.ReadSecureSecret.mockRejectedValue(new Error("vault locked"));
    const result = await generateConversationTitleFromAI(readyMessages);
    expect(result).toEqual({ ok: true, title: "配置中心对比" });
    const request = goApp.AIChat.mock.calls[0][0] as Record<string, unknown>;
    expect(request.apiKey).toBe("");
    expect(goApp.AIChat).toHaveBeenCalledTimes(1);
  });

  it("无 provider → ok=false no-provider，不发请求", async () => {
    configureAI([]);
    const result = await generateConversationTitleFromAI(readyMessages);
    expect(result.ok).toBe(false);
    expect(result.title).toBeNull();
    expect(result.reason).toBe("no-provider");
    expect(result.error).toBeTruthy();
    expect(goApp.AIChat).not.toHaveBeenCalled();
  });

  it("无 baseUrl / 无可用模型 → 可读 error，不发请求", async () => {
    configureAI([makeProvider({ baseUrl: "   " })]);
    let result = await generateConversationTitleFromAI(readyMessages);
    expect(result.ok).toBe(false);
    expect(result.title).toBeNull();
    expect(result.reason).toBe("missing-base-url");
    expect(result.error).toBeTruthy();

    configureAI([makeProvider({ model: "", modelConfigs: [] })]);
    result = await generateConversationTitleFromAI(readyMessages);
    expect(result.ok).toBe(false);
    expect(result.title).toBeNull();
    expect(result.reason).toBe("missing-model");
    expect(result.error).toBeTruthy();
    expect(goApp.AIChat).not.toHaveBeenCalled();
  });

  it("无可用于标题的消息 → empty-messages，不读凭据/不发请求", async () => {
    configureAI([makeProvider({ apiKeyRef: SECRET_POINTER })]);
    const result = await generateConversationTitleFromAI([msg("user", "   "), msg("assistant", "")]);
    expect(result.ok).toBe(false);
    expect(result.title).toBeNull();
    expect(result.reason).toBe("empty-messages");
    expect(goApp.ReadSecureSecret).not.toHaveBeenCalled();
    expect(goApp.AIChat).not.toHaveBeenCalled();
  });

  it("chatWithAI 失败 → ok=false request-failed，错误文本可读且擦除 apiKey", async () => {
    configureAI([makeProvider({ apiKeyRef: SECRET_POINTER })]);
    goApp.ReadSecureSecret.mockResolvedValue("sk-live-secret-123");
    goApp.AIChat.mockRejectedValue(new Error("upstream 503 for key sk-live-secret-123"));
    const result = await generateConversationTitleFromAI(readyMessages);
    expect(result.ok).toBe(false);
    expect(result.title).toBeNull();
    expect(result.reason).toBe("request-failed");
    expect(result.error).toContain("upstream 503");
    expect(result.error).not.toContain("sk-live-secret-123");
  });

  it("空输出 / 仅空白 / 无效泛化标题 / 仅 think → ok=false 且不返回标题", async () => {
    goApp.AIChat.mockResolvedValueOnce({ content: "   \n\n" });
    let result = await generateConversationTitleFromAI(readyMessages);
    expect(result).toMatchObject({ ok: false, title: null, reason: "empty-output" });
    expect(result.error).toBeTruthy();

    goApp.AIChat.mockResolvedValueOnce({ content: "新对话" });
    result = await generateConversationTitleFromAI(readyMessages);
    expect(result).toMatchObject({ ok: false, title: null, reason: "invalid-title" });
    expect(result.error).toBeTruthy();

    goApp.AIChat.mockResolvedValueOnce({ content: "<think>只有推理</think>" });
    result = await generateConversationTitleFromAI(readyMessages);
    expect(result).toMatchObject({ ok: false, title: null, reason: "invalid-title" });

    goApp.AIChat.mockResolvedValueOnce(undefined as unknown as { content: string });
    result = await generateConversationTitleFromAI(readyMessages);
    expect(result).toMatchObject({ ok: false, title: null, reason: "empty-output" });
  });

  it("signal 已 abort → cancelled，不发请求", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await generateConversationTitleFromAI(readyMessages, { signal: controller.signal });
    expect(result).toMatchObject({ ok: false, title: null, reason: "cancelled" });
    expect(goApp.AIChat).not.toHaveBeenCalled();
  });
});

// ───────────────────────────── shouldRefreshConversationTitle ─────────────────────────────

describe("shouldRefreshConversationTitle 自动刷新策略", () => {
  function policyConv(overrides: Partial<AIConversation>): AIConversation {
    return conversationFixture("policy", "新对话", turn("用户问题", "助手回复"), overrides);
  }

  it("default：首轮 user + assistant 最终回复后为 true；仅 user / 无 assistant / 空 assistant 为 false", () => {
    expect(shouldRefreshConversationTitle(policyConv({ titleSource: "default" }))).toBe(true);
    expect(shouldRefreshConversationTitle(policyConv({ titleSource: "default", messages: [msg("user", "只有问题")] }))).toBe(false);
    expect(shouldRefreshConversationTitle(policyConv({ titleSource: "default", messages: [msg("assistant", "只有回答")] }))).toBe(false);
    expect(
      shouldRefreshConversationTitle(
        policyConv({ titleSource: "default", messages: [msg("user", "问题"), msg("assistant", ""), msg("assistant", "  \n ")] })
      )
    ).toBe(false);
    expect(shouldRefreshConversationTitle(policyConv({ titleSource: "default", messages: [] }))).toBe(false);
    expect(shouldRefreshConversationTitle(null)).toBe(false);
  });

  it("auto：按消息数增量达到 6 才刷新（<6 false，>=6 true）", () => {
    const base = Array.from({ length: 2 }, (_, index) => msg(index === 0 ? "user" : "assistant", `消息${index}`));
    const make = (length: number, count: number): AIConversation =>
      policyConv({
        title: "已有自动标题",
        titleSource: "auto",
        titleGeneratedMessageCount: count,
        messages: [
          ...base,
          ...Array.from({ length: length - 2 }, (_, index) => msg(index % 2 === 0 ? "user" : "assistant", `增量${index}`)),
        ],
      });
    expect(shouldRefreshConversationTitle(make(7, 2))).toBe(false); // 差 5
    expect(shouldRefreshConversationTitle(make(8, 2))).toBe(true); // 差 6
    expect(shouldRefreshConversationTitle(make(2, 2))).toBe(false); // 差 0
    expect(shouldRefreshConversationTitle(make(8, 8))).toBe(false); // 刚生成过
    expect(shouldRefreshConversationTitle(make(13, 8))).toBe(false); // 差 5
    expect(shouldRefreshConversationTitle(make(14, 8))).toBe(true); // 差 6
  });

  it("legacy auto（titleGeneratedMessageCount 缺失/非有限）为 true；但未就绪仍为 false", () => {
    expect(shouldRefreshConversationTitle(policyConv({ title: "旧自动标题", titleSource: "auto" }))).toBe(true);
    expect(
      shouldRefreshConversationTitle(policyConv({ title: "旧自动标题", titleSource: "auto", titleGeneratedMessageCount: Number.NaN }))
    ).toBe(true);
    expect(
      shouldRefreshConversationTitle(
        policyConv({
          title: "旧自动标题",
          titleSource: "auto",
          titleGeneratedMessageCount: Number.POSITIVE_INFINITY,
        })
      )
    ).toBe(true);
    expect(
      shouldRefreshConversationTitle(policyConv({ title: "旧自动标题", titleSource: "auto", messages: [msg("user", "未完成")] }))
    ).toBe(false);
  });

  it("titleSource 缺失时按标题推断：默认标题 → default，其它标题 → legacy auto", () => {
    expect(shouldRefreshConversationTitle(conversationFixture("legacy-default", "新对话", turn("问题", "回答")))).toBe(true);
    const legacy = conversationFixture("legacy-auto", "第一条问题…", turn("问题", "回答"));
    delete (legacy as Partial<AIConversation>).titleSource;
    expect(shouldRefreshConversationTitle(legacy)).toBe(true);
    const legacyDone = { ...legacy, titleGeneratedMessageCount: 2 };
    expect(shouldRefreshConversationTitle(legacyDone)).toBe(false);
  });

  it("manual 永不自动刷新；即使消息很多也 false", () => {
    const messages = Array.from({ length: 30 }, (_, index) => msg(index % 2 === 0 ? "user" : "assistant", `消息${index}`));
    expect(
      shouldRefreshConversationTitle(policyConv({ title: "我的标题", titleSource: "manual", messages, titleGeneratedMessageCount: 0 }))
    ).toBe(false);
  });
});

// ───────────────────────────── 调度器：notify / refresh ─────────────────────────────

describe("notifyAIConversationCompleted / refreshAIConversationTitle 调度", () => {
  it("首轮完成后自动生成：写标题/auto/计数/生成时间，不改 updatedAt、消息与排序", async () => {
    const older = conversationFixture("conv-title", "新对话", turn("怎么对比 Nacos 配置", "可以使用配置对比功能"), {
      updatedAt: "2026-12-28T01:00:00.000Z",
    });
    const newer = conversationFixture("conv-other", "其它会话", [msg("user", "另一个话题")], {
      updatedAt: "2026-12-28T02:00:00.000Z",
    });
    writeConversations([older, newer]);
    const before = structuredClone(getConv("conv-title"));
    const otherBefore = structuredClone(getConv("conv-other"));
    const orderBefore = loadAIConversations().map((conversation) => conversation.id);
    const listenerEvents: boolean[] = [];
    const unsubscribe = subscribeAIConversationTitleGeneration(() => {
      listenerEvents.push(isAIConversationTitleGenerating("conv-title"));
    });

    goApp.AIChat.mockResolvedValueOnce({ content: "“Nacos 配置对比”" });
    const result = await notifyAIConversationCompleted("conv-title");

    expect(result).toEqual({ ok: true, title: "Nacos 配置对比" });
    expect(goApp.AIChat).toHaveBeenCalledTimes(1);
    const latest = getConv("conv-title");
    expect(latest.title).toBe("Nacos 配置对比");
    expect(latest.titleSource).toBe("auto");
    expect(latest.titleGeneratedMessageCount).toBe(before.messages.length);
    expect(typeof latest.titleGeneratedAt).toBe("string");
    expect(Number.isFinite(Date.parse(latest.titleGeneratedAt ?? ""))).toBe(true);
    expect(latest.updatedAt).toBe(before.updatedAt);
    expect(latest.createdAt).toBe(before.createdAt);
    expect(latest.messages).toEqual(before.messages);
    expect(latest.titleGeneratedAt).not.toBe(before.updatedAt);
    expect(loadAIConversations().map((conversation) => conversation.id)).toEqual(orderBefore);
    expect(getConv("conv-other")).toEqual(otherBefore);
    expect(getConv("conv-other").title).toBe("其它会话");

    expect(listenerEvents[0]).toBe(true);
    expect(listenerEvents[listenerEvents.length - 1]).toBe(false);
    expect(listenerEvents.some((generating) => generating)).toBe(true);
    expect(isAIConversationTitleGenerating("conv-title")).toBe(false);
    expect(isAIConversationTitleGenerating("conv-other")).toBe(false);
    expect(auditOperation).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("仅 user 或无 assistant 最终回复 → notify skipped not-ready，不调用模型", async () => {
    seedConversation([msg("user", "只有问题"), msg("assistant", "")]);
    const result = await notifyAIConversationCompleted("conv-1");
    expect(result).toEqual({ ok: false, skipped: true, reason: "not-ready" });
    expect(goApp.AIChat).not.toHaveBeenCalled();
    expect(getConv("conv-1").title).toBe("新对话");
    expect(getConv("conv-1").titleSource).toBe("default");

    const missing = await notifyAIConversationCompleted("no-such-conversation");
    expect(missing).toEqual({ ok: false, skipped: true, reason: "missing" });
    expect(goApp.AIChat).not.toHaveBeenCalled();
  });

  it("auto 按增量 6 刷新：<6 不通知不调用；>=6 用最新会话内容刷新并更新计数", async () => {
    seedConversation(turn("问题1", "回答1"));
    goApp.AIChat.mockResolvedValueOnce({ content: "第一版标题" });
    expect(await notifyAIConversationCompleted("conv-1")).toEqual({ ok: true, title: "第一版标题" });
    expect(getConv("conv-1").titleGeneratedMessageCount).toBe(2);

    // +2 条（共 4）→ 差 2，不到阈值
    appendMessages("conv-1", turn("问题2", "回答2"));
    expect(shouldRefreshConversationTitle(getConv("conv-1"))).toBe(false);
    expect(await notifyAIConversationCompleted("conv-1")).toEqual({ ok: false, skipped: true, reason: "not-due" });
    expect(goApp.AIChat).toHaveBeenCalledTimes(1);

    // +3 条（共 7）→ 差 5，仍不到阈值
    appendMessages("conv-1", [msg("user", "问题3"), msg("assistant", "回答3"), msg("user", "问题4")]);
    expect(await notifyAIConversationCompleted("conv-1")).toEqual({ ok: false, skipped: true, reason: "not-due" });
    expect(goApp.AIChat).toHaveBeenCalledTimes(1);

    // +1 条（共 8）→ 差 6，达到阈值
    appendMessages("conv-1", [msg("assistant", "回答4")]);
    const beforeNotify = structuredClone(getConv("conv-1"));
    goApp.AIChat.mockResolvedValueOnce({ content: "第二版标题" });
    const result = await notifyAIConversationCompleted("conv-1");
    expect(result).toEqual({ ok: true, title: "第二版标题" });
    expect(goApp.AIChat).toHaveBeenCalledTimes(2);
    const latest = getConv("conv-1");
    expect(latest.title).toBe("第二版标题");
    expect(latest.titleSource).toBe("auto");
    expect(latest.titleGeneratedMessageCount).toBe(8);
    expect(latest.updatedAt).toBe(beforeNotify.updatedAt);
    expect(latest.messages).toEqual(beforeNotify.messages);

    // 发给模型的是最新会话（含新增消息）
    const secondRequest = goApp.AIChat.mock.calls[1][0] as { messages: Array<{ content: string }> };
    expect(secondRequest.messages[0].content).toContain("用户：问题4");
    expect(secondRequest.messages[0].content).toContain("助手：回答4");
  });

  it("legacy auto（无生成计数）在首轮完成后自动升级一次，之后按新计数判断", async () => {
    writeConversations([conversationFixture("conv-legacy", "旧的截断式标题", turn("问题", "回答"))]);
    const legacy = getConv("conv-legacy");
    expect(legacy.titleSource).toBe("auto");
    expect(legacy.titleGeneratedMessageCount).toBeUndefined();
    expect(shouldRefreshConversationTitle(legacy)).toBe(true);

    goApp.AIChat.mockResolvedValueOnce({ content: "AI 总结标题" });
    const result = await notifyAIConversationCompleted("conv-legacy");
    expect(result).toEqual({ ok: true, title: "AI 总结标题" });
    const latest = getConv("conv-legacy");
    expect(latest.title).toBe("AI 总结标题");
    expect(latest.titleSource).toBe("auto");
    expect(latest.titleGeneratedMessageCount).toBe(2);
    expect(typeof latest.titleGeneratedAt).toBe("string");

    expect(await notifyAIConversationCompleted("conv-legacy")).toEqual({ ok: false, skipped: true, reason: "not-due" });
    expect(goApp.AIChat).toHaveBeenCalledTimes(1);
  });

  it("手动重命名后自动/普通 refresh 不覆盖；force 可覆盖并转回 auto，updatedAt 不变", async () => {
    seedConversation(turn("问题", "回答"));
    expect(renameAIConversation("conv-1", "我的自定义标题")).toBe(true);
    expect(getConv("conv-1").titleSource).toBe("manual");

    expect(await notifyAIConversationCompleted("conv-1")).toEqual({ ok: false, skipped: true, reason: "manual-protected" });
    expect(await refreshAIConversationTitle("conv-1")).toEqual({ ok: false, skipped: true, reason: "manual-protected" });
    expect(await refreshAIConversationTitle("conv-1", { reason: "manual" })).toEqual({
      ok: false,
      skipped: true,
      reason: "manual-protected",
    });
    expect(goApp.AIChat).not.toHaveBeenCalled();
    expect(getConv("conv-1").title).toBe("我的自定义标题");

    const beforeForce = structuredClone(getConv("conv-1"));
    goApp.AIChat.mockResolvedValueOnce({ content: "AI 重新生成的标题" });
    const forced = await refreshAIConversationTitle("conv-1", { force: true, reason: "manual" });
    expect(forced).toEqual({ ok: true, title: "AI 重新生成的标题" });
    const latest = getConv("conv-1");
    expect(latest.title).toBe("AI 重新生成的标题");
    expect(latest.titleSource).toBe("auto");
    expect(latest.titleGeneratedMessageCount).toBe(beforeForce.messages.length);
    expect(latest.updatedAt).toBe(beforeForce.updatedAt);
    expect(latest.messages).toEqual(beforeForce.messages);

    // 转回 auto 后，未到增量阈值仍不自动刷新
    expect(await notifyAIConversationCompleted("conv-1")).toEqual({ ok: false, skipped: true, reason: "not-due" });
    expect(goApp.AIChat).toHaveBeenCalledTimes(1);
  });

  it("清空会话后标题回到 default 且清除元数据，重新积累首轮后默认策略再次生成", async () => {
    seedConversation(turn("旧问题", "旧回答"));
    goApp.AIChat.mockResolvedValueOnce({ content: "旧标题" });
    await notifyAIConversationCompleted("conv-1");
    expect(getConv("conv-1").titleSource).toBe("auto");

    clearAIConversation("conv-1");
    const cleared = getConv("conv-1");
    expect(cleared.title).toBe("新对话");
    expect(cleared.titleSource).toBe("default");
    expect(cleared.titleGeneratedMessageCount).toBeUndefined();
    expect(cleared.titleGeneratedAt).toBeUndefined();
    expect(cleared.messages).toEqual([]);
    expect(await notifyAIConversationCompleted("conv-1")).toEqual({ ok: false, skipped: true, reason: "not-ready" });
    expect(goApp.AIChat).toHaveBeenCalledTimes(1);

    appendMessages("conv-1", turn("新问题", "新回答"));
    expect(shouldRefreshConversationTitle(getConv("conv-1"))).toBe(true);
    goApp.AIChat.mockResolvedValueOnce({ content: "清空后的新标题" });
    expect(await notifyAIConversationCompleted("conv-1")).toEqual({ ok: true, title: "清空后的新标题" });
    expect(getConv("conv-1").titleSource).toBe("auto");
    expect(getConv("conv-1").titleGeneratedMessageCount).toBe(2);
  });

  it("失败保留旧标题与全部元数据；自动失败返回 error 不抛出；手动失败返回可读 error，重试可恢复", async () => {
    seedConversation(turn("问题1", "回答1"));
    goApp.AIChat.mockResolvedValueOnce({ content: "旧 AI 标题" });
    await notifyAIConversationCompleted("conv-1");
    const afterFirst = structuredClone(getConv("conv-1"));
    expect(afterFirst.titleSource).toBe("auto");

    appendMessages("conv-1", [...turn("问题2", "回答2"), ...turn("问题3", "回答3"), ...turn("问题4", "回答4")]);
    const beforeFailure = structuredClone(getConv("conv-1"));
    expect(beforeFailure.messages).toHaveLength(8);
    expect(shouldRefreshConversationTitle(beforeFailure)).toBe(true);

    goApp.AIChat.mockRejectedValueOnce(new Error("上游 503 服务繁忙"));
    const autoFailure = await notifyAIConversationCompleted("conv-1");
    expect(autoFailure.ok).toBe(false);
    expect(autoFailure.skipped).not.toBe(true);
    expect(autoFailure.error).toContain("上游 503");
    expect(getConv("conv-1")).toEqual(beforeFailure);

    // 手动刷新失败同样返回 error 供 UI toast；store 保持原样
    goApp.AIChat.mockRejectedValueOnce(new Error("上游 503 服务繁忙"));
    const manualFailure = await refreshAIConversationTitle("conv-1", { reason: "manual" });
    expect(manualFailure.ok).toBe(false);
    expect(manualFailure.error).toContain("上游 503");
    expect(getConv("conv-1")).toEqual(beforeFailure);

    // 重试成功：更新标题与生成元数据，消息/updatedAt 不变
    goApp.AIChat.mockResolvedValueOnce({ content: "恢复后的新标题" });
    const retry = await refreshAIConversationTitle("conv-1", { reason: "manual" });
    expect(retry).toEqual({ ok: true, title: "恢复后的新标题" });
    const latest = getConv("conv-1");
    expect(latest.title).toBe("恢复后的新标题");
    expect(latest.titleSource).toBe("auto");
    expect(latest.titleGeneratedMessageCount).toBe(8);
    expect(latest.updatedAt).toBe(beforeFailure.updatedAt);
    expect(latest.messages).toEqual(beforeFailure.messages);
  });

  it("手动会话 force 失败时保留 manual 标题且不写入任何生成元数据", async () => {
    seedConversation(turn("问题", "回答"));
    renameAIConversation("conv-1", "手动标题");
    const before = structuredClone(getConv("conv-1"));
    goApp.AIChat.mockRejectedValueOnce(new Error("模型超时"));
    const result = await refreshAIConversationTitle("conv-1", { force: true, reason: "manual" });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("模型超时");
    expect(getConv("conv-1")).toEqual(before);
    expect(getConv("conv-1").titleSource).toBe("manual");
    expect(getConv("conv-1").titleGeneratedMessageCount).toBeUndefined();
    expect(getConv("conv-1").titleGeneratedAt).toBeUndefined();
  });

  it("生成期间新消息 + 重复 notify：只记 pending，不并发，结束后用最新内容只补跑一次", async () => {
    seedConversation(turn("问题1", "回答1"));
    const first = deferred<{ content: string }>();
    const second = deferred<{ content: string }>();
    let call = 0;
    goApp.AIChat.mockImplementation(() => {
      call += 1;
      if (call === 1) return first.promise;
      if (call === 2) return second.promise;
      return Promise.reject(new Error("不应出现第三次标题请求"));
    });
    const events: boolean[] = [];
    const unsubscribe = subscribeAIConversationTitleGeneration(() => events.push(isAIConversationTitleGenerating("conv-1")));

    const firstRun = notifyAIConversationCompleted("conv-1");
    expect(isAIConversationTitleGenerating("conv-1")).toBe(true);
    await vi.waitFor(() => expect(goApp.AIChat).toHaveBeenCalledTimes(1));

    // 生成期间会话有了新一轮回复，并重复通知
    appendMessages("conv-1", turn("问题2", "回答2"));
    const busyA = await notifyAIConversationCompleted("conv-1");
    const busyB = await notifyAIConversationCompleted("conv-1");
    expect(busyA).toEqual({ ok: false, skipped: true, reason: "busy" });
    expect(busyB).toEqual({ ok: false, skipped: true, reason: "busy" });
    expect(goApp.AIChat).toHaveBeenCalledTimes(1);
    expect(isAIConversationTitleGenerating("conv-1")).toBe(true);

    first.resolve({ content: "第一版标题" });
    await vi.waitFor(() => expect(goApp.AIChat).toHaveBeenCalledTimes(2));
    // 第二次请求的片段已包含生成期间新增的消息
    const secondRequest = goApp.AIChat.mock.calls[1][0] as { messages: Array<{ content: string }> };
    expect(secondRequest.messages[0].content).toContain("用户：问题2");
    expect(secondRequest.messages[0].content).toContain("助手：回答2");
    expect(getConv("conv-1").title).toBe("第一版标题");

    second.resolve({ content: "第二版标题" });
    const firstResult = await firstRun;
    // 首次调用方拿到的是它自己那一轮的结果；补跑在任务结束前完成
    expect(firstResult).toEqual({ ok: true, title: "第一版标题" });
    await tick();

    expect(goApp.AIChat).toHaveBeenCalledTimes(2);
    const latest = getConv("conv-1");
    expect(latest.title).toBe("第二版标题");
    expect(latest.titleSource).toBe("auto");
    expect(latest.titleGeneratedMessageCount).toBe(latest.messages.length);
    expect(latest.titleGeneratedMessageCount).toBe(4);
    expect(isAIConversationTitleGenerating("conv-1")).toBe(false);
    expect(events[0]).toBe(true);
    expect(events[events.length - 1]).toBe(false);
    unsubscribe();
  });

  it("生成期间收到 force（含多次）：只记 pendingForce，结束后补跑一次且不无限循环", async () => {
    seedConversation(turn("问题", "回答"));
    const first = deferred<{ content: string }>();
    goApp.AIChat.mockImplementationOnce(() => first.promise).mockResolvedValueOnce({ content: "标题二" });
    const events: boolean[] = [];
    const unsubscribe = subscribeAIConversationTitleGeneration(() => events.push(isAIConversationTitleGenerating("conv-1")));

    const firstRun = refreshAIConversationTitle("conv-1", { reason: "manual" });
    await vi.waitFor(() => expect(goApp.AIChat).toHaveBeenCalledTimes(1));

    expect(await refreshAIConversationTitle("conv-1", { force: true, reason: "manual" })).toEqual({
      ok: false,
      skipped: true,
      reason: "busy",
    });
    expect(await refreshAIConversationTitle("conv-1", { force: true, reason: "manual" })).toEqual({
      ok: false,
      skipped: true,
      reason: "busy",
    });
    expect(goApp.AIChat).toHaveBeenCalledTimes(1);

    first.resolve({ content: "标题一" });
    expect(await firstRun).toEqual({ ok: true, title: "标题一" });
    await tick();
    expect(goApp.AIChat).toHaveBeenCalledTimes(2);
    let latest = getConv("conv-1");
    expect(latest.title).toBe("标题二");
    expect(latest.titleSource).toBe("auto");
    expect(latest.titleGeneratedMessageCount).toBe(2);
    expect(isAIConversationTitleGenerating("conv-1")).toBe(false);
    expect(events[events.length - 1]).toBe(false);

    // 队列已清空、pending 标记已清：下一次 force 是全新任务，正常执行一次
    goApp.AIChat.mockResolvedValueOnce({ content: "标题三" });
    expect(await refreshAIConversationTitle("conv-1", { force: true, reason: "manual" })).toEqual({
      ok: true,
      title: "标题三",
    });
    await tick();
    expect(goApp.AIChat).toHaveBeenCalledTimes(3);
    latest = getConv("conv-1");
    expect(latest.title).toBe("标题三");
    unsubscribe();
  });

  it("不同会话全局串行：后者排队等待前者完成，两者都标为 generating", async () => {
    writeConversations([
      conversationFixture("conv-a", "新对话", turn("A 的问题", "A 的回答")),
      conversationFixture("conv-b", "新对话", turn("B 的问题", "B 的回答")),
    ]);
    const first = deferred<{ content: string }>();
    const second = deferred<{ content: string }>();
    goApp.AIChat.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    const order: string[] = [];

    const runA = notifyAIConversationCompleted("conv-a");
    await vi.waitFor(() => expect(goApp.AIChat).toHaveBeenCalledTimes(1));
    const runB = notifyAIConversationCompleted("conv-b");

    expect(isAIConversationTitleGenerating("conv-a")).toBe(true);
    expect(isAIConversationTitleGenerating("conv-b")).toBe(true);
    await tick();
    // 全局同一时刻只允许一个标题请求：A 未完成前 B 不会发出
    expect(goApp.AIChat).toHaveBeenCalledTimes(1);

    first.resolve({ content: "标题 A" });
    await vi.waitFor(() => expect(goApp.AIChat).toHaveBeenCalledTimes(2));
    order.push("A-title-applied");
    expect(getConv("conv-a").title).toBe("标题 A");
    expect(getConv("conv-b").title).toBe("新对话");

    second.resolve({ content: "标题 B" });
    expect(await runA).toEqual({ ok: true, title: "标题 A" });
    expect(await runB).toEqual({ ok: true, title: "标题 B" });
    await tick();
    expect(order).toEqual(["A-title-applied"]);
    expect(goApp.AIChat).toHaveBeenCalledTimes(2);
    expect(getConv("conv-a").title).toBe("标题 A");
    expect(getConv("conv-b").title).toBe("标题 B");
    expect(isAIConversationTitleGenerating("conv-a")).toBe(false);
    expect(isAIConversationTitleGenerating("conv-b")).toBe(false);
    // B 的请求在 A 之后发出（同一全局队列）
    const requestB = goApp.AIChat.mock.calls[1][0] as { messages: Array<{ content: string }> };
    expect(requestB.messages[0].content).toContain("B 的问题");
    expect(requestB.messages[0].content).not.toContain("A 的问题");
  });

  it("生成期间会话被删除：不写入并返回 skipped missing", async () => {
    seedConversation(turn("问题", "回答"));
    const gate = deferred<{ content: string }>();
    goApp.AIChat.mockImplementationOnce(() => gate.promise);
    const run = notifyAIConversationCompleted("conv-1");
    await vi.waitFor(() => expect(goApp.AIChat).toHaveBeenCalledTimes(1));

    deleteAIConversation("conv-1");
    gate.resolve({ content: "孤儿标题" });
    const result = await run;
    expect(result).toEqual({ ok: false, skipped: true, reason: "missing" });
    expect(loadAIConversations()).toEqual([]);
    expect(isAIConversationTitleGenerating("conv-1")).toBe(false);
    await tick();
    expect(goApp.AIChat).toHaveBeenCalledTimes(1);
  });

  it("生成期间会话被清空：不写入，保留 default 标题与空元数据", async () => {
    seedConversation(turn("问题", "回答"));
    const gate = deferred<{ content: string }>();
    goApp.AIChat.mockImplementationOnce(() => gate.promise);
    const run = refreshAIConversationTitle("conv-1", { force: true, reason: "manual" });
    await vi.waitFor(() => expect(goApp.AIChat).toHaveBeenCalledTimes(1));

    clearAIConversation("conv-1");
    gate.resolve({ content: "过期标题" });
    const result = await run;
    expect(result).toEqual({ ok: false, skipped: true, reason: "not-ready" });
    const latest = getConv("conv-1");
    expect(latest.title).toBe("新对话");
    expect(latest.titleSource).toBe("default");
    expect(latest.titleGeneratedMessageCount).toBeUndefined();
    expect(latest.titleGeneratedAt).toBeUndefined();
    expect(latest.messages).toEqual([]);
    expect(isAIConversationTitleGenerating("conv-1")).toBe(false);
  });

  it("生成期间被手动重命名：自动任务放弃写入，不覆盖用户标题", async () => {
    seedConversation(turn("问题", "回答"));
    const gate = deferred<{ content: string }>();
    goApp.AIChat.mockImplementationOnce(() => gate.promise);
    const run = notifyAIConversationCompleted("conv-1");
    await vi.waitFor(() => expect(goApp.AIChat).toHaveBeenCalledTimes(1));

    renameAIConversation("conv-1", "生成期间的手动标题");
    const before = structuredClone(getConv("conv-1"));
    gate.resolve({ content: "AI 迟到标题" });
    const result = await run;
    expect(result).toEqual({ ok: false, skipped: true, reason: "manual-protected" });
    expect(getConv("conv-1")).toEqual(before);
    expect(getConv("conv-1").title).toBe("生成期间的手动标题");
    expect(getConv("conv-1").titleSource).toBe("manual");
    expect(getConv("conv-1").titleGeneratedMessageCount).toBeUndefined();
    expect(isAIConversationTitleGenerating("conv-1")).toBe(false);
  });

  it("reset 清空在飞标记与队列：旧任务恢复后不写入，新任务不受污染", async () => {
    seedConversation(turn("问题", "回答"));
    const oldGate = deferred<{ content: string }>();
    goApp.AIChat.mockImplementationOnce(() => oldGate.promise);
    const oldRun = refreshAIConversationTitle("conv-1", { force: true, reason: "manual" });
    await vi.waitFor(() => expect(goApp.AIChat).toHaveBeenCalledTimes(1));
    expect(isAIConversationTitleGenerating("conv-1")).toBe(true);

    const unsubscribe = subscribeAIConversationTitleGeneration(() => undefined);
    resetAIConversationTitleGenerationForTests();
    expect(isAIConversationTitleGenerating("conv-1")).toBe(false);
    unsubscribe();

    goApp.AIChat.mockResolvedValueOnce({ content: "重置后的新标题" });
    expect(await refreshAIConversationTitle("conv-1", { reason: "manual" })).toEqual({
      ok: true,
      title: "重置后的新标题",
    });
    expect(getConv("conv-1").title).toBe("重置后的新标题");

    oldGate.resolve({ content: "旧任务标题" });
    expect(await oldRun).toEqual({ ok: false, skipped: true, reason: "cancelled" });
    await tick();
    expect(getConv("conv-1").title).toBe("重置后的新标题");
    expect(getConv("conv-1").titleSource).toBe("auto");
    expect(getConv("conv-1").titleGeneratedMessageCount).toBe(2);
    expect(isAIConversationTitleGenerating("conv-1")).toBe(false);
    expect(goApp.AIChat).toHaveBeenCalledTimes(2);
  });

  it("订阅取消后不再收到标题生成状态通知", async () => {
    seedConversation(turn("问题", "回答"));
    const listener = vi.fn();
    const unsubscribe = subscribeAIConversationTitleGeneration(listener);
    unsubscribe();
    await notifyAIConversationCompleted("conv-1");
    expect(listener).not.toHaveBeenCalled();
  });
});
