// AI 助手历史会话持久化层。
//
// 存储分三层（与 applyPlans 同一套「主数据文件是唯一事实源」模式）：
//   - 主数据文档 confscope-data.json 的 data.aiConversations 是唯一事实源：appDataDoc 收集本模块的
//     全量内存镜像交给 Go 原子写盘；启动/清理缓存时由 appDataDoc 调用 seedAIConversations 回灌；
//   - localStorage 的 cs.aiConversations 只是热缓存与损坏回退。写它会被 appDataDoc 的 setItem 拦截，
//     debounce 推送主数据文件；本模块不直接感知数据文件；
//   - 进程内保留全量内存镜像（最多 100 个会话、每会话最多 500 条消息）。localStorage 镜像另设体积预算：
//     超预算时优先保留 active 会话（必要时只截取最近的若干条消息），再保留较新的其它会话。
//
// 隐私边界：只持久化白名单字段。附件只存展示信息（id/name/size，不存 content），
// pending 工具确认、原始工具参数、工具结果、API Key、密码等字段一律不进入存储结构。

export interface AIConversationAttachment {
  id?: string;
  name: string;
  /** 仅用于运行期展示/上下文；不写入持久化存储（apiContent 已携带发送给模型的附件文本）。 */
  content?: string;
  size?: number;
}

export type AIConversationTraceStatus = "done" | "failed" | "rejected" | "cancelled" | "note";

export interface AIConversationTraceEntry {
  title: string;
  status: AIConversationTraceStatus;
  note?: string;
}

export interface AIConversationMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  /** 实际发给模型的 content（带文本附件上下文）；展示层用 content 保留用户原文。 */
  apiContent?: string;
  reasoning?: string;
  attachments?: AIConversationAttachment[];
  trace?: AIConversationTraceEntry[];
  model?: string;
  durationMs?: number;
  totalTokens?: number;
}

/**
 * 会话标题来源：
 *   - "default"：仍是默认标题「新对话」，尚未被 AI 或用户设置过；
 *   - "auto"：由 AI 总结或旧启发式自动生成（legacy first-message 标题也归入此类，但无生成计数）；
 *   - "manual"：用户通过 renameAIConversation 手动命名，自动生成不得覆盖（除非显式 force）。
 */
export type AIConversationTitleSource = "default" | "auto" | "manual";

export interface AIConversation {
  id: string;
  title: string;
  /** 标题来源；normalize 后总是存在（旧数据按标题与元数据推断）。 */
  titleSource?: AIConversationTitleSource;
  /** 最近一次自动生成标题时所依据的会话消息数；legacy 自动标题或非 auto 状态为 undefined。 */
  titleGeneratedMessageCount?: number;
  /** 最近一次自动生成标题的时间（非空字符串）；非 auto 状态为 undefined。 */
  titleGeneratedAt?: string;
  createdAt: string;
  updatedAt: string;
  messages: AIConversationMessage[];
}

/** setAIConversationGeneratedTitle 的元数据参数。 */
export interface SetGeneratedTitleMeta {
  /** 生成该标题时依据的会话消息数（非负有限数字；写入时 max(0, floor)）。 */
  messageCount: number;
  /** 生成时间（非空字符串）；缺省取当前时间 ISO。 */
  generatedAt?: string;
  /** 显式为 true 时才允许覆盖用户手动命名的标题（覆盖后会转为 auto）。 */
  force?: boolean;
}

/** setAIConversationGeneratedTitle 的返回结果。 */
export interface SetGeneratedTitleResult {
  applied: boolean;
  reason?: "missing" | "manual" | "empty" | "invalid";
  title?: string;
}

/** 供 useSyncExternalStore 使用的聚合快照（列表 + 当前 active 会话 id）。 */
export interface AIConversationsSnapshot {
  readonly conversations: AIConversation[];
  readonly activeId: string | null;
}

/** 写入主数据文档 data.aiConversations 的节结构。 */
export interface AIConversationsDocumentSection {
  version: number;
  activeId: string | null;
  conversations: AIConversation[];
}

export const AI_CONVERSATIONS_KEY = "cs.aiConversations";
export const AI_CONVERSATIONS_STORAGE_VERSION = 1;
export const DEFAULT_AI_CONVERSATION_TITLE = "新对话";
export const MAX_AI_CONVERSATIONS = 100;
export const MAX_AI_CONVERSATION_MESSAGES = 500;
export const MAX_AI_CONVERSATION_TITLE_LENGTH = 100;
/** localStorage 镜像的体积预算（UTF-16 码元，2,000,000 ≈ 4MB），与 applyPlans 镜像同口径。 */
export const AI_CONVERSATIONS_MIRROR_BUDGET = 2_000_000;

