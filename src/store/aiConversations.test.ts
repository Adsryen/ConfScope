import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AI_CONVERSATIONS_KEY,
  autoTitleAIConversation,
  clearAIConversation,
  createAIConversation,
  deleteAIConversation,
  deriveConversationTitle,
  getActiveAIConversationId,
  getAIConversationsSnapshot,
  getAIConversationsStateSnapshot,
  getAIConversationTitleSource,
  loadAIConversations,
  renameAIConversation,
  setActiveAIConversationId,
  setAIConversationGeneratedTitle,
  getAIConversationsDocumentData,
  seedAIConversations,
  subscribeAIConversations,
  updateAIConversation,
  type AIConversation,
  type AIConversationMessage,
  type SetGeneratedTitleMeta,
} from "./aiConversations";
import {
  APP_DATA_DOC_KEYS,
  _resetAppDataDocStateForTests,
  collectAppDataDocument,
  hydrateStorageFromDocument,
  installAppDataDocSync,
  type AppDataDocument,
} from "../lib/appDataDoc";

class QuotaExceededError extends Error {
  constructor(message = "quota exceeded") {
    super(message);
    this.name = "QuotaExceededError";
  }
}

class MemoryStorage implements Storage {
  private values = new Map<string, string>();
  limit: number | null;
  failAll = false;
  setItemCalls = 0;

  constructor(options: { limit?: number; initial?: Record<string, string> } = {}) {
    this.limit = options.limit ?? null;
    for (const [key, value] of Object.entries(options.initial ?? {})) this.values.set(key, value);
  }

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.values.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.setItemCalls += 1;
    if (this.failAll) throw new QuotaExceededError("all writes rejected");
    if (this.limit !== null && value.length > this.limit) throw new QuotaExceededError("value exceeds quota");
    this.values.set(key, value);
  }
}

let storage: MemoryStorage;

function advance(ms: number): void {
  vi.setSystemTime(new Date(Date.now() + ms));
}

function restartWith(raw: string | null): MemoryStorage {
  const next = new MemoryStorage(raw ? { initial: { [AI_CONVERSATIONS_KEY]: raw } } : {});
  storage = next;
  vi.stubGlobal("localStorage", next);
  return next;
}

