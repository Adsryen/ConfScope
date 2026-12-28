/**
 * ConfScope AI 内置工具执行器（前端真实执行）。
 *
 * 权限闸门：readonly 只能执行只读工具；full 工具还必须在用户确认后以
 * `{ confirmed: true }` 调用才会落盘。所有错误都以结果对象返回，不向调用方抛出。
 * 敏感值一律走应用凭据库（credentialSecrets），不进入 localStorage、摘要或错误文本。
 */
import { errorText } from "./errorText";
import { auditOperation } from "./operationAudit";
import { PORT_MAX, PORT_MIN, SSH_DEFAULT_PORT } from "./ports";
import {
  CONNECTION_SECRET_FIELDS,
  SSH_SECRET_FIELDS,
  deleteLargeStoredSecret,
  deleteStoredSecret,
  writeAndVerifyLargeSecret,
  writeAndVerifySecret,
} from "./credentialSecrets";
import type { ConnectionSecretField, LargeSecretPointer, SSHSecretField, StoredSecretPointer } from "./credentialSecrets";
import { deleteConnectionVariable, loadConnectionVariables, saveConnectionVariable, validateConnectionVariableKey } from "./connectionVariables";
import {
  connectionEnvironmentName,
  connectionProjectName,
  deleteConnection,
  loadConnections,
  updateConnection,
  upsertConnection,
  type Connection,
  type ConnectionAuthType,
  type ConnectionEnvRole,
} from "../store/connections";
import { countSSHProfileReferences, deleteSSHProfile, getSSHProfile, loadSSHProfiles, normalizeSSHConfig, upsertSSHProfile, type SSHProfile } from "../store/sshProfiles";
import {
  loadSettings,
  setActiveIgnorePreset,
  setGlobalDefaultIgnorePreset,
  updateCompareSettings,
  updateDuplicateCheckSettings,
} from "../store/settings";

export type AIToolPermission = "readonly" | "full";

export interface AIToolExecutionOptions {
  confirmed?: boolean;
}

export interface AIToolExecutionResult {
  ok: boolean;
  content: string;
  data?: unknown;
  error?: string;
}

interface AIToolDefinition {
  permission: AIToolPermission;
  handler: string;
}

/** 与 ai/tools/*.json 保持一一对应；catalog_test.go 负责校验资产侧的唯一性。 */
const TOOL_DEFINITIONS: Record<string, AIToolDefinition> = {
  list_connections: { permission: "readonly", handler: "connections.list" },
  get_connection: { permission: "readonly", handler: "connections.get" },
  list_connection_variables: { permission: "readonly", handler: "connection_variables.list" },
  get_ai_settings: { permission: "readonly", handler: "ai_settings.get" },
  create_connection: { permission: "full", handler: "connections.create" },
  update_connection: { permission: "full", handler: "connections.update" },
  delete_connection: { permission: "full", handler: "connections.delete" },
  upsert_connection_variable: { permission: "full", handler: "connection_variables.upsert" },
  delete_connection_variable: { permission: "full", handler: "connection_variables.delete" },
  list_ssh_profiles: { permission: "readonly", handler: "ssh_profiles.list" },
  get_ssh_profile: { permission: "readonly", handler: "ssh_profiles.get" },
  create_ssh_profile: { permission: "full", handler: "ssh_profiles.create" },
  update_ssh_profile: { permission: "full", handler: "ssh_profiles.update" },
  delete_ssh_profile: { permission: "full", handler: "ssh_profiles.delete" },
  bind_ssh_profile_to_connection: { permission: "full", handler: "ssh_profiles.bind_to_connection" },
  bind_variable_to_connections: { permission: "full", handler: "connection_variables.bind_to_connections" },
  batch_update_connections: { permission: "full", handler: "connections.batch_update" },
  list_app_settings: { permission: "readonly", handler: "app_settings.list" },
  update_app_settings: { permission: "full", handler: "app_settings.update" },
};

class ToolInputError extends Error {
  constructor() {
    super();
    this.name = "ToolInputError";
  }
}

class PartialToolError extends Error {
  readonly data: Record<string, unknown>;
  constructor(data: Record<string, unknown>) {
    super();
    this.name = "PartialToolError";
    this.data = data;
  }
}

function fail(message: string): never {
  const error = new ToolInputError();
  error.message = message;
  throw error;
}

function partialFailure(message: string, data: Record<string, unknown>): PartialToolError {
  const error = new PartialToolError(data);
  error.message = message;
  return error;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePermission(permission: string): AIToolPermission | null {
  if (typeof permission !== "string") return null;
  const normalized = permission.trim().toLowerCase();
  if (normalized === "" || normalized === "readonly") return "readonly";
  if (normalized === "full") return "full";
  return null;
}

export function isAIToolAllowed(name: string, permission: AIToolPermission | string): boolean {
  const def = typeof name === "string" ? TOOL_DEFINITIONS[name.trim()] : undefined;
  if (!def) return false;
  const mode = normalizePermission(permission);
  if (!mode) return false;
  return mode === "full" || def.permission === "readonly";
}

export function parseAIToolArguments(raw: string | Record<string, unknown> | undefined): Record<string, unknown> {
  if (raw === undefined) return {};
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      fail(`工具参数不是合法 JSON：${errorText(error)}`);
    }
    if (!isPlainObject(parsed)) fail("工具参数必须是 JSON 对象");
    return parsed;
  }
  if (!isPlainObject(raw)) fail("工具参数必须是 JSON 对象");
  return raw;
}

const SENSITIVE_ARG_KEYS = new Set([
  "password",
  "privatekey",
  "passphrase",
  "accesskeysecret",
  "securitytoken",
  "apollotoken",
  "consultoken",
  "apikey",
  "authorization",
]);

const REDACTED = "••••••";

function redactDisplayValue(value: unknown, parentSecret: boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => redactDisplayValue(item, false));
  if (!isPlainObject(value)) return value;
  const secretHere = parentSecret || value.secret === true;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (SENSITIVE_ARG_KEYS.has(lower)) {
      out[key] = typeof item === "string" && item === "" ? "" : REDACTED;
      continue;
    }
    if (lower === "value" && secretHere) {
      out[key] = typeof item === "string" && item === "" ? "" : REDACTED;
      continue;
    }
    out[key] = redactDisplayValue(item, false);
  }
  return out;
}

/** 敏感参数（密码/私钥/口令/敏感变量值等）在确认预览里打码；普通参数与普通变量值保留。 */
export function redactAIToolArgsForDisplay(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const source = isPlainObject(args) ? args : {};
  const rootSecret = name === "upsert_connection_variable" && source.secret === true;
  return redactDisplayValue(source, rootSecret) as Record<string, unknown>;
}

function collectSecretStrings(value: unknown, parentSecret = false, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectSecretStrings(item, false, out);
    return out;
  }
  if (!isPlainObject(value)) return out;
  const secretHere = parentSecret || value.secret === true;
  for (const [key, item] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (typeof item === "string" && (SENSITIVE_ARG_KEYS.has(lower) || (lower === "value" && secretHere))) {
      out.push(item);
      continue;
    }
    collectSecretStrings(item, false, out);
  }
  return out;
}

function redactErrorMessage(text: string, secrets: string[] = []): string {
  let out = text.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#\s@]*@)/g, "$1***@");
  for (const secret of secrets) {
    if (secret && secret.length >= 3) out = out.split(secret).join(REDACTED);
  }
  return out;
}

function successResult(payload: Record<string, unknown>): AIToolExecutionResult {
  const data = { ok: true, ...payload };
  return { ok: true, content: JSON.stringify(data), data };
}

function errorResult(error: string, data?: Record<string, unknown>): AIToolExecutionResult {
  const content = JSON.stringify(data === undefined ? { ok: false, error } : { ok: false, error, data });
  return { ok: false, content, error, ...(data === undefined ? {} : { data }) };
}