const MAX_ATTACHMENTS_PER_MESSAGE = 20;
const MAX_TRACE_ENTRIES_PER_MESSAGE = 100;
const MIN_MIRROR_BUDGET = 512;
const MIRROR_WRITE_ATTEMPTS = 12;

interface StoreState {
  conversations: AIConversation[];
  activeId: string | null;
  /** 内存状态对齐的 localStorage 原始串（写盘失败时保留上一次成功对齐的串，避免丢失内存快照）。 */
  raw: string | null;
  /** 产生该状态时的 localStorage 对象；测试或环境替换 storage 时据此重新读盘。 */
  storage: Storage | null;
  snapshot: AIConversationsSnapshot;
}

let state: StoreState | null = null;
let idSeq = 0;
const listeners = new Set<() => void>();

interface StorageEventTarget {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}
let boundStorageTarget: StorageEventTarget | null = null;

function currentStorage(): Storage | null {
  try {
    const g = globalThis as { localStorage?: Storage };
    return g.localStorage ?? null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nowIso(): string {
  return new Date().toISOString();
}

function nextSeq(): number {
  idSeq = (idSeq + 1) % 1_000_000;
  return idSeq;
}

function generateId(prefix: string, existing?: Set<string>): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `${prefix}_${Date.now().toString(36)}_${nextSeq().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    if (!existing || !existing.has(candidate)) return candidate;
  }
  return `${prefix}_${Date.now().toString(36)}_${nextSeq().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
}

/** 按 Unicode 码点截断，避免切坏 emoji 等代理对。 */
function limitChars(text: string, max: number): string {
  if (text.length <= max) return text;
  return Array.from(text).slice(0, max).join("");
}

function normalizeTitleValue(value: unknown, fallback: string): string {
  const text = typeof value === "string" ? limitChars(value.trim(), MAX_AI_CONVERSATION_TITLE_LENGTH).trim() : "";
  return text || fallback;
}

function normalizeTitleSource(value: unknown): AIConversationTitleSource | null {
  return value === "default" || value === "auto" || value === "manual" ? value : null;
}

/** 非负有限整数；其它值（负数、小数、NaN/Infinity、非数字）一律忽略。 */
function normalizeGeneratedMessageCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** 非空字符串保留（trim 后非空）；其它值忽略。 */
function normalizeNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeTimestamp(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : null;
}

function timeMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function sortConversations(list: AIConversation[]): AIConversation[] {
  return [...list].sort((a, b) => timeMs(b.updatedAt) - timeMs(a.updatedAt));
}

/** 上限 100 个会话；按 updatedAt 倒序保留最新，active 会话即使更新时间较旧也强制保留（替换最旧一名）。 */
function capConversations(sorted: AIConversation[], activeId: string | null): AIConversation[] {
  if (sorted.length <= MAX_AI_CONVERSATIONS) return sorted;
  const kept = sorted.slice(0, MAX_AI_CONVERSATIONS);
  if (activeId && !kept.some((conversation) => conversation.id === activeId)) {
    const active = sorted.find((conversation) => conversation.id === activeId);
    if (active) {
      kept[MAX_AI_CONVERSATIONS - 1] = active;
      kept.sort((a, b) => timeMs(b.updatedAt) - timeMs(a.updatedAt));
    }
  }
  return kept;
}

function normalizeAttachment(raw: unknown): AIConversationAttachment | null {
  if (!isRecord(raw)) return null;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) return null;
  // 只保留展示字段：content 不落盘。
  const attachment: AIConversationAttachment = { name };
  if (typeof raw.id === "string" && raw.id.trim()) attachment.id = limitChars(raw.id.trim(), 200);
  if (typeof raw.size === "number" && Number.isFinite(raw.size) && raw.size >= 0) attachment.size = raw.size;
  return attachment;
}

function normalizeTraceEntry(raw: unknown): AIConversationTraceEntry | null {
  if (!isRecord(raw)) return null;
  const status = raw.status;
  if (status !== "done" && status !== "failed" && status !== "rejected" && status !== "cancelled" && status !== "note") return null;
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title) return null;
  const entry: AIConversationTraceEntry = { title, status };
  if (typeof raw.note === "string" && raw.note.trim()) entry.note = raw.note.trim();
  return entry;
}

