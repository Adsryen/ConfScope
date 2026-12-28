import { useEffect, useRef, useState } from "react";
import type { ChangeEvent, KeyboardEvent } from "react";
import { chatWithAI, getAIBuiltinCatalog, type AIChatMessage, type AIChatTool, type AIBuiltinTool, type AIToolCall } from "../api/ai";
import { resolveSecret } from "../lib/credentialSecrets";
import { executeAITool, isAIToolAllowed, parseAIToolArguments, redactAIToolArgsForDisplay } from "../lib/aiToolExecutor";
import { summarizeAIToolArgs } from "../lib/aiToolArgsSummary";
import { errorText } from "../lib/errorText";
import { EscapePriority, isImeComposing, useEscape } from "../lib/useEscape";
import { useScrollResetRef } from "../lib/useScrollResetOnContentChange";
import { useTranslation } from "../i18n";
import {
  loadSettings,
  resolveAIModelReasoning,
  setActiveAIProvider,
  setAIProviderActiveModel,
  setAIProviderReasoningLevel,
  updateAISettings,
  type AIModelConfig,
  type AIModelInputType,
  type AIPermissionMode,
  type AIProviderProtocol,
  type AIReasoningLevel,
  type AISettings,
} from "../store/settings";
import "./AiAssistantView.css";
import ConfirmModal from "./ConfirmModal";
import MarkdownView from "./MarkdownView";
import {
  clearAIConversation,
  createAIConversation,
  deleteAIConversation,
  getAIConversationsSnapshot,
  getActiveAIConversationId,
  loadAIConversations,
  renameAIConversation,
  setActiveAIConversationId,
  subscribeAIConversations,
  updateAIConversation,
  type AIConversation,
  type AIConversationMessage,
} from "../store/aiConversations";
import {
  isAIConversationTitleGenerating,
  notifyAIConversationCompleted,
  refreshAIConversationTitle,
  subscribeAIConversationTitleGeneration,
} from "../lib/aiConversationTitle";

/** 页内快捷提示：点击只填入输入框，不自动发送。 */
const QUICK_PROMPT_KEYS = ["ai.quick.diff", "ai.quick.ignore", "ai.quick.error", "ai.quick.risk"] as const;

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  /** 助手思考过程（result.reasoningContent 与正文 <think> 块合并后的展示文本，不混入最终回答）。 */
  reasoning?: string;
  /** 实际发给模型的 content（带文本附件上下文）；展示层仍用 content 保留用户原文。 */
  apiContent?: string;
  attachmentNames?: string[];
  model?: string;
  durationMs?: number;
  totalTokens?: number;
  /** 工具调用 trace 摘要（随最终助手消息持久化与恢复）。 */
  trace?: ToolTraceEntry[];
}

interface ChatAttachment {
  id: string;
  name: string;
  content: string;
  size: number;
}

interface ToolTraceEntry {
  id: string;
  kind: "tool" | "note";
  ok?: boolean;
  text: string;
  title?: string;
  status?: "done" | "failed" | "rejected" | "cancelled" | "note";
  note?: string;
}

interface PendingToolItem {
  index: number;
  call: AIToolCall;
  title: string;
  displayArgs: Record<string, unknown>;
  summary: string;
}

interface PendingToolConfirm {
  items: PendingToolItem[];
}

interface ToolExecutionResult {
  ok: boolean;
  content: string;
  error?: string;
}

type ComposerMenu = "permission" | "thinking" | "model";

/** 文本附件上限：最多 5 个，单文件 ≤256KB，合计 ≤512KB。 */
const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 256 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 512 * 1024;
export const MAX_TOOL_ROUNDS = 8;
const ATTACHMENT_ACCEPT = ".txt,.md,.log,.json,.yaml,.yml,.properties,.toml,.conf,.ini,.xml,.csv,.env,text/*";
const ATTACHMENT_EXTENSIONS = new Set([
  "txt",
  "md",
  "log",
  "json",
  "yaml",
  "yml",
  "properties",
  "toml",
  "conf",
  "ini",
  "xml",
  "csv",
  "env",
]);
const TEXT_LIKE_MIME_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/x-properties",
]);
let messageSeq = 0;
function nextMessageId(): string {
  messageSeq += 1;
  return `ai-msg-${Date.now().toString(36)}-${messageSeq}`;
}

/**
 * 把正文里的 <think>...</think>（大小写不敏感、可多个/跨行）提取为思考内容，并从最终正文中移除。
 * 没有 think 块时正文保持原样；仅有 think 块时 content 为空串（界面会显示空回答 fallback）。
 */
export function splitThinkContent(raw: string): { content: string; reasoning: string } {
  const source = typeof raw === "string" ? raw : "";
  const reasoningParts: string[] = [];
  const content = source.replace(/<think\b[^>]*>([\s\S]*?)<\/think\s*>/gi, (_match, inner: string) => {
    const text = inner.trim();
    if (text) reasoningParts.push(text);
    return "";
  });
  return { content: content.trim(), reasoning: reasoningParts.join("\n\n") };
}

function combineReasoning(primary: unknown, extracted: string): string {
  const first = typeof primary === "string" ? primary.trim() : "";
  const second = extracted.trim();
  if (!first) return second;
  if (!second) return first;
  if (first.includes(second)) return first;
  if (second.includes(first)) return second;
  return `${first}\n\n${second}`;
}

function toolDefIsWrite(tool: AIBuiltinTool | undefined): boolean {
  return !!tool && (tool.permission === "full" || tool.requiresConfirmation === true);
}

function toolErrorResult(error: string): ToolExecutionResult {
  return { ok: false, content: JSON.stringify({ ok: false, error }), error };
}

function normalizeToolResult(value: unknown, fallbackError: string): ToolExecutionResult {
  if (value && typeof value === "object") {
    const record = value as { ok?: unknown; content?: unknown; error?: unknown };
    const ok = record.ok === true;
    const error = typeof record.error === "string" && record.error ? record.error : undefined;
    let content: string;
    if (typeof record.content === "string") content = record.content;
    else {
      try {
        content = JSON.stringify(record);
      } catch {
        content = JSON.stringify({ ok, ...(error ? { error } : {}) });
      }
    }
    return { ok, content, ...(error ? { error } : {}) };
  }
  const error = typeof value === "string" && value ? value : fallbackError;
  return toolErrorResult(error);
}

function parseToolArgsForCall(call: AIToolCall): { args: Record<string, unknown> | null; error?: string } {
  try {
    const parsed = parseAIToolArguments(call.arguments);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { args: null, error: "Invalid tool arguments" };
    }
    return { args: parsed as Record<string, unknown> };
  } catch (e) {
    return { args: null, error: errorText(e) };
  }
}

function formatToolArgsJson(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(args, null, 2) ?? "{}";
  } catch {
    return "{}";
  }
}

interface ConversationSnapshot {
  conversations: AIConversation[];
  activeId: string | null;
}

function normalizeConversationSnapshot(raw: unknown): ConversationSnapshot {
  let conversations: AIConversation[] = [];
  let activeId: string | null = null;
  let activeResolved = false;
  if (Array.isArray(raw)) {
    conversations = raw as AIConversation[];
  } else if (raw && typeof raw === "object") {
    const obj = raw as { conversations?: unknown; items?: unknown; activeId?: unknown; activeConversationId?: unknown };
    if (Array.isArray(obj.conversations)) conversations = obj.conversations as AIConversation[];
    else if (Array.isArray(obj.items)) conversations = obj.items as AIConversation[];
    if (typeof obj.activeId === "string") {
      activeId = obj.activeId;
      activeResolved = true;
    } else if (typeof obj.activeConversationId === "string") {
      activeId = obj.activeConversationId;
      activeResolved = true;
    } else if (obj.activeId === null || obj.activeConversationId === null) {
      activeId = null;
      activeResolved = true;
    }
  }
  if (!activeResolved) {
    try {
      activeId = getActiveAIConversationId() ?? null;
    } catch {
      activeId = null;
    }
  }
  return { conversations, activeId };
}

function readConversationStore(): ConversationSnapshot {
  try {
    return normalizeConversationSnapshot(getAIConversationsSnapshot());
  } catch {
    return { conversations: [], activeId: null };
  }
}

function conversationIdFromResult(value: unknown): string | null {
  if (typeof value === "string" && value) return value;
  if (value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string") {
    return (value as { id: string }).id;
  }
  return null;
}

function storedTraceText(
  item: { title?: string; status?: string; note?: string },
  t: (key: string, params?: Record<string, string | number>) => string
): string {
  const title = item.title ?? "";
  switch (item.status) {
    case "note":
      return item.note ?? title;
    case "done":
      return t("ai.tools.traceDone", { title });
    case "failed":
      return t("ai.tools.traceFailed", { title });
    case "rejected":
      return t("ai.tools.traceRejected", { title });
    case "cancelled":
      return t("ai.tools.traceCancelled", { title });
    default:
      return title || (item.note ?? "");
  }
}

