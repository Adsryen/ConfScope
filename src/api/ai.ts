import {
  AIChat,
  AIGetBuiltinCatalog,
  AIListModels,
  AITestConnection,
  CCSwitchImportProviders,
  CCSwitchScanProviders,
} from "../../wailsjs/go/app/App";
import type { AIPermissionMode, AIProviderProtocol } from "../store/settings";

/** 单条对话消息。system prompt 由 Go 侧统一追加，messages 只承载 user / assistant 历史。 */
export interface AIChatMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  /** assistant 消息携带的工具调用列表（Function Calling）。 */
  toolCalls?: AIToolCall[];
  /** role="tool" 的结果消息对应的调用 id。 */
  toolCallId?: string;
  /** role="tool" 的结果消息对应的工具名。 */
  name?: string;
}

export interface AIToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** 下发给模型的工具定义（Function Calling tools 数组项）。 */
export interface AIChatTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** 一次 OpenAI 兼容 chat/completions 调用所需的全部参数（API Key 由调用方临时从系统凭据库取出）。 */
export interface AIChatRequest {
  baseUrl: string;
  apiKey: string;
  model: string;
  /**
   * 接口协议（Go 侧请求 JSON 字段名 `apiFormat`）：openai-chat / openai-responses / anthropic。
   * 不传时由 Go 侧按默认的 OpenAI Chat Completions 处理。
   */
  apiFormat?: AIProviderProtocol | string;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  /** AI 助手权限：默认只读（readonly）；完全权限（full）必须由用户在界面二次确认后才能传入。 */
  permissionMode?: AIPermissionMode | string;
  /** 当前模型选中的推理档位对应的真实 API 参数值（由模型配置决定，空串表示不发送）。 */
  reasoningEffort?: string;
  /** 当前权限下可用的内置工具定义；不传时不补字段，按普通聊天处理。 */
  tools?: AIChatTool[];
  /** 请求用途：标题生成传 "title"（后端跳过会话审计）；普通聊天不传或传其它值，对象形状保持不变。 */
  purpose?: "title" | string;
  messages: AIChatMessage[];
}

/** Go 侧 AIChatResult 的前端口径：content 为助手回复正文，其余为可选计量信息。 */
export interface AIChatResult {
  content: string;
  /** 模型返回的思考/推理内容（OpenAI reasoning_content/reasoning、Responses reasoning、Anthropic thinking）；最终正文仍在 content。 */
  reasoningContent?: string;
  /** 模型在 Function Calling 中请求调用的工具列表。 */
  toolCalls?: AIToolCall[];
  model?: string;
  durationMs?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

/**
 * 发起一次对话补全。
 * 薄包装：请求对象原样交给 Wails 绑定（由 Go 侧做真正的 HTTP 调用），返回值即绑定返回值。
 */
export function chatWithAI(req: AIChatRequest): Promise<AIChatResult> {
  return AIChat(req) as Promise<AIChatResult>;
}

/**
 * 「测试连接」：用与服务配置表单相同的请求形状探测接口是否可达、模型是否可用。
 * 与 chatWithAI 走不同的绑定（后端通常用更短的超时与固定探测提示）。
 */
export function testAIConnection(req: AIChatRequest): Promise<AIChatResult> {
  return AITestConnection(req) as Promise<AIChatResult>;
}

/** 上游模型列表中的一项：id 为实际调用模型时使用的标识，name 为可选展示名。 */
export interface AIModelOption {
  id: string;
  name?: string;
}

/** 「获取上游模型列表」请求：Key 由调用方临时从表单或系统凭据库取得。 */
export interface AIListModelsRequest {
  baseUrl: string;
  apiKey: string;
  apiFormat?: AIProviderProtocol | string;
}

export interface AIListModelsResult {
  models: AIModelOption[];
  count: number;
}

/** 获取上游模型列表；薄包装，请求与返回值均按 Go 侧 AIListModels 契约透传。 */
export function listAIModels(req: AIListModelsRequest): Promise<AIListModelsResult> {
  return AIListModels(req) as Promise<AIListModelsResult>;
}

/** 本机 CC Switch 中的一个 AI 服务（扫描结果不带明文 apiKey；导入结果才带）。 */
export interface CCSwitchProvider {
  key: string;
  appType: string;
  id: string;
  name: string;
  protocol: string;
  baseUrl: string;
  model: string;
  models?: string[];
  description?: string;
  isCurrent: boolean;
  hasApiKey: boolean;
  importable: boolean;
  skipReason?: string;
  category?: string;
  websiteUrl?: string;
  apiKey?: string;
}

/** CC Switch 扫描结果：sourcePath 为本机数据文件路径，format 为识别到的格式。 */
export interface CCSwitchScanResult {
  found: boolean;
  sourcePath: string;
  format: string;
  providers: CCSwitchProvider[];
}

/** 扫描本机 CC Switch 中已配置的 AI 服务（只返回元数据与 Key 状态，不返回明文 Key）。 */
export function scanCCSwitchProviders(): Promise<CCSwitchScanResult> {
  return CCSwitchScanProviders() as Promise<CCSwitchScanResult>;
}

/** 按选中键导入 CC Switch 服务，返回值里才包含明细（含 apiKey，仅用于写入系统凭据库）。 */
export function importCCSwitchProviders(keys: string[]): Promise<CCSwitchProvider[]> {
  return CCSwitchImportProviders(keys) as Promise<CCSwitchProvider[]>;
}

/** 内置提示词 / Skill / 工具定义（与 ai/ 目录随二进制打包的资产一致）。 */
export interface AIBuiltinPrompt {
  name: string;
  title?: string;
  path: string;
  content: string;
}

export interface AIBuiltinSkill {
  name: string;
  title: string;
  description: string;
  whenToUse?: string;
  permissions: string[];
  path: string;
  content: string;
}

export interface AIBuiltinTool {
  name: string;
  title: string;
  description: string;
  permission: "readonly" | "full" | string;
  category: string;
  handler: string;
  requiresConfirmation: boolean;
  auditKind: string;
  inputSchema: Record<string, unknown>;
}

export interface AIBuiltinCatalog {
  permission: string;
  systemPrompt: string;
  prompts: AIBuiltinPrompt[];
  skills: AIBuiltinSkill[];
  tools: AIBuiltinTool[];
}

/** 读取内置资产清单；permission 默认 readonly（只返回只读工具）。 */
export function getAIBuiltinCatalog(permission = "readonly"): Promise<AIBuiltinCatalog> {
  return AIGetBuiltinCatalog(permission) as Promise<AIBuiltinCatalog>;
}