function normalizeMessage(raw: unknown): AIConversationMessage | null {
  if (!isRecord(raw)) return null;
  const role = raw.role === "user" || raw.role === "assistant" ? raw.role : null;
  if (!role || typeof raw.content !== "string") return null;
  const id = typeof raw.id === "string" && raw.id.trim() ? limitChars(raw.id.trim(), 200) : generateId("msg");
  const message: AIConversationMessage = { id, role, content: raw.content };

  if (typeof raw.apiContent === "string" && raw.apiContent.length > 0) message.apiContent = raw.apiContent;
  if (typeof raw.reasoning === "string" && raw.reasoning.length > 0) message.reasoning = raw.reasoning;

  if (Array.isArray(raw.attachments)) {
    const attachments: AIConversationAttachment[] = [];
    for (const item of raw.attachments) {
      if (attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) break;
      const attachment = normalizeAttachment(item);
      if (attachment) attachments.push(attachment);
    }
    if (attachments.length > 0) message.attachments = attachments;
  }

  if (Array.isArray(raw.trace)) {
    const trace: AIConversationTraceEntry[] = [];
    for (const item of raw.trace) {
      if (trace.length >= MAX_TRACE_ENTRIES_PER_MESSAGE) break;
      const entry = normalizeTraceEntry(item);
      if (entry) trace.push(entry);
    }
    if (trace.length > 0) message.trace = trace;
  }

  if (typeof raw.model === "string" && raw.model.trim()) message.model = limitChars(raw.model.trim(), 200);
  if (typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs >= 0) message.durationMs = raw.durationMs;
  if (typeof raw.totalTokens === "number" && Number.isFinite(raw.totalTokens) && raw.totalTokens >= 0) message.totalTokens = raw.totalTokens;
  return message;
}

/** 校验并重建消息列表（白名单字段，未知字段全部丢弃）；超过 500 条时保留最近的 500 条。 */
function normalizeMessages(raw: unknown): AIConversationMessage[] {
  if (!Array.isArray(raw)) return [];
  const messages: AIConversationMessage[] = [];
  for (const item of raw) {
    const message = normalizeMessage(item);
    if (message) messages.push(message);
  }
  return messages.length > MAX_AI_CONVERSATION_MESSAGES ? messages.slice(messages.length - MAX_AI_CONVERSATION_MESSAGES) : messages;
}

function normalizeConversation(raw: unknown, seenIds: Set<string>, fallbackNow: string): AIConversation | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === "string" ? limitChars(raw.id.trim(), 200) : "";
  if (!id || seenIds.has(id)) return null;
  seenIds.add(id);
  const createdAt = normalizeTimestamp(raw.createdAt);
  const updatedAt = normalizeTimestamp(raw.updatedAt);
  const title = normalizeTitleValue(raw.title, DEFAULT_AI_CONVERSATION_TITLE);
  const explicitSource = normalizeTitleSource(raw.titleSource);
  let titleSource: AIConversationTitleSource;
  let titleGeneratedMessageCount: number | undefined;
  let titleGeneratedAt: string | undefined;
  if (explicitSource === null) {
    // 旧数据或非法 titleSource：默认标题归 default；其它历史标题视为 legacy 自动标题，
    // 不记录生成消息数（视为需要下次 AI 更新），绝不误判为 manual。
    if (title === DEFAULT_AI_CONVERSATION_TITLE) {
      titleSource = "default";
    } else {
      titleSource = "auto";
      titleGeneratedAt = normalizeNonEmptyString(raw.titleGeneratedAt);
    }
  } else {
    titleSource = explicitSource;
    if (explicitSource === "auto") {
      titleGeneratedMessageCount = normalizeGeneratedMessageCount(raw.titleGeneratedMessageCount);
      titleGeneratedAt = normalizeNonEmptyString(raw.titleGeneratedAt);
    }
    // default / manual 状态不携带生成元数据（manual 改名后清空，非法组合按状态规整掉）。
  }
  const conversation: AIConversation = {
    id,
    title,
    titleSource,
    createdAt: createdAt ?? updatedAt ?? fallbackNow,
    updatedAt: updatedAt ?? createdAt ?? fallbackNow,
    messages: normalizeMessages(raw.messages),
  };
  if (titleGeneratedMessageCount !== undefined) conversation.titleGeneratedMessageCount = titleGeneratedMessageCount;
  if (titleGeneratedAt !== undefined) conversation.titleGeneratedAt = titleGeneratedAt;
  return conversation;
}

interface ParsedState {
  conversations: AIConversation[];
  activeId: string | null;
}