export async function executeAITool(
  name: string,
  rawArgs: string | Record<string, unknown> | undefined,
  permission: AIToolPermission | string,
  options?: AIToolExecutionOptions
): Promise<AIToolExecutionResult> {
  const toolName = typeof name === "string" ? name.trim() : "";
  let secretStrings: string[] = [];
  try {
    const def = TOOL_DEFINITIONS[toolName];
    if (!def) return errorResult(`未知工具：${toolName || String(name)}`);
    const mode = normalizePermission(permission);
    if (!mode) return errorResult(`未知权限：${String(permission)}`);
    if (def.permission === "full" && mode !== "full") return errorResult(`当前为只读权限，拒绝执行写入工具：${toolName}`);
    if (def.permission === "full" && options?.confirmed !== true) {
      return errorResult(`工具 ${toolName} 会修改本机数据，必须等待用户确认（confirmed: true）后才能执行`);
    }
    let args: Record<string, unknown>;
    try {
      args = parseAIToolArguments(rawArgs);
    } catch (error) {
      return errorResult(`工具参数解析失败：${redactErrorMessage(errorText(error))}`);
    }
    secretStrings = collectSecretStrings(args);
    const handler = HANDLERS[def.handler];
    if (!handler) return errorResult(`工具 ${toolName} 未实现处理器：${def.handler}`);
    return successResult(await handler(args));
  } catch (error) {
    const message = redactErrorMessage(errorText(error) || "工具执行失败", secretStrings);
    if (error instanceof PartialToolError) return errorResult(message, error.data);
    return errorResult(message);
  }
}

// ── 参数校验 ─────────────────────────────────────────────────────────────────

function assertKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) fail(`${path} 包含未知或不支持的字段：${key}`);
  }
}

function assertObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) fail(`${path} 必须是 JSON 对象`);
  return value;
}

interface StringOptions {
  nonEmpty?: boolean;
  trim?: boolean;
}

function reqString(obj: Record<string, unknown>, key: string, path: string, options: StringOptions = {}): string {
  const value = obj[key];
  if (value === undefined) fail(`${path}.${key} 为必填字符串`);
  if (typeof value !== "string") fail(`${path}.${key} 必须是字符串`);
  const result = options.trim ? value.trim() : value;
  if ((options.nonEmpty ?? true) && result.trim() === "") fail(`${path}.${key} 不能为空`);
  return result;
}

function optString(obj: Record<string, unknown>, key: string, path: string, options: StringOptions = {}): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") fail(`${path}.${key} 必须是字符串`);
  const result = options.trim ? value.trim() : value;
  if (options.nonEmpty && result.trim() === "") fail(`${path}.${key} 不能为空`);
  return result;
}

function reqBoolean(obj: Record<string, unknown>, key: string, path: string): boolean {
  const value = obj[key];
  if (value === undefined) fail(`${path}.${key} 为必填布尔值`);
  if (typeof value !== "boolean") fail(`${path}.${key} 必须是布尔值`);
  return value;
}

function optBoolean(obj: Record<string, unknown>, key: string, path: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") fail(`${path}.${key} 必须是布尔值`);
  return value;
}

function optInteger(obj: Record<string, unknown>, key: string, path: string): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) fail(`${path}.${key} 必须是整数`);
  return value;
}

function optPort(obj: Record<string, unknown>, key: string, path: string): number | undefined {
  const value = optInteger(obj, key, path);
  if (value !== undefined && (value < PORT_MIN || value > PORT_MAX)) fail(`${path}.${key} 必须在 ${PORT_MIN}-${PORT_MAX} 之间`);
  return value;
}

function reqEnum<T extends string>(value: string, allowed: readonly T[], label: string): T {
  if (!allowed.includes(value as T)) fail(`${label} 取值非法：${value}（允许：${allowed.join("/")}）`);
  return value as T;
}

// ── 脱敏工具 ─────────────────────────────────────────────────────────────────

function redactUrl(raw: string | undefined): string {
  const text = (raw ?? "").trim();
  if (!text) return "";
  return text.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#\s@]*@)/g, "$1***@").replace(/[?#].*$/, "");
}

function connectionSecretFlags(conn: Connection): Record<string, boolean> {
  return {
    hasPassword: Boolean(conn.password || conn.secretRefs?.password),
    hasAccessKeyId: Boolean(conn.accessKeyId || conn.secretRefs?.accessKeyId),
    hasAccessKeySecret: Boolean(conn.accessKeySecret || conn.secretRefs?.accessKeySecret),
    hasSecurityToken: Boolean(conn.securityToken || conn.secretRefs?.securityToken),
    hasApolloToken: Boolean(conn.apolloToken || conn.secretRefs?.apolloToken),
    hasConsulToken: Boolean(conn.consulToken || conn.secretRefs?.consulToken),
  };
}

/** 收集已知明文凭据，仅用于清理失败告警的脱敏（绝不进入返回值/审计）。 */
function secretSamples(...values: Array<string | undefined>): string[] {
  return values.filter((value): value is string => typeof value === "string" && value !== "");
}

function connectionInlineSecrets(conn: Connection): string[] {
  return secretSamples(...CONNECTION_SECRET_FIELDS.map((field) => conn[field]));
}

function effectiveProvider(conn: Connection): string {
  if (conn.sourceType === "local-snapshot" || conn.provider === "local") return "local-snapshot";
  return conn.provider ?? "nacos";
}

function connectionSummary(conn: Connection): Record<string, unknown> {
  return {
    id: conn.id,
    name: conn.name,
    projectName: connectionProjectName(conn),
    environmentName: connectionEnvironmentName(conn),
    envRole: conn.envRole ?? "",
    provider: effectiveProvider(conn),
    sourceType: conn.sourceType ?? "nacos",
    baseUrl: redactUrl(conn.baseUrl),
    defaultNamespace: conn.defaultNamespace,
    defaultGroup: conn.defaultGroup ?? "",
    defaultIgnorePresetId: conn.defaultIgnorePresetId ?? "",
    readonly: Boolean(conn.readonly),
    sshProfileId: conn.sshProfileId ?? "",
    ...connectionSecretFlags(conn),
  };
}

function connectionDetail(conn: Connection): Record<string, unknown> {
  return {
    ...connectionSummary(conn),
    username: conn.username,
    authType: conn.authType ?? "none",
    distribution: conn.distribution ?? "opensource",
    serviceBaseUrl: redactUrl(conn.serviceBaseUrl),
    apolloEnv: conn.apolloEnv ?? "",
    apolloAppId: conn.apolloAppId ?? "",
    apolloCluster: conn.apolloCluster ?? "",
    apolloNamespaceName: conn.apolloNamespaceName ?? "",
    consulDatacenter: conn.consulDatacenter ?? "",
    consulKeyPrefix: conn.consulKeyPrefix ?? "",
    tags: Array.isArray(conn.tags) ? [...conn.tags] : [],
    isDefaultSource: Boolean(conn.isDefaultSource),
    useProxy: Boolean(conn.useProxy),
  };
}

function sanitizeVariable(variable: { id: string; key: string; value: string; secret: boolean; secretRef?: unknown; description?: string }): Record<string, unknown> {
  return {
    id: variable.id,
    key: variable.key,
    secret: variable.secret,
    description: variable.description ?? "",
    ...(variable.secret ? { hasValue: Boolean(variable.secretRef), storedInVault: Boolean(variable.secretRef) } : { value: variable.value }),
  };
}

function sanitizeSSHProfile(profile: SSHProfile): Record<string, unknown> {
  const config = profile.config;
  return {
    id: profile.id,
    name: profile.name,
    host: config.host,
    port: config.port,
    username: config.username,
    authType: config.authType,
    hasPassword: Boolean(config.password || profile.sshSecretRefs?.password),
    hasPrivateKey: Boolean(config.privateKey || profile.sshSecretRefs?.privateKey),
    hasPassphrase: Boolean(config.passphrase || profile.sshSecretRefs?.passphrase),
    ...(config.localPort !== undefined ? { localPort: config.localPort } : {}),
    ...(profile.sshSecretRefs ? { storedSecretFields: Object.keys(profile.sshSecretRefs) } : {}),
    updatedAt: profile.updatedAt,
  };
}

function sshProfileReferences(id: string): Array<{ id: string; name: string }> {
  return loadConnections()
    .filter((conn) => conn.sshProfileId === id)
    .map((conn) => ({ id: conn.id, name: conn.name }));
}

