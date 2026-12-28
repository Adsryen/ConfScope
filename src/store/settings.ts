import { auditOperation } from "../lib/operationAudit";
import type { StoredSecretPointer } from "../lib/credentialSecrets";

export interface ProxySettings {
  httpProxy: string;
  httpsProxy: string;
  noProxy: string;
}

export interface UpdateSettings {
  skipVersion: string;
  lastCheckAt: string;
  lastSeenVersion: string;
  /** 是否把「预发布」通道也纳入检查（1.13.0-beta-r1 这类轮转版本）。默认关。 */
  includePrerelease: boolean;
}

export interface CompareSettings {
  sortConnections: boolean;
  sortNamespaces: boolean;
}

/** 配置对比 / 配置矩阵共用的忽略键规则（键名模式 + 可选 dataId 范围 + 可选原因说明）。 */
export interface IgnoreKeyRule {
  id: string;
  /** 必填；键名模式，* = 任意字符（复用 audit.wildcardMatch）。 */
  pattern: string;
  /** 可选；只在该 dataId 生效，空串表示全部配置。 */
  onlyDataId: string;
  /** 可选；展示在规则卡片里的原因说明。 */
  reason: string;
  /** 关闭后规则保留但不参与匹配，也不再计入「生效」条数。 */
  enabled: boolean;
}

export interface IgnoreKeyPreset {
  id: string;
  /** 预设显示名；同一份设置内忽略大小写唯一。 */
  name: string;
  /** 可选方案说明。 */
  description?: string;
  rules: IgnoreKeyRule[];
  /** 内置「默认方案」不可删除；规则仍可编辑。 */
  builtIn?: boolean;
}

export interface IgnoreKeySettings {
  presets: IgnoreKeyPreset[];
  /** 全局默认回退预设 id（必须指向存在的预设）；保底为内置 "preset-default"。 */
  defaultPresetId: string;
  /** "" = 跟随连接默认（自动）；非空 = 用户手动选择的全局当前预设 id。 */
  activePresetId: string;
  /** 对比 / 矩阵是否显示被忽略的行（灰显为无差异）；关闭后仅隐藏显示，规则与统计口径不变。 */
  showIgnored: boolean;
}

export const DEFAULT_IGNORE_PRESET_ID = "preset-default";
export const DEFAULT_IGNORE_PRESET_NAME = "默认方案";
export const MAX_IGNORE_PRESET_NAME_LENGTH = 40;

export interface StartupSettings {
  lastOpenedVersion: string;
  lastShownWelcomeVersion: string;
  lastShownChangelogVersion: string;
}

export interface DuplicateCheckSettings {
  /** 判据①：同 key 跨配置（值相同/值不同分两档）。 */
  keyDupEnabled: boolean;
  /** 判据②：正文归一化后全等。 */
  exactBodyEnabled: boolean;
  /** 忽略的 key 模式（支持 * 通配）。字段可选，缺省空数组。 */
  ignoredKeyPatterns: string[];
}

/** MCP 服务的设置：重启后按这里的值自动恢复。 */
export interface McpDiagnosticsSettings {
  enabled: boolean;
  bind: string;
  port: number;
  permission: string;
  /** 只允许这些连接被 MCP 使用（restrict=true 时生效）。空数组 = 一个都不许。 */
  allowedConnectionIds: string[];
  /** 关掉就是「全部连接可用」，默认关，但界面上会写明风险。 */
  restrictConnections: boolean;
  /** 令牌持久化：客户端配置里的 Bearer 才不用每次重新粘。要换就点「重置令牌」。 */
  token: string;
}

/** AI 服务协议：OpenAI Chat Completions、OpenAI Responses 或 Anthropic Messages。 */
export type AIProviderProtocol = "openai-chat" | "openai-responses" | "anthropic";

export type AIModelInputType = "text" | "image";

/** 模型自己的推理档位：label 是界面展示，apiValue 是发给协议的真实参数值（空串表示不发）。 */
export interface AIReasoningLevel {
  id: string;
  label: string;
  apiValue: string;
}

/** 每个模型独立配置：上下文窗口/最大输出展示、输入类型与推理档位。 */
export interface AIModelConfig {
  id: string;
  name: string;
  contextWindow: string;
  maxOutputTokens: string;
  inputTypes: AIModelInputType[];
  reasoningEnabled: boolean;
  reasoningLevels: AIReasoningLevel[];
}

export function defaultAIReasoningLevels(): AIReasoningLevel[] {
  return [
    { id: "off", label: "off", apiValue: "" },
    { id: "low", label: "low", apiValue: "low" },
    { id: "medium", label: "medium", apiValue: "medium" },
    { id: "high", label: "high", apiValue: "high" },
  ];
}

export function createAIModelConfig(name: string): AIModelConfig {
  const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  return {
    id: `model_${suffix}`,
    name: name.trim(),
    contextWindow: "",
    maxOutputTokens: "",
    inputTypes: ["text"],
    reasoningEnabled: true,
    reasoningLevels: defaultAIReasoningLevels(),
  };
}

export function normalizeAIProviderProtocol(value: unknown): AIProviderProtocol {
  if (value === "openai-responses" || value === "responses") return "openai-responses";
  if (value === "anthropic" || value === "anthropic-messages") return "anthropic";
  return "openai-chat";
}

/** AI 服务提供方：OpenAI 兼容官方接口/中转站，或从 CC Switch 导入的 Claude/Codex/DSH 服务。API Key 不入设置，只保存系统凭据库指针。 */
export interface AIProvider {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  protocol: AIProviderProtocol;
  description?: string;
  apiKeyRef?: StoredSecretPointer;
  /** 当前服务维护的模型配置（每个模型各自拥有输入类型与推理档位）。 */
  modelConfigs: AIModelConfig[];
  /** 每个模型最近选中的推理档位 id；缺省取该模型第一个档位。 */
  reasoningSelections?: Record<string, string>;
  /** 来源标记：当前仅 cc-switch。 */
  source?: "cc-switch";
  /** 来源稳定键（appType:id），用于识别已导入并避免重复导入。 */
  sourceKey?: string;
  /** 来源应用类型：claude / codex / dsh 等。 */
  sourceAppType?: string;
}

