/**
 * ConfScope AI 会话标题：根据最近对话内容让模型总结一个简短标题，并决定何时自动刷新。
 *
 * 更新策略（调度器与 UI 共用同一份口径）：
 *   - 首次生成：会话处于默认标题「新对话」（titleSource === "default"），且已有至少一条有效用户消息
 *     和至少一条有正文的助手回复（首轮完成）后，自动生成一次。
 *   - 周期刷新：titleSource === "auto" 且记录了上次生成时的消息数时，之后每新增
 *     AI_TITLE_REFRESH_MESSAGE_DELTA（6）条消息（约 3 轮问答）再自动刷新一次；AI_TITLE_MAX_IMPORTED_MESSAGES（10）
 *     只决定送入模型的是最近多少条消息，不影响计数阈值。
 *   - 旧版自动标题（titleSource === "auto" 但 titleGeneratedMessageCount 缺失/非有限数，例如旧的截断式标题）
 *     视为待升级：首轮完成后自动重新生成一次，之后按新计数刷新。
 *   - 手动命名：titleSource === "manual" 时自动刷新永不覆盖；只有显式 force（用户点「重新生成标题」）
 *     才允许覆盖，覆盖后由 store 转回 auto。
 *   - 空消息、只有用户消息、助手占位空回复都视为「未就绪」，不触发生成。
 *
 * 并发与一致性：
 *   - 模块级单例队列（不依赖 React）：同一会话 single-flight，生成期间再次通知只记 pending，
 *     本轮结束后重新读取 store 决定是否补跑一次（有新消息增长、仍满足策略、或收到 force）；
 *     不同会话全局串行（同一时刻最多一个标题请求），避免同时打多个模型请求。
 *   - 写入前重新读取 store：会话被删除、清空/不再就绪、生成期间被手动重命名（且非 force）时放弃写入，
 *     保留旧标题与旧元数据；失败不写任何内容，下次通知可重试。
 *   - 只调用 chatWithAI（purpose: "title"、readonly、不带 tools），不写会话消息、不改变 updatedAt/排序、
 *     不写 localStorage/审计、不保存 API Key，也不向 console 输出对话内容或密钥。
 */
import { chatWithAI, type AIChatMessage, type AIChatRequest } from "../api/ai";
import {
  DEFAULT_AI_CONVERSATION_TITLE,
  loadAIConversations,
  setAIConversationGeneratedTitle,
  type AIConversation,
  type AIConversationMessage,
  type AIConversationTitleSource,
} from "../store/aiConversations";
import { loadSettings } from "../store/settings";
import { resolveSecret } from "./credentialSecrets";
import { errorText } from "./errorText";

/** 自动刷新间隔：每新增 6 条消息（约 3 轮问答）刷新一次标题。 */
export const AI_TITLE_REFRESH_MESSAGE_DELTA = 6;
/** 标题存储上限（按 Unicode code points 计），远小于 store 的 100 字符上限。 */
export const AI_TITLE_MAX_LENGTH = 28;
/** 生成标题时最多带入最近多少条有效对话消息。 */
export const AI_TITLE_MAX_IMPORTED_MESSAGES = 10;
/** 每条消息折叠空白后最多保留的字符数（code points），避免长消息挤占上下文。 */
export const AI_TITLE_MAX_MESSAGE_CHARS = 800;
/** 标题生成专用采样温度（低随机性，稳定输出）。 */
export const AI_TITLE_GENERATION_TEMPERATURE = 0.2;
/** 标题生成专用输出上限：标题很短，96 tokens 足够。 */
export const AI_TITLE_GENERATION_MAX_TOKENS = 96;

/** 标题生成专用系统提示词：不读取用户配置的 AI 助手 systemPrompt，也不附加助手内置提示词。 */
export const AI_TITLE_SYSTEM_PROMPT = [
  "你是会话标题生成器。",
  "请根据最近对话内容（以最新话题为准，最新话题优先），生成一个简洁、准确、能概括当前主题的标题。",
  "要求：",
  "1. 沿用对话使用的语言；",
  "2. 中文约 6-16 字，英文最多 8 words，总长度不超过 28 个字符；",
  "3. 只输出标题正文一行，不要引号、Markdown、前缀、解释，也不要标点结尾；",
  "4. 不要编造对话中没有出现的事实；",
  "5. 不要包含密码、令牌、密钥等敏感信息。",
  "请直接输出标题正文。",
].join("\n");