function storedMessageToChat(
  message: AIConversationMessage,
  t: (key: string, params?: Record<string, string | number>) => string
): ChatMessage {
  const attachmentNames = (message.attachments ?? [])
    .map((attachment) => (typeof attachment?.name === "string" ? attachment.name : ""))
    .filter(Boolean);
  const trace: ToolTraceEntry[] = (message.trace ?? []).map((item, index) => {
    const status = item.status;
    return {
      id: `${message.id}-trace-${index + 1}`,
      kind: status === "note" ? "note" : "tool",
      ok: status === "done",
      status,
      title: item.title,
      note: item.note,
      text: storedTraceText(item, t),
    };
  });
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    ...(message.apiContent ? { apiContent: message.apiContent } : {}),
    ...(message.reasoning ? { reasoning: message.reasoning } : {}),
    ...(attachmentNames.length > 0 ? { attachmentNames } : {}),
    ...(trace.length > 0 ? { trace } : {}),
    ...(message.model ? { model: message.model } : {}),
    ...(typeof message.durationMs === "number" ? { durationMs: message.durationMs } : {}),
    ...(typeof message.totalTokens === "number" ? { totalTokens: message.totalTokens } : {}),
  };
}

function traceToStored(entries: ToolTraceEntry[]): AIConversationMessage["trace"] {
  if (entries.length === 0) return undefined;
  return entries.map((entry) => ({
    title: entry.kind === "note" ? (entry.note ?? entry.text) : (entry.title ?? entry.text),
    status: entry.status ?? (entry.kind === "note" ? "note" : entry.ok ? "done" : "failed"),
    ...(entry.kind === "note" ? { note: entry.note ?? entry.text } : {}),
  }));
}

let attachmentSeq = 0;
function nextAttachmentId(): string {
  attachmentSeq += 1;
  return `ai-att-${Date.now().toString(36)}-${attachmentSeq}`;
}

function isSupportedTextFile(file: File): boolean {
  const name = file.name.toLowerCase();
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1) : "";
  if (ATTACHMENT_EXTENSIONS.has(ext)) return true;
  const mime = (file.type || "").toLowerCase();
  if (mime.startsWith("text/")) return true;
  return TEXT_LIKE_MIME_TYPES.has(mime);
}

async function readAttachmentText(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsText(file);
  });
}

/** 附件上下文放在用户问题之前；仅附件无文字时也返回完整的附件上下文。 */
function buildApiContent(text: string, attachments: ChatAttachment[]): string {
  if (attachments.length === 0) return text;
  const context = attachments.map((item) => `【附件：${item.name}】\n${item.content}\n`).join("");
  return text ? `${context}\n${text}` : context;
}

function modelInputTypeLabel(t: (key: string) => string, type: AIModelInputType): string {
  return type === "image" ? t("ai.settings.inputImage") : t("ai.settings.inputText");
}

/** 推理档位展示名：label 为 off 时本地化为「关闭思考」，其余直接显示 label。 */
function reasoningLevelDisplayLabel(t: (key: string) => string, level: AIReasoningLevel): string {
  const label = level.label.trim();
  if (label.toLowerCase() === "off" && !level.apiValue.trim()) return t("ai.reasoning.offLabel");
  return label;
}

/**
 * Base URL 的展示脱敏：只保留「协议 + 主机 + 路径（不含末尾斜杠）」。
 * 即使中转地址里误填了 user:pass@ 或 ?key=... 查询串，也不会出现在页头与列表里。
 */
export function maskBaseUrl(raw: string): string {
  const value = (raw ?? "").trim();
  if (!value) return "";
  // 只在带 "scheme://" 时交给 URL 解析：否则 "user:pass@host/v1" 会被误认成 scheme=user: 的 URL。
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      const path = url.pathname.replace(/\/+$/, "");
      return `${url.protocol}//${url.host}${path}`;
    } catch {
      // 落到下面的字符串兜底。
    }
  }
  // 没有协议头（或格式不合法）时的兜底：去掉可能的 userinfo 与查询串/片段。
  return value
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^/?#]*@/i, "$1")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "");
}

export function protocolLabel(t: (key: string) => string, protocol: AIProviderProtocol | string | undefined): string {
  if (protocol === "openai-responses") return t("ai.protocol.short.responses");
  if (protocol === "anthropic") return t("ai.protocol.short.anthropic");
  return t("ai.protocol.short.chat");
}