/**
 * 解析存储值：兼容 `{ version, activeId, conversations }`、省略 activeId 的 `{ conversations }` 与旧式裸数组。
 * 缺 activeId 时回退到最新会话；显式 `activeId: null` 保持 null；指向不存在会话时回退到最新会话。
 */
function parseStoredValue(value: unknown, fallbackNow: string): ParsedState {
  let rawConversations: unknown = null;
  let hasActiveField = false;
  let rawActive: unknown = null;
  if (Array.isArray(value)) {
    rawConversations = value;
  } else if (isRecord(value)) {
    rawConversations = value.conversations;
    if (Object.prototype.hasOwnProperty.call(value, "activeId")) {
      hasActiveField = true;
      rawActive = value.activeId;
    }
  }
  const seenIds = new Set<string>();
  let conversations: AIConversation[] = [];
  if (Array.isArray(rawConversations)) {
    for (const item of rawConversations) {
      const conversation = normalizeConversation(item, seenIds, fallbackNow);
      if (conversation) conversations.push(conversation);
    }
  }
  conversations = sortConversations(conversations);

  let activeId: string | null;
  if (hasActiveField && rawActive === null) {
    activeId = null;
  } else if (hasActiveField && typeof rawActive === "string" && conversations.some((conversation) => conversation.id === rawActive.trim())) {
    activeId = rawActive.trim();
  } else {
    activeId = conversations[0]?.id ?? null;
  }
  conversations = capConversations(conversations, activeId);
  return { conversations, activeId };
}

function parseRaw(raw: string, fallbackNow: string): ParsedState {
  try {
    return parseStoredValue(JSON.parse(raw), fallbackNow);
  } catch {
    return { conversations: [], activeId: null };
  }
}

function createState(conversations: AIConversation[], activeId: string | null, raw: string | null, storage: Storage | null): StoreState {
  return {
    conversations,
    activeId,
    raw,
    storage,
    snapshot: { conversations, activeId },
  };
}

/**
 * 读取当前状态。localStorage 原始串未变时复用同一份快照（引用稳定）；
 * 原始串被外部改写/清空（清理缓存、跨 tab 写入、测试替换 storage）时重新解析。
 */
function readState(force = false): StoreState {
  const st = currentStorage();
  if (!force && state && state.storage === st) {
    if (!st) return state;
    let raw: string | null;
    try {
      raw = st.getItem(AI_CONVERSATIONS_KEY);
    } catch {
      return state;
    }
    if (raw === state.raw) return state;
  }
  let raw: string | null = null;
  if (st) {
    try {
      raw = st.getItem(AI_CONVERSATIONS_KEY);
    } catch {
      raw = null;
    }
  }
  const parsed = raw ? parseRaw(raw, nowIso()) : { conversations: [], activeId: null };
  const next = createState(parsed.conversations, parsed.activeId, raw, st);
  state = next;
  return next;
}

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // 单个订阅方异常不影响 store 自身写入与其它订阅者
    }
  }
}

/** 广播会话状态变化。appDataDoc 从数据文件水合后也会调用，让订阅中的界面立即重读。 */
export function notifyAIConversationsChanged(): void {
  notifyListeners();
}

function serializePacket(conversations: AIConversation[], activeId: string | null): string {
  return JSON.stringify({ version: AI_CONVERSATIONS_STORAGE_VERSION, activeId, conversations });
}

/**
 * 生成不超过体积预算的 localStorage 镜像：
 *   1. 全量能装下时原样返回；
 *   2. 否则优先保留 active 会话（装不下全部消息时从最新一条往前尽量多装），
 *      再按 updatedAt 倒序装入其它完整会话；最后按原顺序输出。
 * 主数据文档不受该预算限制（由内存全量镜像收集）。
 */