function aiSettingsSummary(): Record<string, unknown> {
  const ai = loadSettings().ai;
  const providers = ai.providers.map((provider) => ({
    id: provider.id,
    name: provider.name,
    protocol: provider.protocol,
    baseUrl: redactUrl(provider.baseUrl),
    model: provider.model,
    description: provider.description ?? "",
    hasApiKey: Boolean(provider.apiKeyRef),
    models: provider.modelConfigs.map((config) => ({
      name: config.name,
      inputTypes: [...config.inputTypes],
      reasoningEnabled: config.reasoningEnabled,
      reasoningLevels: config.reasoningLevels.map((level) => ({ id: level.id, label: level.label })),
    })),
    reasoningSelections: { ...(provider.reasoningSelections ?? {}) },
  }));
  const active = providers.find((provider) => provider.id === ai.activeProviderId) ?? null;
  return {
    activeProviderId: ai.activeProviderId,
    activeProvider: active
      ? {
          id: active.id,
          name: active.name,
          protocol: active.protocol,
          baseUrl: active.baseUrl,
          model: active.model,
          reasoningSelections: active.reasoningSelections,
        }
      : null,
    providers,
    systemPrompt: ai.systemPrompt,
    temperature: ai.temperature,
    maxTokens: ai.maxTokens,
    permissionMode: ai.permissionMode,
  };
}

// ── 连接工具 ─────────────────────────────────────────────────────────────────

const CREATE_CONNECTION_FIELDS = [
  "name",
  "projectName",
  "environmentName",
  "envRole",
  "provider",
  "distribution",
  "baseUrl",
  "username",
  "password",
  "authType",
  "accessKeyId",
  "accessKeySecret",
  "securityToken",
  "defaultNamespace",
  "defaultGroup",
  "serviceBaseUrl",
  "apolloEnv",
  "apolloAppId",
  "apolloCluster",
  "apolloNamespaceName",
  "apolloToken",
  "consulToken",
  "consulDatacenter",
  "consulKeyPrefix",
  "sshProfileId",
] as const;

const UPDATE_CONNECTION_FIELDS = [
  "name",
  "projectName",
  "environmentName",
  "envRole",
  "baseUrl",
  "username",
  "password",
  "defaultNamespace",
  "defaultGroup",
  "defaultIgnorePresetId",
  "serviceBaseUrl",
  "sshProfileId",
  "readonly",
  "accessKeyId",
  "accessKeySecret",
  "securityToken",
  "apolloToken",
  "consulToken",
] as const;

const CONNECTION_ENV_ROLES: readonly ConnectionEnvRole[] = ["development", "testing", "staging", "production"];
const CONNECTION_AUTH_TYPES: readonly ConnectionAuthType[] = ["none", "nacos-password", "aliyun-aksk"];
const CONNECTION_PROVIDERS = ["nacos", "apollo", "consul"] as const;

async function handleListConnections(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, ["project", "environment", "provider"], "参数");
  const project = optString(args, "project", "参数");
  const environment = optString(args, "environment", "参数");
  const provider = optString(args, "provider", "参数");
  if (provider !== undefined) reqEnum(provider, [...CONNECTION_PROVIDERS, "local-snapshot"] as const, "参数.provider");
  const connections = loadConnections()
    .filter((conn) => (project === undefined || connectionProjectName(conn) === project))
    .filter((conn) => (environment === undefined || connectionEnvironmentName(conn) === environment))
    .filter((conn) => (provider === undefined || effectiveProvider(conn) === provider))
    .map(connectionSummary);
  return { count: connections.length, connections };
}

async function handleGetConnection(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, ["id"], "参数");
  const id = reqString(args, "id", "参数", { trim: true });
  const conn = loadConnections().find((item) => item.id === id);
  if (!conn) fail(`连接不存在：${id}`);
  return { connection: connectionDetail(conn) };
}

async function handleCreateConnection(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, CREATE_CONNECTION_FIELDS, "参数");
  const name = reqString(args, "name", "参数", { trim: true });
  const provider = reqEnum(reqString(args, "provider", "参数", { trim: true }), CONNECTION_PROVIDERS, "参数.provider");
  const baseUrl = reqString(args, "baseUrl", "参数", { trim: true });
  const envRoleRaw = optString(args, "envRole", "参数");
  const envRole = envRoleRaw === undefined ? undefined : reqEnum(envRoleRaw, CONNECTION_ENV_ROLES, "参数.envRole");
  const distributionRaw = optString(args, "distribution", "参数");
  const distribution = distributionRaw === undefined ? undefined : reqEnum(distributionRaw, ["opensource", "aliyun-mse"] as const, "参数.distribution");
  const authTypeRaw = optString(args, "authType", "参数");
  const authType = authTypeRaw === undefined ? undefined : reqEnum(authTypeRaw, CONNECTION_AUTH_TYPES, "参数.authType");
  const sshProfileIdRaw = optString(args, "sshProfileId", "参数", { trim: true });
  const sshProfileId = sshProfileIdRaw ?? "";
  if (sshProfileId && !getSSHProfile(sshProfileId)) fail(`SSH 档案不存在：${sshProfileId}`);

  const secrets: Partial<Record<ConnectionSecretField, string>> = {};
  for (const field of CONNECTION_SECRET_FIELDS) {
    const value = optString(args, field, "参数");
    if (value !== undefined) secrets[field] = value;
  }

  const clean: Omit<Connection, "id"> = {
    name,
    projectName: optString(args, "projectName", "参数"),
    environmentName: optString(args, "environmentName", "参数"),
    envRole,
    provider,
    distribution,
    baseUrl,
    username: optString(args, "username", "参数") ?? "",
    password: "",
    authType,
    defaultNamespace: optString(args, "defaultNamespace", "参数") ?? "",
    defaultGroup: optString(args, "defaultGroup", "参数"),
    serviceBaseUrl: optString(args, "serviceBaseUrl", "参数") ?? "",
    apolloEnv: optString(args, "apolloEnv", "参数") ?? "",
    apolloAppId: optString(args, "apolloAppId", "参数") ?? "",
    apolloCluster: optString(args, "apolloCluster", "参数") ?? "",
    apolloNamespaceName: optString(args, "apolloNamespaceName", "参数") ?? "",
    consulDatacenter: optString(args, "consulDatacenter", "参数") ?? "",
    consulKeyPrefix: optString(args, "consulKeyPrefix", "参数") ?? "",
    sshProfileId,
  };

  const created = upsertConnection(clean);
  const refs: Partial<Record<ConnectionSecretField, StoredSecretPointer>> = {};
  const written: StoredSecretPointer[] = [];
  try {
    for (const field of CONNECTION_SECRET_FIELDS) {
      const value = secrets[field];
      if (!value) continue;
      const pointer = await writeAndVerifySecret({ namespace: "connection", ownerId: created.id, field, value });
      refs[field] = pointer;
      written.push(pointer);
    }
  } catch (error) {
    for (const pointer of written) {
      try {
        await deleteStoredSecret(pointer);
      } catch {
        // 回滚尽力而为：原始错误仍要如实返回
      }
    }
    try {
      deleteConnection(created.id);
    } catch {
      // 同上
    }
    throw error;
  }
  if (written.length > 0) updateConnection(created.id, { secretRefs: refs });
  const saved = loadConnections().find((item) => item.id === created.id) ?? created;
  const storedSecretFields = written.map((pointer) => pointer.field);
  auditOperation("ai_tool_create_connection", `AI 创建连接「${saved.name}」`, { connectionId: saved.id, storedSecretFields });
  return { connection: connectionDetail(saved), storedSecretFields };
}