/** CC Switch 的 appType → 展示名：Claude / Codex / DSH 等（未知类型首字母大写）。 */
export function sourceAppLabel(appType: string | undefined): string {
  const raw = (appType ?? "").trim();
  if (!raw) return "CC Switch";
  const lower = raw.toLowerCase();
  if (lower === "dsh") return "DSH";
  if (lower === "claude") return "Claude";
  if (lower === "codex") return "Codex";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/* ────────────────────────────── 主页面 ────────────────────────────── */

/** 侧边栏独立页面：内置 AI 助手。对话与附件只活在组件内存里，切换页面或刷新即清空。 */
interface AiAssistantViewProps {
  /** 空态 CTA：由 App 注入跳转到设置页的 AI 设置章节；未传时为空操作。 */
  onOpenSettings?: () => void;
}

export default function AiAssistantView({ onOpenSettings }: AiAssistantViewProps) {
  const { t } = useTranslation();
  const [ai, setAi] = useState<AISettings>(() => loadSettings().ai);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [conversations, setConversations] = useState<AIConversation[]>([]);
  const [activeConversationId, setActiveConversationIdState] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [, bumpTitleGeneration] = useState(0);
  const [manualTitleRegeneratingId, setManualTitleRegeneratingId] = useState<string | null>(null);
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  const [pendingToolConfirm, setPendingToolConfirm] = useState<PendingToolConfirm | null>(null);
  const [expandedConfirmArgs, setExpandedConfirmArgs] = useState<Record<string, boolean>>({});
  const [toolTrace, setToolTrace] = useState<ToolTraceEntry[]>([]);
  const [toolPhase, setToolPhase] = useState<"idle" | "executing" | "awaiting">("idle");
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [confirmFullOpen, setConfirmFullOpen] = useState(false);
  const [openMenu, setOpenMenu] = useState<ComposerMenu | null>(null);
  const sendingRef = useRef(false);
  const renameCancelRef = useRef(false);
  const pendingToolResolverRef = useRef<((confirmed: boolean) => void) | null>(null);
  const confirmScrollRef = useScrollResetRef([pendingToolConfirm]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const permissionMenuRef = useRef<HTMLDivElement>(null);
  const thinkingMenuRef = useRef<HTMLDivElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const permissionTriggerRef = useRef<HTMLButtonElement>(null);
  const thinkingTriggerRef = useRef<HTMLButtonElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);

  const activeProvider = ai.providers.find((provider) => provider.id === ai.activeProviderId) ?? ai.providers[0] ?? null;
  const activeProviderId = activeProvider?.id ?? "";
  const permissionMode: AIPermissionMode = ai.permissionMode ?? "readonly";
  const resolvedReasoning = resolveAIModelReasoning(activeProvider);
  const activeReasoningConfig = resolvedReasoning.config;
  const activeReasoningLevel = resolvedReasoning.level;
  const reasoningMenuAvailable =
    !!activeProvider &&
    !!activeReasoningConfig &&
    activeReasoningConfig.reasoningEnabled &&
    activeReasoningConfig.reasoningLevels.length > 0;
  const reasoningButtonLabel =
    reasoningMenuAvailable && activeReasoningLevel ? reasoningLevelDisplayLabel(t, activeReasoningLevel) : t("ai.reasoning.noLevels");
  const canSend = !sending && (input.trim().length > 0 || attachments.length > 0);
  const showClear = messages.length > 0 || !!error || attachments.length > 0;
  const sortedConversations = [...conversations].sort((a, b) => {
    const at = Date.parse(a.updatedAt) || 0;
    const bt = Date.parse(b.updatedAt) || 0;
    return bt - at;
  });

  useEffect(() => {
    const box = messagesRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [messages.length, sending]);

  // 点击菜单外部（三个菜单锚点之外）关闭当前菜单；同一时刻只允许开一个菜单。
  useEffect(() => {
    if (!openMenu) return;
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (!target) return;
      if (
        permissionMenuRef.current?.contains(target) ||
        thinkingMenuRef.current?.contains(target) ||
        modelMenuRef.current?.contains(target)
      ) {
        return;
      }
      setOpenMenu(null);
    };
    document.addEventListener("mousedown", handleMouseDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
    };
  }, [openMenu]);

  function closeMenuAndFocusTrigger() {
    const trigger =
      openMenu === "permission"
        ? permissionTriggerRef.current
        : openMenu === "thinking"
          ? thinkingTriggerRef.current
          : openMenu === "model"
            ? modelTriggerRef.current
            : null;
    setOpenMenu(null);
    trigger?.focus();
  }

  useEscape(openMenu !== null, closeMenuAndFocusTrigger, EscapePriority.dropdown);
  useEscape(renamingId !== null, cancelRenameConversation, EscapePriority.find);

  useEffect(() => {
    if (!pendingToolConfirm) return;
    // 新一轮待确认卡片出现时重置展开态；滚动区顶部复位统一交给 useScrollResetRef。
    setExpandedConfirmArgs({});
  }, [pendingToolConfirm]);

  function toggleMenu(menu: ComposerMenu) {
    if (sendingRef.current) return;
    if (menu === "thinking" && !reasoningMenuAvailable) return;
    setOpenMenu((prev) => (prev === menu ? null : menu));
  }

  function chooseModel(providerId: string, modelName: string) {
    setOpenMenu(null);
    if (sendingRef.current) return;
    const current = loadSettings().ai;
    const target = current.providers.find((provider) => provider.id === providerId);
    if (!target || !target.modelConfigs?.some((config) => config.name === modelName)) return;
    if (current.activeProviderId !== providerId) setActiveAIProvider(providerId);
    setAIProviderActiveModel(providerId, modelName);
    setAi(loadSettings().ai);
    setError("");
  }

  function choosePermissionMode(mode: AIPermissionMode) {
    setOpenMenu(null);
    requestPermissionMode(mode);
  }

  function chooseReasoningLevel(levelId: string) {
    setOpenMenu(null);
    if (sendingRef.current || !activeProvider || !activeReasoningConfig) return;
    setAIProviderReasoningLevel(activeProvider.id, activeProvider.model, levelId);
    setAi(loadSettings().ai);
  }

  function resetTransientUi() {
    pendingToolResolverRef.current = null;
    setPendingToolConfirm(null);
    setExpandedConfirmArgs({});
    setManualTitleRegeneratingId(null);
    setToolTrace([]);
    setToolPhase("idle");
    setExpandedThinking({});
    setError("");
    setInput("");
    setAttachments([]);
    if (fileInputRef.current) fileInputRef.current.value = "";
    setOpenMenu(null);
    setConfirmFullOpen(false);
    setRenamingId(null);
    setDeleteConfirmId(null);
    renameCancelRef.current = false;
  }

  function syncFromStore(force = false): ConversationSnapshot {
    const snap = readConversationStore();
    setConversations(snap.conversations);
    if (sendingRef.current && !force) return snap;
    setActiveConversationIdState(snap.activeId);
    const activeConversation = snap.conversations.find((item) => item.id === snap.activeId) ?? null;
    setMessages(activeConversation ? activeConversation.messages.map((message) => storedMessageToChat(message, t)) : []);
    setToolTrace([]);
    return snap;
  }

  useEffect(() => {
    let alive = true;
    const applySnapshot = () => {
      if (!alive) return;
      if (sendingRef.current) {
        setConversations(readConversationStore().conversations);
        return;
      }
      syncFromStore();
    };
    try {
      const loaded = loadAIConversations() as unknown;
      if (loaded && typeof (loaded as PromiseLike<unknown>).then === "function") {
        (loaded as PromiseLike<unknown>).then(
          () => applySnapshot(),
          () => applySnapshot()
        );
      }
    } catch {
      // 存储不可用时保持空会话，聊天本身仍可用。
    }
    applySnapshot();
    let unsubscribe: unknown = undefined;
    try {
      unsubscribe = subscribeAIConversations(applySnapshot);
    } catch {
      unsubscribe = undefined;
    }
    return () => {
      alive = false;
      if (typeof unsubscribe === "function") (unsubscribe as () => void)();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t]);

  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = subscribeAIConversationTitleGeneration(() => {
        // 生成状态/标题结果变化：触发重渲染并立即从 store 取最新会话列表（含当前 active 的新标题）。
        bumpTitleGeneration((value) => value + 1);
        const snap = readConversationStore();
        setConversations(snap.conversations);
      });
    } catch {
      unsubscribe = undefined;
    }
    return () => {
      try {
        unsubscribe?.();
      } catch {
        // 取消订阅异常不影响卸载。
      }
    };
  }, []);

  function handleNewConversation() {
    if (sendingRef.current) return;
    const snap = readConversationStore();
    const current = snap.conversations.find((item) => item.id === snap.activeId) ?? null;
    resetTransientUi();
    if (current && current.messages.length === 0) {
      setActiveAIConversationId(current.id);
      setActiveConversationIdState(current.id);
      setConversations(snap.conversations);
      inputRef.current?.focus();
      return;
    }
    let createdId: string | null = null;
    try {
      createdId = conversationIdFromResult(createAIConversation());
    } catch {
      createdId = null;
    }
    const newId = createdId ?? getActiveAIConversationId() ?? readConversationStore().activeId;
    if (newId) {
      try {
        setActiveAIConversationId(newId);
      } catch {
        // 忽略存储异常，UI 仍切到新会话。
      }
    }
    const latest = readConversationStore();
    setConversations(latest.conversations);
    setActiveConversationIdState(latest.activeId ?? newId ?? null);
    setMessages([]);
    inputRef.current?.focus();
  }

  function handleSwitchConversation(id: string) {
    if (sendingRef.current || id === activeConversationId) return;
    const snap = readConversationStore();
    const target = snap.conversations.find((item) => item.id === id);
    if (!target) return;
    setActiveAIConversationId(id);
    setActiveConversationIdState(id);
    resetTransientUi();
    setConversations(snap.conversations);
    setMessages(target.messages.map((message) => storedMessageToChat(message, t)));
  }

  function beginRenameConversation(conversation: AIConversation) {
    if (sendingRef.current) return;
    renameCancelRef.current = false;
    setDeleteConfirmId(null);
    setRenamingId(conversation.id);
    setRenameDraft(conversation.title);
  }

  function commitRenameConversation(id: string) {
    if (renameCancelRef.current) {
      renameCancelRef.current = false;
      return;
    }
    const title = renameDraft.trim();
    setRenamingId(null);
    if (!title || sendingRef.current) return;
    renameAIConversation(id, title);
    const snap = readConversationStore();
    setConversations(snap.conversations);
  }

  function cancelRenameConversation() {
    renameCancelRef.current = true;
    setRenamingId(null);
  }

  function handleRenameBlur(id: string) {
    if (renameCancelRef.current) {
      renameCancelRef.current = false;
      return;
    }
    commitRenameConversation(id);
  }

  function requestDeleteConversation(id: string) {
    if (sendingRef.current) return;
    setRenamingId(null);
    setDeleteConfirmId(id);
  }

  function confirmDeleteConversation(id: string) {
    if (sendingRef.current) return;
    const wasActive = id === activeConversationId;
    deleteAIConversation(id);
    setDeleteConfirmId(null);
    const snap = readConversationStore();
    setConversations(snap.conversations);
    if (!wasActive) return;
    resetTransientUi();
    const sorted = [...snap.conversations].sort((a, b) => {
      const at = Date.parse(a.updatedAt) || 0;
      const bt = Date.parse(b.updatedAt) || 0;
      return bt - at;
    });
    let nextActiveId = snap.activeId;
    if (!nextActiveId || !snap.conversations.some((item) => item.id === nextActiveId)) {
      nextActiveId = sorted[0]?.id ?? null;
      if (nextActiveId) {
        try {
          setActiveAIConversationId(nextActiveId);
        } catch {
          // 忽略存储异常。
        }
      }
    }
    setActiveConversationIdState(nextActiveId);
    const nextActive = snap.conversations.find((item) => item.id === nextActiveId) ?? null;
    setMessages(nextActive ? nextActive.messages.map((message) => storedMessageToChat(message, t)) : []);
  }

  function clearChat() {
    if (sendingRef.current) return;
    if (activeConversationId) {
      try {
        clearAIConversation(activeConversationId);
      } catch {
        // 存储异常不阻断本地清理。
      }
      const snap = readConversationStore();
      setConversations(snap.conversations);
    }
    setMessages([]);
    setExpandedThinking({});
    pendingToolResolverRef.current?.(false);
    pendingToolResolverRef.current = null;
    setPendingToolConfirm(null);
    setExpandedConfirmArgs({});
    setToolTrace([]);
    setToolPhase("idle");
    setError("");
    setAttachments([]);
    if (fileInputRef.current) fileInputRef.current.value = "";
    setRenamingId(null);
    setDeleteConfirmId(null);
    setManualTitleRegeneratingId(null);
  }

  const handleRegenerateTitle = async (conversationId: string) => {
    if (sendingRef.current || manualTitleRegeneratingId === conversationId || isAIConversationTitleGenerating(conversationId)) return;
    setError("");
    setManualTitleRegeneratingId(conversationId);
    try {
      const result = await refreshAIConversationTitle(conversationId, { force: true, reason: "manual" });
      const snap = readConversationStore();
      setConversations(snap.conversations);
      if (!result.ok && !result.skipped) {
        setError(
          t("ai.history.titleRegenerateFailed", {
            error: result.error || result.reason || "unknown",
          })
        );
      }
    } catch (e) {
      setError(t("ai.history.titleRegenerateFailed", { error: errorText(e) }));
    } finally {
      setManualTitleRegeneratingId((prev) => (prev === conversationId ? null : prev));
      const snap = readConversationStore();
      setConversations(snap.conversations);
    }
  };

  function resolveToolConfirmation(confirmed: boolean) {
    const resolver = pendingToolResolverRef.current;
    if (!resolver) return;
    pendingToolResolverRef.current = null;
    setPendingToolConfirm(null);
    setExpandedConfirmArgs({});
    resolver(confirmed);
  }

  function applyQuickPrompt(text: string) {
    setInput(text);
    inputRef.current?.focus();
  }

  function requestPermissionMode(mode: AIPermissionMode) {
    if (sendingRef.current || sending) return;
    // 确认框打开期间（模态遮罩 + 焦点陷阱之外再加一道逻辑闸）：不允许绕过确认框改权限。
    if (confirmFullOpen) return;
    if (mode === permissionMode) return;
    if (mode === "full") {
      // 提升到完全权限绝不直接写设置：先弹危险确认，只有确认才落盘。
      setConfirmFullOpen(true);
      return;
    }
    // 收回只读无需确认，立即生效。
    updateAISettings({ permissionMode: "readonly" });
    setAi(loadSettings().ai);
  }

  function confirmFullPermission() {
    updateAISettings({ permissionMode: "full" });
    setAi(loadSettings().ai);
    setConfirmFullOpen(false);
  }

  function cancelFullPermission() {
    setConfirmFullOpen(false);
  }

  function removeAttachment(id: string) {
    if (sendingRef.current) return;
    setAttachments((prev) => prev.filter((item) => item.id !== id));
  }

  async function handleAttachFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    // 清空 value：重复选择同一个文件也能再次触发 change。
    event.target.value = "";
    if (files.length === 0 || sendingRef.current) return;

    const errors: string[] = [];
    const next = [...attachments];
    let totalBytes = next.reduce((sum, item) => sum + item.size, 0);
    let added = 0;

    for (const file of files) {
      if (next.length >= MAX_ATTACHMENTS) {
        errors.push(t("ai.attachments.error.tooMany", { max: MAX_ATTACHMENTS }));
        break;
      }
      if (!isSupportedTextFile(file)) {
        errors.push(t("ai.attachments.error.unsupported", { name: file.name }));
        continue;
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        errors.push(t("ai.attachments.error.tooLarge", { name: file.name, max: MAX_ATTACHMENT_BYTES / 1024 }));
        continue;
      }
      if (totalBytes + file.size > MAX_TOTAL_ATTACHMENT_BYTES) {
        errors.push(t("ai.attachments.error.totalTooLarge", { name: file.name, max: MAX_TOTAL_ATTACHMENT_BYTES / 1024 }));
        continue;
      }
      try {
        const content = await readAttachmentText(file);
        if (content.includes("\u0000")) {
          errors.push(t("ai.attachments.error.binary", { name: file.name }));
          continue;
        }
        if (content.trim().length === 0) {
          errors.push(t("ai.attachments.error.empty", { name: file.name }));
          continue;
        }
        next.push({ id: nextAttachmentId(), name: file.name, content, size: file.size });
        totalBytes += file.size;
        added += 1;
      } catch (e) {
        errors.push(t("ai.attachments.error.readFailed", { name: file.name, reason: errorText(e) }));
      }
    }

    if (added > 0) setAttachments(next);
    if (errors.length > 0) setError(errors.join("\n"));
    else if (added > 0) setError("");
  }

  async function handleSend() {
    if (sendingRef.current) return;
    const text = input.trim();
    const pendingAttachments = [...attachments];
    if (!text && pendingAttachments.length === 0) return;

    // 每次发送都重新读设置：设置弹层里刚切的当前服务 / 刚改的参数立即生效。
    const current = loadSettings().ai;
    const provider = current.providers.find((item) => item.id === current.activeProviderId) ?? current.providers[0];
    if (!provider) {
      setError(t("ai.error.noProvider"));
      return;
    }

    const attachmentNames = pendingAttachments.map((item) => item.name);
    const apiContent = buildApiContent(text, pendingAttachments);
    sendingRef.current = true;
    setSending(true);
    setError("");
    setOpenMenu(null);
    pendingToolResolverRef.current = null;
    setPendingToolConfirm(null);
    setExpandedConfirmArgs({});
    setToolTrace([]);
    setToolPhase("idle");
    const userMessage: ChatMessage = {
      id: nextMessageId(),
      role: "user",
      content: text,
      ...(attachmentNames.length > 0 ? { apiContent, attachmentNames } : {}),
    };
    const history = [...messages, userMessage];
    setMessages(history);
    setInput("");

    let traceSeq = 0;
    const traceEntries: ToolTraceEntry[] = [];
    const pushTrace = (entry: Omit<ToolTraceEntry, "id">) => {
      traceSeq += 1;
      const fullEntry: ToolTraceEntry = { id: `${userMessage.id}-trace-${traceSeq}`, ...entry };
      traceEntries.push(fullEntry);
      setToolTrace((prev) => [...prev, fullEntry]);
    };

    let conversationId: string | null = null;
    let createdForSend = false;
    let previousActiveId: string | null = null;
    let preSendStoreMessages: AIConversationMessage[] = [];
    let userStoreMessage: AIConversationMessage | null = null;

    try {
      // 确保当前会话存在，并先把用户消息写入持久化会话（失败时 catch 回滚）。
      const storeSnap = readConversationStore();
      previousActiveId = storeSnap.activeId;
      let existingConversation = storeSnap.conversations.find((item) => item.id === storeSnap.activeId) ?? null;
      conversationId = existingConversation?.id ?? null;
      if (!existingConversation) {
        let createdId: string | null = null;
        try {
          createdId = conversationIdFromResult(createAIConversation());
        } catch {
          createdId = null;
        }
        conversationId = createdId ?? getActiveAIConversationId() ?? readConversationStore().activeId;
        createdForSend = true;
        if (conversationId) {
          try {
            setActiveAIConversationId(conversationId);
          } catch {
            // 忽略存储异常。
          }
          setActiveConversationIdState(conversationId);
        }
        existingConversation = conversationId
          ? (readConversationStore().conversations.find((item) => item.id === conversationId) ?? null)
          : null;
      }
      preSendStoreMessages = existingConversation ? [...existingConversation.messages] : [];
      if (conversationId) {
        userStoreMessage = {
          id: userMessage.id,
          role: "user",
          content: userMessage.content,
          ...(apiContent ? { apiContent } : {}),
          ...(pendingAttachments.length > 0
            ? {
                attachments: pendingAttachments.map((item) => ({
                  id: item.id,
                  name: item.name,
                  content: item.content,
                  size: item.size,
                })),
              }
            : {}),
        };
        updateAIConversation(conversationId, { messages: [...preSendStoreMessages, userStoreMessage] });
        const snapAfterUser = readConversationStore();
        setConversations(snapAfterUser.conversations);
      }

      let apiKey = "";
      if (provider.apiKeyRef) {
        apiKey = await resolveSecret(provider.apiKeyRef);
      }
      const permissionMode = current.permissionMode ?? "readonly";

      // 当前权限下可用的内置工具；读取失败/空清单时降级为普通聊天（不阻断、不改变旧行为）。
      let catalogTools: AIBuiltinTool[] = [];
      try {
        const catalog = await getAIBuiltinCatalog(permissionMode);
        if (Array.isArray(catalog?.tools)) {
          catalogTools = catalog.tools.filter((tool) => {
            if (!tool || typeof tool.name !== "string") return false;
            if (permissionMode !== "full" && (tool.permission !== "readonly" || tool.requiresConfirmation)) return false;
            try {
              return isAIToolAllowed(tool.name, permissionMode);
            } catch {
              return tool.permission === "readonly";
            }
          });
        }
      } catch {
        catalogTools = [];
      }
      const tools: AIChatTool[] = catalogTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }));
      const toolByName = new Map(catalogTools.map((tool) => [tool.name, tool]));
      const apiHistory: AIChatMessage[] = history.map((message) => ({
        role: message.role,
        content: message.apiContent ?? message.content,
      }));

      let accumulatedReasoning = "";
      let finalAssistant: ChatMessage | null = null;
      const requestBase = {
        baseUrl: provider.baseUrl,
        apiKey,
        model: provider.model,
        apiFormat: provider.protocol ?? "openai-chat",
        permissionMode,
        reasoningEffort: resolveAIModelReasoning(provider).apiValue,
        systemPrompt: current.systemPrompt,
        temperature: current.temperature,
        maxTokens: current.maxTokens,
      };

      for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        const result = await chatWithAI({
          ...requestBase,
          messages: [...apiHistory],
          ...(tools.length > 0 ? { tools } : {}),
        });
        const rawContent = typeof result?.content === "string" ? result.content : "";
        const split = splitThinkContent(rawContent);
        const roundReasoning = combineReasoning(result?.reasoningContent, split.reasoning);
        accumulatedReasoning = combineReasoning(accumulatedReasoning, roundReasoning);
        const toolCalls: AIToolCall[] = [];
        for (const rawCall of Array.isArray(result?.toolCalls) ? (result.toolCalls as unknown[]) : []) {
          if (!rawCall || typeof rawCall !== "object") continue;
          const candidate = rawCall as { id?: unknown; name?: unknown; arguments?: unknown };
          if (typeof candidate.id !== "string" || typeof candidate.name !== "string") continue;
          if (typeof candidate.arguments === "string") {
            toolCalls.push(rawCall as AIToolCall);
          } else {
            const normalizedArgs =
              candidate.arguments === undefined || candidate.arguments === null ? "" : JSON.stringify(candidate.arguments);
            toolCalls.push({ id: candidate.id, name: candidate.name, arguments: normalizedArgs });
          }
        }

        if (toolCalls.length === 0) {
          finalAssistant = {
            id: nextMessageId(),
            role: "assistant",
            content: split.content,
            ...(accumulatedReasoning ? { reasoning: accumulatedReasoning } : {}),
            ...(result?.model ? { model: result.model } : {}),
            ...(typeof result?.durationMs === "number" ? { durationMs: result.durationMs } : {}),
            ...(typeof result?.totalTokens === "number" ? { totalTokens: result.totalTokens } : {}),
            ...(traceEntries.length > 0 ? { trace: traceEntries } : {}),
          };
          break;
        }

        // 中间轮次 content 非空且有 toolCalls：作为轻量 trace 保留，避免丢失最终回答前的说明文本。
        if (split.content) {
          pushTrace({ kind: "note", status: "note", note: split.content, text: split.content });
        }
        // 历史：assistant toolCalls 消息（保留原始 content）随后按调用顺序接 tool 结果消息。
        apiHistory.push({ role: "assistant", content: rawContent, toolCalls });

        const results: Array<ToolExecutionResult | null> = new Array(toolCalls.length).fill(null);
        const pendingWrites: PendingToolItem[] = [];
        setToolPhase("executing");

        for (let index = 0; index < toolCalls.length; index += 1) {
          const call = toolCalls[index]!;
          const def = toolByName.get(call.name);
          const title = def?.title?.trim() || call.name;
          const parsed = parseToolArgsForCall(call);
          if (!parsed.args) {
            results[index] = toolErrorResult(parsed.error || "Invalid tool arguments");
            pushTrace({ kind: "tool", ok: false, status: "failed", title, text: t("ai.tools.traceFailed", { title }) });
            continue;
          }
          let allowed = false;
          try {
            allowed = isAIToolAllowed(call.name, permissionMode);
          } catch {
            allowed = false;
          }
          if (!def || !allowed) {
            const rejectMessage =
              permissionMode === "readonly"
                ? t("ai.tools.readonlyRejected", { name: call.name })
                : def
                  ? t("ai.tools.readonlyRejected", { name: call.name })
                  : t("ai.tools.unknownTool", { name: call.name });
            results[index] = toolErrorResult(rejectMessage);
            pushTrace({ kind: "tool", ok: false, status: "rejected", title, text: t("ai.tools.traceRejected", { title }) });
            continue;
          }
          if (toolDefIsWrite(def)) {
            let displayArgs: Record<string, unknown> = {};
            try {
              displayArgs = redactAIToolArgsForDisplay(call.name, parsed.args) ?? {};
            } catch {
              displayArgs = {};
            }
            pendingWrites.push({
              index,
              call,
              title,
              displayArgs,
              summary: summarizeAIToolArgs(call.name, displayArgs, t),
            });
            continue;
          }
          // 只读工具：不需确认，自动执行。
          let exec: ToolExecutionResult;
          try {
            exec = normalizeToolResult(
              await executeAITool(call.name, call.arguments, permissionMode, { confirmed: false }),
              t("ai.tools.toolFailed")
            );
          } catch (e) {
            exec = toolErrorResult(errorText(e));
          }
          results[index] = exec;
          pushTrace({
            kind: "tool",
            ok: exec.ok,
            status: exec.ok ? "done" : "failed",
            title,
            text: t(exec.ok ? "ai.tools.traceDone" : "ai.tools.traceFailed", { title }),
          });
        }

        if (pendingWrites.length > 0) {
          // 写工具必须由用户确认：保持发送 busy/等待状态，composer 禁用；卡片在消息流外常驻可见。
          setToolPhase("awaiting");
          const confirmed = await new Promise<boolean>((resolveConfirm) => {
            pendingToolResolverRef.current = resolveConfirm;
            setExpandedConfirmArgs({});
            setPendingToolConfirm({ items: pendingWrites });
          });
          pendingToolResolverRef.current = null;
          setPendingToolConfirm(null);
          setExpandedConfirmArgs({});
          setToolPhase("executing");
          if (confirmed) {
            for (const item of pendingWrites) {
              let exec: ToolExecutionResult;
              try {
                exec = normalizeToolResult(
                  await executeAITool(item.call.name, item.call.arguments, permissionMode, { confirmed: true }),
                  t("ai.tools.toolFailed")
                );
              } catch (e) {
                exec = toolErrorResult(errorText(e));
              }
              results[item.index] = exec;
              pushTrace({
                kind: "tool",
                ok: exec.ok,
                status: exec.ok ? "done" : "failed",
                title: item.title,
                text: t(exec.ok ? "ai.tools.traceDone" : "ai.tools.traceFailed", { title: item.title }),
              });
            }
          } else {
            const cancelled = toolErrorResult(t("ai.tools.cancelledResult"));
            for (const item of pendingWrites) {
              results[item.index] = cancelled;
              pushTrace({
                kind: "tool",
                ok: false,
                status: "cancelled",
                title: item.title,
                text: t("ai.tools.traceCancelled", { title: item.title }),
              });
            }
          }
        }

        for (let index = 0; index < toolCalls.length; index += 1) {
          const call = toolCalls[index]!;
          const exec = results[index] ?? toolErrorResult(t("ai.tools.toolFailed"));
          apiHistory.push({ role: "tool", toolCallId: call.id, name: call.name, content: exec.content });
        }
        setToolPhase("idle");
      }

      if (!finalAssistant) {
        setError(t("ai.tools.maxRounds", { max: MAX_TOOL_ROUNDS }));
        setToolPhase("idle");
        return;
      }

      setMessages((prev) => [...prev, finalAssistant!]);
      setToolTrace([]);
      let finalPersistedConversationId: string | null = null;
      if (conversationId) {
        try {
          const latestSnap = readConversationStore();
          const latestConversation = latestSnap.conversations.find((item) => item.id === conversationId) ?? null;
          let baseMessages = latestConversation ? [...latestConversation.messages] : [...preSendStoreMessages];
          if (!baseMessages.some((item) => item.id === userMessage.id) && userStoreMessage) {
            baseMessages = [...baseMessages, userStoreMessage];
          }
          const assistantStoreMessage: AIConversationMessage = {
            id: finalAssistant!.id,
            role: "assistant",
            content: finalAssistant!.content,
            ...(finalAssistant!.reasoning ? { reasoning: finalAssistant!.reasoning } : {}),
            ...(traceEntries.length > 0 ? { trace: traceToStored(traceEntries) } : {}),
            ...(finalAssistant!.model ? { model: finalAssistant!.model } : {}),
            ...(typeof finalAssistant!.durationMs === "number" ? { durationMs: finalAssistant!.durationMs } : {}),
            ...(typeof finalAssistant!.totalTokens === "number" ? { totalTokens: finalAssistant!.totalTokens } : {}),
          };
          const updatedFinalConversation = updateAIConversation(conversationId, { messages: [...baseMessages, assistantStoreMessage] });
          if (updatedFinalConversation) finalPersistedConversationId = conversationId;
          const snapAfterFinal = readConversationStore();
          setConversations(snapAfterFinal.conversations);
          setActiveConversationIdState(conversationId);
        } catch {
          // 存储异常不阻断已经完成的对话显示。
        }
      }
      if (finalPersistedConversationId) {
        try {
          const maybeTitleTask = notifyAIConversationCompleted(finalPersistedConversationId) as unknown;
          if (maybeTitleTask && typeof (maybeTitleTask as PromiseLike<unknown>).then === "function") {
            void Promise.resolve(maybeTitleTask).catch(() => undefined);
          }
        } catch {
          // 标题生成失败/异常不影响已完成的聊天发送与持久化。
        }
      }
      // 只有发送最终成功才清空本次发送的附件；失败时保留附件并把原文退回输入框以便重试。
      const sentIds = new Set(pendingAttachments.map((item) => item.id));
      if (sentIds.size > 0) {
        setAttachments((prev) => prev.filter((item) => !sentIds.has(item.id)));
      }
    } catch (e) {
      // 失败时撤回这条未得到回复的用户消息，把原文放回输入框；此前已成功的对话原样保留。
      if (conversationId) {
        try {
          if (createdForSend) {
            deleteAIConversation(conversationId);
            try {
              setActiveAIConversationId(previousActiveId);
            } catch {
              // 忽略存储异常。
            }
          } else {
            updateAIConversation(conversationId, { messages: preSendStoreMessages });
          }
          const snapAfterRollback = readConversationStore();
          setConversations(snapAfterRollback.conversations);
          setActiveConversationIdState(createdForSend ? (snapAfterRollback.activeId ?? previousActiveId) : conversationId);
        } catch {
          // 回滚存储异常不掩盖原始发送错误。
        }
      }
      pendingToolResolverRef.current = null;
      setPendingToolConfirm(null);
      setExpandedConfirmArgs({});
      setToolTrace([]);
      setToolPhase("idle");
      setMessages((prev) => prev.filter((message) => message.id !== userMessage.id));
      setInput((prev) => (prev ? prev : text));
      setError(errorText(e));
    } finally {
      sendingRef.current = false;
      setSending(false);
      setToolPhase("idle");
    }
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (isImeComposing(event)) return;
    event.preventDefault();
    void handleSend();
  }

  function renderQuickPromptButtons() {
    return QUICK_PROMPT_KEYS.map((key) => (
      <button type="button" key={key} className="ai-quick-btn" onClick={() => applyQuickPrompt(t(key))}>
        {t(key)}
      </button>
    ));
  }

  function renderToolTrace(entries: ToolTraceEntry[]) {
    if (entries.length === 0) return null;
    return (
      <div className="ai-tool-trace" role="group" aria-label={t("ai.tools.traceAria")}>
        <div className="ai-tool-trace-title">{t("ai.tools.traceTitle")}</div>
        <ul className="ai-tool-trace-list" aria-label={t("ai.tools.listAria")}>
          {entries.map((entry) => (
            <li
              key={entry.id}
              className={`ai-tool-trace-item is-${entry.kind}${entry.kind === "tool" && entry.ok === false ? " is-error" : ""}`}
            >
              {entry.text}
            </li>
          ))}
        </ul>
      </div>
    );
  }

  function renderMessage(message: ChatMessage) {
    const meta: string[] = [];
    const thinking = message.role === "assistant" ? (message.reasoning ?? "").trim() : "";
    const thinkingExpanded = !!thinking && !!expandedThinking[message.id];
    const thinkingBodyId = `${message.id}-thinking`;
    if (message.role === "assistant") {
      if (message.model) meta.push(t("ai.message.model", { model: message.model }));
      if (typeof message.durationMs === "number") {
        meta.push(t("ai.message.duration", { ms: Math.round(message.durationMs) }));
      }
      if (typeof message.totalTokens === "number") {
        meta.push(t("ai.message.tokens", { tokens: message.totalTokens }));
      }
    }
    return (
      <div key={message.id} className={`ai-message ai-message-${message.role}`} data-role={message.role}>
        <div className="ai-message-role">{message.role === "user" ? t("ai.roleUser") : t("ai.roleAssistant")}</div>
        <div className="ai-bubble">
          {message.attachmentNames && message.attachmentNames.length > 0 && (
            <div className="ai-message-attachments" aria-label={t("ai.attachments.userListAria")}>
              {message.attachmentNames.map((name, index) => (
                <span key={`${name}-${index}`} className="ai-message-attachment" title={name}>
                  {name}
                </span>
              ))}
            </div>
          )}
          {thinking && (
            <div className={`ai-thinking${thinkingExpanded ? " is-open" : ""}`}>
              <button
                type="button"
                className="ai-thinking-toggle"
                aria-expanded={thinkingExpanded}
                aria-controls={thinkingBodyId}
                title={thinkingExpanded ? t("ai.thinkingCollapseAria") : t("ai.thinkingExpandAria")}
                onClick={() =>
                  setExpandedThinking((prev) => ({
                    ...prev,
                    [message.id]: !prev[message.id],
                  }))
                }
              >
                <span className="ai-thinking-icon" aria-hidden="true">
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M9 18h6" />
                    <path d="M10 21h4" />
                    <path d="M12 3a6 6 0 0 0-3.6 10.8c.5.4.8 1 .8 1.7V17h5.6v-1.5c0-.7.3-1.3.8-1.7A6 6 0 0 0 12 3z" />
                  </svg>
                </span>
                <span className="ai-thinking-title">{t("ai.thinkingProcess")}</span>
                <span className="ai-thinking-count">{t("ai.thinkingChars", { count: Array.from(thinking).length })}</span>
                <svg
                  className={`ai-thinking-chevron${thinkingExpanded ? " is-open" : ""}`}
                  width="14"
                  height="14"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                >
                  <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
              {thinkingExpanded ? (
                <div id={thinkingBodyId} className="ai-thinking-body" role="region" aria-label={t("ai.thinkingProcess")}>
                  {thinking}
                </div>
              ) : (
                <div id={thinkingBodyId} hidden />
              )}
            </div>
          )}
          <div className={`ai-bubble-content ai-bubble-content-${message.role}`}>
            {message.role === "assistant" ? (
              message.content ? (
                <MarkdownView content={message.content} />
              ) : (
                <span className="ai-empty-reply">{t("ai.emptyReply")}</span>
              )
            ) : (
              message.content
            )}
          </div>
          {message.trace && message.trace.length > 0 && renderToolTrace(message.trace)}
          {meta.length > 0 && (
            <div
              className="ai-message-meta"
              data-model={message.model}
              data-duration-ms={typeof message.durationMs === "number" ? Math.round(message.durationMs) : undefined}
              data-total-tokens={message.totalTokens}
            >
              {meta.map((item) => (
                <span key={item}>{item}</span>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  const caretIcon = (
    <svg
      width="10"
      height="10"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 15l6-6 6 6" />
    </svg>
  );

  return (
    <div className="page-surface ai-page">
      <div className="page-header">
        <div className="ai-page-heading">
          <h3>{t("ai.title")}</h3>
          <div className="page-subtitle">{t("ai.subtitle")}</div>
        </div>
        <div className="page-actions">
          {showClear && (
            <button
              type="button"
              className="btn btn-ghost btn-sm ai-clear-btn"
              onClick={clearChat}
              disabled={sending || (messages.length === 0 && !error && attachments.length === 0)}
            >
              {t("ai.clearChat")}
            </button>
          )}
        </div>
      </div>

      <div className="ai-workspace">
        <button
          type="button"
          className="ai-history-toggle"
          aria-label={historyOpen ? t("ai.history.collapseAria") : t("ai.history.expandAria")}
          aria-expanded={historyOpen}
          title={historyOpen ? t("ai.history.collapseAria") : t("ai.history.expandAria")}
          onClick={() => setHistoryOpen((open) => !open)}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M4 6h16M4 12h16M4 18h10" />
          </svg>
        </button>
        <aside
          className={`ai-history${historyOpen ? "" : " is-collapsed"}`}
          aria-label={t("ai.history.title")}
          title={sending ? t("ai.history.busyHint") : undefined}
        >
          <button type="button" className="btn btn-ghost btn-sm ai-history-new-btn" disabled={sending} onClick={handleNewConversation}>
            <span className="ai-history-new-icon" aria-hidden="true">
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M12 5v14M5 12h14" />
              </svg>
            </span>
            <span>{t("ai.history.newConversation")}</span>
          </button>
          {sortedConversations.length === 0 ? (
            <div className="ai-history-empty">{t("ai.history.empty")}</div>
          ) : (
            <ul className="ai-history-list" aria-label={t("ai.history.listAria")} tabIndex={0}>
              {sortedConversations.map((conversation) => {
                const active = conversation.id === activeConversationId;
                const titleText = conversation.title || t("ai.history.untitled");
                const titleGenerating = isAIConversationTitleGenerating(conversation.id);
                const titleStatusBusy = titleGenerating || manualTitleRegeneratingId === conversation.id;
                return (
                  <li
                    key={conversation.id}
                    className={`ai-history-item${active ? " is-active" : ""}`}
                    data-conversation-id={conversation.id}
                    title={sending ? t("ai.history.busyHint") : titleStatusBusy ? t("ai.history.titleGenerating") : titleText}
                  >
                    {renamingId === conversation.id ? (
                      <input
                        type="text"
                        className="ai-history-rename-input"
                        value={renameDraft}
                        aria-label={t("ai.history.renameInputAria", { title: titleText })}
                        autoFocus
                        onChange={(event) => setRenameDraft(event.target.value)}
                        onBlur={() => handleRenameBlur(conversation.id)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            commitRenameConversation(conversation.id);
                          }
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        className="ai-history-open"
                        disabled={sending}
                        aria-current={active ? "true" : undefined}
                        onClick={() => handleSwitchConversation(conversation.id)}
                      >
                        <span className="ai-history-title">{titleText}</span>
                        {titleStatusBusy ? (
                          <span
                            className="ai-history-meta ai-history-meta-generating"
                            role="status"
                            aria-label={t("ai.history.titleGenerating")}
                          >
                            <span className="ai-history-title-spinner" aria-hidden="true" />
                            <span>{t("ai.history.titleGenerating")}</span>
                          </span>
                        ) : (
                          <span className="ai-history-meta">{t("ai.history.messageCount", { count: conversation.messages.length })}</span>
                        )}
                      </button>
                    )}
                    <div className="ai-history-actions">
                      <button
                        type="button"
                        className="ai-history-icon-btn ai-history-retitle-btn"
                        aria-label={t("ai.history.regenerateTitleAria", { title: titleText })}
                        disabled={sending || titleStatusBusy}
                        onClick={(event) => {
                          event.stopPropagation();
                          void handleRegenerateTitle(conversation.id);
                        }}
                      >
                        <svg
                          width="13"
                          height="13"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.9"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M20 11a8 8 0 0 0-14.9-3M4 5v4h4" />
                          <path d="M4 13a8 8 0 0 0 14.9 3M20 19v-4h-4" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="ai-history-icon-btn ai-history-rename-btn"
                        aria-label={t("ai.history.renameAria", { title: titleText })}
                        disabled={sending}
                        onClick={(event) => {
                          event.stopPropagation();
                          beginRenameConversation(conversation);
                        }}
                      >
                        <svg
                          width="13"
                          height="13"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.9"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M4 20h4l10-10-4-4L4 16z" />
                          <path d="m13.5 6.5 4 4" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="ai-history-icon-btn ai-history-delete-btn"
                        aria-label={t("ai.history.deleteAria", { title: titleText })}
                        disabled={sending}
                        onClick={(event) => {
                          event.stopPropagation();
                          requestDeleteConversation(conversation.id);
                        }}
                      >
                        <svg
                          width="13"
                          height="13"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.9"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M4 7h16" />
                          <path d="M9 7V4h6v3" />
                          <path d="M6 7l1 13h10l1-13" />
                        </svg>
                      </button>
                    </div>
                    {deleteConfirmId === conversation.id && (
                      <div className="ai-history-delete-confirm">
                        <span>{t("ai.history.deleteConfirm", { title: titleText })}</span>
                        <div className="ai-history-delete-actions">
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm ai-history-delete-ok"
                            disabled={sending}
                            onClick={() => confirmDeleteConversation(conversation.id)}
                          >
                            {t("ai.history.confirmDelete")}
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm ai-history-delete-cancel"
                            disabled={sending}
                            onClick={() => setDeleteConfirmId(null)}
                          >
                            {t("ai.history.cancel")}
                          </button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </aside>
        <div className="ai-chat">
          {activeProvider ? (
            <>
              <div className="ai-messages" ref={messagesRef} role="log" aria-label={t("ai.messagesAria")} aria-live="polite">
                {messages.length === 0 ? (
                  <div className="ai-welcome">
                    <div className="ai-welcome-icon" aria-hidden="true">
                      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                        <path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3z" />
                        <path d="M19 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2z" />
                      </svg>
                    </div>
                    <h4 className="ai-welcome-title">{t("ai.welcomeTitle")}</h4>
                    <p className="ai-welcome-desc">{t("ai.welcomeDesc")}</p>
                    <div className="ai-quick-prompts" role="group" aria-label={t("ai.quickAria")}>
                      {renderQuickPromptButtons()}
                    </div>
                  </div>
                ) : (
                  messages.map((message) => renderMessage(message))
                )}
                {sending && (
                  <div className="ai-message ai-message-assistant ai-message-pending" role="status">
                    <div className="ai-bubble">
                      <span className="ai-pending-dots" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                      </span>
                      <span>
                        {toolPhase === "executing"
                          ? t("ai.tools.executing")
                          : toolPhase === "awaiting"
                            ? t("ai.tools.awaitingConfirm")
                            : t("ai.thinking")}
                      </span>
                    </div>
                  </div>
                )}
                {renderToolTrace(toolTrace)}
              </div>

              {messages.length > 0 && (
                <div className="ai-quick-row" role="group" aria-label={t("ai.quickAria")}>
                  {renderQuickPromptButtons()}
                </div>
              )}
            </>
          ) : (
            <div className="ai-empty">
              <div className="ai-empty-icon" aria-hidden="true">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                  <path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3z" />
                  <path d="M19 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2z" />
                </svg>
              </div>
              <h4 className="ai-empty-title">{t("ai.emptyTitle")}</h4>
              <p className="ai-empty-desc">{t("ai.emptyDesc")}</p>
              <button type="button" className="btn btn-primary ai-empty-config-btn" onClick={() => onOpenSettings?.()}>
                {t("ai.emptyCta")}
              </button>
            </div>
          )}

          {pendingToolConfirm && (
            <div className="ai-tool-confirm" role="group" aria-labelledby="ai-tool-confirm-title">
              <div className="ai-tool-confirm-head">
                <span className="ai-tool-confirm-icon" aria-hidden="true">
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M12 3l9 16H3z" />
                    <path d="M12 9v4" />
                    <circle cx="12" cy="16.5" r="0.9" fill="currentColor" stroke="none" />
                  </svg>
                </span>
                <span id="ai-tool-confirm-title" className="ai-tool-confirm-title">
                  {t("ai.tools.confirmTitle")}
                </span>
                <span className="ai-tool-confirm-meta">{t("ai.tools.confirmMeta", { count: pendingToolConfirm.items.length })}</span>
              </div>
              <div
                ref={confirmScrollRef}
                className="ai-tool-confirm-scroll"
                role="region"
                aria-label={t("ai.tools.confirmScrollAria")}
                tabIndex={0}
              >
                <ul className="ai-tool-confirm-list" aria-label={t("ai.tools.confirmListAria")}>
                  {pendingToolConfirm.items.map((item) => {
                    const itemKey = `${item.call.id}-${item.index}`;
                    const expanded = !!expandedConfirmArgs[itemKey];
                    const argsId = `ai-tool-confirm-args-${item.index}`;
                    return (
                      <li key={itemKey} className="ai-tool-confirm-item">
                        <div className="ai-tool-confirm-item-head">
                          <span className="ai-tool-confirm-item-title" title={item.title}>
                            {item.title}
                          </span>
                          <code className="ai-tool-confirm-item-name">{item.call.name}</code>
                        </div>
                        <div className="ai-tool-confirm-summary" title={item.summary} aria-label={t("ai.tools.argsSummary")}>
                          {item.summary}
                        </div>
                        <button
                          type="button"
                          className="ai-tool-confirm-args-toggle"
                          aria-expanded={expanded}
                          aria-controls={argsId}
                          onClick={() =>
                            setExpandedConfirmArgs((prev) => ({
                              ...prev,
                              [itemKey]: !prev[itemKey],
                            }))
                          }
                        >
                          <svg
                            className={`ai-tool-confirm-args-chevron${expanded ? " is-open" : ""}`}
                            width="13"
                            height="13"
                            viewBox="0 0 16 16"
                            fill="none"
                            aria-hidden="true"
                          >
                            <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                          <span>{expanded ? t("ai.tools.hideArgs") : t("ai.tools.showArgs")}</span>
                        </button>
                        {expanded && (
                          <pre
                            id={argsId}
                            className="ai-tool-confirm-args-value"
                            tabIndex={0}
                            role="region"
                            aria-label={t("ai.tools.argsAria", { title: item.title })}
                          >
                            {formatToolArgsJson(item.displayArgs)}
                          </pre>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
              <div className="ai-tool-confirm-actions">
                <button type="button" className="btn btn-primary btn-sm ai-tool-confirm-ok" onClick={() => resolveToolConfirmation(true)}>
                  {t("ai.tools.confirmRun")}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm ai-tool-confirm-cancel"
                  onClick={() => resolveToolConfirmation(false)}
                >
                  {t("ai.tools.cancel")}
                </button>
              </div>
            </div>
          )}

          {error && (
            <div className="ai-error" role="alert">
              <span className="ai-error-text">{error}</span>
              <button type="button" className="ai-error-dismiss" aria-label={t("ai.dismissError")} onClick={() => setError("")}>
                ×
              </button>
            </div>
          )}

          <div className="ai-composer" data-permission-mode={permissionMode}>
            <div className="ai-composer-card">
              {attachments.length > 0 && (
                <div className="ai-attachment-chips" role="list" aria-label={t("ai.attachments.listAria")}>
                  {attachments.map((attachment) => (
                    <span key={attachment.id} className="ai-attachment-chip" role="listitem" title={attachment.name}>
                      <span className="ai-attachment-chip-icon" aria-hidden="true">
                        <svg
                          width="12"
                          height="12"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
                          <path d="M14 3v5h5" />
                        </svg>
                      </span>
                      <span className="ai-attachment-chip-name" title={attachment.name}>
                        {attachment.name}
                      </span>
                      <button
                        type="button"
                        className="ai-attachment-remove"
                        aria-label={t("ai.attachments.removeAria", { name: attachment.name })}
                        disabled={sending}
                        onClick={() => removeAttachment(attachment.id)}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <textarea
                ref={inputRef}
                className="ai-input"
                name="message"
                rows={3}
                aria-label={t("ai.inputAria")}
                placeholder={t("ai.inputPlaceholder")}
                value={input}
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={handleComposerKeyDown}
              />

              <div className="ai-composer-toolbar">
                <div className="ai-composer-toolbar-left">
                  <input
                    ref={fileInputRef}
                    className="ai-attach-input"
                    type="file"
                    multiple
                    accept={ATTACHMENT_ACCEPT}
                    aria-label={t("ai.attachments.inputAria")}
                    tabIndex={-1}
                    onChange={(event) => void handleAttachFiles(event)}
                  />
                  <button
                    type="button"
                    className="ai-composer-tool ai-attach-btn"
                    aria-label={t("ai.attachments.addAria")}
                    title={t("ai.attachments.addTitle")}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <svg
                      width="16"
                      height="16"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      aria-hidden="true"
                    >
                      <path d="M12 5v14" />
                      <path d="M5 12h14" />
                    </svg>
                  </button>

                  <div className="ai-composer-menu-anchor" ref={permissionMenuRef}>
                    <button
                      ref={permissionTriggerRef}
                      type="button"
                      className={`ai-composer-tool ai-composer-permission${permissionMode === "full" ? " is-full" : ""}`}
                      aria-haspopup="menu"
                      aria-expanded={openMenu === "permission"}
                      disabled={sending}
                      onClick={() => toggleMenu("permission")}
                    >
                      <span className="ai-composer-tool-icon" aria-hidden="true">
                        {permissionMode === "full" ? (
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinejoin="round"
                          >
                            <path d="M12 3.5 22 20H2z" />
                            <path d="M12 10v4" />
                            <circle cx="12" cy="17" r="0.9" fill="currentColor" stroke="none" />
                          </svg>
                        ) : (
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinejoin="round"
                          >
                            <path d="M12 3l7 3v5c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6z" />
                            <path d="M9.5 12l1.8 1.8 3.4-3.6" strokeLinecap="round" />
                          </svg>
                        )}
                      </span>
                      <span className="ai-composer-tool-label">
                        {permissionMode === "full" ? t("ai.permission.full") : t("ai.permission.readonly")}
                      </span>
                      <span className="ai-composer-caret" aria-hidden="true">
                        {caretIcon}
                      </span>
                    </button>
                    {openMenu === "permission" && (
                      <div className="ai-composer-menu ai-permission-menu" role="menu" aria-label={t("ai.permission.label")}>
                        <div className="ai-composer-menu-label">{t("ai.permission.label")}</div>
                        {(["readonly", "full"] as const).map((mode) => {
                          const checked = permissionMode === mode;
                          return (
                            <button
                              key={mode}
                              type="button"
                              role="menuitemradio"
                              aria-checked={checked}
                              aria-label={mode === "full" ? t("ai.permission.full") : t("ai.permission.readonly")}
                              className={`ai-composer-menu-item${checked ? " is-selected" : ""}${mode === "full" ? " ai-permission-option-full" : ""}`}
                              onClick={() => choosePermissionMode(mode)}
                            >
                              <span className="ai-composer-menu-check" aria-hidden="true">
                                {checked ? "✓" : ""}
                              </span>
                              <span className="ai-composer-menu-main">
                                <span className="ai-composer-menu-name">
                                  {mode === "full" ? t("ai.permission.full") : t("ai.permission.readonly")}
                                </span>
                                <span className="ai-composer-menu-desc">
                                  {mode === "full" ? t("ai.permission.hintFull") : t("ai.permission.hintReadonly")}
                                </span>
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="ai-composer-menu-anchor" ref={thinkingMenuRef}>
                    <button
                      ref={thinkingTriggerRef}
                      type="button"
                      className="ai-composer-tool ai-composer-thinking"
                      aria-haspopup="menu"
                      aria-expanded={openMenu === "thinking"}
                      disabled={sending || !reasoningMenuAvailable}
                      data-reasoning-label={activeReasoningLevel?.label ?? ""}
                      onClick={() => toggleMenu("thinking")}
                    >
                      <span className="ai-composer-tool-icon" aria-hidden="true">
                        <svg
                          width="14"
                          height="14"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <path d="M9 18h6" />
                          <path d="M10 21h4" />
                          <path d="M12 3a6 6 0 0 0-3.6 10.8c.5.4.8 1 .8 1.7V17h5.6v-1.5c0-.7.3-1.3.8-1.7A6 6 0 0 0 12 3z" />
                        </svg>
                      </span>
                      <span className="ai-composer-tool-label">{reasoningButtonLabel}</span>
                      <span className="ai-composer-caret" aria-hidden="true">
                        {caretIcon}
                      </span>
                    </button>
                    {openMenu === "thinking" && reasoningMenuAvailable && activeProvider && activeReasoningConfig && (
                      <div
                        className="ai-composer-menu ai-thinking-menu"
                        role="menu"
                        aria-label={t("ai.reasoning.menuTitle", { model: activeReasoningConfig.name || activeProvider.model })}
                      >
                        <div className="ai-composer-menu-label">
                          {t("ai.reasoning.menuTitle", { model: activeReasoningConfig.name || activeProvider.model })}
                        </div>
                        {activeReasoningConfig.reasoningLevels.map((level) => {
                          const checked = activeReasoningLevel?.id === level.id;
                          const apiValue = level.apiValue.trim();
                          return (
                            <button
                              key={level.id}
                              type="button"
                              role="menuitemradio"
                              aria-checked={checked}
                              aria-label={level.label}
                              className={`ai-composer-menu-item ai-reasoning-option${checked ? " is-selected" : ""}`}
                              data-level-id={level.id}
                              onClick={() => chooseReasoningLevel(level.id)}
                            >
                              <span className="ai-composer-menu-check" aria-hidden="true">
                                {checked ? "✓" : ""}
                              </span>
                              <span className="ai-composer-menu-main">
                                <span className="ai-composer-menu-name">{level.label}</span>
                                <span className="ai-composer-menu-desc">
                                  {apiValue ? t("ai.reasoning.apiValue", { value: apiValue }) : t("ai.reasoning.noApiValue")}
                                </span>
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                <div className="ai-composer-toolbar-right">
                  <div className="ai-composer-menu-anchor ai-composer-model-anchor" ref={modelMenuRef}>
                    <button
                      ref={modelTriggerRef}
                      type="button"
                      className={`ai-composer-tool ai-composer-model${activeProvider ? "" : " is-empty"}`}
                      aria-haspopup="menu"
                      aria-expanded={openMenu === "model"}
                      disabled={sending}
                      onClick={() => toggleMenu("model")}
                    >
                      {activeProvider ? (
                        <>
                          <span className="ai-composer-model-provider">{activeProvider.name}</span>
                          <span className="ai-composer-model-name">{activeProvider.model}</span>
                        </>
                      ) : (
                        <span className="ai-composer-model-name">{t("ai.composer.noProvider")}</span>
                      )}
                      <span className="ai-composer-caret" aria-hidden="true">
                        {caretIcon}
                      </span>
                    </button>
                    {openMenu === "model" && (
                      <div className="ai-composer-menu ai-model-menu" role="menu" aria-label={t("ai.composer.modelMenuLabel")}>
                        <div className="ai-composer-menu-label">{t("ai.composer.modelMenuLabel")}</div>
                        {ai.providers.length === 0 ? (
                          <div className="ai-composer-menu-empty">{t("ai.composer.noProvider")}</div>
                        ) : (
                          ai.providers.flatMap((provider) => {
                            const configs: AIModelConfig[] = provider.modelConfigs?.length
                              ? provider.modelConfigs
                              : provider.model
                                ? [
                                    {
                                      id: `fallback-${provider.id}`,
                                      name: provider.model,
                                      contextWindow: "",
                                      maxOutputTokens: "",
                                      inputTypes: ["text"],
                                      reasoningEnabled: false,
                                      reasoningLevels: [],
                                    },
                                  ]
                                : [];
                            return configs.map((config) => {
                              const checked = provider.id === activeProviderId && config.name === activeProvider?.model;
                              const meta = [
                                protocolLabel(t, provider.protocol),
                                ...config.inputTypes.map((type) => modelInputTypeLabel(t, type)),
                              ]
                                .filter(Boolean)
                                .join(" · ");
                              return (
                                <button
                                  key={`${provider.id}:${config.name}`}
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={checked}
                                  className={`ai-composer-menu-item ai-model-option${checked ? " is-selected" : ""}`}
                                  data-provider-id={provider.id}
                                  data-model-name={config.name}
                                  onClick={() => chooseModel(provider.id, config.name)}
                                >
                                  <span className="ai-composer-menu-check" aria-hidden="true">
                                    {checked ? "✓" : ""}
                                  </span>
                                  <span className="ai-composer-menu-main">
                                    <span className="ai-composer-menu-name">
                                      {provider.name} · {config.name}
                                    </span>
                                    <span className="ai-composer-menu-desc">{meta}</span>
                                  </span>
                                </button>
                              );
                            });
                          })
                        )}
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    className="btn btn-primary ai-send-btn"
                    aria-label={sending ? t("ai.sending") : t("ai.send")}
                    onClick={() => void handleSend()}
                    disabled={!canSend}
                  >
                    {sending ? (
                      <span className="ai-pending-dots ai-send-dots" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                      </span>
                    ) : (
                      <svg
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M12 19V5" />
                        <path d="M6 11l6-6 6 6" />
                      </svg>
                    )}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {confirmFullOpen && (
        <ConfirmModal
          title={t("ai.permission.confirmTitle")}
          message={t("ai.permission.confirmMessage")}
          details={[
            t("ai.permission.confirmDetailReadonly"),
            t("ai.permission.confirmDetailFull"),
            t("ai.permission.confirmDetailImmediate"),
          ]}
          confirmLabel={t("ai.permission.confirmEnable")}
          cancelLabel={t("ai.permission.confirmKeepReadonly")}
          danger
          onConfirm={confirmFullPermission}
          onCancel={cancelFullPermission}
        />
      )}
    </div>
  );
}