export interface AISettings {
  providers: AIProvider[];
  activeProviderId: string;
  systemPrompt: string;
  temperature: number;
  maxTokens: number;
  /** AI 助手权限：默认只读；切换完全权限必须在界面上二次确认。 */
  permissionMode: AIPermissionMode;
}

export type AIPermissionMode = "readonly" | "full";

export function normalizeAIPermissionMode(value: unknown): AIPermissionMode {
  return value === "full" ? "full" : "readonly";
}

/** 连接全局变量：连接字段用 `${KEY}` 引用；敏感值只保存系统凭据库指针。 */
export interface ConnectionVariable {
  id: string;
  key: string;
  value: string;
  secret: boolean;
  secretRef?: StoredSecretPointer;
  description?: string;
}

export interface AppSettings {
  proxy: ProxySettings;
  update: UpdateSettings;
  compare: CompareSettings;
  startup: StartupSettings;
  duplicateCheck: DuplicateCheckSettings;
  ignoreKeyRules: IgnoreKeySettings;
  mcpDiagnostics: McpDiagnosticsSettings;
  ai: AISettings;
  connectionVariables: ConnectionVariable[];
}

function numberValue(input: unknown, fallback: number): number {
  return typeof input === "number" && Number.isFinite(input) ? input : fallback;
}

const KEY = "cs.settings";

// 写侧通知（轮47 R47-04）：读方不再靠「每次渲染重读磁盘」碰运气拿最新值。
// 通知点只有 saveSettings 一个——所有写入方（代理 / 对比 / 更新 / 启动）都汇聚到它，
// 唯一的例外是「清理缓存」从主数据文件重新水合，那里显式调用 notifySettingsChanged。
type SettingsListener = () => void;

const settingsListeners = new Set<SettingsListener>();

/** 订阅设置变化，返回取消注册函数。形态照 lib/configChangeBus。 */
export function subscribeSettings(listener: SettingsListener): () => void {
  settingsListeners.add(listener);
  return () => {
    settingsListeners.delete(listener);
  };
}

/** 广播「设置已经变了」。没有订阅者时是 no-op（纯单测环境同样安全）。 */
export function notifySettingsChanged(): void {
  // 复制一份再遍历：回调里可能触发重渲染并同步取消注册，直接遍历 Set 会被改坏。
  for (const listener of [...settingsListeners]) listener();
}

const defaults: AppSettings = {
  proxy: { httpProxy: "", httpsProxy: "", noProxy: "" },
  update: { skipVersion: "", lastCheckAt: "", lastSeenVersion: "", includePrerelease: false },
  mcpDiagnostics: {
    enabled: false,
    bind: "127.0.0.1",
    port: 17890,
    permission: "readonly",
    token: "",
    allowedConnectionIds: [],
    restrictConnections: false,
  },
  compare: { sortConnections: true, sortNamespaces: true },
  startup: { lastOpenedVersion: "", lastShownWelcomeVersion: "", lastShownChangelogVersion: "" },
  // r110 重复检查：两判据默认开（PRD R1），忽略清单默认空。
  duplicateCheck: { keyDupEnabled: true, exactBodyEnabled: true, ignoredKeyPatterns: [] },
  ignoreKeyRules: {
    presets: [{ id: DEFAULT_IGNORE_PRESET_ID, name: DEFAULT_IGNORE_PRESET_NAME, rules: [], builtIn: true }],
    defaultPresetId: DEFAULT_IGNORE_PRESET_ID,
    activePresetId: "",
    showIgnored: true,
  },
  ai: {
    providers: [],
    activeProviderId: "",
    systemPrompt: "你是 ConfScope 的配置管理助手。回答简洁、准确，优先给出可执行步骤；不要编造未提供的配置内容。",
    temperature: 0.2,
    maxTokens: 2048,
    permissionMode: "readonly",
  },
  connectionVariables: [],
};

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return structuredClone(defaults);
    const parsed = JSON.parse(raw);
    return normalizeSettings(parsed);
  } catch {
    return structuredClone(defaults);
  }
}

export function saveSettings(settings: AppSettings) {
  const previous = loadSettings();
  const next = normalizeSettings(settings);
  localStorage.setItem(KEY, JSON.stringify(next));
  notifySettingsChanged();
  auditSettingsDiff(previous, next);
}