function serializeWithinBudget(conversations: AIConversation[], activeId: string | null, budget: number, fullRaw?: string): string {
  if (fullRaw !== undefined && fullRaw.length <= budget) return fullRaw;
  const active = activeId ? conversations.find((conversation) => conversation.id === activeId) ?? null : null;
  const priority: AIConversation[] = active ? [active, ...conversations.filter((conversation) => conversation.id !== active.id)] : conversations;
  const keptById = new Map<string, AIConversation>();
  let used = JSON.stringify({ version: AI_CONVERSATIONS_STORAGE_VERSION, activeId, conversations: [] }).length;

  for (const conversation of priority) {
    const separator = keptById.size > 0 ? 1 : 0;
    const fullLength = JSON.stringify(conversation).length;
    if (used + separator + fullLength <= budget) {
      keptById.set(conversation.id, conversation);
      used += separator + fullLength;
      continue;
    }
    if (conversation.id !== active?.id) continue;
    const shell: AIConversation = { ...conversation, messages: [] };
    const shellLength = JSON.stringify(shell).length;
    const remaining = budget - used - separator - shellLength;
    if (remaining < 0) continue;
    const selected: AIConversationMessage[] = [];
    let messagesLength = 0;
    for (let index = conversation.messages.length - 1; index >= 0; index -= 1) {
      const message = conversation.messages[index];
      const one = JSON.stringify(message).length;
      const addition = one + (selected.length > 0 ? 1 : 0);
      if (messagesLength + addition > remaining) break;
      selected.unshift(message);
      messagesLength += addition;
    }
    const trimmed: AIConversation = { ...conversation, messages: selected };
    const trimmedLength = JSON.stringify(trimmed).length;
    if (used + separator + trimmedLength <= budget) {
      keptById.set(conversation.id, trimmed);
      used += separator + trimmedLength;
    }
  }

  const ordered = conversations.map((conversation) => keptById.get(conversation.id)).filter((conversation): conversation is AIConversation => conversation !== undefined);
  const finalActive = activeId && keptById.has(activeId) ? activeId : null;
  return JSON.stringify({ version: AI_CONVERSATIONS_STORAGE_VERSION, activeId: finalActive, conversations: ordered });
}

function warnPersistFailure(error: unknown): void {
  let name = "Error";
  try {
    if (isRecord(error) && typeof error.name === "string") name = error.name;
  } catch {
    name = "Error";
  }
  try {
    // eslint-disable-next-line no-console -- 存储不可用时唯一可观测信号，只输出错误名，不含对话内容。
    console.warn(`[aiConversations] 写入本地缓存失败（${name}），已保留内存快照`);
  } catch {
    // 控制台不可用时忽略
  }
}

/**
 * 尽力写入 localStorage：全量超预算或配额不足时逐级减半预算重试（优先保 active 会话）。
 * 全部失败时只告警（不含对话内容）并保留内存快照，返回内存状态应对齐的 raw。
 */
function persistBestEffort(conversations: AIConversation[], activeId: string | null, st: Storage | null, previousBasis: string | null): string | null {
  if (!st) return previousBasis;
  const fullRaw = serializePacket(conversations, activeId);
  let budget = AI_CONVERSATIONS_MIRROR_BUDGET;
  let raw = serializeWithinBudget(conversations, activeId, budget, fullRaw);
  let lastError: unknown = null;
  for (let attempt = 0; attempt < MIRROR_WRITE_ATTEMPTS; attempt += 1) {
    try {
      st.setItem(AI_CONVERSATIONS_KEY, raw);
      return raw;
    } catch (error) {
      // 某些包装实现可能先写成功再抛（例如旁路记录失败）：读回确认已落盘就按成功处理。
      try {
        if (st.getItem(AI_CONVERSATIONS_KEY) === raw) return raw;
      } catch {
        // 读回失败按写入失败处理
      }
      lastError = error;
      const nextBudget = Math.floor(budget / 2);
      if (nextBudget < MIN_MIRROR_BUDGET) break;
      budget = nextBudget;
      raw = serializeWithinBudget(conversations, activeId, budget, fullRaw);
    }
  }
  warnPersistFailure(lastError);
  return previousBasis;
}

/** 提交一份已规整的状态：尽力写盘 → 更新内存快照 → 同步通知订阅者。 */
function commit(conversations: AIConversation[], activeId: string | null): StoreState {
  const st = currentStorage();
  const previous = state && state.storage === st ? state : null;
  const basis = persistBestEffort(conversations, activeId, st, previous ? previous.raw : null);
  const next = createState(conversations, activeId, basis, st);
  state = next;
  notifyListeners();
  return next;
}

function hasStorageEventTarget(): StorageEventTarget | null {
  if (typeof window === "undefined") return null;
  try {
    const target = window as unknown as Partial<StorageEventTarget>;
    if (typeof target.addEventListener === "function" && typeof target.removeEventListener === "function") {
      return target as StorageEventTarget;
    }
  } catch {
    return null;
  }
  return null;
}

function handleStorageEvent(event: unknown): void {
  if (isRecord(event) && typeof event.key === "string" && event.key !== AI_CONVERSATIONS_KEY) return;
  const previous = state;
  const next = readState(true);
  if (next !== previous) notifyListeners();
}

function attachStorageListener(): void {
  if (boundStorageTarget) return;
  const target = hasStorageEventTarget();
  if (!target) return;
  try {
    target.addEventListener("storage", handleStorageEvent);
    boundStorageTarget = target;
  } catch {
    boundStorageTarget = null;
  }
}