/** 助手请求的标题附加指令（拼接在对话片段之后）。 */
const AI_TITLE_USER_INSTRUCTION = "请只输出最新标题";

// ───────────────────────────── 提示词构造 ─────────────────────────────

function truncateCodePoints(text: string, max: number): string {
  const points = Array.from(text);
  return points.length > max ? points.slice(0, max).join("") : text;
}

/** 单条消息的最终展示正文：折叠空白、trim、按 code points 截断到 800；非 user/assistant 或空返回空串。 */
function normalizeSnippetMessage(message: AIConversationMessage | null | undefined): { role: "user" | "assistant"; text: string } | null {
  if (!message) return null;
  if (message.role !== "user" && message.role !== "assistant") return null;
  if (typeof message.content !== "string") return null;
  // 只取最终 content：忽略 apiContent / attachments / reasoning / trace 等运行期字段。
  const collapsed = message.content.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return { role: message.role, text: truncateCodePoints(collapsed, AI_TITLE_MAX_MESSAGE_CHARS).trimEnd() };
}

/**
 * 构造用于标题生成的对话片段：仅取 user/assistant 的最终 content（不用 apiContent/attachments/reasoning/trace），
 * 过滤空消息后取最近最多 10 条，每条折叠空白并截断到约 800 字符，角色以「用户：」/「助手：」标注。
 * 没有有效消息时返回空数组。
 */
export function buildConversationTitleMessages(messages: readonly AIConversationMessage[] | null | undefined): AIChatMessage[] {
  if (!Array.isArray(messages)) return [];
  const collected: AIChatMessage[] = [];
  for (const message of messages) {
    const normalized = normalizeSnippetMessage(message);
    if (!normalized) continue;
    collected.push({
      role: normalized.role,
      content: `${normalized.role === "user" ? "用户" : "助手"}：${normalized.text}`,
    });
  }
  return collected.slice(-AI_TITLE_MAX_IMPORTED_MESSAGES);
}

/** 拼出发给模型的单条 user 消息：最近对话片段 + 只输出最新标题的指令。空消息返回空串。 */
function buildTitleUserPrompt(messages: readonly AIConversationMessage[] | null | undefined): string {
  const snippet = buildConversationTitleMessages(messages);
  if (snippet.length === 0) return "";
  const body = snippet.map((message) => message.content).join("\n");
  return `以下是最近的对话记录：\n${body}\n\n${AI_TITLE_USER_INSTRUCTION}`;
}

// ───────────────────────────── 标题清洗 ─────────────────────────────

/** 视为「泛化/无效」的标题（小写、压缩空白后比较）。 */
const GENERIC_TITLE_VALUES = new Set([
  "新对话",
  "新的对话",
  "新建对话",
  "未命名",
  "未命名对话",
  "无标题",
  "标题",
  "会话标题",
  "untitled",
  "untitled conversation",
  "untitled chat",
  "new chat",
  "new conversation",
  "conversation",
  "conversation title",
  "chat",
  "title",
]);

/** 成对包裹字符：配对引号、书名号/括号、反引号、Markdown 强调符号。 */
const WRAPPING_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["**", "**"],
  ["__", "__"],
  ["*", "*"],
  ["_", "_"],
  ["`", "`"],
  ['"', '"'],
  ["'", "'"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
  ["《", "》"],
  ["【", "】"],
  ["[", "]"],
  ["(", ")"],
  ["（", "）"],
];