/** 所有设置变更汇聚到 saveSettings：比较前后快照生成语义操作审计（不记录令牌与代理凭据）。 */
function auditSettingsDiff(prev: AppSettings, next: AppSettings) {
  const changedKeys = (a: object, b: object) => {
    const before = a as Record<string, unknown>;
    const after = b as Record<string, unknown>;
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
  };
  const proxyKeys = changedKeys(prev.proxy, next.proxy);
  if (proxyKeys.length) auditOperation("settings_proxy_update", "更新网络代理设置", { changedFields: proxyKeys });
  const compareKeys = changedKeys(prev.compare, next.compare);
  if (compareKeys.length) auditOperation("settings_compare_update", "更新对比设置", { changedFields: compareKeys });
  const updateKeys = changedKeys(prev.update, next.update);
  if (updateKeys.length) auditOperation("settings_update_update", "更新升级设置", { changedFields: updateKeys });
  const startupKeys = changedKeys(prev.startup, next.startup);
  if (startupKeys.length) auditOperation("settings_startup_update", "更新启动设置", { changedFields: startupKeys });
  const dupKeys = changedKeys(prev.duplicateCheck, next.duplicateCheck);
  if (dupKeys.length) auditOperation("settings_duplicate_check_update", "更新重复检查设置", { changedFields: dupKeys });
  const m = prev.mcpDiagnostics;
  const n = next.mcpDiagnostics;
  const mcpFields: Array<keyof McpDiagnosticsSettings> = ["enabled", "bind", "port", "permission", "restrictConnections"];
  if (mcpFields.some((field) => m[field] !== n[field]) || JSON.stringify(m.allowedConnectionIds) !== JSON.stringify(n.allowedConnectionIds)) {
    auditOperation("settings_mcp_update", "更新 MCP 服务设置", {
      enabled: n.enabled,
      bind: n.bind,
      port: n.port,
      permission: n.permission,
      restrictConnections: n.restrictConnections,
      allowedCount: n.allowedConnectionIds.length,
    });
  }

  const beforeIgnore = prev.ignoreKeyRules;
  const afterIgnore = next.ignoreKeyRules;
  const beforePresets = new Map(beforeIgnore.presets.map((preset) => [preset.id, preset]));
  const afterPresets = new Map(afterIgnore.presets.map((preset) => [preset.id, preset]));
  for (const preset of afterIgnore.presets) {
    const old = beforePresets.get(preset.id);
    if (!old) {
      auditOperation("preset_create", `新建忽略预设「${preset.name}」`, { presetId: preset.id, ruleCount: preset.rules.length });
      continue;
    }
    if (old.name !== preset.name) {
      auditOperation("preset_rename", `重命名忽略预设「${old.name}」→「${preset.name}」`, { presetId: preset.id, oldName: old.name, newName: preset.name });
    }
    if ((old.description ?? "") !== (preset.description ?? "")) {
      auditOperation("preset_description_update", `修改忽略预设说明「${preset.name}」`, { presetId: preset.id });
    }
    const oldRules = new Map(old.rules.map((rule) => [rule.id, rule]));
    const newRules = new Map(preset.rules.map((rule) => [rule.id, rule]));
    for (const rule of preset.rules) {
      const prior = oldRules.get(rule.id);
      const detail = { presetId: preset.id, presetName: preset.name, ruleId: rule.id, pattern: rule.pattern, onlyDataId: rule.onlyDataId };
      if (!prior) {
        auditOperation("rule_add", `添加忽略规则 ${rule.pattern} →「${preset.name}」`, { ...detail, enabled: rule.enabled });
        continue;
      }
      if (prior.enabled !== rule.enabled) {
        auditOperation("rule_toggle", `${rule.enabled ? "启用" : "停用"}忽略规则 ${rule.pattern} →「${preset.name}」`, { ...detail, enabled: rule.enabled });
      }
      if (prior.reason !== rule.reason) {
        auditOperation("rule_reason_update", `修改忽略规则原因 ${rule.pattern} →「${preset.name}」`, detail);
      }
      if (prior.pattern !== rule.pattern || prior.onlyDataId !== rule.onlyDataId) {
        auditOperation("rule_update", `修改忽略规则 ${prior.pattern} → ${rule.pattern}（「${preset.name}」）`, detail);
      }
    }
    for (const rule of old.rules) {
      if (!newRules.has(rule.id)) {
        auditOperation("rule_delete", `删除忽略规则 ${rule.pattern} ←「${preset.name}」`, { presetId: preset.id, presetName: preset.name, ruleId: rule.id, pattern: rule.pattern, onlyDataId: rule.onlyDataId });
      }
    }
  }
  for (const preset of beforeIgnore.presets) {
    if (!afterPresets.has(preset.id)) {
      auditOperation("preset_delete", `删除忽略预设「${preset.name}」`, { presetId: preset.id, ruleCount: preset.rules.length });
    }
  }
  if (beforeIgnore.defaultPresetId !== afterIgnore.defaultPresetId) {
    const target = afterPresets.get(afterIgnore.defaultPresetId);
    auditOperation("preset_set_default", `设为全局默认忽略预设「${target?.name ?? afterIgnore.defaultPresetId}」`, { presetId: afterIgnore.defaultPresetId });
  }
  if (beforeIgnore.activePresetId !== afterIgnore.activePresetId) {
    const target = afterPresets.get(afterIgnore.activePresetId);
    auditOperation("preset_select", target ? `手动选择忽略预设「${target.name}」` : "忽略预设切回跟随连接默认", { presetId: afterIgnore.activePresetId, mode: target ? "manual" : "auto" });
  }

  // AI 服务：只记录服务元数据与当前选择，不记录 API Key 引用细节或对话内容。
  if (JSON.stringify(prev.ai.providers.map(providerMeta)) !== JSON.stringify(next.ai.providers.map(providerMeta))) {
    auditOperation("ai_provider_update", "更新 AI 服务配置", { providerCount: next.ai.providers.length, activeProviderId: next.ai.activeProviderId, providers: next.ai.providers.map((item) => item.name) });
  }
  if (prev.ai.activeProviderId !== next.ai.activeProviderId) {
    const active = next.ai.providers.find((item) => item.id === next.ai.activeProviderId);
    auditOperation("ai_provider_select", active ? `切换 AI 服务「${active.name}」` : "取消当前 AI 服务", { providerId: next.ai.activeProviderId });
  }
  if (prev.ai.systemPrompt !== next.ai.systemPrompt || prev.ai.temperature !== next.ai.temperature || prev.ai.maxTokens !== next.ai.maxTokens) {
    auditOperation("ai_parameters_update", "更新 AI 对话参数", { temperature: next.ai.temperature, maxTokens: next.ai.maxTokens });
  }
  if (prev.ai.permissionMode !== next.ai.permissionMode) {
    auditOperation(
      "ai_permission_change",
      next.ai.permissionMode === "full" ? "开启 AI 助手完全权限（界面二次确认）" : "切换 AI 助手为只读权限",
      { permissionMode: next.ai.permissionMode }
    );
  }
  if (JSON.stringify(prev.connectionVariables.map(variableMeta)) !== JSON.stringify(next.connectionVariables.map(variableMeta))) {
    auditOperation("connection_variables_update", "更新连接全局变量", {
      count: next.connectionVariables.length,
      keys: next.connectionVariables.map((item) => item.key),
      secretCount: next.connectionVariables.filter((item) => item.secret).length,
    });
  }
}

function providerMeta(provider: AIProvider) {
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    model: provider.model,
    protocol: provider.protocol,
    description: provider.description ?? "",
    hasKey: Boolean(provider.apiKeyRef),
    source: provider.source ?? "",
    sourceKey: provider.sourceKey ?? "",
    modelConfigs: provider.modelConfigs.map((config) => ({
      name: config.name,
      contextWindow: config.contextWindow,
      maxOutputTokens: config.maxOutputTokens,
      inputTypes: config.inputTypes,
      reasoningEnabled: config.reasoningEnabled,
      reasoningLevels: config.reasoningLevels.map((level) => ({ label: level.label, apiValue: level.apiValue })),
    })),
    reasoningSelections: provider.reasoningSelections ?? {},
  };
}