async function handleUpdateConnection(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, ["id", "patch"], "参数");
  const id = reqString(args, "id", "参数", { trim: true });
  const patch = assertObject(args.patch, "参数.patch");
  if (Object.keys(patch).length === 0) fail("参数.patch 不能为空");
  if ("description" in patch) fail("参数.patch.description 当前不受支持：连接模型未持久化 description 字段，未执行修改");
  if ("readOnly" in patch) fail("参数.patch.readOnly 不受支持，请使用 readonly");
  assertKeys(patch, UPDATE_CONNECTION_FIELDS, "参数.patch");

  const existing = loadConnections().find((item) => item.id === id);
  if (!existing) fail(`连接不存在：${id}`);

  const nonSecret: Record<string, unknown> = {};
  const name = optString(patch, "name", "参数.patch", { trim: true, nonEmpty: true });
  if (name !== undefined) nonSecret.name = name;
  const baseUrl = optString(patch, "baseUrl", "参数.patch", { trim: true, nonEmpty: true });
  if (baseUrl !== undefined) nonSecret.baseUrl = baseUrl;
  for (const field of ["projectName", "environmentName", "username", "defaultNamespace", "defaultGroup", "defaultIgnorePresetId", "serviceBaseUrl"] as const) {
    const value = optString(patch, field, "参数.patch");
    if (value !== undefined) nonSecret[field] = value;
  }
  if (patch.envRole !== undefined) nonSecret.envRole = reqEnum(reqString(patch, "envRole", "参数.patch"), CONNECTION_ENV_ROLES, "参数.patch.envRole");
  if (patch.readonly !== undefined) nonSecret.readonly = reqBoolean(patch, "readonly", "参数.patch");
  if (patch.sshProfileId !== undefined) {
    const value = optString(patch, "sshProfileId", "参数.patch", { trim: true }) ?? "";
    if (value && !getSSHProfile(value)) fail(`SSH 档案不存在：${value}`);
    nonSecret.sshProfileId = value;
  }

  const secretUpdates: Partial<Record<ConnectionSecretField, string>> = {};
  for (const field of CONNECTION_SECRET_FIELDS) {
    if (patch[field] === undefined) continue;
    const value = optString(patch, field, "参数.patch");
    if (value !== undefined) secretUpdates[field] = value;
  }

  const refs: Partial<Record<ConnectionSecretField, StoredSecretPointer>> = { ...(existing.secretRefs ?? {}) };
  const touchedSecretFields = Object.keys(secretUpdates) as ConnectionSecretField[];
  const clearedFields: ConnectionSecretField[] = [];
  const storedFields: ConnectionSecretField[] = [];
  const warnings: string[] = [];
  const warningFields: ConnectionSecretField[] = [];
  const sensitiveSamples = secretSamples(
    ...Object.values(secretUpdates),
    ...connectionInlineSecrets(existing)
  );
  // 先写新密文：写入或核验失败时按既有回滚清理本次新写入的条目，随后如实报错，不落盘任何半成品。
  const newlyWritten: StoredSecretPointer[] = [];
  try {
    for (const field of touchedSecretFields) {
      const value = secretUpdates[field];
      if (value === undefined || value === "") continue;
      const hadPointer = Boolean(refs[field]);
      const pointer = await writeAndVerifySecret({ namespace: "connection", ownerId: id, field, value });
      refs[field] = pointer;
      nonSecret[field] = "";
      storedFields.push(field);
      if (!hadPointer) newlyWritten.push(pointer);
    }
  } catch (error) {
    for (const pointer of newlyWritten) {
      try {
        await deleteStoredSecret(pointer);
      } catch {
        // 回滚尽力而为
      }
    }
    throw error;
  }
  // 清空字段：删除旧密文只是尽力清理，缺失/不可用/不支持都不阻止摘指针、清空内联值并落盘。
  for (const field of touchedSecretFields) {
    if (secretUpdates[field] !== "") continue;
    const pointer = refs[field];
    if (pointer) {
      delete refs[field];
      clearedFields.push(field);
      try {
        await deleteStoredSecret(pointer);
      } catch (error) {
        warningFields.push(field);
        warnings.push(
          `字段 ${field} 的应用凭据库中的旧凭据清理失败（${redactErrorMessage(errorText(error), sensitiveSamples)}）；已移除凭据引用并清空该字段`
        );
      }
    }
    nonSecret[field] = "";
  }
  if (touchedSecretFields.length > 0) {
    nonSecret.secretRefs = Object.keys(refs).length > 0 ? refs : undefined;
  }
  const updated = updateConnection(id, nonSecret as Partial<Omit<Connection, "id">>).find((item) => item.id === id);
  if (!updated) fail(`连接不存在：${id}`);
  const changedFields = Object.keys(patch);
  auditOperation("ai_tool_update_connection", `AI 更新连接「${updated.name}」`, {
    connectionId: id,
    changedFields,
    ...(storedFields.length > 0 ? { storedSecretFields: storedFields } : {}),
    ...(clearedFields.length > 0 ? { clearedSecretFields: clearedFields } : {}),
    ...(warnings.length > 0 ? { cleanupWarningCount: warnings.length, cleanupWarningFields: warningFields } : {}),
  });
  return {
    connection: connectionDetail(updated),
    changedFields,
    storedSecretFields: storedFields,
    clearedSecretFields: clearedFields,
    warnings,
  };
}

async function handleDeleteConnection(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, ["id", "confirmName"], "参数");
  const id = reqString(args, "id", "参数", { trim: true });
  const confirmName = reqString(args, "confirmName", "参数", { nonEmpty: false });
  const conn = loadConnections().find((item) => item.id === id);
  if (!conn) fail(`连接不存在：${id}`);
  if (confirmName.trim() !== conn.name) fail("confirmName 与目标连接当前名称不一致，已取消删除");

  const warnings: string[] = [];
  const warningFields: string[] = [];
  const sensitiveSamples = connectionInlineSecrets(conn);
  for (const field of CONNECTION_SECRET_FIELDS) {
    const pointer = conn.secretRefs?.[field];
    if (!pointer) continue;
    try {
      await deleteStoredSecret(pointer);
    } catch (error) {
      warningFields.push(field);
      warnings.push(`字段 ${field} 的应用凭据库中的旧凭据清理失败（${redactErrorMessage(errorText(error), sensitiveSamples)}）；连接元数据仍会删除`);
    }
  }
  for (const field of SSH_SECRET_FIELDS) {
    const pointer = conn.sshSecretRefs?.[field];
    if (!pointer) continue;
    try {
      await deleteLargeStoredSecret(pointer);
    } catch (error) {
      warningFields.push(`ssh.${field}`);
      warnings.push(`字段 ssh.${field} 的应用凭据库中的旧凭据清理失败（${redactErrorMessage(errorText(error), sensitiveSamples)}）；连接元数据仍会删除`);
    }
  }
  deleteConnection(id);
  auditOperation("ai_tool_delete_connection", `AI 删除连接「${conn.name}」`, {
    connectionId: id,
    ...(warnings.length > 0 ? { cleanupWarningCount: warnings.length, cleanupWarningFields: warningFields } : {}),
  });
  return { deleted: true, connectionId: id, name: conn.name, warnings };
}