/** 反复剥掉最外层成对包裹符号（如 `“标题”`、`**标题**`、`「标题」`），直到不再变化。 */
function stripWrappingPairs(input: string): string {
  let text = input.trim();
  for (let guard = 0; guard < 16; guard += 1) {
    let changed = false;
    for (const [open, close] of WRAPPING_PAIRS) {
      if (text.length >= open.length + close.length && text.startsWith(open) && text.endsWith(close)) {
        text = text.slice(open.length, text.length - close.length).trim();
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  return text;
}

const TRAILING_PUNCTUATION = /[\s。．.！!？?：:；;，,、…~～]+$/u;
const LEADING_MARKDOWN_PREFIX = /^(?:#{1,6}\s*|>\s*|`+|\*{1,3}|_{1,3}|[-+•]\s*)\s*/u;
const LEADING_LABEL_PREFIX = /^(?:(?:会话)?标题|conversation\s+title|title)\s*[:：]\s*/iu;

/** 清洗单行标题：去 markdown 前缀、去「标题:/Title:」标签、去成对引号与末尾标点，反复直到稳定。 */
function cleanTitleLine(input: string): string {
  let text = input.replace(/\s+/g, " ").trim();
  for (let guard = 0; guard < 24; guard += 1) {
    const before = text;
    text = stripWrappingPairs(text);
    text = text.replace(LEADING_MARKDOWN_PREFIX, "");
    text = text.replace(LEADING_LABEL_PREFIX, "");
    text = text.replace(TRAILING_PUNCTUATION, "");
    text = stripWrappingPairs(text);
    text = text.replace(/\s+/g, " ").trim();
    if (text === before) break;
  }
  return text;
}

/**
 * 剥离 `<think>` / `<reasoning>` 类思考标签：先移除成对的 think 块，再处理未闭合的开标签（其后全为思考内容），
 * 最后对孤立闭合标签取最后一个闭合标签之后的正文。模型偶尔把思考过程混进 content 时只保留最终正文。
 */
function stripThinkingTags(input: string): string {
  let text = input.replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, "\n");
  text = text.replace(/<think\b[^>]*>[\s\S]*$/i, "\n");
  const lower = text.toLowerCase();
  const lastClose = lower.lastIndexOf("</think");
  if (lastClose >= 0) {
    const closeEnd = text.indexOf(">", lastClose);
    text = closeEnd >= 0 ? text.slice(closeEnd + 1) : "";
  }
  // 残留的孤立开/闭标签（例如同一行出现 `</think>标题` 已被上面截取，这里兜底清理其它位置）
  return text.replace(/<\/?think\b[^>]*>/gi, " ");
}

/** 纯代码围栏行（``` 或 ~~~ 加可选语言名），没有标题正文，应跳过看下一行。 */
function isFenceOnlyLine(line: string): boolean {
  return /^(?:`{3,}|~{3,})[\w-]*$/.test(line);
}

/**
 * 把模型原始输出清洗为可用标题；无效时返回空字符串。
 * 规则：剥 think 标签 → 取首个非空正文行（跳过纯代码围栏行）→ 去 markdown 前缀/常见标签前缀/成对引号/
 * 末尾标点 → 折叠空白 → 丢弃空、纯符号、泛化标题（新对话/untitled/conversation 等）→ 按 code points 截断到 28。
 */
export function sanitizeGeneratedTitle(raw: string): string {
  if (typeof raw !== "string") return "";
  const withoutThinking = stripThinkingTags(raw);
  let candidate = "";
  for (const line of withoutThinking.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (isFenceOnlyLine(trimmed)) continue;
    candidate = trimmed;
    break;
  }
  if (!candidate) return "";

  let text = cleanTitleLine(candidate);
  if (!text) return "";
  // 必须包含至少一个字母或数字（覆盖中文等 Unicode 字母）；纯符号/纯标点无效。
  if (!/[\p{L}\p{N}]/u.test(text)) return "";

  const genericKey = text.toLowerCase().replace(/\s+/g, " ").trim();
  if (GENERIC_TITLE_VALUES.has(genericKey)) return "";

  if (Array.from(text).length > AI_TITLE_MAX_LENGTH) {
    text = cleanTitleLine(truncateCodePoints(text, AI_TITLE_MAX_LENGTH));
  }
  if (!text) return "";
  if (!/[\p{L}\p{N}]/u.test(text)) return "";
  if (GENERIC_TITLE_VALUES.has(text.toLowerCase().replace(/\s+/g, " ").trim())) return "";
  return text;
}

// ───────────────────────────── AI 调用 ─────────────────────────────

export type AIConversationTitleGenerationFailureReason =
  | "no-provider"
  | "missing-base-url"
  | "missing-model"
  | "empty-messages"
  | "request-failed"
  | "empty-output"
  | "invalid-title"
  | "cancelled";

/** generateConversationTitleFromAI 的返回：ok=true 时 title 非空；失败时 title=null 并带可读 error/reason。 */
export interface AIGeneratedConversationTitle {
  ok: boolean;
  title: string | null;
  reason?: AIConversationTitleGenerationFailureReason;
  error?: string;
}

export interface AIGenerateConversationTitleOptions {
  /** 可选取消信号：若在请求前后已 abort，则放弃结果，不写任何内容。 */
  signal?: AbortSignal;
}

/** 请求对象按 AIChatRequest 交叉 purpose；即使旧版 api 类型尚未声明 purpose 也能通过类型检查（运行时字段照样发送）。 */
type AITitleChatRequest = AIChatRequest & { purpose: "title" };

/** 把错误转成可读文本；擦掉密钥、截断过长内容，避免把 API Key 或大段上游回显带进错误/UI。 */
function safeErrorText(error: unknown, secrets: readonly string[] = []): string {
  let text = errorText(error).trim();
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4 && text.includes(secret)) {
      text = text.split(secret).join("***");
    }
  }
  if (text.length > 300) text = `${text.slice(0, 300)}…`;
  return text;
}

function generationFailure(reason: AIConversationTitleGenerationFailureReason, error: string): AIGeneratedConversationTitle {
  return { ok: false, title: null, reason, error };
}

/**
 * 调用当前激活的 AI 服务生成标题。
 *   - 读取 loadSettings().ai：activeProviderId 匹配的 provider，找不到则取第一个；再无则 no-provider。
 *   - 模型取 provider.model，为空回退 provider.modelConfigs[0]?.name；baseUrl/model 缺失直接失败。
 *   - apiKey 仅当 provider.apiKeyRef 存在时经 resolveSecret 从系统凭据库临时读取；读取失败按空 key 处理
 *     （本地无 key 的 OpenAI 兼容服务仍可请求）。apiKey 只放入本次请求，不保存、不输出、不进错误文本。
 *   - 请求字段严格为：baseUrl/apiKey/model/apiFormat/systemPrompt/temperature/maxTokens/permissionMode/
 *     messages/purpose；不带 tools、reasoningEffort、附件，不读取用户配置的 systemPrompt。
 *   - 返回结构化的成功/失败结果，不抛异常；失败原因可区分（no-provider/missing-model/request-failed/...）。
 */
export async function generateConversationTitleFromAI(
  messages: readonly AIConversationMessage[] | null | undefined,
  options?: AIGenerateConversationTitleOptions
): Promise<AIGeneratedConversationTitle> {
  if (options?.signal?.aborted) return generationFailure("cancelled", "标题生成已取消");
  const userPrompt = buildTitleUserPrompt(messages);
  if (!userPrompt) return generationFailure("empty-messages", "没有可用于生成标题的有效对话消息");

  const ai = loadSettings().ai;
  const provider = ai.providers.find((item) => item.id === ai.activeProviderId) ?? ai.providers[0];
  if (!provider) return generationFailure("no-provider", "尚未配置可用的 AI 服务");

  const baseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl.trim() : "";
  if (!baseUrl) return generationFailure("missing-base-url", "AI 服务缺少 Base URL");
  const configuredModel = typeof provider.model === "string" ? provider.model.trim() : "";
  const firstConfiguredModel = Array.isArray(provider.modelConfigs) ? (provider.modelConfigs[0]?.name?.trim() ?? "") : "";
  const model = configuredModel || firstConfiguredModel;
  if (!model) return generationFailure("missing-model", "AI 服务缺少可用模型");

  let apiKey = "";
  if (provider.apiKeyRef) {
    try {
      const resolved = await resolveSecret(provider.apiKeyRef);
      if (typeof resolved === "string") apiKey = resolved;
    } catch {
      // 凭据库不可用/条目丢失：按无 key 处理，仍允许请求本地无鉴权服务；不记录错误详情以免泄露凭据引用。
      apiKey = "";
    }
  }
  if (options?.signal?.aborted) return generationFailure("cancelled", "标题生成已取消");

  const request: AITitleChatRequest = {
    baseUrl,
    apiKey,
    model,
    apiFormat: provider.protocol ?? "openai-chat",
    systemPrompt: AI_TITLE_SYSTEM_PROMPT,
    temperature: AI_TITLE_GENERATION_TEMPERATURE,
    maxTokens: AI_TITLE_GENERATION_MAX_TOKENS,
    permissionMode: "readonly",
    messages: [{ role: "user", content: userPrompt }],
    purpose: "title",
  };

  let result: Awaited<ReturnType<typeof chatWithAI>>;
  try {
    result = await chatWithAI(request);
  } catch (error) {
    if (options?.signal?.aborted) return generationFailure("cancelled", "标题生成已取消");
    const detail = safeErrorText(error, [apiKey]);
    return generationFailure("request-failed", detail ? `标题生成请求失败：${detail}` : "标题生成请求失败");
  }
  if (options?.signal?.aborted) return generationFailure("cancelled", "标题生成已取消");

  const raw = typeof result?.content === "string" ? result.content : "";
  if (!raw.trim()) return generationFailure("empty-output", "AI 未返回标题内容");
  const title = sanitizeGeneratedTitle(raw);
  if (!title) return generationFailure("invalid-title", "AI 返回的标题无效，已忽略");
  return { ok: true, title };
}

// ───────────────────────────── 刷新策略 ─────────────────────────────

export type AIConversationTitleGenerationReason = "auto" | "manual";

export type AIConversationTitleRefreshSkipReason = "manual-protected" | "not-ready" | "not-due" | "busy" | "missing" | "cancelled";

export type AIConversationTitleRefreshReason =
  | AIConversationTitleGenerationReason
  | AIConversationTitleGenerationFailureReason
  | AIConversationTitleRefreshSkipReason
  | "manual"
  | "empty"
  | "invalid";

/** 一次标题刷新/生成尝试的结果。ok=false 且带 error 表示真实失败（手动调用可 toast）；skipped=true 表示策略性跳过。 */
export interface AIConversationTitleRefreshResult {
  ok: boolean;
  skipped?: boolean;
  reason?: AIConversationTitleRefreshReason;
  title?: string;
  error?: string;
}

export interface AIConversationTitleRefreshOptions {
  /** 显式强制：允许覆盖手动命名（覆盖后转为 auto）。 */
  force?: boolean;
  /** 触发来源：默认 force ? "manual" : "auto"。 */
  reason?: AIConversationTitleGenerationReason;
}

/** 规整/缺失 titleSource 时的回退：默认标题视为 default，其它历史标题视为 legacy auto（无生成计数）。 */
function resolveTitleSource(conversation: AIConversation): AIConversationTitleSource {
  if (conversation.titleSource === "manual" || conversation.titleSource === "auto" || conversation.titleSource === "default") {
    return conversation.titleSource;
  }
  const title = typeof conversation.title === "string" ? conversation.title.trim() : "";
  return !title || title === DEFAULT_AI_CONVERSATION_TITLE ? "default" : "auto";
}

/** 是否具备生成标题的对话基础：至少一条有正文的 user 消息，且至少一条有正文（最终回复）的 assistant 消息。 */
function isReadyForTitle(conversation: AIConversation | null | undefined): boolean {
  if (!conversation || !Array.isArray(conversation.messages)) return false;
  let hasUser = false;
  let hasAssistant = false;
  for (const message of conversation.messages) {
    if (!message) continue;
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (typeof message.content !== "string" || !message.content.trim()) continue;
    if (message.role === "user") hasUser = true;
    else hasAssistant = true;
    if (hasUser && hasAssistant) return true;
  }
  return false;
}

/**
 * 自动刷新策略：
 *   - 未就绪（无 user 或没有带正文的 assistant 最终回复）→ false；
 *   - manual → false（自动路径永不覆盖；force 由 refresh 显式绕过，不经过本函数）；
 *   - default → true（首轮完成后生成首次标题）；
 *   - auto 且 titleGeneratedMessageCount 缺失/非有限（legacy 自动标题）→ true（升级一次）；
 *   - auto 且 messages.length - titleGeneratedMessageCount >= 6 → true；
 *   - 其它 → false。
 */
export function shouldRefreshConversationTitle(conversation: AIConversation | null | undefined): boolean {
  if (!conversation || !isReadyForTitle(conversation)) return false;
  const source = resolveTitleSource(conversation);
  if (source === "manual") return false;
  if (source === "default") return true;
  const generatedCount = conversation.titleGeneratedMessageCount;
  if (typeof generatedCount !== "number" || !Number.isFinite(generatedCount)) return true;
  return conversation.messages.length - generatedCount >= AI_TITLE_REFRESH_MESSAGE_DELTA;
}

// ───────────────────────────── 调度器（模块级单例） ─────────────────────────────

interface TitleTaskState {
  /** 生成期间收到过自动通知：结束后按最新 store 决定是否补跑一次。 */
  pendingAuto: boolean;
  /** 生成期间收到过显式 force：结束后强制补跑一次（可覆盖期间发生的手动重命名）。 */
  pendingForce: boolean;
}

const titleTasks = new Map<string, TitleTaskState>();
const titleGenerationListeners = new Set<() => void>();
/** 全局串行队列：同一时刻只允许一个标题请求在飞。 */
let titleQueueTail: Promise<void> = Promise.resolve();
/** 重置代数：reset 之后，旧的排队/在飞任务在恢复执行时立即放弃，不写 store、不改新任务状态。 */
let titleEpoch = 0;

function notifyTitleGenerationListeners(): void {
  for (const listener of [...titleGenerationListeners]) {
    try {
      listener();
    } catch {
      // 单个订阅方异常不影响调度器状态与其他订阅者
    }
  }
}

function findConversation(conversationId: string): AIConversation | null {
  if (typeof conversationId !== "string" || !conversationId) return null;
  return loadAIConversations().find((conversation) => conversation.id === conversationId) ?? null;
}

/** 消息尾部指纹：用于发现 500 条上限时「长度不变但内容被新消息替换」的增长。 */
function messageTailSignature(conversation: AIConversation): string {
  const list = Array.isArray(conversation.messages) ? conversation.messages : [];
  const last = list[list.length - 1];
  if (!last) return `${list.length}:`;
  return `${list.length}:${last.id}:${last.role}:${typeof last.content === "string" ? last.content.length : 0}`;
}

/** 相对快照是否出现新消息（追加，或达到 500 条上限后的尾部替换）；清空/变短不算增长。 */
function hasNewMessagesSince(latest: AIConversation, snapshotCount: number, snapshotSignature: string): boolean {
  const count = Array.isArray(latest.messages) ? latest.messages.length : 0;
  if (count > snapshotCount) return true;
  if (count === snapshotCount && count > 0) return messageTailSignature(latest) !== snapshotSignature;
  return false;
}

function withTitleSlot<T>(work: () => Promise<T>): Promise<T> {
  const run = titleQueueTail.then(work, work);
  titleQueueTail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/** 入队前的同步资格判定；通过返回 null。 */
function immediateSkip(conversationId: string, force: boolean): AIConversationTitleRefreshResult | null {
  const conversation = findConversation(conversationId);
  if (!conversation) return { ok: false, skipped: true, reason: "missing" };
  if (resolveTitleSource(conversation) === "manual" && !force) {
    return { ok: false, skipped: true, reason: "manual-protected" };
  }
  if (!isReadyForTitle(conversation)) return { ok: false, skipped: true, reason: "not-ready" };
  return null;
}

function runTitleTask(
  conversationId: string,
  task: TitleTaskState,
  firstForce: boolean,
  startEpoch: number
): Promise<AIConversationTitleRefreshResult> {
  const run = async (): Promise<AIConversationTitleRefreshResult> => {
    let force = firstForce;
    let firstResult: AIConversationTitleRefreshResult | null = null;

    const stale = (): boolean => titleEpoch !== startEpoch || titleTasks.get(conversationId) !== task;

    try {
      for (;;) {
        if (stale()) return { ok: false, skipped: true, reason: "cancelled" };

        const conversation = findConversation(conversationId);
        if (!conversation) return firstResult ?? { ok: false, skipped: true, reason: "missing" };
        if (resolveTitleSource(conversation) === "manual" && !force) {
          return firstResult ?? { ok: false, skipped: true, reason: "manual-protected" };
        }
        if (!isReadyForTitle(conversation)) {
          return firstResult ?? { ok: false, skipped: true, reason: "not-ready" };
        }

        // 本轮快照包含排队/上一轮期间到达的新消息，因此消费掉此前的 pending；生成期间的新通知会重新置位。
        task.pendingAuto = false;
        task.pendingForce = false;

        const snapshot = conversation.messages.slice();
        const snapshotCount = snapshot.length;
        const snapshotSignature = messageTailSignature(conversation);
        const runForce = force;

        const generated = await generateConversationTitleFromAI(snapshot);
        if (stale()) return { ok: false, skipped: true, reason: "cancelled" };

        let result: AIConversationTitleRefreshResult;
        if (!generated.ok || !generated.title) {
          // 失败不写 store：旧标题、旧 titleSource、旧计数/时间全部原样保留。
          result = {
            ok: false,
            reason: generated.reason ?? "request-failed",
            error: generated.error ?? "标题生成失败",
          };
        } else {
          // 生成完成后重新读取 store：删除、清空/不再就绪、期间被手动重命名（且非 force）都放弃写入。
          const latest = findConversation(conversationId);
          if (!latest) {
            result = { ok: false, skipped: true, reason: "missing" };
          } else if (resolveTitleSource(latest) === "manual" && !runForce) {
            result = { ok: false, skipped: true, reason: "manual-protected" };
          } else if (!isReadyForTitle(latest)) {
            result = { ok: false, skipped: true, reason: "not-ready" };
          } else {
            const applied = setAIConversationGeneratedTitle(conversationId, generated.title, {
              messageCount: latest.messages.length,
              generatedAt: new Date().toISOString(),
              force: runForce,
            });
            if (applied.applied) {
              result = { ok: true, title: applied.title ?? generated.title };
            } else if (applied.reason === "missing") {
              result = { ok: false, skipped: true, reason: "missing" };
            } else if (applied.reason === "manual") {
              result = { ok: false, skipped: true, reason: "manual-protected" };
            } else {
              result = {
                ok: false,
                reason: applied.reason ?? "invalid-title",
                error: "生成的标题未能写入会话",
              };
            }
          }
        }
        if (firstResult === null) firstResult = result;

        // 是否补跑一次：只由外部 pending（生成期间的新通知/force）驱动，自身不会凭空循环。
        const afterApply = findConversation(conversationId);
        if (!afterApply) return firstResult;
        let nextForce = false;
        if (task.pendingForce) {
          nextForce = true;
        } else if (task.pendingAuto) {
          const rerun = shouldRefreshConversationTitle(afterApply) || hasNewMessagesSince(afterApply, snapshotCount, snapshotSignature);
          if (!rerun) return firstResult;
        } else {
          return firstResult;
        }
        force = nextForce;
      }
    } catch (error) {
      const failure: AIConversationTitleRefreshResult = {
        ok: false,
        reason: "request-failed",
        error: safeErrorText(error),
      };
      return firstResult ?? failure;
    } finally {
      if (titleTasks.get(conversationId) === task) {
        titleTasks.delete(conversationId);
        notifyTitleGenerationListeners();
      }
    }
  };

  return withTitleSlot(run);
}

/**
 * 助手最终回复已持久化后由聊天收尾调用（即发即忘即可，内部不抛未处理 rejection）。
 *   - 读取 store 最新会话，按 shouldRefreshConversationTitle 决定是否自动生成；
 *   - 满足条件 → 走 refreshAIConversationTitle(id, { reason: "auto" })；不满足 → skipped（不会调用模型）；
 *   - 同一会话正在生成/排队时只记 pendingAuto 并立即返回 busy；当前轮结束后由调度器重新读取 store，
 *     若仍满足策略或期间有新消息增长，则用最新内容补跑一次，不并发。
 */
export async function notifyAIConversationCompleted(conversationId: string): Promise<AIConversationTitleRefreshResult> {
  try {
    const conversation = findConversation(conversationId);
    if (!conversation) return { ok: false, skipped: true, reason: "missing" };
    if (resolveTitleSource(conversation) === "manual") return { ok: false, skipped: true, reason: "manual-protected" };
    if (!isReadyForTitle(conversation)) return { ok: false, skipped: true, reason: "not-ready" };
    if (!shouldRefreshConversationTitle(conversation)) return { ok: false, skipped: true, reason: "not-due" };
    return await refreshAIConversationTitle(conversationId, { reason: "auto" });
  } catch (error) {
    return { ok: false, reason: "request-failed", error: safeErrorText(error) };
  }
}

/**
 * 刷新单个会话标题（自动通知与 UI 手动「重新生成标题」共用入口）。
 *   - 会话不存在 → skipped missing；manual 且未 force → skipped manual-protected；
 *     无有效消息/没有带正文的 assistant 回复 → skipped not-ready（force 同样要求会话就绪）。
 *   - 已有生成任务（排队或在飞）→ 不并发：force 记 pendingForce，其它记 pendingAuto，立即返回 skipped busy；
 *     该会话的既有任务结束后会按最新 store 决定补跑（force 可覆盖期间的手动重命名）。
 *   - 生成前拍下消息快照；生成完成后重读 store，删除/清空/被手动重命名（非 force）一律不写入。
 *   - 成功返回 { ok: true, title }；失败返回 { ok: false, error } 且不修改标题/元数据；
 *     自动调用方通常忽略结果，手动调用方可用 error 弹 toast。
 *   - 不同会话全局串行：后到的会话排在队列里等待前一个完成，isAIConversationTitleGenerating 对排队中的会话同样为 true。
 */
export function refreshAIConversationTitle(
  conversationId: string,
  options: AIConversationTitleRefreshOptions = {}
): Promise<AIConversationTitleRefreshResult> {
  const force = options.force === true;
  const existing = titleTasks.get(conversationId);
  if (existing) {
    if (force) existing.pendingForce = true;
    else existing.pendingAuto = true;
    return Promise.resolve({ ok: false, skipped: true, reason: "busy" });
  }
  const skip = immediateSkip(conversationId, force);
  if (skip) return Promise.resolve(skip);

  const task: TitleTaskState = { pendingAuto: false, pendingForce: false };
  titleTasks.set(conversationId, task);
  notifyTitleGenerationListeners();
  return runTitleTask(conversationId, task, force, titleEpoch);
}

/** 指定会话当前是否正在生成或排队等待标题（UI 可据此显示加载态/禁用按钮）。 */
export function isAIConversationTitleGenerating(conversationId: string): boolean {
  return titleTasks.has(conversationId);
}

/** 订阅标题生成状态变化（开始/结束/排队状态改变）；返回取消订阅函数。回调内不要抛异常依赖调度器兜底。 */
export function subscribeAIConversationTitleGeneration(listener: () => void): () => void {
  titleGenerationListeners.add(listener);
  return () => {
    titleGenerationListeners.delete(listener);
  };
}

/**
 * 仅供测试：作废并清空所有排队/在飞任务的归属状态与队列尾。
 * 旧任务恢复执行时因代数不匹配会立即放弃（不写 store、不误删新任务）；不影响 set 定时器/订阅者集合。
 */
export function resetAIConversationTitleGenerationForTests(): void {
  titleEpoch += 1;
  titleTasks.clear();
  titleQueueTail = Promise.resolve();
  notifyTitleGenerationListeners();
}