function variableMeta(variable: ConnectionVariable) {
  return { id: variable.id, key: variable.key, secret: variable.secret, description: variable.description ?? "", hasRef: Boolean(variable.secretRef) };
}

export function updateProxySettings(proxy: Partial<ProxySettings>) {
  const current = loadSettings();
  saveSettings({
    ...current,
    proxy: {
      ...current.proxy,
      ...proxy,
    },
  });
}

export function updateCompareSettings(compare: Partial<CompareSettings>) {
  const current = loadSettings();
  saveSettings({
    ...current,
    compare: {
      ...current.compare,
      ...compare,
    },
  });
}

export function updateUpdateSettings(update: Partial<UpdateSettings>) {
  const current = loadSettings();
  saveSettings({
    ...current,
    update: {
      ...current.update,
      ...update,
    },
  });
}

export function updateMcpDiagnosticsSettings(patch: Partial<McpDiagnosticsSettings>) {
  const current = loadSettings();
  saveSettings({
    ...current,
    mcpDiagnostics: {
      ...current.mcpDiagnostics,
      ...patch,
    },
  });
}

function newAiProviderId(): string {
  return `ai_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/** 新建或更新 AI 服务提供方（仅写元数据；API Key 由凭据库单独写入 apiKeyRef）。 */
export function upsertAIProvider(
  input: Omit<AIProvider, "id" | "protocol" | "modelConfigs"> & {
    id?: string;
    protocol?: AIProviderProtocol;
    modelConfigs?: AIModelConfig[];
    /** 兼容 CC Switch 导入与旧调用：只给模型名列表时补默认模型配置。 */
    models?: string[];
  }
): AIProvider {
  const current = loadSettings();
  const list = current.ai.providers;
  const id = input.id?.trim() || newAiProviderId();
  const prior = list.find((item) => item.id === id);
  const modelName = input.model.trim();
  let modelConfigs: AIModelConfig[];
  if (input.modelConfigs !== undefined) {
    modelConfigs = normalizeAIModelConfigs(input.modelConfigs, modelName || prior?.model || "", id);
  } else if (prior?.modelConfigs?.length) {
    modelConfigs = normalizeAIModelConfigs(prior.modelConfigs, modelName || prior.model || "", id);
  } else if (input.models !== undefined) {
    modelConfigs = normalizeAIModelConfigs(input.models.map((name) => createAIModelConfig(name)), modelName, id);
  } else {
    modelConfigs = normalizeAIModelConfigs(modelName ? [createAIModelConfig(modelName)] : [], modelName, id);
  }
  if (modelName && !modelConfigs.some((config) => config.name === modelName)) {
    modelConfigs = normalizeAIModelConfigs([...modelConfigs, createAIModelConfig(modelName)], modelName, id);
  }
  const activeModel = modelName || modelConfigs[0]?.name || "";
  const priorSelections = input.reasoningSelections ?? prior?.reasoningSelections;
  const reasoningSelections: Record<string, string> = {};
  for (const config of modelConfigs) {
    const selected = stringValue(priorSelections?.[config.name]);
    if (selected && config.reasoningLevels.some((level) => level.id === selected)) reasoningSelections[config.name] = selected;
  }
  const source = input.source ?? prior?.source;
  const sourceKey = input.sourceKey ?? prior?.sourceKey;
  const sourceAppType = input.sourceAppType ?? prior?.sourceAppType;
  const next: AIProvider = {
    id,
    name: input.name.trim() || prior?.name || activeModel || input.baseUrl.trim() || "AI 服务",
    baseUrl: input.baseUrl.trim(),
    model: activeModel,
    protocol: normalizeAIProviderProtocol(input.protocol ?? prior?.protocol),
    ...(input.description?.trim() ? { description: input.description.trim() } : {}),
    ...(input.apiKeyRef ?? prior?.apiKeyRef ? { apiKeyRef: input.apiKeyRef ?? prior?.apiKeyRef } : {}),
    modelConfigs,
    ...(Object.keys(reasoningSelections).length ? { reasoningSelections } : {}),
    ...(source ? { source } : {}),
    ...(sourceKey ? { sourceKey } : {}),
    ...(sourceAppType ? { sourceAppType } : {}),
  };
  const providers = prior ? list.map((item) => (item.id === id ? next : item)) : [...list, next];
  saveSettings({ ...current, ai: { ...current.ai, providers, activeProviderId: current.ai.activeProviderId || id } });
  return next;
}

export function deleteAIProvider(id: string): void {
  const current = loadSettings();
  const providers = current.ai.providers.filter((item) => item.id !== id);
  const activeProviderId = current.ai.activeProviderId === id ? (providers[0]?.id ?? "") : current.ai.activeProviderId;
  saveSettings({ ...current, ai: { ...current.ai, providers, activeProviderId } });
}

export function setActiveAIProvider(id: string): void {
  const current = loadSettings();
  if (id && !current.ai.providers.some((item) => item.id === id)) return;
  saveSettings({ ...current, ai: { ...current.ai, activeProviderId: id } });
}

/** 在服务内切换当前模型；只能选该服务已配置的模型。 */
export function setAIProviderActiveModel(providerId: string, modelName: string): void {
  const current = loadSettings();
  const provider = current.ai.providers.find((item) => item.id === providerId);
  if (!provider || !provider.modelConfigs.some((config) => config.name === modelName)) return;
  if (provider.model === modelName) return;
  saveSettings({
    ...current,
    ai: {
      ...current.ai,
      providers: current.ai.providers.map((item) => (item.id === providerId ? { ...item, model: modelName } : item)),
    },
  });
}

/** 为指定服务里的当前模型选择推理档位；id 为空或不存在时回退该模型第一个档位。 */
export function setAIProviderReasoningLevel(providerId: string, modelName: string, levelId: string): void {
  const current = loadSettings();
  const provider = current.ai.providers.find((item) => item.id === providerId);
  if (!provider) return;
  const config = provider.modelConfigs.find((item) => item.name === modelName) ?? provider.modelConfigs[0];
  if (!config) return;
  const level = config.reasoningLevels.find((item) => item.id === levelId) ?? config.reasoningLevels[0];
  const nextSelections = { ...(provider.reasoningSelections ?? {}) };
  if (level) nextSelections[config.name] = level.id;
  else delete nextSelections[config.name];
  const nextProvider: AIProvider = {
    ...provider,
    ...(Object.keys(nextSelections).length ? { reasoningSelections: nextSelections } : { reasoningSelections: undefined }),
  };
  saveSettings({
    ...current,
    ai: { ...current.ai, providers: current.ai.providers.map((item) => (item.id === provider.id ? nextProvider : item)) },
  });
}

/** 取当前服务/模型的推理档位与真实 API 参数值；模型关闭推理或没有档位时返回空值。 */
export function resolveAIModelReasoning(
  provider: AIProvider | null | undefined,
  modelName?: string
): { config: AIModelConfig | null; level: AIReasoningLevel | null; apiValue: string } {
  if (!provider) return { config: null, level: null, apiValue: "" };
  const name = modelName ?? provider.model;
  const config = provider.modelConfigs.find((item) => item.name === name) ?? provider.modelConfigs[0] ?? null;
  if (!config || !config.reasoningEnabled || config.reasoningLevels.length === 0) return { config, level: null, apiValue: "" };
  const selected = provider.reasoningSelections?.[config.name];
  const level = config.reasoningLevels.find((item) => item.id === selected) ?? config.reasoningLevels[0];
  return { config, level, apiValue: level?.apiValue.trim() ?? "" };
}

export function updateAISettings(
  patch: Partial<Pick<AISettings, "systemPrompt" | "temperature" | "maxTokens">> & { permissionMode?: AIPermissionMode }
): void {
  const current = loadSettings();
  saveSettings({
    ...current,
    ai: {
      ...current.ai,
      ...patch,
      ...(patch.permissionMode ? { permissionMode: normalizeAIPermissionMode(patch.permissionMode) } : {}),
    },
  });
}

export function upsertConnectionVariableMeta(input: ConnectionVariable): void {
  const current = loadSettings();
  const exists = current.connectionVariables.some((item) => item.id === input.id);
  const connectionVariables = exists
    ? current.connectionVariables.map((item) => (item.id === input.id ? input : item))
    : [...current.connectionVariables, input];
  saveSettings({ ...current, connectionVariables });
}

export function deleteConnectionVariableMeta(id: string): void {
  const current = loadSettings();
  saveSettings({ ...current, connectionVariables: current.connectionVariables.filter((item) => item.id !== id) });
}

export function updateStartupSettings(startup: Partial<StartupSettings>) {
  const current = loadSettings();
  saveSettings({
    ...current,
    startup: {
      ...current.startup,
      ...startup,
    },
  });
}

/** r110 重复检查设置：数组字段（ignoredKeyPatterns）调用方传整份，布尔用 patch。 */
export function updateDuplicateCheckSettings(patch: Partial<DuplicateCheckSettings>) {
  const current = loadSettings();
  saveSettings({
    ...current,
    duplicateCheck: {
      ...current.duplicateCheck,
      ...patch,
    },
  });
}

/** 忽略键规则设置（对比 / 矩阵共用）的通用 patch；业务操作建议优先用下面的预设专用 helper。 */
export function updateIgnoreKeySettings(patch: Partial<IgnoreKeySettings>) {
  const current = loadSettings();
  saveSettings({
    ...current,
    ignoreKeyRules: {
      ...current.ignoreKeyRules,
      ...patch,
    },
  });
}

function newIgnorePresetId(): string {
  return `preset_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function newPresetRuleId(): string {
  return `ignore_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function uniquePresetName(baseName: string, presets: IgnoreKeyPreset[], excludeId?: string): string {
  const trimmedBase = baseName.trim().slice(0, MAX_IGNORE_PRESET_NAME_LENGTH) || "新预设";
  const taken = new Set(presets.filter((p) => p.id !== excludeId).map((p) => p.name.trim().toLowerCase()));
  if (!taken.has(trimmedBase.toLowerCase())) return trimmedBase;
  let n = 2;
  while (taken.has(`${trimmedBase} ${n}`.toLowerCase())) n += 1;
  return `${trimmedBase} ${n}`.slice(0, MAX_IGNORE_PRESET_NAME_LENGTH);
}

/** 新建预设：名称重复时自动追加 " 2" / " 3"；返回创建出来的预设（已持久化）。 */
export function createIgnoreKeyPreset(input: { name: string; description?: string; rules?: IgnoreKeyRule[] }): IgnoreKeyPreset {
  const current = loadSettings();
  const presets = current.ignoreKeyRules.presets;
  const preset: IgnoreKeyPreset = {
    id: newIgnorePresetId(),
    name: uniquePresetName(input.name, presets),
    ...(input.description?.trim() ? { description: input.description.trim() } : {}),
    rules: normalizeIgnoreRules(input.rules ?? [], "preset-rule"),
  };
  saveSettings({ ...current, ignoreKeyRules: { ...current.ignoreKeyRules, presets: [...presets, preset] } });
  return preset;
}

export function renameIgnoreKeyPreset(id: string, name: string): boolean {
  const current = loadSettings();
  const trimmed = name.trim().slice(0, MAX_IGNORE_PRESET_NAME_LENGTH);
  if (!trimmed) return false;
  const target = current.ignoreKeyRules.presets.find((p) => p.id === id);
  if (!target) return false;
  if (current.ignoreKeyRules.presets.some((p) => p.id !== id && p.name.trim().toLowerCase() === trimmed.toLowerCase())) return false;
  saveSettings({
    ...current,
    ignoreKeyRules: { ...current.ignoreKeyRules, presets: current.ignoreKeyRules.presets.map((p) => (p.id === id ? { ...p, name: trimmed } : p)) },
  });
  return true;
}

export function setIgnoreKeyPresetDescription(id: string, description: string): void {
  const current = loadSettings();
  saveSettings({
    ...current,
    ignoreKeyRules: {
      ...current.ignoreKeyRules,
      presets: current.ignoreKeyRules.presets.map((p) => (p.id === id ? { ...p, description: description.trim() || undefined } : p)),
    },
  });
}

/** 覆盖某预设的整份规则（规则清洗/去重后保存）。 */
export function setIgnoreKeyPresetRules(id: string, rules: IgnoreKeyRule[]): void {
  const current = loadSettings();
  if (!current.ignoreKeyRules.presets.some((p) => p.id === id)) return;
  const clean = normalizeIgnoreRules(rules, "preset-rule");
  saveSettings({
    ...current,
    ignoreKeyRules: { ...current.ignoreKeyRules, presets: current.ignoreKeyRules.presets.map((p) => (p.id === id ? { ...p, rules: clean } : p)) },
  });
}

/** 复制预设（规则也换成新 id，副本不继承 builtIn / 默认引用）。 */
export function duplicateIgnoreKeyPreset(id: string): IgnoreKeyPreset | null {
  const current = loadSettings();
  const source = current.ignoreKeyRules.presets.find((p) => p.id === id);
  if (!source) return null;
  const copy: IgnoreKeyPreset = {
    id: newIgnorePresetId(),
    name: uniquePresetName(`${source.name} 副本`, current.ignoreKeyRules.presets),
    ...(source.description ? { description: source.description } : {}),
    rules: source.rules.map((rule) => ({ ...rule, id: newPresetRuleId() })),
  };
  saveSettings({ ...current, ignoreKeyRules: { ...current.ignoreKeyRules, presets: [...current.ignoreKeyRules.presets, copy] } });
  return copy;
}

/** 删除预设：内置默认方案拒绝删除；被删项若为全局默认则回退内置默认；active 指向它则回到自动模式。 */
export function deleteIgnoreKeyPreset(id: string): { deleted: boolean; reason?: "missing" | "builtin" } {
  const current = loadSettings();
  const target = current.ignoreKeyRules.presets.find((p) => p.id === id);
  if (!target) return { deleted: false, reason: "missing" };
  if (target.builtIn || id === DEFAULT_IGNORE_PRESET_ID) return { deleted: false, reason: "builtin" };
  const presets = current.ignoreKeyRules.presets.filter((p) => p.id !== id);
  const fallback = presets.find((p) => p.id === DEFAULT_IGNORE_PRESET_ID) ?? presets.find((p) => p.builtIn) ?? presets[0];
  const defaultPresetId = current.ignoreKeyRules.defaultPresetId === id ? (fallback?.id ?? DEFAULT_IGNORE_PRESET_ID) : current.ignoreKeyRules.defaultPresetId;
  const activePresetId = current.ignoreKeyRules.activePresetId === id ? "" : current.ignoreKeyRules.activePresetId;
  saveSettings({ ...current, ignoreKeyRules: { ...current.ignoreKeyRules, presets, defaultPresetId, activePresetId } });
  return { deleted: true };
}

export function setGlobalDefaultIgnorePreset(id: string): boolean {
  const current = loadSettings();
  if (!current.ignoreKeyRules.presets.some((p) => p.id === id)) return false;
  saveSettings({ ...current, ignoreKeyRules: { ...current.ignoreKeyRules, defaultPresetId: id } });
  return true;
}

/** activePresetId 传 "" 表示跟随连接默认；传非空必须指向存在预设。 */
export function setActiveIgnorePreset(id: string): boolean {
  const current = loadSettings();
  if (id && !current.ignoreKeyRules.presets.some((p) => p.id === id)) return false;
  if (current.ignoreKeyRules.activePresetId === id) return true;
  saveSettings({ ...current, ignoreKeyRules: { ...current.ignoreKeyRules, activePresetId: id } });
  return true;
}

/**
 * 往指定预设添加规则：同 (pattern, onlyDataId) 已存在时——已启用返回 duplicate；原来停用则重新启用并返回 enabled。
 * 成功新增返回 added 和规则本体。
 */
export function addRuleToIgnorePreset(
  presetId: string,
  input: { pattern: string; onlyDataId?: string; reason?: string; enabled?: boolean }
): { status: "added" | "enabled" | "duplicate" | "missing-preset"; rule?: IgnoreKeyRule } {
  const current = loadSettings();
  const preset = current.ignoreKeyRules.presets.find((p) => p.id === presetId);
  if (!preset) return { status: "missing-preset" };
  const pattern = input.pattern.trim();
  const onlyDataId = (input.onlyDataId ?? "").trim();
  if (!pattern) return { status: "duplicate" };
  const existing = preset.rules.find((r) => r.pattern.trim() === pattern && r.onlyDataId.trim() === onlyDataId);
  if (existing) {
    if (existing.enabled) return { status: "duplicate", rule: existing };
    const enabledRule = { ...existing, enabled: true, ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}) };
    const rules = preset.rules.map((r) => (r.id === existing.id ? enabledRule : r));
    saveSettings({ ...current, ignoreKeyRules: { ...current.ignoreKeyRules, presets: current.ignoreKeyRules.presets.map((p) => (p.id === presetId ? { ...p, rules } : p)) } });
    return { status: "enabled", rule: enabledRule };
  }
  const rule: IgnoreKeyRule = {
    id: newPresetRuleId(),
    pattern,
    onlyDataId,
    reason: (input.reason ?? "").trim(),
    enabled: input.enabled !== false,
  };
  saveSettings({
    ...current,
    ignoreKeyRules: {
      ...current.ignoreKeyRules,
      presets: current.ignoreKeyRules.presets.map((p) => (p.id === presetId ? { ...p, rules: [...p.rules, rule] } : p)),
    },
  });
  return { status: "added", rule };
}

function normalizeIgnoreRules(rawRules: unknown, idPrefix: string): IgnoreKeyRule[] {
  if (!Array.isArray(rawRules)) return [];
  const seen = new Set<string>();
  const out: IgnoreKeyRule[] = [];
  rawRules.forEach((raw, index) => {
    if (!raw || typeof raw !== "object") return;
    const rule = raw as Partial<IgnoreKeyRule>;
    const pattern = typeof rule.pattern === "string" ? rule.pattern.trim() : "";
    if (!pattern) return;
    const onlyDataId = typeof rule.onlyDataId === "string" ? rule.onlyDataId.trim() : "";
    const dedupeKey = `${pattern}\u0000${onlyDataId}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    out.push({
      id: typeof rule.id === "string" && rule.id.trim() ? rule.id : `${idPrefix}-${index + 1}`,
      pattern,
      onlyDataId,
      reason: typeof rule.reason === "string" ? rule.reason.trim() : "",
      enabled: typeof rule.enabled === "boolean" ? rule.enabled : true,
    });
  });
  return out;
}