async function handleBatchUpdateConnections(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, ["updates"], "参数");
  const rawUpdates = args.updates;
  if (!Array.isArray(rawUpdates) || rawUpdates.length === 0) fail("参数.updates 必须是非空数组");
  const BATCH_FIELDS = ["name", "projectName", "environmentName", "baseUrl", "username", "defaultNamespace", "defaultGroup", "serviceBaseUrl", "defaultIgnorePresetId", "sshProfileId"] as const;
  const connections = loadConnections();
  const problems: string[] = [];
  const planned: Array<{ connectionId: string; connectionName: string; patch: Record<string, unknown>; fields: string[] }> = [];
  const seen = new Set<string>();

  rawUpdates.forEach((entry, index) => {
    const path = `参数.updates[${index}]`;
    if (!isPlainObject(entry)) {
      problems.push(`${path} 必须是 JSON 对象`);
      return;
    }
    try {
      assertKeys(entry, ["connectionId", "patch"], path);
    } catch (error) {
      problems.push(errorText(error));
    }
    if (typeof entry.connectionId !== "string" || !entry.connectionId.trim()) {
      problems.push(`${path}.connectionId 为必填的非空字符串`);
      return;
    }
    const connectionId = entry.connectionId.trim();
    const existing = connections.find((conn) => conn.id === connectionId);
    if (!existing) problems.push(`连接不存在：${connectionId}`);
    if (seen.has(connectionId)) problems.push(`updates 中连接重复：${connectionId}`);
    seen.add(connectionId);
    if (!isPlainObject(entry.patch)) {
      problems.push(`${path}.patch 必须是 JSON 对象`);
      return;
    }
    const patchObj = entry.patch;
    if (Object.keys(patchObj).length === 0) {
      problems.push(`${path}.patch 不能为空`);
      return;
    }
    if ("description" in patchObj) {
      problems.push(`${path}.patch.description 当前不受支持：连接模型未持久化 description 字段`);
      return;
    }
    const beforeProblems = problems.length;
    try {
      assertKeys(patchObj, BATCH_FIELDS, `${path}.patch`);
    } catch (error) {
      problems.push(errorText(error));
      return;
    }
    const clean: Record<string, unknown> = {};
    for (const key of BATCH_FIELDS) {
      if (patchObj[key] === undefined) continue;
      const value = patchObj[key];
      if (typeof value !== "string") {
        problems.push(`${path}.patch.${key} 必须是字符串`);
        continue;
      }
      if ((key === "name" || key === "baseUrl") && value.trim() === "") {
        problems.push(`${path}.patch.${key} 不能为空`);
        continue;
      }
      if (key === "sshProfileId" && value.trim() !== "" && !getSSHProfile(value.trim())) {
        problems.push(`${path}.patch.sshProfileId：SSH 档案不存在：${value.trim()}`);
        continue;
      }
      clean[key] = key === "sshProfileId" || key === "name" || key === "baseUrl" ? value.trim() : value;
    }
    if (problems.length === beforeProblems && existing) {
      planned.push({ connectionId, connectionName: existing.name, patch: clean, fields: Object.keys(clean) });
    }
  });

  if (problems.length > 0) fail(`批量更新校验失败，未执行任何修改：${problems.join("；")}`);

  const results: Array<Record<string, unknown>> = [];
  for (const item of planned) {
    const before = loadConnections().find((conn) => conn.id === item.connectionId);
    if (!before) {
      results.push({ connectionId: item.connectionId, status: "error", error: "连接不存在（执行时已消失）" });
      continue;
    }
    try {
      updateConnection(item.connectionId, item.patch as Partial<Omit<Connection, "id">>);
      const after = loadConnections().find((conn) => conn.id === item.connectionId) ?? before;
      const changedFields = item.fields.filter(
        (field) =>
          JSON.stringify((before as unknown as Record<string, unknown>)[field]) !==
          JSON.stringify((after as unknown as Record<string, unknown>)[field])
      );
      results.push({
        connectionId: item.connectionId,
        name: after.name,
        status: changedFields.length > 0 ? "updated" : "unchanged",
        changedFields,
      });
    } catch (error) {
      results.push({ connectionId: item.connectionId, status: "error", error: redactErrorMessage(errorText(error)) });
    }
  }
  const updatedCount = results.filter((item) => item.status === "updated").length;
  const unchangedCount = results.filter((item) => item.status === "unchanged").length;
  const failedCount = results.filter((item) => item.status === "error").length;
  auditOperation("ai_tool_batch_update_connections", `AI 批量更新 ${planned.length} 条连接`, {
    connectionIds: planned.map((item) => item.connectionId),
    updated: updatedCount,
    unchanged: unchangedCount,
    failed: failedCount,
  });
  if (failedCount > 0) {
    throw partialFailure(`批量更新有 ${failedCount} 条连接失败`, {
      results,
      updated: updatedCount,
      unchanged: unchangedCount,
      failed: failedCount,
    });
  }
  return { results, updated: updatedCount, unchanged: unchangedCount, failed: 0 };
}

// ── 全局变量工具 ─────────────────────────────────────────────────────────────

const BINDABLE_FIELDS = [
  "username",
  "password",
  "baseUrl",
  "serviceBaseUrl",
  "accessKeyId",
  "accessKeySecret",
  "securityToken",
  "apolloToken",
  "consulToken",
  "apolloEnv",
  "apolloAppId",
  "apolloCluster",
  "apolloNamespaceName",
  "consulDatacenter",
  "consulKeyPrefix",
] as const;
const BINDABLE_FIELD_SET = new Set<string>(BINDABLE_FIELDS);

async function handleListConnectionVariables(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, [], "参数");
  const variables = loadConnectionVariables().map((variable) => sanitizeVariable(variable));
  return { count: variables.length, variables };
}

async function handleUpsertConnectionVariable(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, ["id", "key", "value", "secret", "description"], "参数");
  const key = reqString(args, "key", "参数", { trim: true });
  const keyProblem = validateConnectionVariableKey(key);
  if (keyProblem === "empty") fail("参数.key 不能为空");
  if (keyProblem === "invalid") fail(`变量 key 格式非法：${key}（需匹配 [A-Za-z_][A-Za-z0-9_-]*）`);
  if (keyProblem === "reserved") fail(`变量 key 不能使用保留字：${key}`);
  const value = reqString(args, "value", "参数", { nonEmpty: false });
  const secret = reqBoolean(args, "secret", "参数");
  const description = optString(args, "description", "参数");
  const id = optString(args, "id", "参数", { trim: true, nonEmpty: true });
  const current = loadConnectionVariables();
  let existing;
  if (id !== undefined) {
    existing = current.find((item) => item.id === id);
    if (!existing) fail(`变量不存在：${id}`);
  } else {
    existing = current.find((item) => item.key === key);
  }
  const saved = await saveConnectionVariable({
    id: existing?.id,
    key,
    value,
    secret,
    description: description !== undefined ? description : existing?.description,
  });
  auditOperation("ai_tool_upsert_connection_variable", `AI 保存全局变量 ${saved.key}`, {
    variableId: saved.id,
    key: saved.key,
    secret: saved.secret,
    storedInVault: saved.secret ? Boolean(saved.secretRef) : false,
  });
  return { variable: sanitizeVariable(saved) };
}

async function handleDeleteConnectionVariable(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, ["id"], "参数");
  const id = reqString(args, "id", "参数", { trim: true });
  const existing = loadConnectionVariables().find((item) => item.id === id);
  if (!existing) fail(`变量不存在：${id}`);
  await deleteConnectionVariable(id);
  auditOperation("ai_tool_delete_connection_variable", `AI 删除全局变量 ${existing.key}`, { variableId: id, key: existing.key });
  return { deleted: true, id, key: existing.key };
}