function detachStorageListener(): void {
  if (!boundStorageTarget) return;
  try {
    boundStorageTarget.removeEventListener("storage", handleStorageEvent);
  } catch {
    // 忽略解绑失败
  }
  boundStorageTarget = null;
}

/** 订阅会话变化；返回取消订阅函数。首个订阅建立时顺带监听跨 tab 的 storage 事件。 */
export function subscribeAIConversations(listener: () => void): () => void {
  listeners.add(listener);
  attachStorageListener();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) detachStorageListener();
  };
}

/** 读取会话列表（已规整、按 updatedAt 倒序、最多 100 个）。与 getSnapshot 共享同一稳定引用。 */
export function loadAIConversations(): AIConversation[] {
  return readState().conversations;
}

/** 稳定快照：原始存储与状态未变时返回同一数组引用，可直接作为 useSyncExternalStore 的 getSnapshot。 */
export function getAIConversationsSnapshot(): AIConversation[] {
  return readState().conversations;
}

/**
 * 聚合快照（列表 + activeId）：任何写入（包括仅切换 active）都会产生新对象，
 * 推荐 `useSyncExternalStore(subscribeAIConversations, getAIConversationsStateSnapshot)` 一起订阅两者。
 */
export function getAIConversationsStateSnapshot(): AIConversationsSnapshot {
  return readState().snapshot;
}

export function getActiveAIConversationId(): string | null {
  return readState().activeId;
}

/** 供 appDataDoc 收集主数据文档节（全量内存镜像，不受 localStorage 体积预算影响）。 */
export function getAIConversationsDocumentData(): AIConversationsDocumentSection {
  const current = readState();
  return { version: AI_CONVERSATIONS_STORAGE_VERSION, activeId: current.activeId, conversations: current.conversations };
}

/**
 * 供 appDataDoc 从主数据文档回灌全量状态：规整后替换内存镜像并返回应写入 localStorage 的镜像串。
 * 本身不写 storage、不通知（调用方 rawSetItem 之后调用 notifyAIConversationsChanged）。
 */
export function seedAIConversations(raw: unknown): string {
  const st = currentStorage();
  const parsed = parseStoredValue(raw, nowIso());
  const mirror = serializeWithinBudget(parsed.conversations, parsed.activeId, AI_CONVERSATIONS_MIRROR_BUDGET);
  state = createState(parsed.conversations, parsed.activeId, mirror, st);
  return mirror;
}

/** 只接受现存会话 id 或 null；无效 id 与未变化的值直接忽略（不写盘、不通知）。 */
export function setActiveAIConversationId(id: string | null): void {
  const current = readState();
  if (id !== null) {
    if (typeof id !== "string" || !current.conversations.some((conversation) => conversation.id === id)) return;
  }
  if (current.activeId === id) return;
  const st = currentStorage();
  const previous = state && state.storage === st ? state : null;
  const basis = persistBestEffort(current.conversations, id, st, previous ? previous.raw : null);
  state = createState(current.conversations, id, basis, st);
  notifyListeners();
}