function normalizeIgnorePreset(raw: unknown, index: number, seenIds: Set<string>, seenNames: Set<string>): IgnoreKeyPreset | null {
  if (!raw || typeof raw !== "object") return null;
  const input = raw as Partial<IgnoreKeyPreset>;
  let id = typeof input.id === "string" && input.id.trim() ? input.id.trim() : `preset-${index + 1}`;
  while (seenIds.has(id)) id = `${id}-${index + 1}`;
  seenIds.add(id);
  const baseName = (typeof input.name === "string" ? input.name.trim() : "").slice(0, MAX_IGNORE_PRESET_NAME_LENGTH) || `预设 ${index + 1}`;
  let name = baseName;
  let n = 2;
  while (seenNames.has(name.toLowerCase())) name = `${baseName} ${n++}`.slice(0, MAX_IGNORE_PRESET_NAME_LENGTH);
  seenNames.add(name.toLowerCase());
  const description = typeof input.description === "string" ? input.description.trim() : "";
  return {
    id,
    name,
    ...(description ? { description } : {}),
    rules: normalizeIgnoreRules(input.rules, "ignore-key"),
    ...(input.builtIn === true || id === DEFAULT_IGNORE_PRESET_ID ? { builtIn: true } : {}),
  };
}

function normalizeIgnoreKeySettings(input: unknown): IgnoreKeySettings {
  const raw = (input && typeof input === "object" ? input : {}) as Partial<IgnoreKeySettings> & { rules?: unknown };
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  let presets: IgnoreKeyPreset[] = [];
  if (Array.isArray(raw.presets)) {
    raw.presets.forEach((item, index) => {
      const preset = normalizeIgnorePreset(item, index, seenIds, seenNames);
      if (preset) presets.push(preset);
    });
  }
  if (presets.length === 0) {
    // 旧版单份 ignoreKeyRules.rules → 无损迁入「我的规则」；旧版为空则建立内置默认方案。
    const legacyRules = normalizeIgnoreRules(raw.rules, "ignore-key");
    if (legacyRules.length > 0) {
      presets = [{ id: "preset-migrated", name: "我的规则", description: "从旧版忽略键规则迁移", rules: legacyRules }];
    } else {
      presets = [{ id: DEFAULT_IGNORE_PRESET_ID, name: DEFAULT_IGNORE_PRESET_NAME, rules: [], builtIn: true }];
    }
  }
  const ids = new Set(presets.map((p) => p.id));
  const rawDefault = typeof raw.defaultPresetId === "string" ? raw.defaultPresetId : "";
  const defaultPresetId = ids.has(rawDefault)
    ? rawDefault
    : ids.has(DEFAULT_IGNORE_PRESET_ID)
      ? DEFAULT_IGNORE_PRESET_ID
      : presets.find((p) => p.builtIn)?.id ?? presets[0].id;
  const rawActive = typeof raw.activePresetId === "string" ? raw.activePresetId : "";
  const activePresetId = rawActive && ids.has(rawActive) ? rawActive : "";
  return {
    presets,
    defaultPresetId,
    activePresetId,
    showIgnored: boolValue(raw.showIgnored, defaults.ignoreKeyRules.showIgnored),
  };
}