async function handleBindVariableToConnections(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, ["variableKey", "bindings"], "参数");
  const problems: string[] = [];
  let variableKey = "";
  if (typeof args.variableKey !== "string" || !args.variableKey.trim()) {
    problems.push("参数.variableKey 为必填的非空字符串");
  } else {
    variableKey = args.variableKey.trim();
    if (!loadConnectionVariables().some((item) => item.key === variableKey)) {
      problems.push(`全局变量不存在：${variableKey}`);
    }
  }
  const connections = loadConnections();
  const planned: Array<{ connectionId: string; fields: string[] }> = [];
  const seenConnections = new Set<string>();
  if (!Array.isArray(args.bindings) || args.bindings.length === 0) {
    problems.push("参数.bindings 必须是非空数组");
  } else {
    args.bindings.forEach((entry, index) => {
      const path = `参数.bindings[${index}]`;
      if (!isPlainObject(entry)) {
        problems.push(`${path} 必须是 JSON 对象`);
        return;
      }
      try {
        assertKeys(entry, ["connectionId", "fields"], path);
      } catch (error) {
        problems.push(errorText(error));
      }
      let connectionId = "";
      if (typeof entry.connectionId !== "string" || !entry.connectionId.trim()) {
        problems.push(`${path}.connectionId 为必填的非空字符串`);
      } else {
        connectionId = entry.connectionId.trim();
        if (!connections.some((conn) => conn.id === connectionId)) problems.push(`连接不存在：${connectionId}`);
        if (seenConnections.has(connectionId)) problems.push(`bindings 中连接重复：${connectionId}`);
        seenConnections.add(connectionId);
      }
      const fields: string[] = [];
      if (!Array.isArray(entry.fields) || entry.fields.length === 0) {
        problems.push(`${path}.fields 必须是非空字符串数组`);
      } else {
        const seenFields = new Set<string>();
        entry.fields.forEach((field, fieldIndex) => {
          if (typeof field !== "string" || field.trim() === "") {
            problems.push(`${path}.fields[${fieldIndex}] 必须是非空字符串`);
            return;
          }
          if (!BINDABLE_FIELD_SET.has(field)) {
            problems.push(`连接字段不支持绑定：${field}`);
            return;
          }
          if (!seenFields.has(field)) {
            seenFields.add(field);
            fields.push(field);
          }
        });
      }
      if (connectionId && fields.length > 0) planned.push({ connectionId, fields });
    });
  }
  if (problems.length > 0) fail(`绑定参数校验失败，未执行任何修改：${problems.join("；")}`);

  const targetValue = `\${${variableKey}}`;
  const results: Array<Record<string, unknown>> = [];
  const errors: Array<{ connectionId: string; fields: string[]; error: string }> = [];
  const warnings: string[] = [];
  const warningFields: string[] = [];
  const variableValueSamples = loadConnectionVariables()
    .filter((item) => item.key === variableKey)
    .map((item) => item.value);

  for (const plan of planned) {
    const conn = loadConnections().find((item) => item.id === plan.connectionId);
    if (!conn) {
      errors.push({ connectionId: plan.connectionId, fields: plan.fields, error: "连接不存在（执行时已消失）" });
      results.push({ connectionId: plan.connectionId, status: "error", error: "连接不存在（执行时已消失）" });
      continue;
    }
    const updatedFields: string[] = [];
    const skippedFields: string[] = [];
    const cleanup: Array<{ field: ConnectionSecretField; pointer: StoredSecretPointer }> = [];
    const patch: Record<string, unknown> = {};
    for (const field of plan.fields) {
      const pointer = conn.secretRefs?.[field as ConnectionSecretField];
      const currentValue = (conn as unknown as Record<string, unknown>)[field];
      if (currentValue === targetValue && !pointer) {
        skippedFields.push(field);
        continue;
      }
      updatedFields.push(field);
      patch[field] = targetValue;
      if (pointer) cleanup.push({ field: field as ConnectionSecretField, pointer });
    }
    if (updatedFields.length === 0) {
      results.push({ connectionId: conn.id, status: "skipped", updatedFields: [], skippedFields, clearedSecretRefs: [], cleanupWarnings: [] });
      continue;
    }
    // 绑定以「变量引用替换旧凭据」为目标：旧指针无条件摘除，旧密文删除只是尽力清理。
    const clearedSecretFields: string[] = cleanup.map((item) => item.field);
    const cleanupWarnings: string[] = [];
    if (cleanup.length > 0) {
      const nextRefs: Partial<Record<ConnectionSecretField, StoredSecretPointer>> = { ...(conn.secretRefs ?? {}) };
      for (const item of cleanup) delete nextRefs[item.field];
      patch.secretRefs = Object.keys(nextRefs).length > 0 ? nextRefs : undefined;
    }
    const sensitiveSamples = secretSamples(
      ...connectionInlineSecrets(conn),
      ...variableValueSamples
    );
    for (const item of cleanup) {
      try {
        await deleteStoredSecret(item.pointer);
      } catch (error) {
        const warning = `字段 ${item.field} 的应用凭据库中的旧凭据清理失败（${redactErrorMessage(errorText(error), sensitiveSamples)}）；已移除凭据引用并改为变量引用`;
        cleanupWarnings.push(warning);
        warnings.push(`连接 ${conn.id}：${warning}`);
        warningFields.push(item.field);
      }
    }
    try {
      updateConnection(conn.id, patch as Partial<Omit<Connection, "id">>);
      results.push({
        connectionId: conn.id,
        name: conn.name,
        status: "updated",
        updatedFields,
        skippedFields,
        clearedSecretRefs: clearedSecretFields,
        cleanupWarnings,
      });
    } catch (error) {
      const message = redactErrorMessage(errorText(error), sensitiveSamples);
      errors.push({ connectionId: conn.id, fields: updatedFields, error: message });
      results.push({
        connectionId: conn.id,
        status: "error",
        error: message,
        ...(cleanupWarnings.length > 0 ? { cleanupWarnings } : {}),
      });
    }
  }

  const updated = results.filter((item) => item.status === "updated").length;
  const skipped = results.filter((item) => item.status === "skipped").length;
  const failed = results.filter((item) => item.status === "error").length;
  const summary = { variableKey, targetValue, results, updated, skipped, failed, errors, warnings };
  auditOperation("ai_tool_bind_variable_to_connections", `AI 将变量 \${${variableKey}} 绑定到连接字段`, {
    variableKey,
    connectionIds: planned.map((item) => item.connectionId),
    updated,
    skipped,
    failed,
    ...(warnings.length > 0 ? { cleanupWarningCount: warnings.length, cleanupWarningFields: warningFields } : {}),
  });
  if (errors.length > 0) throw partialFailure(`部分连接绑定失败（${errors.length} 个错误）`, summary);
  return summary;
}

// ── SSH 档案工具 ─────────────────────────────────────────────────────────────