/** 新建会话：插入顶部并设为 active；写入并通知订阅者。 */
export function createAIConversation(title?: string): AIConversation {
  const current = readState();
  const now = nowIso();
  const existingIds = new Set(current.conversations.map((conversation) => conversation.id));
  const created: AIConversation = {
    id: generateId("chat", existingIds),
    title: normalizeTitleValue(title, DEFAULT_AI_CONVERSATION_TITLE),
    titleSource: "default",
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
  const sorted = sortConversations([created, ...current.conversations]);
  const next = capConversations(sorted, created.id);
  const nextState = commit(next, created.id);
  return nextState.conversations.find((conversation) => conversation.id === created.id) ?? created;
}

/**
 * 更新会话标题/消息：至少提供一项才写入；updatedAt 刷新并置顶排序；不存在返回 null。
 * patch.title 规整（trim + 最长 100 字符，空串回退「新对话」）；messages 会经白名单规整并最多保留最近 500 条。
 * 不自动改标题（避免覆盖用户自定义名），需要自动标题请用 autoTitleAIConversation；
 * 普通 update 不视为手动改名：保留现有 titleSource 与生成元数据；仅当标题被清空回默认「新对话」时
 * 重置为 default 状态并清除生成元数据。用户手动命名请用 renameAIConversation。
 */
export function updateAIConversation(id: string, patch: { title?: string; messages?: AIConversationMessage[] }): AIConversation | null {
  const current = readState();
  const existing = current.conversations.find((conversation) => conversation.id === id);
  if (!existing) return null;
  const hasTitle = patch.title !== undefined;
  const hasMessages = patch.messages !== undefined;
  if (!hasTitle && !hasMessages) return existing;
  const nextTitle = hasTitle ? normalizeTitleValue(patch.title, DEFAULT_AI_CONVERSATION_TITLE) : undefined;
  const updated: AIConversation = {
    ...existing,
    ...(nextTitle !== undefined ? { title: nextTitle } : {}),
    ...(hasMessages ? { messages: normalizeMessages(patch.messages) } : {}),
    updatedAt: nowIso(),
  };
  if (nextTitle !== undefined && nextTitle !== existing.title && nextTitle === DEFAULT_AI_CONVERSATION_TITLE) {
    // 显式把标题清空回默认：回到尚未命名的 default 状态，旧的生成记录不再适用。
    updated.titleSource = "default";
    delete updated.titleGeneratedMessageCount;
    delete updated.titleGeneratedAt;
  }
  const others = current.conversations.filter((conversation) => conversation.id !== id);
  const next = capConversations(sortConversations([updated, ...others]), current.activeId);
  const nextState = commit(next, current.activeId);
  return nextState.conversations.find((conversation) => conversation.id === id) ?? null;
}

/** 删除会话：删掉 active 时选 updatedAt 最新的剩余会话为新 active；没有剩余则 null。 */
export function deleteAIConversation(id: string): AIConversation[] {
  const current = readState();
  if (!current.conversations.some((conversation) => conversation.id === id)) return current.conversations;
  const remaining = current.conversations.filter((conversation) => conversation.id !== id);
  const activeId = current.activeId === id ? remaining[0]?.id ?? null : current.activeId;
  const nextState = commit(remaining, activeId);
  return nextState.conversations;
}

/** 清空会话消息并重置标题为「新对话」（titleSource 回到 default，清除生成元数据）；会话本身保留在历史列表（active 不变）。 */
export function clearAIConversation(id: string): void {
  const current = readState();
  const existing = current.conversations.find((conversation) => conversation.id === id);
  if (!existing) return;
  const updated: AIConversation = {
    ...existing,
    title: DEFAULT_AI_CONVERSATION_TITLE,
    titleSource: "default",
    messages: [],
    updatedAt: nowIso(),
  };
  delete updated.titleGeneratedMessageCount;
  delete updated.titleGeneratedAt;
  const others = current.conversations.filter((conversation) => conversation.id !== id);
  const next = capConversations(sortConversations([updated, ...others]), current.activeId);
  commit(next, current.activeId);
}

/**
 * 用户手动重命名：trim 后为空拒绝；最长 100 字符；成功后 titleSource 置为 manual 并清除生成元数据。
 * 返回 true 表示已是目标手动标题；标题与来源均未变化时不重复写盘/通知。
 */
export function renameAIConversation(id: string, title: string): boolean {
  const current = readState();
  const existing = current.conversations.find((conversation) => conversation.id === id);
  if (!existing) return false;
  const trimmed = typeof title === "string" ? limitChars(title.trim(), MAX_AI_CONVERSATION_TITLE_LENGTH).trim() : "";
  if (!trimmed) return false;
  const titleChanged = existing.title !== trimmed;
  const alreadyManual =
    existing.titleSource === "manual" &&
    existing.titleGeneratedMessageCount === undefined &&
    existing.titleGeneratedAt === undefined;
  if (!titleChanged && alreadyManual) return true;
  const updated: AIConversation = {
    ...existing,
    title: trimmed,
    titleSource: "manual",
    // 标题文本未变、仅来源/元数据变化时不刷新 updatedAt，避免无谓改变排序。
    ...(titleChanged ? { updatedAt: nowIso() } : {}),
  };
  delete updated.titleGeneratedMessageCount;
  delete updated.titleGeneratedAt;
  const others = current.conversations.filter((conversation) => conversation.id !== id);
  const next = titleChanged
    ? capConversations(sortConversations([updated, ...others]), current.activeId)
    : capConversations(
        current.conversations.map((conversation) => (conversation.id === id ? updated : conversation)),
        current.activeId
      );
  commit(next, current.activeId);
  return true;
}

/** 从首条用户文本派生标题：折叠空白为单空格、trim、最长 100 字符；空文本回退「新对话」。 */
export function deriveConversationTitle(text: string): string {
  const normalized = (typeof text === "string" ? text : "").replace(/\s+/g, " ").trim();
  if (!normalized) return DEFAULT_AI_CONVERSATION_TITLE;
  return limitChars(normalized, MAX_AI_CONVERSATION_TITLE_LENGTH).trim() || DEFAULT_AI_CONVERSATION_TITLE;
}

/** 读取会话的标题来源（未规整/缺失时回退 default）；只读，不触发读写盘。 */
export function getAIConversationTitleSource(conversation: Pick<AIConversation, "titleSource"> | null | undefined): AIConversationTitleSource {
  return normalizeTitleSource(conversation?.titleSource) ?? "default";
}

/**
 * 写入 AI 生成的会话标题与生成元数据（供标题调度器使用）：
 *   - 标题 trim、折叠空白、按存储上限 100 字符截断；空标题/无效参数/会话不存在不写入；
 *   - titleSource === "manual" 且未显式 force 时拒绝覆盖（reason: "manual"）；force 覆盖后转为 auto；
 *   - 成功时设置 title、titleSource: "auto"、titleGeneratedMessageCount = max(0, floor(messageCount))、
 *     titleGeneratedAt = generatedAt（非空字符串）或当前时间 ISO；
 *   - 不改 updatedAt、不改变会话排序、不修改消息。即使标题文本相同，只要调用成功就写盘并通知订阅者，
 *     以便调度器记录已生成消息数（titleSource default→auto 同样算变化）。
 */
export function setAIConversationGeneratedTitle(
  id: string,
  title: string,
  meta: SetGeneratedTitleMeta
): SetGeneratedTitleResult {
  const current = readState();
  const existing = current.conversations.find((conversation) => conversation.id === id);
  if (!existing) return { applied: false, reason: "missing" };
  if (getAIConversationTitleSource(existing) === "manual" && meta?.force !== true) {
    return { applied: false, reason: "manual" };
  }
  if (typeof title !== "string") return { applied: false, reason: "invalid" };
  const collapsed = title.replace(/\s+/g, " ").trim();
  if (!collapsed) return { applied: false, reason: "empty" };
  const nextTitle = limitChars(collapsed, MAX_AI_CONVERSATION_TITLE_LENGTH).trim();
  if (!nextTitle) return { applied: false, reason: "empty" };
  if (!isRecord(meta)) return { applied: false, reason: "invalid" };
  const rawCount = meta.messageCount;
  if (typeof rawCount !== "number" || !Number.isFinite(rawCount)) return { applied: false, reason: "invalid" };
  const count = Math.max(0, Math.floor(rawCount));
  const providedAt = typeof meta.generatedAt === "string" ? meta.generatedAt.trim() : "";
  const generatedAt = providedAt || nowIso();
  const updated: AIConversation = {
    ...existing,
    title: nextTitle,
    titleSource: "auto",
    titleGeneratedMessageCount: count,
    titleGeneratedAt: generatedAt,
  };
  // 保持原位置（列表已按 updatedAt 倒序，这里不改 updatedAt 也无需重排）。
  const next = current.conversations.map((conversation) => (conversation.id === id ? updated : conversation));
  commit(next, current.activeId);
  return { applied: true, title: nextTitle };
}

/**
 * 旧版启发式自动命名（兼容保留）：仅当当前仍是默认标题「新对话」且 titleSource 为 default 时，
 * 用文本派生的标题覆盖（titleSource 为 auto/manual 或标题已被自定义时都不覆盖），返回最终标题。
 * 成功时写入 titleSource: "auto"、titleGeneratedMessageCount = 当前会话消息数、titleGeneratedAt，
 * 并沿用旧行为刷新 updatedAt、写盘并通知；标题无需变化时不写盘；会话不存在返回空串。
 */
export function autoTitleAIConversation(id: string, text: string): string {
  const current = readState();
  const existing = current.conversations.find((conversation) => conversation.id === id);
  if (!existing) return "";
  if (existing.titleSource === "manual" || existing.titleSource === "auto") return existing.title;
  if (existing.title !== DEFAULT_AI_CONVERSATION_TITLE) return existing.title;
  const derived = deriveConversationTitle(text);
  if (derived === existing.title) return existing.title;
  const now = nowIso();
  const updated: AIConversation = {
    ...existing,
    title: derived,
    titleSource: "auto",
    titleGeneratedMessageCount: existing.messages.length,
    titleGeneratedAt: now,
    updatedAt: now,
  };
  const others = current.conversations.filter((conversation) => conversation.id !== id);
  const next = capConversations(sortConversations([updated, ...others]), current.activeId);
  const nextState = commit(next, current.activeId);
  return nextState.conversations.find((conversation) => conversation.id === id)?.title ?? derived;
}