function normalizeAIModelConfigs(raw: unknown, activeModel: string, providerId: string): AIModelConfig[] {
  const result: AIModelConfig[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  if (Array.isArray(raw)) {
    raw.forEach((entry, index) => {
      if (!entry || typeof entry !== "object") return;
      const item = entry as Partial<AIModelConfig>;
      const name = stringValue(item.name).trim();
      if (!name || seenNames.has(name)) return;
      seenNames.add(name);
      let id = stringValue(item.id).trim() || `model_${providerId}_${index}`;
      if (seenIds.has(id)) id = `model_${providerId}_${index}_${Math.random().toString(36).slice(2, 6)}`;
      seenIds.add(id);
      const rawInputs = Array.isArray(item.inputTypes) ? item.inputTypes : [];
      const inputTypes = Array.from(
        new Set(rawInputs.filter((value): value is AIModelInputType => value === "text" || value === "image"))
      );
      if (inputTypes.length === 0) inputTypes.push("text");
      const levels: AIReasoningLevel[] = [];
      const seenLevelIds = new Set<string>();
      if (Array.isArray(item.reasoningLevels)) {
        item.reasoningLevels.slice(0, 24).forEach((level, levelIndex) => {
          if (!level || typeof level !== "object") return;
          const label = stringValue((level as AIReasoningLevel).label).trim();
          if (!label) return;
          let levelId = stringValue((level as AIReasoningLevel).id).trim() || `level_${levelIndex}`;
          if (seenLevelIds.has(levelId)) levelId = `level_${levelIndex}_${Math.random().toString(36).slice(2, 5)}`;
          seenLevelIds.add(levelId);
          levels.push({ id: levelId, label, apiValue: stringValue((level as AIReasoningLevel).apiValue).trim() });
        });
      }
      result.push({
        id,
        name,
        contextWindow: stringValue(item.contextWindow).trim(),
        maxOutputTokens: stringValue(item.maxOutputTokens).trim(),
        inputTypes,
        reasoningEnabled: item.reasoningEnabled !== false,
        reasoningLevels: levels,
      });
    });
  }
  if (result.length === 0) {
    const name = activeModel.trim();
    if (name) result.push({ ...createAIModelConfig(name), id: `model_${providerId}_0` });
  }
  return result;
}

function normalizeSettings(value: unknown): AppSettings {
  const input = value as Partial<AppSettings>;
  const rawAi = (input?.ai && typeof input.ai === "object" ? input.ai : {}) as Partial<AISettings>;
  const providers = Array.isArray(rawAi.providers)
    ? rawAi.providers
        .filter((item): item is AIProvider => !!item && typeof item === "object" && typeof item.id === "string" && typeof item.baseUrl === "string")
        .map((item) => {
          const raw = item as AIProvider & { models?: unknown };
          const legacyModels = Array.isArray(raw.models)
            ? raw.models.filter((name): name is string => typeof name === "string" && name.trim() !== "").map((name) => name.trim())
            : [];
          const model = stringValue(item.model).trim() || legacyModels[0] || "";
          let configs = normalizeAIModelConfigs(item.modelConfigs, model, item.id);
          if ((!Array.isArray(item.modelConfigs) || item.modelConfigs.length === 0) && legacyModels.length > 0) {
            const missing = legacyModels.filter((name) => !configs.some((config) => config.name === name));
            configs = [...configs, ...missing.map((name, index) => ({ ...createAIModelConfig(name), id: `model_${item.id}_legacy_${index}` }))];
          } else if (model && !configs.some((config) => config.name === model)) {
            configs = [...configs, { ...createAIModelConfig(model), id: `model_${item.id}_active` }];
          }
          if (!model && configs[0]) configs = [configs[0], ...configs.slice(1)];
          const selections: Record<string, string> = {};
          const rawSelections = item.reasoningSelections && typeof item.reasoningSelections === "object" ? item.reasoningSelections : {};
          for (const config of configs) {
            const selected = stringValue(rawSelections[config.name]);
            if (selected && config.reasoningLevels.some((level) => level.id === selected)) selections[config.name] = selected;
          }
          return {
            id: item.id,
            name: stringValue(item.name) || item.id,
            baseUrl: stringValue(item.baseUrl),
            model: model || configs[0]?.name || "",
            protocol: normalizeAIProviderProtocol(item.protocol),
            ...(stringValue(item.description) ? { description: stringValue(item.description) } : {}),
            ...(item.apiKeyRef ? { apiKeyRef: item.apiKeyRef } : {}),
            modelConfigs: configs,
            ...(Object.keys(selections).length ? { reasoningSelections: selections } : {}),
            ...(item.source === "cc-switch" ? { source: "cc-switch" as const } : {}),
            ...(stringValue(item.sourceKey) ? { sourceKey: stringValue(item.sourceKey) } : {}),
            ...(stringValue(item.sourceAppType) ? { sourceAppType: stringValue(item.sourceAppType) } : {}),
          };
        })
    : [];
  const rawVariables = Array.isArray(input?.connectionVariables) ? input.connectionVariables : [];
  const seenVariableKeys = new Set<string>();
  const connectionVariables: ConnectionVariable[] = [];
  for (const raw of rawVariables) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Partial<ConnectionVariable>;
    const key = stringValue(item.key).trim();
    if (!key || seenVariableKeys.has(key)) continue;
    seenVariableKeys.add(key);
    const secret = item.secret === true;
    connectionVariables.push({
      id: stringValue(item.id) || `var_${Math.random().toString(36).slice(2, 8)}`,
      key,
      value: secret ? "" : stringValue(item.value),
      secret,
      ...(secret && item.secretRef ? { secretRef: item.secretRef } : {}),
      ...(stringValue(item.description) ? { description: stringValue(item.description) } : {}),
    });
  }
  return {
    proxy: {
      httpProxy: stringValue(input?.proxy?.httpProxy),
      httpsProxy: stringValue(input?.proxy?.httpsProxy),
      noProxy: stringValue(input?.proxy?.noProxy),
    },
    mcpDiagnostics: {
      enabled: boolValue(input?.mcpDiagnostics?.enabled, false),
      bind: stringValue(input?.mcpDiagnostics?.bind) || "127.0.0.1",
      port: numberValue(input?.mcpDiagnostics?.port, 17890),
      permission: stringValue(input?.mcpDiagnostics?.permission) || "readonly",
      token: stringValue(input?.mcpDiagnostics?.token),
      allowedConnectionIds: Array.isArray(input?.mcpDiagnostics?.allowedConnectionIds)
        ? (input!.mcpDiagnostics!.allowedConnectionIds as unknown[]).filter((item): item is string => typeof item === "string")
        : [],
      restrictConnections: boolValue(input?.mcpDiagnostics?.restrictConnections, false),
    },
    update: {
      skipVersion: stringValue(input?.update?.skipVersion),
      lastCheckAt: stringValue(input?.update?.lastCheckAt),
      lastSeenVersion: stringValue(input?.update?.lastSeenVersion),
      includePrerelease: boolValue(input?.update?.includePrerelease, false),
    },
    compare: {
      sortConnections: boolValue(input?.compare?.sortConnections, defaults.compare.sortConnections),
      sortNamespaces: boolValue(input?.compare?.sortNamespaces, defaults.compare.sortNamespaces),
    },
    startup: {
      lastOpenedVersion: stringValue(input?.startup?.lastOpenedVersion),
      lastShownWelcomeVersion: stringValue(input?.startup?.lastShownWelcomeVersion),
      lastShownChangelogVersion: stringValue(input?.startup?.lastShownChangelogVersion),
    },
    ignoreKeyRules: normalizeIgnoreKeySettings(input?.ignoreKeyRules),
    // 旧文档没有这一节：全部落到默认值（两判据开、忽略清单空），不动 schemaVersion。
    duplicateCheck: {
      keyDupEnabled: boolValue(input?.duplicateCheck?.keyDupEnabled, defaults.duplicateCheck.keyDupEnabled),
      exactBodyEnabled: boolValue(input?.duplicateCheck?.exactBodyEnabled, defaults.duplicateCheck.exactBodyEnabled),
      ignoredKeyPatterns: Array.isArray(input?.duplicateCheck?.ignoredKeyPatterns)
        ? input.duplicateCheck.ignoredKeyPatterns.filter((p): p is string => typeof p === "string")
        : [],
    },
    ai: {
      providers,
      activeProviderId: providers.some((item) => item.id === rawAi.activeProviderId) ? stringValue(rawAi.activeProviderId) : "",
      systemPrompt: stringValue(rawAi.systemPrompt) || defaults.ai.systemPrompt,
      temperature: Math.min(2, Math.max(0, typeof rawAi.temperature === "number" && Number.isFinite(rawAi.temperature) ? rawAi.temperature : defaults.ai.temperature)),
      maxTokens: Math.min(8192, Math.max(1, Math.round(typeof rawAi.maxTokens === "number" && Number.isFinite(rawAi.maxTokens) ? rawAi.maxTokens : defaults.ai.maxTokens))),
      permissionMode: normalizeAIPermissionMode(rawAi.permissionMode),
    },
    connectionVariables,
  };
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function boolValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}
