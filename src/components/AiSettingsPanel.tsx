import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ChangeEvent, FormEvent, KeyboardEvent } from "react";
import {
  importCCSwitchProviders,
  listAIModels,
  scanCCSwitchProviders,
  testAIConnection,
  type AIModelOption,
  type CCSwitchProvider,
  type CCSwitchScanResult,
} from "../api/ai";
import { deleteStoredSecret, resolveSecret, writeAndVerifySecret, type StoredSecretPointer } from "../lib/credentialSecrets";
import { useDialogFocus } from "../lib/useDialogFocus";
import { errorText } from "../lib/errorText";
import { EscapePriority, useEscape } from "../lib/useEscape";
import { useOverlayDismiss } from "../lib/useOverlayDismiss";
import { useTranslation } from "../i18n";
import { useSettings } from "../lib/useSettings";
import {
  createAIModelConfig,
  deleteAIProvider,
  loadSettings,
  normalizeAIProviderProtocol,
  resolveAIModelReasoning,
  setActiveAIProvider,
  updateAISettings,
  upsertAIProvider,
  type AIModelConfig,
  type AIModelInputType,
  type AIProvider,
  type AIProviderProtocol,
} from "../store/settings";
import { maskBaseUrl, protocolLabel, sourceAppLabel } from "./AiAssistantView";
import PasswordField from "./PasswordField";
import CopyButton from "./CopyButton";
import "./AiAssistantView.css";

const MAX_REASONING_LEVELS = 24;

function hasValidBaseUrlShape(value: string): boolean {
  return /^https?:\/\/[^\s]+$/i.test(value.trim());
}

/** 接口协议的下拉选项（值与 Go 侧 apiFormat 一一对应）。 */
const PROTOCOL_OPTIONS: readonly AIProviderProtocol[] = ["openai-chat", "openai-responses", "anthropic"];

function modelInputTypeLabel(t: (key: string) => string, type: AIModelInputType): string {
  return type === "image" ? t("ai.settings.inputImage") : t("ai.settings.inputText");
}

let reasoningLevelSeq = 0;
function nextReasoningLevelId(): string {
  reasoningLevelSeq += 1;
  return `level_${Date.now().toString(36)}_${reasoningLevelSeq}`;
}

function cloneModelConfig(config: AIModelConfig): AIModelConfig {
  return {
    ...config,
    inputTypes: [...config.inputTypes],
    reasoningLevels: config.reasoningLevels.map((level) => ({ ...level })),
  };
}

/* ────────────────────────────── 服务配置弹层 ────────────────────────────── */

interface ProviderFormState {
  name: string;
  baseUrl: string;
  /** 当前选中的模型名（与 activeModelId 对应配置的 name 保持同步）。 */
  model: string;
  apiKey: string;
  description: string;
  protocol: AIProviderProtocol;
  modelConfigs: AIModelConfig[];
  activeModelId: string;
}

function emptyProviderForm(): ProviderFormState {
  const modelConfig = createAIModelConfig("");
  return {
    name: "",
    baseUrl: "",
    model: "",
    apiKey: "",
    description: "",
    protocol: "openai-chat",
    modelConfigs: [modelConfig],
    activeModelId: modelConfig.id,
  };
}

function formFromProvider(provider: AIProvider | null | undefined): ProviderFormState {
  if (!provider) return emptyProviderForm();
  const sourceConfigs = provider.modelConfigs?.length ? provider.modelConfigs.map(cloneModelConfig) : [createAIModelConfig(provider.model)];
  const activeConfig = sourceConfigs.find((config) => config.name === provider.model) ?? sourceConfigs[0]!;
  return {
    name: provider.name,
    baseUrl: provider.baseUrl,
    model: activeConfig.name,
    apiKey: "",
    description: provider.description ?? "",
    protocol: provider.protocol ?? "openai-chat",
    modelConfigs: sourceConfigs,
    activeModelId: activeConfig.id,
  };
}

function activeModelConfigOf(form: ProviderFormState): AIModelConfig | null {
  return form.modelConfigs.find((config) => config.id === form.activeModelId) ?? form.modelConfigs[0] ?? null;
}

interface ConnectionTestResult {
  ok: boolean;
  text: string;
  model?: string;
  durationMs?: number;
}

interface ParamsFormState {
  systemPrompt: string;
  temperature: string;
  maxTokens: string;
}

type AiSettingsMode = "providers" | "params";

interface AiSettingsPanelProps {
  /** 设置写入后的可选回调（内嵌使用时由 useSettings 订阅刷新，无需外部驱动）。 */
  onChanged?: () => void;
}

interface AiParamsPanelProps {
  params: ParamsFormState;
  paramsError: string;
  paramsNotice: string;
  onParamChange: (field: keyof ParamsFormState, value: string) => void;
  onSubmitParams: (event: FormEvent<HTMLFormElement>) => void;
}

/** AI 参数面板（受控）：只承载全局对话参数（系统提示词 / 温度 / 最大输出 Token），状态由外层持有以便切页签不丢。 */
function AiParamsPanel({ params, paramsError, paramsNotice, onParamChange, onSubmitParams }: AiParamsPanelProps) {
  const { t } = useTranslation();
  return (
    <form className="ai-params-pane" onSubmit={onSubmitParams} noValidate>
      <p className="ai-params-desc">{t("ai.params.desc")}</p>
      <label className="field ai-field">
        <span>{t("ai.params.systemPrompt")}</span>
        <textarea
          className="field-input ai-params-prompt"
          name="systemPrompt"
          rows={5}
          data-dialog-autofocus=""
          value={params.systemPrompt}
          onChange={(event) => onParamChange("systemPrompt", event.target.value)}
          placeholder={t("ai.params.systemPromptPlaceholder")}
        />
        <span className="field-hint">{t("ai.params.systemPromptHint")}</span>
      </label>
      <div className="ai-form-grid">
        <label className="field ai-field">
          <span>{t("ai.params.temperature")}</span>
          <input
            className="field-input"
            name="temperature"
            type="number"
            min={0}
            max={2}
            step={0.1}
            inputMode="decimal"
            value={params.temperature}
            onChange={(event) => onParamChange("temperature", event.target.value)}
          />
          <span className="field-hint">{t("ai.params.temperatureHint")}</span>
        </label>
        <label className="field ai-field">
          <span>{t("ai.params.maxTokens")}</span>
          <input
            className="field-input"
            name="maxTokens"
            type="number"
            min={1}
            max={8192}
            step={1}
            inputMode="numeric"
            value={params.maxTokens}
            onChange={(event) => onParamChange("maxTokens", event.target.value)}
          />
          <span className="field-hint">{t("ai.params.maxTokensHint")}</span>
        </label>
      </div>
      {paramsError && (
        <div className="ai-form-error" role="alert">
          {paramsError}
        </div>
      )}
      {paramsNotice && (
        <div className="ai-form-notice" role="status">
          {paramsNotice}
        </div>
      )}
      <div className="ai-form-actions">
        <button type="submit" className="btn btn-primary btn-sm ai-params-save-btn">
          {t("ai.params.save")}
        </button>
      </div>
    </form>
  );
}

interface ModelPickerRow {
  id: string;
  name?: string;
  added: boolean;
}