function dispatchStorage(target: EventTarget, key: string | null): void {
  const event = new Event("storage");
  Object.defineProperty(event, "key", { value: key });
  target.dispatchEvent(event);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-25T10:00:00.000Z"));
  vi.spyOn(Math, "random").mockReturnValue(0.123456);
  storage = new MemoryStorage();
  vi.stubGlobal("localStorage", storage);
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>).go;
  _resetAppDataDocStateForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("aiConversations store", () => {
  it("starts empty and tolerates missing, corrupt or malformed storage with a stable snapshot", () => {
    expect(loadAIConversations()).toEqual([]);
    expect(getActiveAIConversationId()).toBeNull();
    const empty = getAIConversationsSnapshot();
    expect(getAIConversationsSnapshot()).toBe(empty);
    expect(getAIConversationsStateSnapshot()).toEqual({ conversations: [], activeId: null });

    storage.setItem(AI_CONVERSATIONS_KEY, "{not json");
    const corrupt = loadAIConversations();
    expect(corrupt).toEqual([]);
    expect(getAIConversationsSnapshot()).toBe(corrupt);
    expect(getActiveAIConversationId()).toBeNull();

    storage.setItem(AI_CONVERSATIONS_KEY, JSON.stringify({ conversations: "nope", activeId: "missing" }));
    expect(loadAIConversations()).toEqual([]);
    expect(getActiveAIConversationId()).toBeNull();
  });

  it("creates conversations with defaults, custom titles and sets the new conversation active", () => {
    const events: number[] = [];
    const unsubscribe = subscribeAIConversations(() => events.push(getAIConversationsSnapshot().length));

    const first = createAIConversation();
    expect(first.id).toMatch(/^chat_/);
    expect(first).toMatchObject({ title: "新对话", titleSource: "default", messages: [] });
    expect(first.titleGeneratedMessageCount).toBeUndefined();
    expect(first.titleGeneratedAt).toBeUndefined();
    expect(getAIConversationTitleSource(first)).toBe("default");
    expect(first.createdAt).toBe("2026-12-25T10:00:00.000Z");
    expect(first.updatedAt).toBe(first.createdAt);
    expect(getActiveAIConversationId()).toBe(first.id);

    advance(1000);
    const second = createAIConversation("  自定义标题  ");
    expect(second.title).toBe("自定义标题");
    expect(second.titleSource).toBe("default");
    expect(second.titleGeneratedMessageCount).toBeUndefined();
    expect(second.titleGeneratedAt).toBeUndefined();
    expect(second.id).not.toBe(first.id);
    expect(loadAIConversations().map((conversation) => conversation.id)).toEqual([second.id, first.id]);
    expect(getActiveAIConversationId()).toBe(second.id);
    expect(getAIConversationsSnapshot()).toBe(loadAIConversations());

    expect(createAIConversation("   ").title).toBe("新对话");
    expect(createAIConversation("题".repeat(150)).title).toBe("题".repeat(100));
    expect(events).toEqual([1, 2, 3, 4]);

    const persisted = JSON.parse(storage.getItem(AI_CONVERSATIONS_KEY)!) as { version: number; activeId: string; conversations: AIConversation[] };
    expect(persisted.version).toBe(1);
    expect(persisted.activeId).toBe(loadAIConversations()[0].id);
    expect(persisted.conversations.map((conversation) => conversation.id)).toEqual(loadAIConversations().map((conversation) => conversation.id));
    expect(persisted.conversations.map((conversation) => conversation.titleSource)).toEqual(["default", "default", "default", "default"]);

    unsubscribe();
    createAIConversation("after unsubscribe");
    expect(events).toEqual([1, 2, 3, 4]);
  });

  it("updates messages, refreshes updatedAt and round-trips reasoning, trace, apiContent and attachment display fields", () => {
    const conversation = createAIConversation("保留标题");
    advance(5000);

    const userMessage = {
      id: "u1",
      role: "user",
      content: "看看这个配置",
      apiContent: "用户问题\n[附件 app.yaml]\nserver:\n  port: 8080",
      password: "pw-user",
      rawArgs: "raw-user-secret",
    } as unknown as AIConversationMessage;
    const assistantMessage = {
      id: "a1",
      role: "assistant",
      content: "结论：端口应改为 9090。",
      reasoning: "先比较两个环境……",
      attachments: [
        { id: "att-1", name: "app.yaml", content: "附件正文-机密-abc", size: 1234 },
        { name: "" },
        "bad",
      ],
      trace: [
        { title: "读取配置", status: "done", note: "Nacos dev/public" },
        { title: "写入确认", status: "rejected" },
        { title: "", status: "done" },
        { title: "坏状态", status: "unknown" },
      ],
      model: "deepseek-chat",
      durationMs: 1200,
      totalTokens: 345,
      pendingToolConfirm: { items: [{ rawArgs: "raw-tool-secret" }] },
      toolResults: "tool-result-secret",
      apiKey: "sk-live-secret",
    } as unknown as AIConversationMessage;
    const followUp = {
      id: "a2",
      role: "assistant",
      content: "补充：注意灰度发布",
      trace: [{ title: "备注", status: "note", note: "手动提示" }],
    } as AIConversationMessage;

    const updated = updateAIConversation(conversation.id, { messages: [userMessage, assistantMessage, followUp] });
    expect(updated).not.toBeNull();
    expect(updated!.updatedAt).toBe("2026-12-25T10:00:05.000Z");
    expect(updated!.title).toBe("保留标题");
    expect(updated!.messages).toEqual([
      { id: "u1", role: "user", content: "看看这个配置", apiContent: "用户问题\n[附件 app.yaml]\nserver:\n  port: 8080" },
      {
        id: "a1",
        role: "assistant",
        content: "结论：端口应改为 9090。",
        reasoning: "先比较两个环境……",
        attachments: [{ id: "att-1", name: "app.yaml", size: 1234 }],
        trace: [
          { title: "读取配置", status: "done", note: "Nacos dev/public" },
          { title: "写入确认", status: "rejected" },
        ],
        model: "deepseek-chat",
        durationMs: 1200,
        totalTokens: 345,
      },
      { id: "a2", role: "assistant", content: "补充：注意灰度发布", trace: [{ title: "备注", status: "note", note: "手动提示" }] },
    ]);

    const raw = storage.getItem(AI_CONVERSATIONS_KEY)!;
    for (const secret of [
      "api-secret-user",
      "pw-user",
      "附件正文-机密-abc",
      "raw-tool-secret",
      "raw-user-secret",
      "tool-result-secret",
      "sk-live-secret",
      "pendingToolConfirm",
      "toolResults",
      "rawArgs",
      "password",
    ]) {
      expect(raw).not.toContain(secret);
    }

    restartWith(raw);
    expect(getActiveAIConversationId()).toBe(conversation.id);
    const [restored] = loadAIConversations();
    expect(restored).toMatchObject({
      id: conversation.id,
      title: "保留标题",
      titleSource: "default",
      createdAt: conversation.createdAt,
      updatedAt: "2026-12-25T10:00:05.000Z",
    });
    expect(restored).not.toHaveProperty("titleGeneratedMessageCount");
    expect(restored).not.toHaveProperty("titleGeneratedAt");
    expect(restored.messages[0]).toEqual({
      id: "u1",
      role: "user",
      content: "看看这个配置",
      apiContent: "用户问题\n[附件 app.yaml]\nserver:\n  port: 8080",
    });
    expect(restored.messages[1]).toMatchObject({
      id: "a1",
      reasoning: "先比较两个环境……",
      attachments: [{ id: "att-1", name: "app.yaml", size: 1234 }],
      trace: [
        { title: "读取配置", status: "done", note: "Nacos dev/public" },
        { title: "写入确认", status: "rejected" },
      ],
      model: "deepseek-chat",
      durationMs: 1200,
      totalTokens: 345,
    });
    expect(restored.messages[2].trace).toEqual([{ title: "备注", status: "note", note: "手动提示" }]);
  });

  it("returns null for missing conversations and ignores empty or missing updates", () => {
    expect(updateAIConversation("chat_missing", { title: "x" })).toBeNull();
    const listener = vi.fn();
    const unsubscribe = subscribeAIConversations(listener);
    const conversation = createAIConversation("标题");
    listener.mockClear();
    const updatedAt = conversation.updatedAt;
    advance(1000);
    expect(updateAIConversation(conversation.id, {})).toEqual(conversation);
    expect(updateAIConversation(conversation.id, {})!.updatedAt).toBe(updatedAt);
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("derives titles and only auto-titles when the current title is empty or default", () => {
    expect(deriveConversationTitle("  帮我\n\t比较  Nacos   配置  ")).toBe("帮我 比较 Nacos 配置");
    expect(deriveConversationTitle("   ")).toBe("新对话");
    expect(deriveConversationTitle("字".repeat(150))).toBe("字".repeat(100));

    const events: string[] = [];
    const unsubscribe = subscribeAIConversations(() => events.push(getAIConversationsSnapshot()[0]?.title ?? ""));
    const conversation = createAIConversation();
    advance(1000);
    expect(autoTitleAIConversation(conversation.id, "  帮我\n比较  Nacos  配置  ")).toBe("帮我 比较 Nacos 配置");
    expect(loadAIConversations()[0]).toMatchObject({
      id: conversation.id,
      title: "帮我 比较 Nacos 配置",
      titleSource: "auto",
      titleGeneratedMessageCount: 0,
      titleGeneratedAt: "2026-12-25T10:00:01.000Z",
      updatedAt: "2026-12-25T10:00:01.000Z",
    });
    expect(storage.getItem(AI_CONVERSATIONS_KEY)).toContain("帮我 比较 Nacos 配置");

    advance(1000);
    expect(autoTitleAIConversation(conversation.id, "另一个问题")).toBe("帮我 比较 Nacos 配置");
    expect(loadAIConversations()[0].updatedAt).toBe("2026-12-25T10:00:01.000Z");
    expect(loadAIConversations()[0].titleGeneratedAt).toBe("2026-12-25T10:00:01.000Z");

    const custom = createAIConversation("自定义名称");
    unsubscribe();
    const customEvents: number[] = [];
    const unsubscribeCustom = subscribeAIConversations(() => customEvents.push(1));
    expect(autoTitleAIConversation(custom.id, "不应覆盖")).toBe("自定义名称");
    expect(customEvents).toEqual([]);
    updateAIConversation(custom.id, { messages: [{ id: "m1", role: "user", content: "用户第一条消息" }] });
    expect(loadAIConversations().find((item) => item.id === custom.id)?.title).toBe("自定义名称");
    expect(autoTitleAIConversation(custom.id, "用户第一条消息")).toBe("自定义名称");
    expect(autoTitleAIConversation("chat_missing", "x")).toBe("");
    unsubscribeCustom();

    const freshDefault = createAIConversation();
    expect(autoTitleAIConversation(freshDefault.id, "   \n  ")).toBe("新对话");
    expect(loadAIConversations().find((item) => item.id === freshDefault.id)).toMatchObject({
      title: "新对话",
      titleSource: "default",
    });
    expect(loadAIConversations().find((item) => item.id === freshDefault.id)).not.toHaveProperty("titleGeneratedMessageCount");
  });

  it("renames with trim and length cap, rejects empty names and skips redundant writes", () => {
    const conversation = createAIConversation("旧名");
    updateAIConversation(conversation.id, { messages: [{ id: "m1", role: "user", content: "最近聊天" }] });
    expect(setAIConversationGeneratedTitle(conversation.id, "AI 生成的标题", { messageCount: 1, generatedAt: "2026-12-25T10:00:00.500Z" }).applied).toBe(true);
    const listener = vi.fn();
    const unsubscribe = subscribeAIConversations(listener);
    advance(1000);

    expect(renameAIConversation(conversation.id, "   ")).toBe(false);
    expect(renameAIConversation(conversation.id, "")).toBe(false);
    expect(renameAIConversation("chat_missing", "x")).toBe(false);
    expect(listener).not.toHaveBeenCalled();

    expect(renameAIConversation(conversation.id, "  新名字  ")).toBe(true);
    expect(loadAIConversations()[0]).toMatchObject({
      title: "新名字",
      titleSource: "manual",
      updatedAt: "2026-12-25T10:00:01.000Z",
    });
    expect(loadAIConversations()[0]).not.toHaveProperty("titleGeneratedMessageCount");
    expect(loadAIConversations()[0]).not.toHaveProperty("titleGeneratedAt");
    expect(listener).toHaveBeenCalledTimes(1);

    expect(renameAIConversation(conversation.id, "   ")).toBe(false);
    expect(loadAIConversations()[0]).toMatchObject({ title: "新名字", titleSource: "manual" });
    expect(listener).toHaveBeenCalledTimes(1);

    expect(renameAIConversation(conversation.id, "新名字")).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(renameAIConversation(conversation.id, "名".repeat(120))).toBe(true);
    expect(loadAIConversations()[0].title).toBe("名".repeat(100));
    expect(loadAIConversations()[0].titleSource).toBe("manual");
    expect(getAIConversationsSnapshot()).toBe(loadAIConversations());
    unsubscribe();
  });

  it("deletes with active fallback, clears without dropping history and persists explicit null active", () => {
    const a = createAIConversation("A");
    advance(1000);
    const b = createAIConversation("B");
    advance(1000);
    const c = createAIConversation("C");
    const listener = vi.fn();
    const unsubscribe = subscribeAIConversations(listener);

    setActiveAIConversationId(a.id);
    expect(getActiveAIConversationId()).toBe(a.id);
    expect(listener).toHaveBeenCalledTimes(1);

    // 删除非 active：active 不变
    expect(deleteAIConversation(b.id).map((item) => item.id)).toEqual([c.id, a.id]);
    expect(getActiveAIConversationId()).toBe(a.id);
    expect(listener).toHaveBeenCalledTimes(2);

    // 删除 active：回退到 updatedAt 最新的剩余会话
    expect(deleteAIConversation(a.id).map((item) => item.id)).toEqual([c.id]);
    expect(getActiveAIConversationId()).toBe(c.id);

    // clear：保留会话、清空消息、标题重置、updatedAt 刷新
    updateAIConversation(c.id, {
      title: "C 修改",
      messages: [
        { id: "m1", role: "user", content: "hello" },
        { id: "m2", role: "assistant", content: "world" },
      ],
    });
    expect(
      setAIConversationGeneratedTitle(c.id, "C 的 AI 标题", { messageCount: 2, generatedAt: "2026-12-25T10:00:02.500Z" }).applied
    ).toBe(true);
    advance(3000);
    clearAIConversation(c.id);
    expect(loadAIConversations()).toHaveLength(1);
    expect(loadAIConversations()[0]).toMatchObject({
      id: c.id,
      title: "新对话",
      titleSource: "default",
      messages: [],
      createdAt: c.createdAt,
      updatedAt: "2026-12-25T10:00:05.000Z",
    });
    expect(loadAIConversations()[0]).not.toHaveProperty("titleGeneratedMessageCount");
    expect(loadAIConversations()[0]).not.toHaveProperty("titleGeneratedAt");
    expect(getActiveAIConversationId()).toBe(c.id);

    const raw = storage.getItem(AI_CONVERSATIONS_KEY)!;
    restartWith(raw);
    expect(loadAIConversations()[0]).toMatchObject({ id: c.id, title: "新对话", titleSource: "default", messages: [] });
    expect(loadAIConversations()[0]).not.toHaveProperty("titleGeneratedAt");
    expect(getActiveAIConversationId()).toBe(c.id);

    // 显式 null active 持久化；无效 id 忽略
    setActiveAIConversationId(null);
    expect(getActiveAIConversationId()).toBeNull();
    const rawWithNull = storage.getItem(AI_CONVERSATIONS_KEY)!;
    restartWith(rawWithNull);
    expect(getActiveAIConversationId()).toBeNull();
    const callsBefore = listener.mock.calls.length;
    setActiveAIConversationId("chat_missing");
    expect(getActiveAIConversationId()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(callsBefore);

    // 删除最后一个会话 → active null
    expect(deleteAIConversation(c.id)).toEqual([]);
    expect(getActiveAIConversationId()).toBeNull();
    expect(loadAIConversations()).toEqual([]);
    unsubscribe();
  });

  it("normalizes legacy and invalid records, sorts by updatedAt descending and strips unknown fields", () => {
    const longTitle = "长".repeat(130);
    storage.setItem(
      AI_CONVERSATIONS_KEY,
      JSON.stringify({
        activeId: "conv-old-active",
        conversations: [
          null,
          "bad",
          42,
          { foo: "bar" },
          { id: "" },
          {
            id: "conv-a",
            title: "  A  ",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-03T00:00:00.000Z",
            extra: "drop-me",
            messages: [
              {
                id: "m1",
                role: "user",
                content: "hi",
                apiContent: "api hi",
                attachments: [
                  { id: "x", name: "f.txt", content: "must-not-survive", size: 10 },
                  { name: "" },
                  { id: "y", name: "g.txt", size: -1 },
                ],
                trace: [
                  { title: "t", status: "done", note: "n" },
                  { title: "bad", status: "weird" },
                ],
                pendingToolConfirm: { a: 1 },
                rawArgs: "x",
                apiKey: "k",
              },
              { id: "m2", role: "system", content: "drop" },
              { id: "m3", role: "assistant" },
              { role: "assistant", content: "no id" },
              5,
            ],
          },
          { id: "conv-a", title: "duplicate", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-09T00:00:00.000Z", messages: [] },
          { id: "conv-b", title: longTitle, createdAt: "not-a-date", updatedAt: "2026-01-02T00:00:00.000Z", messages: "not-array" },
          { id: "conv-c", title: 123, createdAt: "2026-01-04T00:00:00.000Z", messages: [] },
          { id: "conv-old-active", title: "Active", createdAt: "2025-12-01T00:00:00.000Z", updatedAt: "2025-12-01T00:00:00.000Z", messages: [] },
        ],
      })
    );

    const list = loadAIConversations();
    expect(list.map((conversation) => conversation.id)).toEqual(["conv-c", "conv-a", "conv-b", "conv-old-active"]);
    expect(getActiveAIConversationId()).toBe("conv-old-active");
    const convA = list.find((conversation) => conversation.id === "conv-a")!;
    expect(convA.title).toBe("A");
    // 旧数据缺 titleSource：非默认标题归 auto（legacy，无生成计数），不能误判为 manual
    expect(convA.titleSource).toBe("auto");
    expect(convA).not.toHaveProperty("titleGeneratedMessageCount");
    expect(convA).not.toHaveProperty("titleGeneratedAt");
    expect(convA).not.toHaveProperty("extra");
    expect(convA.messages).toHaveLength(2);
    expect(convA.messages[0]).toEqual({
      id: "m1",
      role: "user",
      content: "hi",
      apiContent: "api hi",
      attachments: [
        { id: "x", name: "f.txt", size: 10 },
        { id: "y", name: "g.txt" },
      ],
      trace: [{ title: "t", status: "done", note: "n" }],
    });
    expect(convA.messages[1]).toMatchObject({ role: "assistant", content: "no id" });
    expect(convA.messages[1].id).toMatch(/^msg_/);
    for (const message of convA.messages) {
      for (const key of ["pendingToolConfirm", "rawArgs", "apiKey", "password", "toolResults"]) {
        expect(message).not.toHaveProperty(key);
      }
    }
    expect(convA.messages[0].attachments![0]).not.toHaveProperty("content");

    const convB = list.find((conversation) => conversation.id === "conv-b")!;
    expect(convB.title).toBe("长".repeat(100));
    expect(convB.titleSource).toBe("auto");
    expect(convB).not.toHaveProperty("titleGeneratedMessageCount");
    expect(convB.createdAt).toBe("2026-01-02T00:00:00.000Z");
    expect(convB.messages).toEqual([]);

    const convC = list.find((conversation) => conversation.id === "conv-c")!;
    expect(convC.title).toBe("新对话");
    expect(convC.titleSource).toBe("default");
    expect(convC.updatedAt).toBe("2026-01-04T00:00:00.000Z");
    const convOldActive = list.find((conversation) => conversation.id === "conv-old-active")!;
    expect(convOldActive.titleSource).toBe("auto");
    expect(convOldActive).not.toHaveProperty("titleGeneratedMessageCount");

    // 任意写入后：存储按 updatedAt 倒序，未知字段不会写回
    advance(10_000);
    expect(renameAIConversation("conv-b", "B 改名")).toBe(true);
    const persisted = JSON.parse(storage.getItem(AI_CONVERSATIONS_KEY)!) as { conversations: AIConversation[] };
    expect(persisted.conversations.map((conversation) => conversation.id)).toEqual(["conv-b", "conv-c", "conv-a", "conv-old-active"]);
    const rawAfter = storage.getItem(AI_CONVERSATIONS_KEY)!;
    for (const dropped of ["must-not-survive", "drop-me", "pendingToolConfirm", "rawArgs", "apiKey"]) {
      expect(rawAfter).not.toContain(dropped);
    }
    const persistedAfter = JSON.parse(rawAfter) as { conversations: AIConversation[] };
    expect(persistedAfter.conversations.find((conversation) => conversation.id === "conv-b")).toMatchObject({
      title: "B 改名",
      titleSource: "manual",
    });
    expect(persistedAfter.conversations.find((conversation) => conversation.id === "conv-b")).not.toHaveProperty("titleGeneratedMessageCount");
    expect(persistedAfter.conversations.find((conversation) => conversation.id === "conv-a")).toMatchObject({ titleSource: "auto" });
    expect(persistedAfter.conversations.find((conversation) => conversation.id === "conv-c")).toMatchObject({ titleSource: "default" });
  });

  it("defaults missing activeId to the newest conversation but keeps an explicit null active", () => {
    const legacy = [
      { id: "legacy-old", title: "旧", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", messages: [] },
      { id: "legacy-new", title: "新", createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", messages: [] },
    ];
    storage.setItem(AI_CONVERSATIONS_KEY, JSON.stringify(legacy));
    expect(loadAIConversations().map((conversation) => conversation.id)).toEqual(["legacy-new", "legacy-old"]);
    expect(getActiveAIConversationId()).toBe("legacy-new");

    storage.setItem(AI_CONVERSATIONS_KEY, JSON.stringify({ conversations: legacy, activeId: null }));
    expect(getActiveAIConversationId()).toBeNull();

    storage.setItem(AI_CONVERSATIONS_KEY, JSON.stringify({ conversations: legacy, activeId: "dangling" }));
    expect(getActiveAIConversationId()).toBe("legacy-new");
  });

  it("caps conversations at 100 while always keeping the active conversation", () => {
    const conversations = Array.from({ length: 105 }, (_, index) => ({
      id: `conv-${index}`,
      title: `会话 ${index}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      updatedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      messages: [],
    }));
    storage.setItem(AI_CONVERSATIONS_KEY, JSON.stringify({ version: 1, activeId: "conv-0", conversations }));
    const list = loadAIConversations();
    expect(list).toHaveLength(100);
    expect(list[0].id).toBe("conv-104");
    expect(list[list.length - 1].id).toBe("conv-0");
    expect(list.some((conversation) => conversation.id === "conv-5")).toBe(false);
    expect(getActiveAIConversationId()).toBe("conv-0");

    advance(1000);
    renameAIConversation("conv-0", "置顶的 active");
    const persisted = JSON.parse(storage.getItem(AI_CONVERSATIONS_KEY)!) as { conversations: AIConversation[]; activeId: string };
    expect(persisted.conversations).toHaveLength(100);
    expect(persisted.activeId).toBe("conv-0");
    expect(persisted.conversations[0].id).toBe("conv-0");
  });

  it("caps messages at 500 per conversation and keeps the most recent ones", () => {
    const messages = Array.from({ length: 510 }, (_, index) => ({
      id: `m${index}`,
      role: index % 2 === 0 ? "user" : "assistant",
      content: `message-${index}`,
    }));
    storage.setItem(
      AI_CONVERSATIONS_KEY,
      JSON.stringify({
        version: 1,
        activeId: "big",
        conversations: [{ id: "big", title: "长对话", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", messages }],
      })
    );
    const [big] = loadAIConversations();
    expect(big.messages).toHaveLength(500);
    expect(big.messages[0]).toEqual({ id: "m10", role: "user", content: "message-10" });
    expect(big.messages[499]).toEqual({ id: "m509", role: "assistant", content: "message-509" });

    // update 同样应用 500 条上限
    const updated = updateAIConversation("big", { messages: messages as AIConversationMessage[] });
    expect(updated!.messages).toHaveLength(500);
    expect(updated!.messages[499].id).toBe("m509");
  });

  it("notifies subscribers synchronously, isolates listener errors and keeps snapshots stable between writes", () => {
    const calls: string[] = [];
    const unsubscribeFirst = subscribeAIConversations(() => {
      calls.push("first");
      throw new Error("listener boom");
    });
    const unsubscribeSecond = subscribeAIConversations(() => calls.push("second"));

    const beforeList = getAIConversationsSnapshot();
    const beforeState = getAIConversationsStateSnapshot();
    expect(getAIConversationsSnapshot()).toBe(beforeList);
    expect(getAIConversationsStateSnapshot()).toBe(beforeState);

    const conversation = createAIConversation("A");
    expect(calls).toEqual(["first", "second"]);
    const afterCreateList = getAIConversationsSnapshot();
    expect(afterCreateList).not.toBe(beforeList);
    expect(getAIConversationsSnapshot()).toBe(afterCreateList);
    expect(getAIConversationsStateSnapshot().activeId).toBe(conversation.id);

    const stateBeforeActive = getAIConversationsStateSnapshot();
    const listBeforeActive = getAIConversationsSnapshot();
    calls.length = 0;
    setActiveAIConversationId(null);
    expect(calls).toEqual(["first", "second"]);
    expect(getAIConversationsStateSnapshot()).not.toBe(stateBeforeActive);
    expect(getAIConversationsStateSnapshot().activeId).toBeNull();
    expect(getAIConversationsSnapshot()).toBe(listBeforeActive);

    calls.length = 0;
    unsubscribeFirst();
    unsubscribeSecond();
    createAIConversation("after unsubscribe");
    expect(calls).toEqual([]);
  });

  it("reloads from cross-tab storage events while subscribed", () => {
    const target = new EventTarget();
    vi.stubGlobal("window", {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
    });
    const listener = vi.fn();
    const unsubscribe = subscribeAIConversations(listener);
    const remote = new MemoryStorage({
      initial: {
        [AI_CONVERSATIONS_KEY]: JSON.stringify({
          version: 1,
          activeId: "chat_remote",
          conversations: [
            {
              id: "chat_remote",
              title: "远端会话",
              createdAt: "2026-12-25T09:00:00.000Z",
              updatedAt: "2026-12-25T09:00:00.000Z",
              messages: [],
            },
          ],
        }),
      },
    });
    vi.stubGlobal("localStorage", remote);
    expect(listener).not.toHaveBeenCalled();

    dispatchStorage(target, AI_CONVERSATIONS_KEY);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(loadAIConversations().map((conversation) => conversation.id)).toEqual(["chat_remote"]);
    expect(getActiveAIConversationId()).toBe("chat_remote");

    dispatchStorage(target, "cs.settings");
    expect(listener).toHaveBeenCalledTimes(1);

    remote.clear();
    dispatchStorage(target, null);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(loadAIConversations()).toEqual([]);

    unsubscribe();
    dispatchStorage(target, AI_CONVERSATIONS_KEY);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("normalizes title metadata for legacy and invalid records without misclassifying them as manual", () => {
    const base = { createdAt: "2026-01-01T00:00:00.000Z", messages: [] };
    storage.setItem(
      AI_CONVERSATIONS_KEY,
      JSON.stringify({
        version: 1,
        activeId: null,
        conversations: [
          {
            ...base,
            id: "legacy-default",
            title: "  新对话  ",
            updatedAt: "2026-01-20T00:00:00.000Z",
            titleGeneratedMessageCount: 4,
            titleGeneratedAt: "2026-01-02T00:00:00.000Z",
          },
          { ...base, id: "legacy-default-missing-title", createdAt: "not-a-date", updatedAt: "2026-01-02T00:00:00.000Z" },
          {
            ...base,
            id: "legacy-auto",
            title: "第一条用户消息……",
            updatedAt: "2026-01-03T00:00:00.000Z",
            titleGeneratedMessageCount: 9,
            titleGeneratedAt: " 2026-01-02T03:04:05.000Z ",
          },
          {
            ...base,
            id: "bad-source",
            title: "非法来源但历史标题",
            titleSource: "MANUAL",
            updatedAt: "2026-01-04T00:00:00.000Z",
            titleGeneratedMessageCount: 3,
          },
          { ...base, id: "bad-source-default", title: "", titleSource: 42, updatedAt: "2026-01-05T00:00:00.000Z" },
          {
            ...base,
            id: "explicit-auto",
            title: "AI 总结",
            titleSource: "auto",
            titleGeneratedMessageCount: 6,
            titleGeneratedAt: "2026-02-01T00:00:00.000Z",
            updatedAt: "2026-01-06T00:00:00.000Z",
          },
          {
            ...base,
            id: "auto-negative-count",
            title: "AI 标题",
            titleSource: "auto",
            titleGeneratedMessageCount: -1,
            titleGeneratedAt: "2026-02-02T00:00:00.000Z",
            updatedAt: "2026-01-07T00:00:00.000Z",
          },
          {
            ...base,
            id: "auto-fraction-count",
            title: "AI 标题",
            titleSource: "auto",
            titleGeneratedMessageCount: 2.5,
            updatedAt: "2026-01-08T00:00:00.000Z",
          },
          {
            ...base,
            id: "auto-string-count",
            title: "AI 标题",
            titleSource: "auto",
            titleGeneratedMessageCount: "7",
            updatedAt: "2026-01-09T00:00:00.000Z",
          },
          {
            ...base,
            id: "auto-null-count",
            title: "AI 标题",
            titleSource: "auto",
            titleGeneratedMessageCount: null,
            titleGeneratedAt: "   ",
            updatedAt: "2026-01-10T00:00:00.000Z",
          },
          {
            ...base,
            id: "explicit-manual",
            title: "我命名的",
            titleSource: "manual",
            titleGeneratedMessageCount: 8,
            titleGeneratedAt: "2026-02-01T00:00:00.000Z",
            updatedAt: "2026-01-11T00:00:00.000Z",
          },
          {
            ...base,
            id: "explicit-default",
            title: "新对话",
            titleSource: "default",
            titleGeneratedMessageCount: 8,
            titleGeneratedAt: "2026-02-01T00:00:00.000Z",
            updatedAt: "2026-01-12T00:00:00.000Z",
          },
        ],
      })
    );

    const list = loadAIConversations();
    const byId = new Map(list.map((conversation) => [conversation.id, conversation]));
    const legacyDefault = byId.get("legacy-default")!;
    expect(legacyDefault).toMatchObject({ title: "新对话", titleSource: "default" });
    expect(legacyDefault).not.toHaveProperty("titleGeneratedMessageCount");
    expect(legacyDefault).not.toHaveProperty("titleGeneratedAt");

    const legacyDefaultMissingTitle = byId.get("legacy-default-missing-title")!;
    expect(legacyDefaultMissingTitle).toMatchObject({ title: "新对话", titleSource: "default" });
    expect(legacyDefaultMissingTitle).not.toHaveProperty("titleGeneratedMessageCount");

    const legacyAuto = byId.get("legacy-auto")!;
    expect(legacyAuto).toMatchObject({
      title: "第一条用户消息……",
      titleSource: "auto",
      titleGeneratedAt: "2026-01-02T03:04:05.000Z",
    });
    expect(legacyAuto).not.toHaveProperty("titleGeneratedMessageCount");

    const badSource = byId.get("bad-source")!;
    expect(badSource).toMatchObject({ title: "非法来源但历史标题", titleSource: "auto" });
    expect(badSource).not.toHaveProperty("titleGeneratedMessageCount");
    expect(badSource).not.toHaveProperty("titleGeneratedAt");

    expect(byId.get("bad-source-default")).toMatchObject({ title: "新对话", titleSource: "default" });

    const explicitAuto = byId.get("explicit-auto")!;
    expect(explicitAuto).toMatchObject({
      title: "AI 总结",
      titleSource: "auto",
      titleGeneratedMessageCount: 6,
      titleGeneratedAt: "2026-02-01T00:00:00.000Z",
    });

    for (const id of ["auto-negative-count", "auto-fraction-count", "auto-string-count", "auto-null-count"]) {
      const conversation = byId.get(id)!;
      expect(conversation.titleSource).toBe("auto");
      expect(conversation).not.toHaveProperty("titleGeneratedMessageCount");
    }
    expect(byId.get("auto-negative-count")!.titleGeneratedAt).toBe("2026-02-02T00:00:00.000Z");
    expect(byId.get("auto-null-count")).not.toHaveProperty("titleGeneratedAt");

    for (const id of ["explicit-manual", "explicit-default"]) {
      const conversation = byId.get(id)!;
      expect(conversation).not.toHaveProperty("titleGeneratedMessageCount");
      expect(conversation).not.toHaveProperty("titleGeneratedAt");
    }
    expect(byId.get("explicit-manual")).toMatchObject({ title: "我命名的", titleSource: "manual" });
    expect(byId.get("explicit-default")).toMatchObject({ title: "新对话", titleSource: "default" });
    expect(getAIConversationTitleSource(byId.get("explicit-manual"))).toBe("manual");
    expect(getAIConversationTitleSource(undefined)).toBe("default");

    // 任意写入后规整结果落盘，重启/seed 恢复一致
    expect(renameAIConversation("explicit-manual", "我命名的 2")).toBe(true);
    const raw = storage.getItem(AI_CONVERSATIONS_KEY)!;
    const persisted = JSON.parse(raw) as { conversations: AIConversation[] };
    expect(persisted.conversations.find((conversation) => conversation.id === "explicit-auto")).toMatchObject({
      titleSource: "auto",
      titleGeneratedMessageCount: 6,
      titleGeneratedAt: "2026-02-01T00:00:00.000Z",
    });
    const persistedLegacy = persisted.conversations.find((conversation) => conversation.id === "legacy-auto")!;
    expect(persistedLegacy.titleSource).toBe("auto");
    expect(persistedLegacy).not.toHaveProperty("titleGeneratedMessageCount");

    restartWith(raw);
    const reloaded = loadAIConversations();
    expect(reloaded).toEqual(persisted.conversations);

    const seededMirror = seedAIConversations({ version: 1, activeId: "explicit-auto", conversations: persisted.conversations });
    const seededList = JSON.parse(seededMirror) as { activeId: string | null; conversations: AIConversation[] };
    expect(seededList.activeId).toBe("explicit-auto");
    expect(seededList.conversations.find((conversation) => conversation.id === "explicit-auto")).toMatchObject({
      titleSource: "auto",
      titleGeneratedMessageCount: 6,
      titleGeneratedAt: "2026-02-01T00:00:00.000Z",
    });
    expect(loadAIConversations().find((conversation) => conversation.id === "explicit-auto")).toMatchObject({
      titleSource: "auto",
      titleGeneratedMessageCount: 6,
    });
  });

  it("sets generated titles with metadata without touching updatedAt, ordering or messages", () => {
    const older = createAIConversation("旧会话");
    updateAIConversation(older.id, { messages: [{ id: "old-1", role: "user", content: "旧消息" }] });
    advance(1000);
    const newer = createAIConversation("新会话");
    updateAIConversation(newer.id, {
      messages: [
        { id: "m1", role: "user", content: "最近聊了发布计划" },
        { id: "m2", role: "assistant", content: "分三步发布" },
      ],
    });
    advance(1000);

    const listener = vi.fn();
    const unsubscribe = subscribeAIConversations(listener);
    const before = loadAIConversations();
    expect(before.map((conversation) => conversation.id)).toEqual([newer.id, older.id]);
    const messagesBefore = before[0].messages;
    const olderBefore = before[1];
    advance(5000);

    expect(
      setAIConversationGeneratedTitle(newer.id, "  最近聊天的\n  AI 总结主题  ", {
        messageCount: 2.9,
        generatedAt: "2026-12-25T11:00:00.000Z",
      })
    ).toEqual({ applied: true, title: "最近聊天的 AI 总结主题" });
    expect(listener).toHaveBeenCalledTimes(1);

    const after = loadAIConversations();
    expect(after.map((conversation) => conversation.id)).toEqual([newer.id, older.id]);
    expect(after[0]).toMatchObject({
      id: newer.id,
      title: "最近聊天的 AI 总结主题",
      titleSource: "auto",
      titleGeneratedMessageCount: 2,
      titleGeneratedAt: "2026-12-25T11:00:00.000Z",
      updatedAt: before[0].updatedAt,
    });
    expect(after[0].updatedAt).toBe("2026-12-25T10:00:01.000Z");
    expect(after[0].messages).toBe(messagesBefore);
    expect(after[1]).toBe(olderBefore);
    expect(storage.getItem(AI_CONVERSATIONS_KEY)).toContain("titleGeneratedMessageCount");

    // 标题文本相同、仅计数/时间变化：仍然落盘并通知
    advance(3000);
    expect(setAIConversationGeneratedTitle(newer.id, "最近聊天的 AI 总结主题", { messageCount: 5 })).toEqual({
      applied: true,
      title: "最近聊天的 AI 总结主题",
    });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(loadAIConversations()[0]).toMatchObject({
      title: "最近聊天的 AI 总结主题",
      titleSource: "auto",
      titleGeneratedMessageCount: 5,
      titleGeneratedAt: "2026-12-25T10:00:10.000Z",
      updatedAt: "2026-12-25T10:00:01.000Z",
    });
    expect(loadAIConversations().map((conversation) => conversation.id)).toEqual([newer.id, older.id]);
    expect(loadAIConversations()[0].messages).toBe(messagesBefore);
    const persisted = JSON.parse(storage.getItem(AI_CONVERSATIONS_KEY)!) as { conversations: AIConversation[] };
    expect(persisted.conversations[0]).toMatchObject({
      id: newer.id,
      titleSource: "auto",
      titleGeneratedMessageCount: 5,
      titleGeneratedAt: "2026-12-25T10:00:10.000Z",
    });

    // 负计数归零；空 generatedAt 回退当前时间
    advance(1500);
    expect(setAIConversationGeneratedTitle(newer.id, "重新总结", { messageCount: -7, generatedAt: "   " })).toEqual({
      applied: true,
      title: "重新总结",
    });
    expect(loadAIConversations()[0]).toMatchObject({
      titleGeneratedMessageCount: 0,
      titleGeneratedAt: "2026-12-25T10:00:11.500Z",
      updatedAt: "2026-12-25T10:00:01.000Z",
    });
    expect(listener).toHaveBeenCalledTimes(3);

    // 超长标题按存储上限截断为 100 码点
    expect(setAIConversationGeneratedTitle(newer.id, "题".repeat(150), { messageCount: 1 }).title).toBe("题".repeat(100));
    expect(loadAIConversations()[0].title).toBe("题".repeat(100));
    unsubscribe();
  });

  it("records default→auto for an unchanged title text and rejects empty or invalid generation requests", () => {
    const conversation = createAIConversation("已经是标题");
    const listener = vi.fn();
    const unsubscribe = subscribeAIConversations(listener);
    const callsBefore = storage.setItemCalls;

    expect(setAIConversationGeneratedTitle("chat_missing", "标题", { messageCount: 1 })).toEqual({ applied: false, reason: "missing" });
    expect(setAIConversationGeneratedTitle(conversation.id, "   \n\t  ", { messageCount: 1 })).toEqual({ applied: false, reason: "empty" });
    expect(setAIConversationGeneratedTitle(conversation.id, undefined as unknown as string, { messageCount: 1 })).toEqual({
      applied: false,
      reason: "invalid",
    });
    for (const badCount of [NaN, Infinity, -Infinity, "3", null, undefined]) {
      expect(
        setAIConversationGeneratedTitle(conversation.id, "标题", { messageCount: badCount as unknown as number })
      ).toEqual({ applied: false, reason: "invalid" });
    }
    expect(
      setAIConversationGeneratedTitle(conversation.id, "标题", undefined as unknown as SetGeneratedTitleMeta)
    ).toEqual({ applied: false, reason: "invalid" });
    expect(loadAIConversations()[0]).toMatchObject({ title: "已经是标题", titleSource: "default" });
    expect(loadAIConversations()[0]).not.toHaveProperty("titleGeneratedMessageCount");
    expect(loadAIConversations()[0]).not.toHaveProperty("titleGeneratedAt");
    expect(listener).not.toHaveBeenCalled();
    expect(storage.setItemCalls).toBe(callsBefore);

    // 标题文本相同，但来源 default→auto 且写入元数据：必须持久化并通知
    advance(1000);
    expect(setAIConversationGeneratedTitle(conversation.id, "已经是标题", { messageCount: 0 })).toEqual({
      applied: true,
      title: "已经是标题",
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(storage.setItemCalls).toBe(callsBefore + 1);
    expect(loadAIConversations()[0]).toMatchObject({
      title: "已经是标题",
      titleSource: "auto",
      titleGeneratedMessageCount: 0,
      titleGeneratedAt: "2026-12-25T10:00:01.000Z",
      updatedAt: conversation.updatedAt,
    });
    unsubscribe();
  });

  it("protects manually renamed titles from generated updates until force is explicit", () => {
    const conversation = createAIConversation("AI 旧标题");
    updateAIConversation(conversation.id, {
      messages: [
        { id: "m1", role: "user", content: "hello" },
        { id: "m2", role: "assistant", content: "hi" },
      ],
    });
    expect(
      setAIConversationGeneratedTitle(conversation.id, "AI 总结", { messageCount: 2, generatedAt: "2026-12-25T10:01:00.000Z" })
        .applied
    ).toBe(true);

    const listener = vi.fn();
    const unsubscribe = subscribeAIConversations(listener);
    expect(renameAIConversation(conversation.id, "  用户手动的标题  ")).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    const manual = loadAIConversations()[0];
    expect(manual).toMatchObject({ title: "用户手动的标题", titleSource: "manual" });
    expect(manual).not.toHaveProperty("titleGeneratedMessageCount");
    expect(manual).not.toHaveProperty("titleGeneratedAt");
    const manualUpdatedAt = manual.updatedAt;

    // 空名不改变 manual 状态
    expect(renameAIConversation(conversation.id, "   ")).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);

    advance(5000);
    expect(setAIConversationGeneratedTitle(conversation.id, "覆盖尝试", { messageCount: 5 })).toEqual({
      applied: false,
      reason: "manual",
    });
    expect(setAIConversationGeneratedTitle(conversation.id, "覆盖尝试", { messageCount: 5, force: false })).toEqual({
      applied: false,
      reason: "manual",
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(loadAIConversations()[0]).toMatchObject({
      title: "用户手动的标题",
      titleSource: "manual",
      updatedAt: manualUpdatedAt,
    });
    expect(loadAIConversations()[0]).not.toHaveProperty("titleGeneratedMessageCount");
    expect(autoTitleAIConversation(conversation.id, "旧启发式也不应覆盖")).toBe("用户手动的标题");
    expect(listener).toHaveBeenCalledTimes(1);

    // force: true 允许覆盖并转回 auto，仍然不改 updatedAt/排序/消息
    const messagesBefore = loadAIConversations()[0].messages;
    expect(
      setAIConversationGeneratedTitle(conversation.id, "强制覆盖", {
        messageCount: 7,
        generatedAt: "2026-12-25T10:30:00.000Z",
        force: true,
      })
    ).toEqual({ applied: true, title: "强制覆盖" });
    expect(listener).toHaveBeenCalledTimes(2);
    const forced = loadAIConversations()[0];
    expect(forced).toMatchObject({
      title: "强制覆盖",
      titleSource: "auto",
      titleGeneratedMessageCount: 7,
      titleGeneratedAt: "2026-12-25T10:30:00.000Z",
      updatedAt: manualUpdatedAt,
    });
    expect(forced.messages).toBe(messagesBefore);
    unsubscribe();
  });

  it("marks an unchanged title as manual when renaming an auto conversation and clears generation metadata", () => {
    const conversation = createAIConversation();
    updateAIConversation(conversation.id, { messages: [{ id: "m1", role: "user", content: "x" }] });
    setAIConversationGeneratedTitle(conversation.id, "保留这段标题", { messageCount: 1, generatedAt: "2026-12-25T10:00:00.000Z" });
    const before = loadAIConversations()[0];
    const listener = vi.fn();
    const unsubscribe = subscribeAIConversations(listener);
    advance(2000);

    expect(renameAIConversation(conversation.id, "  保留这段标题  ")).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    const after = loadAIConversations()[0];
    expect(after).toMatchObject({ title: "保留这段标题", titleSource: "manual", updatedAt: before.updatedAt });
    expect(after).not.toHaveProperty("titleGeneratedMessageCount");
    expect(after).not.toHaveProperty("titleGeneratedAt");
    expect(renameAIConversation(conversation.id, "保留这段标题")).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("keeps title metadata across ordinary updates and resets only when the title is cleared back to default", () => {
    const conversation = createAIConversation();
    updateAIConversation(conversation.id, { messages: [{ id: "m1", role: "user", content: "x" }] });
    setAIConversationGeneratedTitle(conversation.id, "AI 标题", { messageCount: 1, generatedAt: "2026-12-25T10:02:00.000Z" });
    advance(1000);

    const retitled = updateAIConversation(conversation.id, { title: "普通 update 改名" })!;
    expect(retitled).toMatchObject({
      title: "普通 update 改名",
      titleSource: "auto",
      titleGeneratedMessageCount: 1,
      titleGeneratedAt: "2026-12-25T10:02:00.000Z",
    });
    // 普通 update 不转为 manual：仍可被 AI 标题更新
    expect(setAIConversationGeneratedTitle(conversation.id, "AI 再次总结", { messageCount: 1 }).applied).toBe(true);

    // manual 状态经普通 update 仍受保护
    expect(renameAIConversation(conversation.id, "手动名")).toBe(true);
    advance(1000);
    const manualRetitled = updateAIConversation(conversation.id, { title: "手动名 2" })!;
    expect(manualRetitled).toMatchObject({ title: "手动名 2", titleSource: "manual" });
    expect(manualRetitled).not.toHaveProperty("titleGeneratedMessageCount");
    expect(manualRetitled).not.toHaveProperty("titleGeneratedAt");
    expect(setAIConversationGeneratedTitle(conversation.id, "不应覆盖", { messageCount: 1 }).reason).toBe("manual");

    // 清空回默认 → default 状态并清除生成元数据
    const reset = updateAIConversation(conversation.id, { title: "   " })!;
    expect(reset).toMatchObject({ title: "新对话", titleSource: "default" });
    expect(reset).not.toHaveProperty("titleGeneratedMessageCount");
    expect(reset).not.toHaveProperty("titleGeneratedAt");
  });

  it("keeps the legacy autoTitle heuristic from overriding AI or manual sources and records generation metadata", () => {
    storage.setItem(
      AI_CONVERSATIONS_KEY,
      JSON.stringify({
        version: 1,
        activeId: "manual-default",
        conversations: [
          {
            id: "manual-default",
            title: "新对话",
            titleSource: "manual",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-03T00:00:00.000Z",
            messages: [],
          },
          {
            id: "auto-default",
            title: "新对话",
            titleSource: "auto",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-02T00:00:00.000Z",
            messages: [],
          },
        ],
      })
    );
    const guardListener = vi.fn();
    const unsubscribeGuard = subscribeAIConversations(guardListener);
    expect(autoTitleAIConversation("manual-default", "不应覆盖")).toBe("新对话");
    expect(autoTitleAIConversation("auto-default", "不应覆盖")).toBe("新对话");
    expect(guardListener).not.toHaveBeenCalled();
    expect(loadAIConversations().find((conversation) => conversation.id === "manual-default")?.titleSource).toBe("manual");
    const guardedAuto = loadAIConversations().find((conversation) => conversation.id === "auto-default")!;
    expect(guardedAuto.titleSource).toBe("auto");
    expect(guardedAuto).not.toHaveProperty("titleGeneratedMessageCount");
    unsubscribeGuard();

    const conversation = createAIConversation();
    updateAIConversation(conversation.id, {
      messages: [
        { id: "m1", role: "user", content: "hello" },
        { id: "m2", role: "assistant", content: "world" },
      ],
    });
    advance(1000);
    const events: string[] = [];
    const unsubscribe = subscribeAIConversations(() => events.push(getAIConversationsSnapshot()[0]?.title ?? ""));
    expect(autoTitleAIConversation(conversation.id, "  帮我\n看看   Nacos 配置 ")).toBe("帮我 看看 Nacos 配置");
    expect(events).toEqual(["帮我 看看 Nacos 配置"]);
    expect(loadAIConversations()[0]).toMatchObject({
      id: conversation.id,
      title: "帮我 看看 Nacos 配置",
      titleSource: "auto",
      titleGeneratedMessageCount: 2,
      titleGeneratedAt: "2026-12-25T10:00:01.000Z",
      updatedAt: "2026-12-25T10:00:01.000Z",
    });
    expect(autoTitleAIConversation(conversation.id, "后续消息").startsWith("帮我 看看")).toBe(true);
    expect(events).toEqual(["帮我 看看 Nacos 配置"]);
    unsubscribe();
  });
});

describe("aiConversations quota handling", () => {
  it("keeps the in-memory snapshot and warns without leaking content when every storage write fails", () => {
    storage.failAll = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const listener = vi.fn();
    const unsubscribe = subscribeAIConversations(listener);

    let created: AIConversation | null = null;
    expect(() => {
      created = createAIConversation("重要会话");
    }).not.toThrow();
    expect(created).not.toBeNull();
    expect(created!.id).toMatch(/^chat_/);
    expect(created!.title).toBe("重要会话");

    expect(() =>
      updateAIConversation(created!.id, { messages: [{ id: "m1", role: "user", content: "机密内容-SK-123" }] })
    ).not.toThrow();

    const list = loadAIConversations();
    expect(list).toHaveLength(1);
    expect(list[0].messages[0].content).toBe("机密内容-SK-123");
    expect(getActiveAIConversationId()).toBe(created!.id);
    expect(storage.getItem(AI_CONVERSATIONS_KEY)).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalled();

    const warned = warn.mock.calls.map((args) => args.map((item) => String(item)).join(" ")).join("\n");
    expect(warned).not.toContain("机密内容");
    expect(warned).not.toContain("重要会话");

    // 其余写入路径同样不抛
    expect(() => setActiveAIConversationId(null)).not.toThrow();
    expect(() => renameAIConversation(created!.id, "新名字")).not.toThrow();
    expect(() => clearAIConversation(created!.id)).not.toThrow();
    expect(() => deleteAIConversation(created!.id)).not.toThrow();
    expect(loadAIConversations()).toEqual([]);
    unsubscribe();
  });

  it("shrinks the localStorage mirror on quota pressure while keeping full memory and active-session priority", () => {
    storage.limit = 9000;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const older = createAIConversation("旧会话");
    updateAIConversation(older.id, { messages: [{ id: "old-1", role: "user", content: "o".repeat(30_000) }] });

    advance(1000);
    const active = createAIConversation("当前会话");
    const messages: AIConversationMessage[] = Array.from({ length: 20 }, (_, index) => ({
      id: `m${index}`,
      role: index % 2 === 0 ? "user" : "assistant",
      content: `msg-${index}-` + "y".repeat(1000),
    }));
    let updated: AIConversation | null = null;
    expect(() => {
      updated = updateAIConversation(active.id, { messages });
    }).not.toThrow();
    expect(updated).not.toBeNull();

    // 内存镜像完整：两个会话、20 条消息都不少
    const memoryList = loadAIConversations();
    expect(memoryList).toHaveLength(2);
    expect(memoryList.find((conversation) => conversation.id === active.id)?.messages).toHaveLength(20);
    expect(memoryList.find((conversation) => conversation.id === older.id)?.messages).toHaveLength(1);

    // localStorage 镜像受配额约束：保留 active 会话及其最近消息
    const raw = storage.getItem(AI_CONVERSATIONS_KEY);
    expect(raw).not.toBeNull();
    expect(raw!.length).toBeLessThanOrEqual(9000);
    const mirror = JSON.parse(raw!) as { activeId: string | null; conversations: AIConversation[] };
    expect(mirror.activeId).toBe(active.id);
    const mirrorActive = mirror.conversations.find((conversation) => conversation.id === active.id);
    expect(mirrorActive).toBeDefined();
    expect(mirrorActive!.messages.length).toBeGreaterThan(0);
    expect(mirrorActive!.messages.length).toBeLessThan(20);
    expect(mirrorActive!.messages[mirrorActive!.messages.length - 1].id).toBe("m19");
    expect(warn).not.toHaveBeenCalled();

    // 主数据文档收集的是全量内存镜像，不受 localStorage 预算影响
    const document = collectAppDataDocument();
    const section = document.data.aiConversations as { activeId: string | null; conversations: AIConversation[] };
    expect(section.activeId).toBe(active.id);
    expect(section.conversations.find((conversation) => conversation.id === active.id)?.messages).toHaveLength(20);
    expect(section.conversations.find((conversation) => conversation.id === older.id)?.messages).toHaveLength(1);

    // 仅凭 localStorage 镜像重启：active 会话与最近消息仍可恢复
    restartWith(raw);
    const restored = loadAIConversations();
    const restoredActive = restored.find((conversation) => conversation.id === active.id);
    expect(restoredActive).toBeDefined();
    expect(restoredActive!.messages.length).toBeGreaterThan(0);
    expect(restoredActive!.messages[restoredActive!.messages.length - 1].id).toBe("m19");
    expect(getActiveAIConversationId()).toBe(active.id);
  });
});

describe("aiConversations + appDataDoc main data document", () => {
  it("registers cs.aiConversations and round-trips conversations and activeId through the document", () => {
    expect(APP_DATA_DOC_KEYS).toContain(AI_CONVERSATIONS_KEY);

    const conversation = createAIConversation("主文档会话");
    updateAIConversation(conversation.id, {
      messages: [
        { id: "u", role: "user", content: "问题", apiContent: "上下文" },
        {
          id: "a",
          role: "assistant",
          content: "回答",
          reasoning: "推理",
          trace: [{ title: "工具", status: "done" }],
          model: "test-model",
          durationMs: 5,
          totalTokens: 7,
        },
      ],
    });
    const document = collectAppDataDocument();
    const section = document.data.aiConversations as { version: number; activeId: string | null; conversations: AIConversation[] };
    expect(section.version).toBe(1);
    expect(section.activeId).toBe(conversation.id);
    expect(section.conversations[0]).toMatchObject({ id: conversation.id, title: "主文档会话" });
    expect(section.conversations[0].messages[1]).toMatchObject({
      reasoning: "推理",
      trace: [{ title: "工具", status: "done" }],
      model: "test-model",
      durationMs: 5,
      totalTokens: 7,
    });

    const fresh = new MemoryStorage();
    vi.stubGlobal("localStorage", fresh);
    hydrateStorageFromDocument(document);
    expect(fresh.getItem(AI_CONVERSATIONS_KEY)).not.toBeNull();
    expect(loadAIConversations()[0]).toEqual(section.conversations[0]);
    expect(getActiveAIConversationId()).toBe(conversation.id);
  });

  it("keeps existing local history when hydrating a legacy document without the AI section", () => {
    const conversation = createAIConversation("升级前缓存");
    updateAIConversation(conversation.id, { messages: [{ id: "m", role: "user", content: "保留我" }] });
    const cachedRaw = storage.getItem(AI_CONVERSATIONS_KEY)!;

    const fresh = new MemoryStorage();
    vi.stubGlobal("localStorage", fresh);
    fresh.setItem(AI_CONVERSATIONS_KEY, cachedRaw);

    const legacyDocument: AppDataDocument = {
      schemaVersion: 2,
      savedAt: "2026-12-24T00:00:00.000Z",
      appVersion: "1.14.0",
      data: {
        connections: [],
        sshProfiles: [],
        settings: {},
        operationHistory: [],
        applyPlans: [],
        applyVerifications: [],
        diffViewPreferences: {},
        ui: {},
        locale: "zh-CN",
        appDataBackup: {},
        snapshotWebDAV: {},
      },
    };
    hydrateStorageFromDocument(legacyDocument);
    expect(fresh.getItem(AI_CONVERSATIONS_KEY)).toBe(cachedRaw);
    expect(loadAIConversations()[0]).toMatchObject({
      id: conversation.id,
      messages: [{ id: "m", role: "user", content: "保留我" }],
    });
    expect(getActiveAIConversationId()).toBe(conversation.id);
  });

  it("pushes a debounced main-data document containing AI conversations after store writes", async () => {
    const saved: AppDataDocument[] = [];
    (globalThis as Record<string, unknown>).go = {
      app: {
        App: {
          GetAppDataDocument: () => Promise.resolve({ exists: false, valid: false, path: "/data/app-data/confscope-data.json" }),
          SaveAppDataDocument: (document: AppDataDocument) => {
            saved.push(document);
            return Promise.resolve({
              exists: true,
              valid: true,
              path: "/data/app-data/confscope-data.json",
              schemaVersion: 2,
              savedAt: "2026-12-25T10:00:00.000Z",
              appVersion: "1.14.0",
              sizeBytes: 1,
            });
          },
        },
      },
    };
    installAppDataDocSync();
    const conversation = createAIConversation("写盘验证");
    updateAIConversation(conversation.id, { messages: [{ id: "m", role: "user", content: "落盘内容" }] });
    expect(saved).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(2000 + 50);
    expect(saved.length).toBeGreaterThanOrEqual(1);
    const document = saved[saved.length - 1];
    const section = document.data.aiConversations as { activeId: string | null; conversations: AIConversation[] };
    expect(section.activeId).toBe(conversation.id);
    expect(section.conversations[0]).toMatchObject({
      id: conversation.id,
      title: "写盘验证",
      messages: [{ id: "m", role: "user", content: "落盘内容" }],
    });
  });

  it("round-trips generated title metadata through storage, document section and hydration", () => {
    const conversation = createAIConversation();
    updateAIConversation(conversation.id, {
      messages: [
        { id: "u1", role: "user", content: "讨论发布计划" },
        { id: "a1", role: "assistant", content: "分三步" },
      ],
    });
    advance(1000);
    expect(
      setAIConversationGeneratedTitle(conversation.id, "发布计划分三步", {
        messageCount: 2,
        generatedAt: "2026-12-25T10:05:00.000Z",
      })
    ).toEqual({ applied: true, title: "发布计划分三步" });
    const expected = {
      title: "发布计划分三步",
      titleSource: "auto",
      titleGeneratedMessageCount: 2,
      titleGeneratedAt: "2026-12-25T10:05:00.000Z",
    };
    const expectedMessages = [
      { id: "u1", role: "user", content: "讨论发布计划" },
      { id: "a1", role: "assistant", content: "分三步" },
    ];

    const raw = storage.getItem(AI_CONVERSATIONS_KEY)!;
    const mirror = JSON.parse(raw) as { conversations: AIConversation[] };
    expect(mirror.conversations[0]).toMatchObject(expected);

    restartWith(raw);
    expect(loadAIConversations()[0]).toMatchObject(expected);
    expect(loadAIConversations()[0].messages).toEqual(expectedMessages);

    const section = getAIConversationsDocumentData();
    expect(section.conversations[0]).toMatchObject(expected);
    expect(section.conversations[0].messages).toEqual(expectedMessages);
    const document = collectAppDataDocument();
    const docSection = document.data.aiConversations as { conversations: AIConversation[] };
    expect(docSection.conversations[0]).toMatchObject(expected);

    const fresh = new MemoryStorage();
    vi.stubGlobal("localStorage", fresh);
    hydrateStorageFromDocument(document);
    expect(fresh.getItem(AI_CONVERSATIONS_KEY)).not.toBeNull();
    expect(loadAIConversations()[0]).toMatchObject(expected);
    expect(loadAIConversations()[0].messages).toEqual(expectedMessages);
    expect(getActiveAIConversationId()).toBe(conversation.id);

    // 其它字段（消息、时间、active）不被标题元数据写入破坏；seed 直接回灌一致
    const seededMirror = seedAIConversations({
      version: 1,
      activeId: conversation.id,
      conversations: [{ ...loadAIConversations()[0] }],
    });
    const seeded = JSON.parse(seededMirror) as { activeId: string | null; conversations: AIConversation[] };
    expect(seeded.activeId).toBe(conversation.id);
    expect(seeded.conversations[0]).toMatchObject(expected);
    expect(seeded.conversations[0].messages).toEqual(expectedMessages);
    expect(seeded.conversations[0]).toMatchObject({ id: conversation.id, createdAt: conversation.createdAt });
  });
});