function newSSHProfileId(): string {
  return `ssh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

async function handleListSSHProfiles(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, ["name", "host"], "参数");
  const name = optString(args, "name", "参数");
  const host = optString(args, "host", "参数");
  const profiles = loadSSHProfiles()
    .filter((profile) => (name === undefined || profile.name.toLowerCase().includes(name.toLowerCase())))
    .filter((profile) => (host === undefined || profile.config.host.toLowerCase().includes(host.toLowerCase())))
    .map(sanitizeSSHProfile);
  return { count: profiles.length, profiles };
}

async function handleGetSSHProfile(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, ["id"], "参数");
  const id = reqString(args, "id", "参数", { trim: true });
  const profile = getSSHProfile(id);
  if (!profile) fail(`SSH 档案不存在：${id}`);
  const referencedBy = sshProfileReferences(id);
  return { profile: { ...sanitizeSSHProfile(profile), referencedBy }, referencedBy, referenceCount: referencedBy.length };
}

async function handleCreateSSHProfile(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, ["name", "host", "port", "username", "authType", "password", "privateKey", "passphrase", "localPort"], "参数");
  const name = reqString(args, "name", "参数", { trim: true });
  const host = reqString(args, "host", "参数", { trim: true });
  const username = reqString(args, "username", "参数", { trim: true });
  const authType = reqEnum(reqString(args, "authType", "参数", { trim: true }), ["password", "key"] as const, "参数.authType");
  const port = optPort(args, "port", "参数") ?? SSH_DEFAULT_PORT;
  const localPort = optPort(args, "localPort", "参数");
  const secretValues: Partial<Record<SSHSecretField, string>> = {};
  for (const field of SSH_SECRET_FIELDS) {
    const value = optString(args, field, "参数");
    if (value !== undefined && value !== "") secretValues[field] = value;
  }
  const id = newSSHProfileId();
  const refs: Partial<Record<SSHSecretField, LargeSecretPointer>> = {};
  const written: LargeSecretPointer[] = [];
  try {
    for (const field of SSH_SECRET_FIELDS) {
      const value = secretValues[field];
      if (!value) continue;
      const pointer = await writeAndVerifyLargeSecret({ namespace: "ssh-profile", ownerId: id, field, value });
      refs[field] = pointer;
      written.push(pointer);
    }
  } catch (error) {
    for (const pointer of written) {
      try {
        await deleteLargeStoredSecret(pointer);
      } catch {
        // 回滚尽力而为
      }
    }
    throw error;
  }
  const config = normalizeSSHConfig({ host, port, username, authType, ...(localPort !== undefined ? { localPort } : {}) });
  const saved = upsertSSHProfile({ id, name, config, sshSecretRefs: written.length > 0 ? refs : undefined });
  const storedSecretFields = written.map((pointer) => pointer.field);
  auditOperation("ai_tool_create_ssh_profile", `AI 创建 SSH 档案「${saved.name}」`, { profileId: saved.id, storedSecretFields });
  return { profile: sanitizeSSHProfile(saved), storedSecretFields };
}

async function handleUpdateSSHProfile(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, ["id", "patch"], "参数");
  const id = reqString(args, "id", "参数", { trim: true });
  const patch = assertObject(args.patch, "参数.patch");
  if (Object.keys(patch).length === 0) fail("参数.patch 不能为空");
  assertKeys(patch, ["name", "host", "port", "username", "authType", "password", "privateKey", "passphrase", "localPort"], "参数.patch");
  const profile = getSSHProfile(id);
  if (!profile) fail(`SSH 档案不存在：${id}`);

  const name = optString(patch, "name", "参数.patch", { trim: true, nonEmpty: true });
  const host = optString(patch, "host", "参数.patch", { trim: true, nonEmpty: true });
  const username = optString(patch, "username", "参数.patch", { trim: true, nonEmpty: true });
  const port = optPort(patch, "port", "参数.patch");
  const localPort = optPort(patch, "localPort", "参数.patch");
  const authTypeRaw = optString(patch, "authType", "参数.patch", { trim: true });
  const authType = authTypeRaw === undefined ? undefined : reqEnum(authTypeRaw, ["password", "key"] as const, "参数.patch.authType");

  const secretUpdates: Partial<Record<SSHSecretField, string>> = {};
  for (const field of SSH_SECRET_FIELDS) {
    if (patch[field] === undefined) continue;
    if (typeof patch[field] !== "string") fail(`参数.patch.${field} 必须是字符串`);
    secretUpdates[field] = patch[field] as string;
  }

  const nextConfig = { ...profile.config };
  if (host !== undefined) nextConfig.host = host;
  if (username !== undefined) nextConfig.username = username;
  if (port !== undefined) nextConfig.port = port;
  if (localPort !== undefined) nextConfig.localPort = localPort;
  if (authType !== undefined) nextConfig.authType = authType;

  const refs: Partial<Record<SSHSecretField, LargeSecretPointer>> = { ...(profile.sshSecretRefs ?? {}) };
  const priorRefs: Partial<Record<SSHSecretField, LargeSecretPointer>> = { ...(profile.sshSecretRefs ?? {}) };
  const secretsTouched = SSH_SECRET_FIELDS.some((field) => secretUpdates[field] !== undefined);
  const clearedFields: SSHSecretField[] = [];
  const storedFields: SSHSecretField[] = [];
  const warnings: string[] = [];
  const warningFields: SSHSecretField[] = [];
  const sensitiveSamples = secretSamples(
    ...Object.values(secretUpdates),
    ...SSH_SECRET_FIELDS.map((field) => profile.config[field])
  );
  // 先写新密文：失败时回滚本次新写入并如实报错，不落盘任何半成品。
  const newlyWritten: LargeSecretPointer[] = [];
  try {
    for (const field of SSH_SECRET_FIELDS) {
      const value = secretUpdates[field];
      if (value === undefined || value === "") continue;
      const pointer = await writeAndVerifyLargeSecret({ namespace: "ssh-profile", ownerId: id, field, value });
      refs[field] = pointer;
      nextConfig[field] = "";
      storedFields.push(field);
      if (!priorRefs[field]) newlyWritten.push(pointer);
    }
  } catch (error) {
    for (const pointer of newlyWritten) {
      try {
        await deleteLargeStoredSecret(pointer);
      } catch {
        // 回滚尽力而为
      }
    }
    throw error;
  }
  // 清空字段：旧密文缺失/删除失败只记非致命 warning，仍摘指针、清空内联并落盘。
  for (const field of SSH_SECRET_FIELDS) {
    if (secretUpdates[field] !== "") continue;
    const pointer = refs[field];
    if (pointer) {
      delete refs[field];
      clearedFields.push(field);
      try {
        await deleteLargeStoredSecret(pointer);
      } catch (error) {
        warningFields.push(field);
        warnings.push(
          `字段 ssh.${field} 的应用凭据库中的旧凭据清理失败（${redactErrorMessage(errorText(error), sensitiveSamples)}）；已移除凭据引用并清空该字段`
        );
      }
    }
    nextConfig[field] = "";
  }
  const nextName = name ?? profile.name;
  const nextRefs = secretsTouched ? (Object.keys(refs).length > 0 ? refs : undefined) : profile.sshSecretRefs;
  const saved = upsertSSHProfile({ id, name: nextName, config: normalizeSSHConfig(nextConfig), sshSecretRefs: nextRefs });
  const changedFields = Object.keys(patch);
  auditOperation("ai_tool_update_ssh_profile", `AI 更新 SSH 档案「${saved.name}」`, {
    profileId: id,
    changedFields,
    ...(storedFields.length > 0 ? { storedSecretFields: storedFields } : {}),
    ...(clearedFields.length > 0 ? { clearedSecretFields: clearedFields } : {}),
    ...(warnings.length > 0 ? { cleanupWarningCount: warnings.length, cleanupWarningFields: warningFields } : {}),
  });
  return { profile: sanitizeSSHProfile(saved), changedFields, referencedBy: sshProfileReferences(saved.id), warnings };
}

async function handleDeleteSSHProfile(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, ["id"], "参数");
  const id = reqString(args, "id", "参数", { trim: true });
  const profile = getSSHProfile(id);
  if (!profile) fail(`SSH 档案不存在：${id}`);
  const references = sshProfileReferences(id);
  const referenceCount = countSSHProfileReferences(id);
  if (referenceCount > 0 || references.length > 0) {
    throw partialFailure(`SSH 档案仍被 ${Math.max(referenceCount, references.length)} 个连接引用，请先解除绑定后再删除`, {
      profileId: id,
      references,
      referenceCount: Math.max(referenceCount, references.length),
    });
  }
  // 大凭据清理尽力而为：缺失或删除失败只记 warning，档案元数据照常删除。
  const warnings: string[] = [];
  const warningFields: string[] = [];
  const sensitiveSamples = secretSamples(...SSH_SECRET_FIELDS.map((field) => profile.config[field]));
  for (const field of SSH_SECRET_FIELDS) {
    const pointer = profile.sshSecretRefs?.[field];
    if (!pointer) continue;
    try {
      await deleteLargeStoredSecret(pointer);
    } catch (error) {
      warningFields.push(`ssh.${field}`);
      warnings.push(
        `字段 ssh.${field} 的应用凭据库中的旧凭据清理失败（${redactErrorMessage(errorText(error), sensitiveSamples)}）；SSH 档案元数据仍会删除`
      );
    }
  }
  deleteSSHProfile(id);
  auditOperation("ai_tool_delete_ssh_profile", `AI 删除 SSH 档案「${profile.name}」`, {
    profileId: id,
    ...(warnings.length > 0 ? { cleanupWarningCount: warnings.length, cleanupWarningFields: warningFields } : {}),
  });
  return { deleted: true, id, name: profile.name, warnings };
}

async function handleBindSSHProfileToConnection(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, ["connectionId", "sshProfileId"], "参数");
  const connectionId = reqString(args, "connectionId", "参数", { trim: true });
  const rawProfileId = reqString(args, "sshProfileId", "参数", { trim: true, nonEmpty: false });
  const conn = loadConnections().find((item) => item.id === connectionId);
  if (!conn) fail(`连接不存在：${connectionId}`);
  const profile = rawProfileId ? getSSHProfile(rawProfileId) : undefined;
  if (rawProfileId && !profile) fail(`SSH 档案不存在：${rawProfileId}`);
  const changed = (conn.sshProfileId ?? "") !== rawProfileId;
  if (changed) updateConnection(connectionId, { sshProfileId: rawProfileId });
  auditOperation("ai_tool_bind_ssh_profile_to_connection", rawProfileId ? `AI 将 SSH 档案绑定到连接「${conn.name}」` : `AI 解除连接「${conn.name}」的 SSH 档案绑定`, {
    connectionId,
    sshProfileId: rawProfileId,
    changed,
  });
  return { connectionId, connectionName: conn.name, sshProfileId: rawProfileId, bound: rawProfileId !== "", changed };
}

// ── AI / 应用设置工具 ────────────────────────────────────────────────────────

async function handleGetAISettings(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, [], "参数");
  return aiSettingsSummary();
}

async function handleListAppSettings(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, [], "参数");
  const settings = loadSettings();
  const presets = settings.ignoreKeyRules.presets.map((preset) => ({
    id: preset.id,
    name: preset.name,
    builtIn: Boolean(preset.builtIn),
    default: preset.id === settings.ignoreKeyRules.defaultPresetId,
    active: preset.id === settings.ignoreKeyRules.activePresetId,
    ruleCount: preset.rules.length,
    enabledRuleCount: preset.rules.filter((rule) => rule.enabled).length,
  }));
  return {
    compare: {
      sortConnections: settings.compare.sortConnections,
      sortNamespaces: settings.compare.sortNamespaces,
    },
    ignoreKeyRules: {
      defaultPresetId: settings.ignoreKeyRules.defaultPresetId,
      activePresetId: settings.ignoreKeyRules.activePresetId,
      showIgnored: settings.ignoreKeyRules.showIgnored,
      presets,
    },
    duplicateCheck: {
      keyDupEnabled: settings.duplicateCheck.keyDupEnabled,
      exactBodyEnabled: settings.duplicateCheck.exactBodyEnabled,
      ignoredKeyPatterns: [...settings.duplicateCheck.ignoredKeyPatterns],
    },
    ai: aiSettingsSummary(),
  };
}

function appSettingsWhitelistSnapshot(settings: ReturnType<typeof loadSettings>): Record<string, unknown> {
  return {
    "compare.sortConnections": settings.compare.sortConnections,
    "compare.sortNamespaces": settings.compare.sortNamespaces,
    "ignoreKeyRules.defaultPresetId": settings.ignoreKeyRules.defaultPresetId,
    "ignoreKeyRules.activePresetId": settings.ignoreKeyRules.activePresetId,
    "duplicateCheck.keyDupEnabled": settings.duplicateCheck.keyDupEnabled,
    "duplicateCheck.exactBodyEnabled": settings.duplicateCheck.exactBodyEnabled,
    "duplicateCheck.ignoredKeyPatterns": settings.duplicateCheck.ignoredKeyPatterns,
  };
}

async function handleUpdateAppSettings(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  assertKeys(args, ["patch"], "参数");
  const patch = assertObject(args.patch, "参数.patch");
  if (Object.keys(patch).length === 0) fail("参数.patch 不能为空");
  assertKeys(patch, ["compare", "ignoreKeyRules", "duplicateCheck"], "参数.patch");
  const current = loadSettings();
  const comparePatch: { sortConnections?: boolean; sortNamespaces?: boolean } = {};
  const ignorePatch: { defaultPresetId?: string; activePresetId?: string } = {};
  const dupPatch: { keyDupEnabled?: boolean; exactBodyEnabled?: boolean; ignoredKeyPatterns?: string[] } = {};

  if (patch.compare !== undefined) {
    const compare = assertObject(patch.compare, "参数.patch.compare");
    if (Object.keys(compare).length === 0) fail("参数.patch.compare 不能为空");
    assertKeys(compare, ["sortConnections", "sortNamespaces"], "参数.patch.compare");
    const sortConnections = optBoolean(compare, "sortConnections", "参数.patch.compare");
    if (sortConnections !== undefined) comparePatch.sortConnections = sortConnections;
    const sortNamespaces = optBoolean(compare, "sortNamespaces", "参数.patch.compare");
    if (sortNamespaces !== undefined) comparePatch.sortNamespaces = sortNamespaces;
  }
  if (patch.ignoreKeyRules !== undefined) {
    const ignore = assertObject(patch.ignoreKeyRules, "参数.patch.ignoreKeyRules");
    if (Object.keys(ignore).length === 0) fail("参数.patch.ignoreKeyRules 不能为空");
    assertKeys(ignore, ["defaultPresetId", "activePresetId"], "参数.patch.ignoreKeyRules");
    if (ignore.defaultPresetId !== undefined) {
      const id = reqString(ignore, "defaultPresetId", "参数.patch.ignoreKeyRules", { trim: true });
      if (!current.ignoreKeyRules.presets.some((preset) => preset.id === id)) fail(`defaultPresetId 指向不存在的预设：${id}`);
      ignorePatch.defaultPresetId = id;
    }
    if (ignore.activePresetId !== undefined) {
      if (typeof ignore.activePresetId !== "string") fail("参数.patch.ignoreKeyRules.activePresetId 必须是字符串");
      const id = ignore.activePresetId.trim();
      if (id !== "" && !current.ignoreKeyRules.presets.some((preset) => preset.id === id)) {
        fail(`activePresetId 指向不存在的预设：${id}`);
      }
      ignorePatch.activePresetId = id;
    }
  }
  if (patch.duplicateCheck !== undefined) {
    const dup = assertObject(patch.duplicateCheck, "参数.patch.duplicateCheck");
    if (Object.keys(dup).length === 0) fail("参数.patch.duplicateCheck 不能为空");
    assertKeys(dup, ["keyDupEnabled", "exactBodyEnabled", "ignoredKeyPatterns"], "参数.patch.duplicateCheck");
    const keyDupEnabled = optBoolean(dup, "keyDupEnabled", "参数.patch.duplicateCheck");
    if (keyDupEnabled !== undefined) dupPatch.keyDupEnabled = keyDupEnabled;
    const exactBodyEnabled = optBoolean(dup, "exactBodyEnabled", "参数.patch.duplicateCheck");
    if (exactBodyEnabled !== undefined) dupPatch.exactBodyEnabled = exactBodyEnabled;
    if (dup.ignoredKeyPatterns !== undefined) {
      if (!Array.isArray(dup.ignoredKeyPatterns)) fail("参数.patch.duplicateCheck.ignoredKeyPatterns 必须是字符串数组");
      const patterns: string[] = [];
      const seen = new Set<string>();
      dup.ignoredKeyPatterns.forEach((item, index) => {
        if (typeof item !== "string") fail(`参数.patch.duplicateCheck.ignoredKeyPatterns[${index}] 必须是字符串`);
        const trimmed = item.trim();
        if (!trimmed) fail("参数.patch.duplicateCheck.ignoredKeyPatterns 不能包含空字符串");
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          patterns.push(trimmed);
        }
      });
      dupPatch.ignoredKeyPatterns = patterns;
    }
  }
  if (
    Object.keys(comparePatch).length === 0 &&
    Object.keys(ignorePatch).length === 0 &&
    Object.keys(dupPatch).length === 0
  ) {
    fail("参数.patch 未包含任何可更新字段");
  }

  if (Object.keys(comparePatch).length > 0) updateCompareSettings(comparePatch);
  if (ignorePatch.defaultPresetId !== undefined && !setGlobalDefaultIgnorePreset(ignorePatch.defaultPresetId)) {
    fail(`设置全局默认忽略预设失败：${ignorePatch.defaultPresetId}`);
  }
  if (ignorePatch.activePresetId !== undefined && !setActiveIgnorePreset(ignorePatch.activePresetId)) {
    fail(`设置当前忽略预设失败：${ignorePatch.activePresetId || "跟随连接默认"}`);
  }
  if (Object.keys(dupPatch).length > 0) updateDuplicateCheckSettings(dupPatch);

  const before = appSettingsWhitelistSnapshot(current);
  const after = appSettingsWhitelistSnapshot(loadSettings());
  const changes = Object.keys(before)
    .filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]))
    .map((field) => ({ field, before: before[field], after: after[field] }));
  auditOperation("ai_tool_update_app_settings", "AI 更新应用设置（白名单字段）", { changedFields: changes.map((item) => item.field) });
  return { changes };
}

// ── handler 路由 ─────────────────────────────────────────────────────────────

type ToolHandler = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;

const HANDLERS: Record<string, ToolHandler> = {
  "connections.list": handleListConnections,
  "connections.get": handleGetConnection,
  "connections.create": handleCreateConnection,
  "connections.update": handleUpdateConnection,
  "connections.delete": handleDeleteConnection,
  "connections.batch_update": handleBatchUpdateConnections,
  "connection_variables.list": handleListConnectionVariables,
  "connection_variables.upsert": handleUpsertConnectionVariable,
  "connection_variables.delete": handleDeleteConnectionVariable,
  "connection_variables.bind_to_connections": handleBindVariableToConnections,
  "ssh_profiles.list": handleListSSHProfiles,
  "ssh_profiles.get": handleGetSSHProfile,
  "ssh_profiles.create": handleCreateSSHProfile,
  "ssh_profiles.update": handleUpdateSSHProfile,
  "ssh_profiles.delete": handleDeleteSSHProfile,
  "ssh_profiles.bind_to_connection": handleBindSSHProfileToConnection,
  "ai_settings.get": handleGetAISettings,
  "app_settings.list": handleListAppSettings,
  "app_settings.update": handleUpdateAppSettings,
};