function buildModelPickerRows(upstreamModels: AIModelOption[], existingConfigs: AIModelConfig[]): ModelPickerRow[] {
  const existingNames = new Set(existingConfigs.map((config) => config.name.trim()).filter(Boolean));
  const seen = new Set<string>();
  const rows: ModelPickerRow[] = [];
  for (const option of upstreamModels) {
    const id = (option?.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof option.name === "string" ? option.name.trim() : "";
    rows.push({ id, ...(name && name !== id ? { name } : {}), added: existingNames.has(id) });
  }
  // 已添加但上游未返回的自定义模型追加在后，保留「已添加」标记并默认选中，避免静默丢失。
  for (const config of existingConfigs) {
    const id = config.name.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    rows.push({ id, added: true });
  }
  return rows;
}

interface AiModelPickerModalProps {
  upstreamModels: AIModelOption[];
  existingConfigs: AIModelConfig[];
  onCancel: () => void;
  onConfirm: (orderedIds: string[]) => void;
}

/**
 * 「选择模型」弹层（DSH 风格）：搜索只过滤可见行，全选只作用于当前可见行；
 * 隐藏行的勾选状态保留。取消/X/Esc/遮罩只关闭弹窗，不改父级 modelConfigs。
 */
function AiModelPickerModal({ upstreamModels, existingConfigs, onCancel, onConfirm }: AiModelPickerModalProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(() => new Set(existingConfigs.map((config) => config.name.trim()).filter(Boolean)));

  useDialogFocus({ active: true, containerRef: dialogRef });
  useEscape(true, onCancel, EscapePriority.overlay);
  const overlayDismiss = useOverlayDismiss(onCancel);

  const rows = buildModelPickerRows(upstreamModels, existingConfigs);
  const normalizedQuery = query.trim().toLowerCase();
  const visibleRows = normalizedQuery
    ? rows.filter((row) => row.id.toLowerCase().includes(normalizedQuery) || (row.name ?? "").toLowerCase().includes(normalizedQuery))
    : rows;
  const allVisibleSelected = visibleRows.length > 0 && visibleRows.every((row) => selected.has(row.id));
  const someVisibleSelected = visibleRows.some((row) => selected.has(row.id));

  function toggleRow(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAllVisible() {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const row of visibleRows) next.delete(row.id);
      } else {
        for (const row of visibleRows) next.add(row.id);
      }
      return next;
    });
  }

  function confirmSelection() {
    const orderedIds = rows.filter((row) => selected.has(row.id)).map((row) => row.id);
    if (orderedIds.length === 0) return;
    onConfirm(orderedIds);
  }

  return (
    <div className="modal-overlay ai-model-picker-overlay" {...overlayDismiss}>
      <div
        ref={dialogRef}
        className="modal ai-model-picker-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <h3 id={titleId}>{t("ai.models.pickerTitle")}</h3>
          <button type="button" className="modal-x ai-model-picker-close" aria-label={t("ai.models.close")} onClick={onCancel}>
            ×
          </button>
        </div>
        <div className="modal-body ai-model-picker-body">
          <p className="ai-model-picker-desc">{t("ai.models.pickerDesc")}</p>
          <div className="ai-model-picker-toolbar">
            <input
              type="search"
              className="field-input ai-model-picker-search"
              name="ai-model-search"
              autoComplete="off"
              spellCheck={false}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("ai.models.searchPlaceholder")}
              aria-label={t("ai.models.search")}
              data-dialog-autofocus=""
            />
            <label className="ai-model-picker-select-all">
              <input
                type="checkbox"
                name="ai-model-picker-select-all"
                checked={allVisibleSelected}
                disabled={visibleRows.length === 0}
                ref={(element) => {
                  if (element) element.indeterminate = someVisibleSelected && !allVisibleSelected;
                }}
                onChange={toggleAllVisible}
              />
              <span>{t("ai.models.selectAll")}</span>
            </label>
          </div>
          {visibleRows.length === 0 ? (
            <div className="ai-model-picker-empty" role="status">
              {rows.length === 0 ? t("ai.models.empty") : t("ai.models.noMatch")}
            </div>
          ) : (
            <div className="ai-model-picker-list" role="group" aria-label={t("ai.models.pickerListAria")}>
              {visibleRows.map((row) => (
                <label key={row.id} className={`ai-model-picker-row${selected.has(row.id) ? " is-selected" : ""}`} data-model-id={row.id}>
                  <input
                    type="checkbox"
                    className="ai-model-picker-check"
                    name="ai-model-picker-option"
                    value={row.id}
                    checked={selected.has(row.id)}
                    aria-label={t("ai.models.selectModelAria", { name: row.id })}
                    onChange={() => toggleRow(row.id)}
                  />
                  <span className="ai-model-picker-row-main">
                    <span className="ai-model-picker-model-id">{row.id}</span>
                    {row.name && <span className="ai-model-picker-model-name">{row.name}</span>}
                  </span>
                  {row.added && <span className="ai-model-picker-added">{t("ai.models.addedBadge")}</span>}
                </label>
              ))}
            </div>
          )}
        </div>
        <div className="modal-footer ai-model-picker-footer">
          {selected.size === 0 && (
            <span className="ai-model-picker-hint" role="status">
              {t("ai.models.selectAtLeastOne")}
            </span>
          )}
          <span className="ai-model-picker-spacer" />
          <button type="button" className="btn btn-ghost btn-sm ai-model-picker-cancel-btn" onClick={onCancel}>
            {t("ai.models.cancel")}
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm ai-model-picker-confirm-btn"
            disabled={selected.size === 0}
            onClick={confirmSelection}
          >
            {t("ai.models.updateList")}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function AiSettingsPanel({ onChanged }: AiSettingsPanelProps) {
  const { t } = useTranslation();
  const { ai } = useSettings();
  const tabsBaseId = useId();
  const providersTabId = `${tabsBaseId}-providers-tab`;
  const providersPanelId = `${tabsBaseId}-providers-panel`;
  const paramsTabId = `${tabsBaseId}-params-tab`;
  const paramsPanelId = `${tabsBaseId}-params-panel`;
  const providersTabRef = useRef<HTMLButtonElement>(null);
  const paramsTabRef = useRef<HTMLButtonElement>(null);

  const initialProvider = ai.providers.find((item) => item.id === ai.activeProviderId) ?? ai.providers[0] ?? null;
  const initialFormRef = useRef<ProviderFormState | null>(null);
  if (initialFormRef.current === null) initialFormRef.current = formFromProvider(initialProvider);
  const initialForm = initialFormRef.current;

  const [mode, setMode] = useState<AiSettingsMode>("providers");
  const [selectedId, setSelectedId] = useState<string | null>(() => initialProvider?.id ?? null);
  const [form, setForm] = useState<ProviderFormState>(() => initialForm);
  const [expandedModelIds, setExpandedModelIds] = useState<Set<string>>(() => {
    const firstId = initialForm.modelConfigs[0]?.id;
    return new Set(firstId ? [firstId] : []);
  });
  const [fetchingModels, setFetchingModels] = useState(false);
  const fetchingModelsRef = useRef(false);
  const fetchModelsSeqRef = useRef(0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerUpstreamModels, setPickerUpstreamModels] = useState<AIModelOption[]>([]);
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [deleteWarning, setDeleteWarning] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  // 参数表单状态由设置弹层持有：在「AI 配置 / AI 参数」两个页签间切换时不丢未保存输入。
  const [params, setParams] = useState<ParamsFormState>(() => ({
    systemPrompt: ai.systemPrompt,
    temperature: String(ai.temperature),
    maxTokens: String(ai.maxTokens),
  }));
  const [paramsError, setParamsError] = useState("");
  const [paramsNotice, setParamsNotice] = useState("");

  const selectedProvider = selectedId ? (ai.providers.find((item) => item.id === selectedId) ?? null) : null;
  const apiKeyLoadSeqRef = useRef(0);
  const loadedApiKeyRef = useRef("");
  const apiKeyTouchedRef = useRef(false);

  /** 回显系统凭据库中的已保存 Key：仅进入密码框供查看/复制/复用，不写设置或日志。 */
  const applyProviderApiKey = useCallback(
    async (provider: AIProvider | null) => {
      const seq = ++apiKeyLoadSeqRef.current;
      apiKeyTouchedRef.current = false;
      loadedApiKeyRef.current = "";
      if (!provider?.apiKeyRef) return;
      try {
        const key = await resolveSecret(provider.apiKeyRef);
        if (seq !== apiKeyLoadSeqRef.current) return;
        loadedApiKeyRef.current = key;
        if (!apiKeyTouchedRef.current) {
          setForm((prev) => ({ ...prev, apiKey: key }));
        }
      } catch (e) {
        if (seq !== apiKeyLoadSeqRef.current) return;
        setFormError(t("ai.settings.apiKeyReadFailed", { error: errorText(e) }));
      }
    },
    [t]
  );

  useEffect(() => {
    void applyProviderApiKey(initialProvider);
    return () => {
      apiKeyLoadSeqRef.current += 1;
    };
    // 初始服务只在水合后读取一次；后续切换由 selectProvider 等显式调用。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const isConfirmingDelete = !!selectedProvider && confirmDeleteId === selectedProvider.id;

  useEffect(
    () => () => {
      fetchModelsSeqRef.current += 1;
    },
    []
  );

  function updateField(field: "name" | "baseUrl" | "apiKey" | "description") {
    return (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const value = event.target.value;
      setForm((prev) => ({ ...prev, [field]: value }));
    };
  }

  function handleProtocolChange(event: ChangeEvent<HTMLSelectElement>) {
    const protocol = normalizeAIProviderProtocol(event.target.value);
    setForm((prev) => ({ ...prev, protocol }));
  }

  function updateParam(field: keyof ParamsFormState, value: string) {
    setParams((prev) => ({ ...prev, [field]: value }));
    setParamsNotice("");
  }

  function handleSaveParams(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setParamsError("");
    setParamsNotice("");
    const temperature = Number(params.temperature);
    const maxTokens = Number(params.maxTokens);
    if (params.temperature.trim() === "" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
      setParamsError(t("ai.params.error.temperature"));
      return;
    }
    if (
      params.maxTokens.trim() === "" ||
      !Number.isFinite(maxTokens) ||
      !Number.isInteger(maxTokens) ||
      maxTokens < 1 ||
      maxTokens > 8192
    ) {
      setParamsError(t("ai.params.error.maxTokens"));
      return;
    }
    // 只写三个对话参数：不传 permissionMode，store 合并时保持当前权限模式、服务与模型配置不变。
    updateAISettings({ systemPrompt: params.systemPrompt.trim(), temperature, maxTokens });
    const saved = loadSettings().ai;
    setParams({
      systemPrompt: saved.systemPrompt,
      temperature: String(saved.temperature),
      maxTokens: String(saved.maxTokens),
    });
    onChanged?.();
    setParamsNotice(t("ai.params.saved"));
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const { key } = event;
    if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
    event.preventDefault();
    const next: AiSettingsMode = key === "Home" ? "providers" : key === "End" ? "params" : mode === "providers" ? "params" : "providers";
    setMode(next);
    (next === "providers" ? providersTabRef : paramsTabRef).current?.focus();
  }

  function toggleModelExpanded(configId: string) {
    setExpandedModelIds((prev) => {
      const next = new Set(prev);
      if (next.has(configId)) next.delete(configId);
      else next.add(configId);
      return next;
    });
  }

  function resetExpandedModels(configs: AIModelConfig[]) {
    const firstId = configs[0]?.id;
    setExpandedModelIds(new Set(firstId ? [firstId] : []));
  }

  function cancelPendingModelFetch() {
    fetchModelsSeqRef.current += 1;
    fetchingModelsRef.current = false;
    setFetchingModels(false);
    setPickerOpen(false);
  }

  function renameModelConfig(configId: string, value: string) {
    setForm((prev) => ({
      ...prev,
      modelConfigs: prev.modelConfigs.map((config) => (config.id === configId ? { ...config, name: value } : config)),
      model: configId === prev.activeModelId ? value : prev.model,
    }));
  }

  function updateModelConfigField(configId: string, field: "contextWindow" | "maxOutputTokens", value: string) {
    setForm((prev) => ({
      ...prev,
      modelConfigs: prev.modelConfigs.map((config) => (config.id === configId ? { ...config, [field]: value } : config)),
    }));
  }

  function toggleModelInputType(configId: string, inputType: AIModelInputType) {
    setForm((prev) => ({
      ...prev,
      modelConfigs: prev.modelConfigs.map((config) => {
        if (config.id !== configId) return config;
        const has = config.inputTypes.includes(inputType);
        const inputTypes = has ? config.inputTypes.filter((item) => item !== inputType) : [...config.inputTypes, inputType];
        return { ...config, inputTypes };
      }),
    }));
  }

  function toggleModelReasoning(configId: string, enabled: boolean) {
    setForm((prev) => ({
      ...prev,
      modelConfigs: prev.modelConfigs.map((config) => (config.id === configId ? { ...config, reasoningEnabled: enabled } : config)),
    }));
  }

  function addReasoningLevel(configId: string) {
    setForm((prev) => ({
      ...prev,
      modelConfigs: prev.modelConfigs.map((config) =>
        config.id === configId && config.reasoningLevels.length < MAX_REASONING_LEVELS
          ? { ...config, reasoningLevels: [...config.reasoningLevels, { id: nextReasoningLevelId(), label: "", apiValue: "" }] }
          : config
      ),
    }));
  }

  function updateReasoningLevel(configId: string, levelId: string, field: "label" | "apiValue", value: string) {
    setForm((prev) => ({
      ...prev,
      modelConfigs: prev.modelConfigs.map((config) =>
        config.id === configId
          ? {
              ...config,
              reasoningLevels: config.reasoningLevels.map((level) => (level.id === levelId ? { ...level, [field]: value } : level)),
            }
          : config
      ),
    }));
  }

  function removeReasoningLevel(configId: string, levelId: string) {
    setForm((prev) => ({
      ...prev,
      modelConfigs: prev.modelConfigs.map((config) =>
        config.id === configId ? { ...config, reasoningLevels: config.reasoningLevels.filter((level) => level.id !== levelId) } : config
      ),
    }));
  }

  async function handleFetchUpstreamModels() {
    if (fetchingModelsRef.current || saving || deleting) return;
    resetFeedback();
    const baseUrl = form.baseUrl.trim();
    if (!baseUrl) {
      setFormError(t("ai.models.baseUrlRequired"));
      return;
    }
    if (!hasValidBaseUrlShape(baseUrl)) {
      setFormError(t("ai.settings.error.baseUrlInvalid"));
      return;
    }
    fetchModelsSeqRef.current += 1;
    const seq = fetchModelsSeqRef.current;
    fetchingModelsRef.current = true;
    setFetchingModels(true);
    let apiKey = form.apiKey.trim();
    try {
      if (!apiKey && selectedProvider?.apiKeyRef) {
        apiKey = await resolveSecret(selectedProvider.apiKeyRef);
      }
      if (seq !== fetchModelsSeqRef.current) return;
      const result = await listAIModels({
        baseUrl,
        apiKey,
        apiFormat: form.protocol,
      });
      if (seq !== fetchModelsSeqRef.current) return;
      const models = Array.isArray(result?.models) ? result.models.filter((model) => model && typeof model.id === "string") : [];
      setPickerUpstreamModels(models);
      setPickerOpen(true);
    } catch (e) {
      if (seq !== fetchModelsSeqRef.current) return;
      setFormError(redactSecret(errorText(e), apiKey) || t("ai.models.fetchFailed"));
    } finally {
      if (seq === fetchModelsSeqRef.current) {
        fetchingModelsRef.current = false;
        setFetchingModels(false);
      }
    }
  }

  /** 确认模型选择：按弹窗展示顺序（上游顺序 + 已添加自定义顺序）生成最终列表，不立即写 settings。 */
  function handleModelPickerConfirm(orderedIds: string[]) {
    const existingByName = new Map<string, AIModelConfig>();
    for (const config of form.modelConfigs) {
      const name = config.name.trim();
      if (name && !existingByName.has(name)) existingByName.set(name, config);
    }
    const nextConfigs = orderedIds.map((id) => existingByName.get(id) ?? createAIModelConfig(id));
    if (nextConfigs.length === 0) {
      setPickerOpen(false);
      return;
    }
    const oldIds = new Set(form.modelConfigs.map((config) => config.id));
    const addedIds = nextConfigs.filter((config) => !oldIds.has(config.id)).map((config) => config.id);
    const previousActive = form.modelConfigs.find((config) => config.id === form.activeModelId) ?? form.modelConfigs[0] ?? null;
    const keptActive = previousActive ? (nextConfigs.find((config) => config.id === previousActive.id) ?? null) : null;
    const active = keptActive ?? nextConfigs[0]!;
    setForm((prev) => ({
      ...prev,
      modelConfigs: nextConfigs,
      activeModelId: active.id,
      model: active.name,
    }));
    setExpandedModelIds((prev) => {
      const next = new Set<string>();
      for (const id of prev) {
        if (nextConfigs.some((config) => config.id === id)) next.add(id);
      }
      for (const id of addedIds) next.add(id);
      return next;
    });
    setPickerOpen(false);
    setFormError("");
  }

  function resetFeedback() {
    setFormError("");
    setDeleteWarning("");
    setNotice("");
    setTestResult(null);
    setConfirmDeleteId(null);
  }

  function selectProvider(provider: AIProvider) {
    cancelPendingModelFetch();
    resetFeedback();
    setSelectedId(provider.id);
    const nextForm = formFromProvider(provider);
    setForm(nextForm);
    resetExpandedModels(nextForm.modelConfigs);
    void applyProviderApiKey(provider);
  }

  function startNewProvider() {
    cancelPendingModelFetch();
    resetFeedback();
    setSelectedId(null);
    const nextForm = emptyProviderForm();
    setForm(nextForm);
    resetExpandedModels(nextForm.modelConfigs);
    apiKeyLoadSeqRef.current += 1;
    apiKeyTouchedRef.current = false;
    loadedApiKeyRef.current = "";
  }

  function openImport() {
    cancelPendingModelFetch();
    resetFeedback();
    setImportOpen(true);
  }

  /** 导入弹层完成一批导入后的收尾：刷新父级列表、选中首个新服务；全部成功时关闭导入层并提示。 */
  function handleImported(summary: { created: AIProvider[]; failed: number; skipped: number }) {
    if (summary.created.length === 0 && summary.failed === 0) {
      // 全部被并发跳过：没有新条目，回到设置列表并说明跳过了多少。
      onChanged?.();
      setImportOpen(false);
      if (summary.skipped > 0) setNotice(t("ai.ccSwitch.importedSkipNotice", { count: summary.skipped }));
      return;
    }
    const first = summary.created[0];
    if (first) {
      cancelPendingModelFetch();
      resetFeedback();
      setSelectedId(first.id);
      const nextForm = formFromProvider(first);
      setForm(nextForm);
      resetExpandedModels(nextForm.modelConfigs);
      void applyProviderApiKey(first);
      setNotice(t("ai.ccSwitch.importedNotice", { count: summary.created.length }));
      onChanged?.();
    }
    if (summary.failed === 0) setImportOpen(false);
  }

  function validateProviderForm(): string {
    if (!form.name.trim()) return t("ai.settings.error.nameRequired");
    if (!form.baseUrl.trim()) return t("ai.settings.error.baseUrlRequired");
    if (!hasValidBaseUrlShape(form.baseUrl)) return t("ai.settings.error.baseUrlInvalid");
    if (form.modelConfigs.length === 0) return t("ai.settings.error.modelRequired");
    const seenModelNames = new Set<string>();
    for (const config of form.modelConfigs) {
      const name = config.name.trim();
      if (!name) return t("ai.settings.error.modelNameRequired");
      if (seenModelNames.has(name)) return t("ai.settings.error.modelNameDuplicate", { name });
      seenModelNames.add(name);
      if (config.inputTypes.length === 0) return t("ai.settings.error.inputTypeRequired", { name });
      if (config.reasoningEnabled) {
        if (config.reasoningLevels.length === 0) return t("ai.settings.error.reasoningLevelRequired", { name });
        if (config.reasoningLevels.length > MAX_REASONING_LEVELS) {
          return t("ai.settings.error.reasoningLevelTooMany", { name, max: MAX_REASONING_LEVELS });
        }
        const seenLabels = new Set<string>();
        for (const level of config.reasoningLevels) {
          const label = level.label.trim();
          if (!label) return t("ai.settings.error.reasoningLevelLabelRequired", { name });
          if (seenLabels.has(label)) return t("ai.settings.error.reasoningLevelDuplicate", { name, label });
          seenLabels.add(label);
        }
      }
    }
    return "";
  }

  function normalizedModelConfigs(): AIModelConfig[] {
    return form.modelConfigs.map((config) => ({
      id: config.id,
      name: config.name.trim(),
      contextWindow: config.contextWindow.trim(),
      maxOutputTokens: config.maxOutputTokens.trim(),
      inputTypes: Array.from(new Set(config.inputTypes)),
      reasoningEnabled: config.reasoningEnabled,
      reasoningLevels: config.reasoningLevels.map((level) => ({
        id: level.id,
        label: level.label.trim(),
        apiValue: level.apiValue.trim(),
      })),
    }));
  }

  async function handleSaveProvider(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || deleting) return;
    setFormError("");
    setDeleteWarning("");
    setNotice("");
    setTestResult(null);
    const validation = validateProviderForm();
    if (validation) {
      setFormError(validation);
      return;
    }

    const activeConfig = activeModelConfigOf(form);
    const activeModelName = (activeConfig?.name ?? form.model).trim();
    const base = {
      name: form.name.trim(),
      baseUrl: form.baseUrl.trim(),
      model: activeModelName,
      modelConfigs: normalizedModelConfigs(),
      protocol: form.protocol,
      ...(form.description.trim() ? { description: form.description.trim() } : {}),
    };
    const newKey = form.apiKey.trim();
    setSaving(true);
    try {
      if (selectedProvider) {
        const id = selectedProvider.id;
        let saved: AIProvider;
        const keyChanged = Boolean(newKey) && newKey !== loadedApiKeyRef.current;
        if (keyChanged) {
          const pointer = await writeAndVerifySecret({ namespace: "ai-provider", ownerId: id, field: "apiKey", value: newKey });
          saved = upsertAIProvider({ ...base, id, apiKeyRef: pointer });
        } else {
          // 留空＝保持原 Key：显式带上旧指针，不依赖 store 的兜底合并策略。
          saved = upsertAIProvider({
            ...base,
            id,
            ...(selectedProvider.apiKeyRef ? { apiKeyRef: selectedProvider.apiKeyRef } : {}),
          });
        }
        setSelectedId(saved.id);
        const echoKey = keyChanged ? newKey : newKey || loadedApiKeyRef.current;
        loadedApiKeyRef.current = echoKey;
        apiKeyTouchedRef.current = false;
        const savedForm = { ...formFromProvider(saved), apiKey: echoKey };
        setForm(savedForm);
        resetExpandedModels(savedForm.modelConfigs);
        if (!echoKey && saved.apiKeyRef) void applyProviderApiKey(saved);
        onChanged?.();
        setNotice(t("ai.settings.saved"));
      } else {
        // 新建：先写入元数据拿到 provider id，再用这个 id 作为凭据库 ownerId 写入 Key。
        const created = upsertAIProvider(base);
        let saved = created;
        let pointer: StoredSecretPointer | undefined;
        try {
          if (newKey) {
            pointer = await writeAndVerifySecret({ namespace: "ai-provider", ownerId: created.id, field: "apiKey", value: newKey });
            saved = upsertAIProvider({ ...base, id: created.id, apiKeyRef: pointer });
          }
        } catch (e) {
          // Key 入库失败就撤销刚建的 provider（以及可能已写入的密文），不在设置里留半成品。
          if (pointer) {
            try {
              await deleteStoredSecret(pointer);
            } catch {
              // 回滚清理失败不应掩盖原始错误。
            }
          }
          deleteAIProvider(created.id);
          throw e;
        }
        setSelectedId(saved.id);
        loadedApiKeyRef.current = newKey;
        apiKeyTouchedRef.current = false;
        const savedForm = { ...formFromProvider(saved), apiKey: newKey };
        setForm(savedForm);
        resetExpandedModels(savedForm.modelConfigs);
        onChanged?.();
        setNotice(t("ai.settings.saved"));
      }
    } catch (e) {
      setFormError(errorText(e));
    } finally {
      setSaving(false);
    }
  }

  async function handleTestConnection() {
    if (testing || saving) return;
    setFormError("");
    setDeleteWarning("");
    setNotice("");
    const baseUrl = form.baseUrl.trim();
    const model = (activeModelConfigOf(form)?.name ?? form.model).trim();
    if (!baseUrl) {
      setTestResult({ ok: false, text: t("ai.settings.error.baseUrlRequired") });
      return;
    }
    if (!hasValidBaseUrlShape(baseUrl)) {
      setTestResult({ ok: false, text: t("ai.settings.error.baseUrlInvalid") });
      return;
    }
    if (!model) {
      setTestResult({ ok: false, text: t("ai.settings.error.modelRequired") });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      let apiKey = form.apiKey.trim();
      if (!apiKey && selectedProvider?.apiKeyRef) {
        apiKey = await resolveSecret(selectedProvider.apiKeyRef);
      }
      const result = await testAIConnection({
        baseUrl,
        apiKey,
        model,
        apiFormat: form.protocol ?? "openai-chat",
        permissionMode: ai.permissionMode ?? "readonly",
        reasoningEffort: resolveAIModelReasoning(selectedProvider, model).apiValue,
        messages: [{ role: "user", content: t("ai.settings.testMessage") }],
      });
      const shownModel = result?.model || model;
      const durationMs = typeof result?.durationMs === "number" ? Math.round(result.durationMs) : undefined;
      const duration = durationMs !== undefined ? t("ai.test.durationMs", { ms: durationMs }) : t("ai.test.durationUnknown");
      setTestResult({ ok: true, text: t("ai.test.success", { model: shownModel, duration }), model: shownModel, durationMs });
    } catch (e) {
      setTestResult({ ok: false, text: errorText(e) });
    } finally {
      setTesting(false);
    }
  }

  function handleSetActive(id: string) {
    setActiveAIProvider(id);
    onChanged?.();
    setFormError("");
    setDeleteWarning("");
    setTestResult(null);
    setNotice(t("ai.settings.activeChanged"));
  }

  async function handleDeleteProvider(target: AIProvider) {
    if (deleting || saving) return;
    cancelPendingModelFetch();
    setDeleting(true);
    setFormError("");
    setDeleteWarning("");
    setNotice("");
    setTestResult(null);
    let secretWarning = "";
    if (target.apiKeyRef) {
      try {
        await deleteStoredSecret(target.apiKeyRef);
      } catch (e) {
        // 密文删不掉也要摘掉 provider 指针，否则会留下永远指向旧 Key 的孤儿配置。
        secretWarning = errorText(e);
      }
    }
    deleteAIProvider(target.id);
    const remaining = ai.providers.filter((item) => item.id !== target.id);
    const nextSelected = remaining[0] ?? null;
    setSelectedId(nextSelected?.id ?? null);
    const nextForm = formFromProvider(nextSelected);
    setForm(nextForm);
    resetExpandedModels(nextForm.modelConfigs);
    void applyProviderApiKey(nextSelected);
    setConfirmDeleteId(null);
    setDeleting(false);
    onChanged?.();
    if (secretWarning) setDeleteWarning(secretWarning);
    else setNotice(t("ai.settings.deleted"));
  }

  if (mode === "providers" && importOpen) {
    return (
      <div className="ai-settings-panel" data-mode="import">
        <CCSwitchImportView
          existingSourceKeys={ai.providers.map((provider) => provider.sourceKey).filter((key): key is string => !!key)}
          onClose={() => setImportOpen(false)}
          onImported={handleImported}
        />
      </div>
    );
  }

  return (
    <>
      <div className="ai-settings-panel" data-mode={mode}>
        <div className="ai-settings-tabs" role="tablist" aria-label={t("ai.settings.tabsAria")}>
          <button
            ref={providersTabRef}
            type="button"
            role="tab"
            id={providersTabId}
            aria-selected={mode === "providers"}
            aria-controls={providersPanelId}
            tabIndex={mode === "providers" ? 0 : -1}
            className={`ai-settings-tab${mode === "providers" ? " is-active" : ""}`}
            onClick={() => setMode("providers")}
            onKeyDown={handleTabKeyDown}
          >
            {t("ai.settings.tabProviders")}
          </button>
          <button
            ref={paramsTabRef}
            type="button"
            role="tab"
            id={paramsTabId}
            aria-selected={mode === "params"}
            aria-controls={paramsPanelId}
            tabIndex={mode === "params" ? 0 : -1}
            className={`ai-settings-tab${mode === "params" ? " is-active" : ""}`}
            onClick={() => setMode("params")}
            onKeyDown={handleTabKeyDown}
          >
            {t("ai.settings.tabParams")}
          </button>
        </div>
        {mode === "params" ? (
          <>
            <div className="ai-settings-tabpanel" role="tabpanel" id={providersPanelId} aria-labelledby={providersTabId} hidden />
            <div className="ai-params-body ai-settings-tabpanel" role="tabpanel" id={paramsPanelId} aria-labelledby={paramsTabId}>
              <AiParamsPanel
                params={params}
                paramsError={paramsError}
                paramsNotice={paramsNotice}
                onParamChange={updateParam}
                onSubmitParams={handleSaveParams}
              />
            </div>
          </>
        ) : (
          <>
            <div className="ai-settings-body ai-settings-tabpanel" role="tabpanel" id={providersPanelId} aria-labelledby={providersTabId}>
              <div className="ai-settings-main">
                {/* 左列：服务列表 */}
                <aside className="ai-settings-col ai-provider-list-pane" aria-label={t("ai.settings.providersTitle")}>
                  <div className="ai-pane-head">
                    <span className="ai-pane-title">{t("ai.settings.providersTitle")}</span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm ai-provider-new-btn"
                      onClick={startNewProvider}
                      data-dialog-autofocus={selectedId === null ? "" : undefined}
                    >
                      {t("ai.settings.newProvider")}
                    </button>
                  </div>
                  <button type="button" className="btn btn-ghost btn-sm ai-provider-import-btn" onClick={openImport}>
                    {t("ai.ccSwitch.openButton")}
                  </button>
                  {ai.providers.length === 0 ? (
                    <div className="ai-provider-list-empty">{t("ai.settings.noProviders")}</div>
                  ) : (
                    <ul className="ai-provider-list">
                      {ai.providers.map((provider) => {
                        const active = provider.id === selectedId;
                        const protocol = provider.protocol ?? "openai-chat";
                        return (
                          <li key={provider.id}>
                            <button
                              type="button"
                              className={`ai-provider-item${active ? " active" : ""}`}
                              aria-pressed={active}
                              onClick={() => selectProvider(provider)}
                              data-dialog-autofocus={active ? "" : undefined}
                            >
                              <span className="ai-provider-item-top">
                                <span className="ai-provider-item-name">{provider.name}</span>
                                <span className="ai-provider-item-badges">
                                  {provider.id === ai.activeProviderId && (
                                    <span className="ai-badge-current">{t("ai.settings.currentBadge")}</span>
                                  )}
                                  <span className="ai-badge-protocol" data-protocol={protocol}>
                                    {protocolLabel(t, protocol)}
                                  </span>
                                </span>
                              </span>
                              {provider.source === "cc-switch" && (
                                <span className="ai-badge-source">
                                  {t("ai.settings.sourceCCSwitch", { app: sourceAppLabel(provider.sourceAppType) })}
                                </span>
                              )}
                              <span className="ai-provider-item-meta">
                                {t("ai.settings.modelSummary", {
                                  models: provider.modelConfigs?.length ?? 1,
                                  levels: (provider.modelConfigs ?? []).reduce(
                                    (total, config) => total + (config.reasoningLevels?.length ?? 0),
                                    0
                                  ),
                                })}
                              </span>
                              <span className="ai-provider-item-url">{maskBaseUrl(provider.baseUrl)}</span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </aside>

                {/* 中列：服务表单 */}
                <form className="ai-settings-col ai-provider-form" onSubmit={handleSaveProvider} noValidate>
                  <div className="ai-pane-head">
                    <span className="ai-pane-title">{selectedProvider ? t("ai.settings.editTitle") : t("ai.settings.newTitle")}</span>
                  </div>
                  <div className="ai-form-grid">
                    <label className="field ai-field">
                      <span>{t("ai.settings.field.name")}</span>
                      <input
                        className="field-input"
                        type="text"
                        name="name"
                        autoComplete="off"
                        value={form.name}
                        onChange={updateField("name")}
                        placeholder={t("ai.settings.placeholder.name")}
                      />
                    </label>
                  </div>
                  <label className="field ai-field">
                    <span>{t("ai.settings.field.protocol")}</span>
                    <select
                      className="field-input ai-protocol-select"
                      name="protocol"
                      value={form.protocol}
                      onChange={handleProtocolChange}
                    >
                      {PROTOCOL_OPTIONS.map((protocol) => (
                        <option key={protocol} value={protocol}>
                          {t(`ai.settings.protocolOption.${protocol}`)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field ai-field">
                    <span>{t("ai.settings.field.baseUrl")}</span>
                    <input
                      className="field-input mono ai-mono-input"
                      type="text"
                      name="baseUrl"
                      autoComplete="off"
                      spellCheck={false}
                      value={form.baseUrl}
                      onChange={updateField("baseUrl")}
                      placeholder={t("ai.settings.placeholder.baseUrl")}
                    />
                    <span className="field-hint">
                      {form.protocol === "anthropic"
                        ? t("ai.settings.hint.baseUrlAnthropic")
                        : form.protocol === "openai-responses"
                          ? t("ai.settings.hint.baseUrlResponses")
                          : t("ai.settings.hint.baseUrlChat")}
                    </span>
                  </label>
                  <div className="field ai-field">
                    <div className="ai-api-key-row">
                      <PasswordField
                        label={t("ai.settings.field.apiKey")}
                        value={form.apiKey}
                        onChange={(value) => {
                          apiKeyTouchedRef.current = true;
                          setForm((prev) => ({ ...prev, apiKey: value }));
                        }}
                        name="ai-api-key"
                        autoComplete="new-password"
                        className="field-input ai-mono-input"
                        placeholder={selectedProvider ? t("ai.settings.placeholder.apiKeyKeep") : t("ai.settings.placeholder.apiKeyNew")}
                      />
                      <CopyButton
                        text={form.apiKey}
                        label={t("ai.settings.copyApiKey")}
                        ariaLabel={t("ai.settings.copyApiKey")}
                      />
                    </div>
                    <span className="field-hint">
                      {selectedProvider ? t("ai.settings.hint.apiKeyKeep") : t("ai.settings.hint.apiKeyNew")}
                    </span>
                  </div>
                  <label className="field ai-field">
                    <span>{t("ai.settings.field.description")}</span>
                    <input
                      className="field-input"
                      type="text"
                      name="description"
                      autoComplete="off"
                      value={form.description}
                      onChange={updateField("description")}
                      placeholder={t("ai.settings.placeholder.description")}
                    />
                  </label>

                  <div className="ai-model-configs" role="group" aria-label={t("ai.settings.modelsTitle")}>
                    <div className="ai-model-configs-head">
                      <span className="ai-pane-title">{t("ai.settings.modelsTitle")}</span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm ai-fetch-models-btn"
                        onClick={() => void handleFetchUpstreamModels()}
                        disabled={fetchingModels || saving || deleting}
                        aria-busy={fetchingModels}
                      >
                        <svg className="ai-fetch-models-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                          <path
                            d="M8 1v9m0 0 3.2-3.2M8 10 4.8 6.8M2.5 12.5v1.2c0 .4.3.8.8.8h9.4c.5 0 .8-.4.8-.8v-1.2"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.4"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                        <span>{fetchingModels ? t("ai.models.fetching") : t("ai.models.fetchModels")}</span>
                      </button>
                    </div>
                    <span className="ai-model-fetch-status" role="status" aria-live="polite">
                      {fetchingModels ? t("ai.models.fetching") : ""}
                    </span>
                    <ul className="ai-model-config-list">
                      {form.modelConfigs.map((config, configIndex) => {
                        const expanded = expandedModelIds.has(config.id);
                        const displayName = config.name.trim() || t("ai.settings.untitledModel");
                        const bodyId = `ai-model-config-body-${config.id}`;
                        return (
                          <li
                            key={config.id}
                            className="ai-model-config-card"
                            data-model-id={config.id}
                            data-expanded={expanded ? "true" : "false"}
                          >
                            <button
                              type="button"
                              className="ai-model-accordion-toggle"
                              aria-expanded={expanded}
                              aria-controls={bodyId}
                              disabled={saving || deleting}
                              onClick={() => toggleModelExpanded(config.id)}
                            >
                              <span className="ai-model-accordion-name">{displayName}</span>
                              <svg
                                className={`ai-model-accordion-chevron${expanded ? " is-open" : ""}`}
                                viewBox="0 0 16 16"
                                width="14"
                                height="14"
                                aria-hidden="true"
                              >
                                <path
                                  d="m4 6 4 4 4-4"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="1.5"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                />
                              </svg>
                            </button>
                            {expanded ? (
                              <div className="ai-model-config-body" id={bodyId}>
                                <label className="field ai-field">
                                  <span>{t("ai.settings.field.model")}</span>
                                  <input
                                    type="text"
                                    className="field-input ai-model-name-input"
                                    name="modelConfigName"
                                    autoComplete="off"
                                    spellCheck={false}
                                    value={config.name}
                                    aria-label={t("ai.settings.modelNameAria", { index: configIndex + 1 })}
                                    placeholder={t("ai.settings.placeholder.model")}
                                    disabled={saving || deleting}
                                    onChange={(event) => renameModelConfig(config.id, event.target.value)}
                                  />
                                </label>
                                <div className="ai-form-grid">
                                  <label className="field ai-field">
                                    <span>{t("ai.settings.contextWindow")}</span>
                                    <input
                                      className="field-input"
                                      type="text"
                                      name="contextWindow"
                                      autoComplete="off"
                                      spellCheck={false}
                                      value={config.contextWindow}
                                      placeholder={t("ai.settings.placeholder.contextWindow")}
                                      disabled={saving || deleting}
                                      onChange={(event) => updateModelConfigField(config.id, "contextWindow", event.target.value)}
                                    />
                                  </label>
                                  <label className="field ai-field">
                                    <span>{t("ai.settings.maxOutputTokens")}</span>
                                    <input
                                      className="field-input"
                                      type="text"
                                      name="maxOutputTokens"
                                      autoComplete="off"
                                      spellCheck={false}
                                      value={config.maxOutputTokens}
                                      placeholder={t("ai.settings.placeholder.maxOutputTokens")}
                                      disabled={saving || deleting}
                                      onChange={(event) => updateModelConfigField(config.id, "maxOutputTokens", event.target.value)}
                                    />
                                  </label>
                                </div>
                                <div className="field ai-field">
                                  <span>{t("ai.settings.inputTypes")}</span>
                                  <div className="ai-input-types" role="group" aria-label={t("ai.settings.inputTypes")}>
                                    {(["text", "image"] as const).map((inputType) => (
                                      <label key={inputType} className="ai-input-type-check">
                                        <input
                                          type="checkbox"
                                          name={`ai-input-type-${inputType}`}
                                          checked={config.inputTypes.includes(inputType)}
                                          disabled={saving || deleting}
                                          onChange={() => toggleModelInputType(config.id, inputType)}
                                        />
                                        <span>{modelInputTypeLabel(t, inputType)}</span>
                                      </label>
                                    ))}
                                  </div>
                                </div>
                                <label className="ai-reasoning-enabled">
                                  <input
                                    type="checkbox"
                                    name="reasoningEnabled"
                                    checked={config.reasoningEnabled}
                                    disabled={saving || deleting}
                                    onChange={(event) => toggleModelReasoning(config.id, event.target.checked)}
                                  />
                                  <span>{t("ai.settings.reasoningEnabled")}</span>
                                </label>
                                {config.reasoningEnabled ? (
                                  <div className="ai-reasoning-levels">
                                    <div className="ai-reasoning-levels-head">
                                      <span className="ai-reasoning-levels-title">{t("ai.settings.reasoningLevels")}</span>
                                      <button
                                        type="button"
                                        className="btn btn-ghost btn-sm ai-add-level-btn"
                                        onClick={() => addReasoningLevel(config.id)}
                                        disabled={saving || deleting || config.reasoningLevels.length >= MAX_REASONING_LEVELS}
                                      >
                                        {t("ai.settings.addLevel")}
                                      </button>
                                    </div>
                                    {config.reasoningLevels.length === 0 ? (
                                      <div className="ai-reasoning-empty">{t("ai.settings.noLevelsHint")}</div>
                                    ) : (
                                      <div className="ai-reasoning-table" role="table" aria-label={t("ai.settings.reasoningLevels")}>
                                        <div className="ai-reasoning-row ai-reasoning-row-head" role="row">
                                          <span role="columnheader">{t("ai.settings.levelLabel")}</span>
                                          <span role="columnheader">{t("ai.settings.levelApiValue")}</span>
                                          <span className="ai-reasoning-remove-spacer" aria-hidden="true" />
                                        </div>
                                        {config.reasoningLevels.map((level, levelIndex) => (
                                          <div key={level.id} className="ai-reasoning-row" role="row" data-level-id={level.id}>
                                            <input
                                              type="text"
                                              className="field-input ai-level-input"
                                              name="reasoningLabel"
                                              autoComplete="off"
                                              spellCheck={false}
                                              value={level.label}
                                              aria-label={t("ai.settings.levelLabelAria", { index: levelIndex + 1 })}
                                              placeholder={t("ai.settings.placeholder.levelLabel")}
                                              disabled={saving || deleting}
                                              onChange={(event) => updateReasoningLevel(config.id, level.id, "label", event.target.value)}
                                            />
                                            <input
                                              type="text"
                                              className="field-input ai-level-input"
                                              name="reasoningValue"
                                              autoComplete="off"
                                              spellCheck={false}
                                              value={level.apiValue}
                                              aria-label={t("ai.settings.levelValueAria", { index: levelIndex + 1 })}
                                              placeholder={t("ai.settings.placeholder.levelApiValue")}
                                              disabled={saving || deleting}
                                              onChange={(event) =>
                                                updateReasoningLevel(config.id, level.id, "apiValue", event.target.value)
                                              }
                                            />
                                            <button
                                              type="button"
                                              className="ai-level-remove-btn"
                                              aria-label={t("ai.settings.removeLevelAria", {
                                                label: level.label.trim() || t("ai.settings.untitledLevel"),
                                              })}
                                              disabled={saving || deleting}
                                              onClick={() => removeReasoningLevel(config.id, level.id)}
                                            >
                                              ×
                                            </button>
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                    {config.reasoningLevels.length >= MAX_REASONING_LEVELS && (
                                      <div className="ai-reasoning-hint">
                                        {t("ai.settings.maxLevelsHint", { max: MAX_REASONING_LEVELS })}
                                      </div>
                                    )}
                                  </div>
                                ) : (
                                  <div className="ai-reasoning-hint">{t("ai.settings.reasoningDisabledHint")}</div>
                                )}
                              </div>
                            ) : (
                              <div id={bodyId} hidden />
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>

                  {formError && (
                    <div className="ai-form-error" role="alert">
                      {formError}
                    </div>
                  )}
                  {deleteWarning && (
                    <div className="ai-form-warning" role="alert">
                      <span>{t("ai.settings.deleteSecretFailed")}</span>
                      <span className="ai-form-warning-detail">{deleteWarning}</span>
                    </div>
                  )}
                  {notice && (
                    <div className="ai-form-notice" role="status">
                      {notice}
                    </div>
                  )}
                  {testResult && (
                    <div
                      className={`ai-test-result ${testResult.ok ? "ok" : "err"}`}
                      role={testResult.ok ? "status" : "alert"}
                      data-test-state={testResult.ok ? "success" : "error"}
                      data-model={testResult.model}
                      data-duration-ms={testResult.durationMs}
                    >
                      {testResult.text}
                    </div>
                  )}

                  <div className="ai-form-actions">
                    <button type="submit" className="btn btn-primary btn-sm ai-provider-save-btn" disabled={saving || deleting}>
                      {saving ? t("ai.settings.saving") : t("ai.settings.save")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm ai-test-btn"
                      disabled={testing || saving || deleting}
                      onClick={() => void handleTestConnection()}
                    >
                      {testing ? t("ai.settings.testing") : t("ai.settings.test")}
                    </button>
                    {selectedProvider && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm ai-set-active-btn"
                        disabled={selectedProvider.id === ai.activeProviderId || saving || deleting}
                        onClick={() => handleSetActive(selectedProvider.id)}
                      >
                        {selectedProvider.id === ai.activeProviderId ? t("ai.settings.isActive") : t("ai.settings.setActive")}
                      </button>
                    )}
                    <span className="ai-form-actions-spacer" />
                    {selectedProvider && !isConfirmingDelete && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm btn-danger ai-provider-delete-btn"
                        disabled={saving || deleting}
                        onClick={() => {
                          setFormError("");
                          setDeleteWarning("");
                          setNotice("");
                          setTestResult(null);
                          setConfirmDeleteId(selectedProvider.id);
                        }}
                      >
                        {t("ai.settings.delete")}
                      </button>
                    )}
                  </div>

                  {selectedProvider && isConfirmingDelete && (
                    <div className="ai-delete-confirm" role="alertdialog" aria-label={t("ai.settings.deleteConfirmTitle")}>
                      <div className="ai-delete-confirm-text">{t("ai.settings.deleteConfirm", { name: selectedProvider.name })}</div>
                      <div className="ai-delete-confirm-actions">
                        <button
                          type="button"
                          className="btn btn-danger-fill btn-sm ai-delete-confirm-btn"
                          disabled={deleting}
                          onClick={() => void handleDeleteProvider(selectedProvider)}
                        >
                          {deleting ? t("ai.settings.deleting") : t("ai.settings.deleteConfirmBtn")}
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm ai-delete-cancel-btn"
                          disabled={deleting}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          {t("ai.settings.cancel")}
                        </button>
                      </div>
                    </div>
                  )}
                </form>
              </div>
            </div>
            <div className="ai-settings-tabpanel" role="tabpanel" id={paramsPanelId} aria-labelledby={paramsTabId} hidden />
          </>
        )}
      </div>
      {pickerOpen && (
        <AiModelPickerModal
          upstreamModels={pickerUpstreamModels}
          existingConfigs={form.modelConfigs}
          onCancel={() => setPickerOpen(false)}
          onConfirm={handleModelPickerConfirm}
        />
      )}
    </>
  );
}

/* ────────────────────────────── 从 CC Switch 导入 ────────────────────────────── */

interface ImportFailure {
  key: string;
  name: string;
  reason: string;
}

interface CCSwitchImportSummary {
  created: AIProvider[];
  failed: number;
  skipped: number;
}

interface CCSwitchImportViewProps {
  existingSourceKeys: string[];
  onClose: () => void;
  onImported: (summary: CCSwitchImportSummary) => void;
}

/** 失败原因脱敏：哪怕底层错误文本里意外带了明文 Key，也先替换掉再进界面。 */
function redactSecret(text: string, secret: string | undefined): string {
  const value = (secret ?? "").trim();
  if (!value) return text;
  return text.split(value).join("***");
}

/**
 * CC Switch 导入页内视图：打开即扫描本机 CC Switch 数据；用户勾选后可导入，明文 Key 只经凭据库落盘，
 * 不进入设置 JSON、不进入错误文案。全部成功时由父级返回 providers 并回显「已导入 N 个服务」；
 * 有失败时留在本视图展示失败原因。非 modal，不注册 Esc/焦点陷阱/遮罩关闭。
 */
function CCSwitchImportView({ existingSourceKeys, onClose, onImported }: CCSwitchImportViewProps) {
  const { t } = useTranslation();
  const scanSeq = useRef(0);
  const [scanning, setScanning] = useState(true);
  const [scanError, setScanError] = useState("");
  const [scanResult, setScanResult] = useState<CCSwitchScanResult | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [importedKeys, setImportedKeys] = useState<Set<string>>(() => new Set());
  const [importing, setImporting] = useState(false);
  const [importNotice, setImportNotice] = useState("");
  const [importError, setImportError] = useState("");
  const [failures, setFailures] = useState<ImportFailure[]>([]);

  const runScan = useCallback(async () => {
    scanSeq.current += 1;
    const seq = scanSeq.current;
    setScanning(true);
    setScanError("");
    setImportError("");
    setImportNotice("");
    setFailures([]);
    setSelected(new Set());
    try {
      const result = await scanCCSwitchProviders();
      if (seq !== scanSeq.current) return;
      setScanResult(result);
    } catch (e) {
      if (seq !== scanSeq.current) return;
      setScanResult(null);
      setScanError(errorText(e));
    } finally {
      if (seq === scanSeq.current) setScanning(false);
    }
  }, []);

  useEffect(() => {
    void runScan();
    return () => {
      // 卸载或重扫后让悬挂中的旧响应作废。
      scanSeq.current += 1;
    };
  }, [runScan]);

  function requestClose() {
    if (importing) return;
    onClose();
  }

  const providers = scanResult?.providers ?? [];
  const existingSet = new Set(existingSourceKeys);
  const isImported = (provider: CCSwitchProvider) => existingSet.has(provider.key) || importedKeys.has(provider.key);
  const selectable = providers.filter((provider) => provider.importable && !isImported(provider));
  const selectedKeys = selectable.filter((provider) => selected.has(provider.key)).map((provider) => provider.key);
  const allSelected = selectable.length > 0 && selectedKeys.length === selectable.length;
  const canImport = selectedKeys.length > 0 && !importing && !scanning;

  function toggleProvider(key: string) {
    if (importing) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function toggleAll() {
    if (importing) return;
    setSelected(allSelected ? new Set<string>() : new Set(selectable.map((provider) => provider.key)));
  }

  async function handleImport() {
    if (importing || scanning) return;
    const keys = selectedKeys;
    if (keys.length === 0) {
      setImportError(t("ai.ccSwitch.noSelection"));
      return;
    }
    setImporting(true);
    setImportError("");
    setImportNotice("");
    setFailures([]);

    let returned: CCSwitchProvider[];
    try {
      returned = await importCCSwitchProviders(keys);
    } catch (e) {
      setImportError(`${t("ai.ccSwitch.importFailed")}：${errorText(e)}`);
      setImporting(false);
      return;
    }

    const created: AIProvider[] = [];
    const batchFailures: ImportFailure[] = [];
    let skipped = 0;
    // 导入期间设置可能已被别处改过：以执行时刻的 settings 再核一遍已导入的 sourceKey，杜绝重复。
    const knownSourceKeys = new Set<string>(existingSourceKeys);
    for (const provider of loadSettings().ai.providers) {
      if (provider.sourceKey) knownSourceKeys.add(provider.sourceKey);
    }
    const returnedByKey = new Map((Array.isArray(returned) ? returned : []).map((item) => [item.key, item]));

    for (const key of keys) {
      const provider = returnedByKey.get(key);
      if (!provider) {
        batchFailures.push({ key, name: key, reason: t("ai.ccSwitch.error.notReturned") });
        continue;
      }
      if (knownSourceKeys.has(provider.key)) {
        skipped += 1;
        continue;
      }
      const apiKey = typeof provider.apiKey === "string" ? provider.apiKey : "";
      let createdProvider: AIProvider | null = null;
      let pointer: StoredSecretPointer | undefined;
      try {
        const importedModelNames = Array.from(
          new Set([provider.model, ...(provider.models ?? [])].map((name) => (name ?? "").trim()).filter(Boolean))
        );
        const importedModelConfigs = importedModelNames.map((name) => createAIModelConfig(name));
        createdProvider = upsertAIProvider({
          name: provider.name,
          baseUrl: provider.baseUrl,
          model: provider.model || importedModelNames[0] || "",
          protocol: normalizeAIProviderProtocol(provider.protocol),
          description: provider.description,
          modelConfigs: importedModelConfigs,
          source: "cc-switch",
          sourceKey: provider.key,
          sourceAppType: provider.appType,
        });
        if (apiKey.trim()) {
          pointer = await writeAndVerifySecret({
            namespace: "ai-provider",
            ownerId: createdProvider.id,
            field: "apiKey",
            value: apiKey,
          });
          createdProvider = upsertAIProvider({ ...createdProvider, id: createdProvider.id, apiKeyRef: pointer });
        }
        knownSourceKeys.add(provider.key);
        created.push(createdProvider);
      } catch (e) {
        // 写密钥失败（或二次落盘失败）：撤销刚建的 provider，密文若已写入也尝试清理，不留半截条目。
        const failedId = createdProvider?.id;
        if (pointer) {
          try {
            await deleteStoredSecret(pointer);
          } catch {
            // 回滚清理失败不应掩盖原始错误。
          }
        }
        if (failedId) {
          try {
            deleteAIProvider(failedId);
          } catch {
            // 同上：尽力回滚，不改写失败原因。
          }
        }
        batchFailures.push({ key: provider.key, name: provider.name || provider.key, reason: redactSecret(errorText(e), apiKey) });
      }
    }

    setImportedKeys((prev) => {
      const next = new Set(prev);
      for (const item of created) {
        if (item.sourceKey) next.add(item.sourceKey);
      }
      return next;
    });
    setSelected(new Set());
    setImporting(false);
    if (batchFailures.length > 0) {
      setFailures(batchFailures);
      setImportError(t("ai.ccSwitch.importFailedCount", { count: batchFailures.length }));
      if (created.length > 0) setImportNotice(t("ai.ccSwitch.importedNotice", { count: created.length }));
    } else if (created.length === 0 && skipped > 0) {
      setImportNotice(t("ai.ccSwitch.importedSkipNotice", { count: skipped }));
    }
    onImported({ created, failed: batchFailures.length, skipped });
  }

  return (
    <div className="ai-import-view">
      <div className="ai-import-head">
        <div className="ai-import-head-text">
          <h4 className="ai-import-title">{t("ai.ccSwitch.title")}</h4>
          <p className="ai-import-desc">{t("ai.ccSwitch.desc")}</p>
        </div>
        <button type="button" className="btn btn-ghost btn-sm ai-import-back-btn" onClick={requestClose} disabled={importing}>
          {t("ai.ccSwitch.back")}
        </button>
      </div>
      <div className="ai-import-content">
        {scanResult && (
          <div className="ai-import-source">
            <span className="ai-import-source-item">
              <span className="ai-import-source-label">{t("ai.ccSwitch.sourcePath")}</span>
              <code className="ai-import-source-path" title={scanResult.sourcePath}>
                {scanResult.sourcePath || "—"}
              </code>
            </span>
            <span className="ai-import-source-item">
              <span className="ai-import-source-label">{t("ai.ccSwitch.sourceFormat")}</span>
              <span className="ai-import-source-format">{scanResult.format || "—"}</span>
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-sm ai-import-rescan-btn"
              onClick={() => void runScan()}
              disabled={scanning || importing}
            >
              {scanning ? t("ai.ccSwitch.scanning") : t("ai.ccSwitch.rescan")}
            </button>
          </div>
        )}

        {scanning ? (
          <div className="ai-import-loading" role="status">
            {t("ai.ccSwitch.scanning")}
          </div>
        ) : scanError ? (
          <div className="ai-import-state">
            <div className="ai-form-error" role="alert">
              {t("ai.ccSwitch.scanFailed")}：{scanError}
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm ai-import-rescan-btn ai-import-retry-btn"
              onClick={() => void runScan()}
              disabled={importing}
            >
              {t("ai.ccSwitch.rescan")}
            </button>
          </div>
        ) : !scanResult || !scanResult.found || providers.length === 0 ? (
          <div className="ai-import-empty">
            <div className="ai-import-empty-text">{t("ai.ccSwitch.notFound")}</div>
            <button
              type="button"
              className="btn btn-ghost btn-sm ai-import-rescan-btn ai-import-retry-btn"
              onClick={() => void runScan()}
              disabled={importing}
            >
              {t("ai.ccSwitch.rescan")}
            </button>
          </div>
        ) : (
          <ul className="ai-import-list">
            {providers.map((provider) => {
              const imported = isImported(provider);
              const selectableRow = provider.importable && !imported;
              const checked = selectableRow && selected.has(provider.key);
              const url = maskBaseUrl(provider.baseUrl);
              const protocol = normalizeAIProviderProtocol(provider.protocol);
              return (
                <li
                  key={provider.key}
                  className={`ai-import-row${selectableRow ? "" : " disabled"}${checked ? " selected" : ""}`}
                  data-key={provider.key}
                  data-importable={provider.importable ? "true" : "false"}
                  data-imported={imported ? "true" : "false"}
                >
                  <input
                    type="checkbox"
                    className="ai-import-checkbox"
                    name="cc-switch-provider"
                    value={provider.key}
                    checked={checked}
                    disabled={!selectableRow || importing}
                    aria-label={t("ai.ccSwitch.selectAria", { name: provider.name })}
                    onChange={() => toggleProvider(provider.key)}
                  />
                  <div className="ai-import-row-main">
                    <div className="ai-import-row-top">
                      <span className="ai-import-row-name" title={provider.name}>
                        {provider.name}
                      </span>
                      <span className="ai-import-badge ai-import-app-badge" data-app-type={provider.appType}>
                        {sourceAppLabel(provider.appType)}
                      </span>
                      <span className="ai-import-badge ai-import-protocol-badge" data-protocol={provider.protocol}>
                        {protocolLabel(t, protocol)}
                      </span>
                      {imported && <span className="ai-badge-imported">{t("ai.ccSwitch.importedBadge")}</span>}
                    </div>
                    <div className="ai-import-row-meta">
                      <span className="ai-import-row-model" title={provider.model || undefined}>
                        {provider.model || t("ai.settings.noModel")}
                      </span>
                      <span className="ai-meta-sep" aria-hidden="true">
                        ·
                      </span>
                      <span className="ai-import-row-url" title={url}>
                        {url}
                      </span>
                    </div>
                    <div className="ai-import-row-status">
                      <span className={`ai-import-key-state${provider.hasApiKey ? " has-key" : ""}`}>
                        {provider.hasApiKey ? t("ai.ccSwitch.keyConfigured") : t("ai.ccSwitch.keyNotRequired")}
                      </span>
                      {!provider.importable && (
                        <span className="ai-import-skip">
                          {t("ai.ccSwitch.skipReason", {
                            reason: provider.skipReason?.trim() || t("ai.ccSwitch.skipUnknown"),
                          })}
                        </span>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {importNotice && (
          <div className="ai-form-notice" role="status">
            {importNotice}
          </div>
        )}
        {importError && (
          <div className="ai-form-error" role="alert">
            {importError}
          </div>
        )}
        {failures.length > 0 && (
          <ul className="ai-import-failures">
            {failures.map((failure) => (
              <li key={failure.key} className="ai-import-failure-item">
                <span className="ai-import-failure-name">{failure.name}</span>
                <span className="ai-import-failure-reason">{failure.reason}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="ai-import-footer">
        <div className="ai-import-footer-info">
          <button
            type="button"
            className="btn btn-ghost btn-sm ai-import-select-all-btn"
            onClick={toggleAll}
            disabled={selectable.length === 0 || importing}
          >
            {allSelected ? t("ai.ccSwitch.selectNone") : t("ai.ccSwitch.selectAll")}
          </button>
          <span className="ai-import-selected-count">{t("ai.ccSwitch.selectedCount", { count: selectedKeys.length })}</span>
          {!scanning && selectedKeys.length === 0 && <span className="ai-import-hint">{t("ai.ccSwitch.noSelection")}</span>}
        </div>
        <div className="ai-import-footer-actions">
          <button type="button" className="btn btn-ghost btn-sm ai-import-cancel-btn" onClick={requestClose} disabled={importing}>
            {t("ai.settings.cancel")}
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm ai-import-submit-btn"
            onClick={() => void handleImport()}
            disabled={!canImport}
          >
            {importing ? t("ai.ccSwitch.importing") : t("ai.ccSwitch.importAction")}
          </button>
        </div>
      </div>
    </div>
  );
}
