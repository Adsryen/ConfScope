/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  chatWithAI: vi.fn(),
  listAIModels: vi.fn(),
  testAIConnection: vi.fn(),
  scanCCSwitchProviders: vi.fn(),
  importCCSwitchProviders: vi.fn(),
}));

vi.mock("../api/ai", () => apiMock);

const secretMock = vi.hoisted(() => ({
  writeAndVerifySecret: vi.fn(),
  resolveSecret: vi.fn(),
  deleteStoredSecret: vi.fn(),
}));

vi.mock("../lib/credentialSecrets", () => secretMock);

import { act, clickOverlay, fireEvent, render, screen, waitFor, within } from "../test/react";
import { I18nProvider } from "../i18n";
import AiSettingsPanel from "./AiSettingsPanel";
import {
  createAIModelConfig,
  loadSettings,
  setActiveAIProvider,
  setAIProviderReasoningLevel,
  updateAISettings,
  upsertAIProvider,
  type AIProvider,
} from "../store/settings";
import type { StoredSecretPointer } from "../lib/credentialSecrets";
import type { AIModelOption, CCSwitchProvider, CCSwitchScanResult } from "../api/ai";

function pointerFor(providerId: string): StoredSecretPointer {
  return {
    ref: `ai-provider.${providerId}.apiKey`,
    namespace: "ai-provider",
    ownerId: providerId,
    field: "apiKey",
    migratedAt: "2026-12-25T00:00:00.000Z",
    status: "stored",
  };
}

function seedProvider(input: {
  name: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
  description?: string;
  protocol?: AIProvider["protocol"];
  source?: AIProvider["source"];
  sourceKey?: string;
  sourceAppType?: string;
  models?: string[];
  modelConfigs?: AIProvider["modelConfigs"];
}): AIProvider {
  const base = {
    name: input.name,
    baseUrl: input.baseUrl,
    model: input.model,
    ...(input.protocol ? { protocol: input.protocol } : {}),
    ...(input.description ? { description: input.description } : {}),
    ...(input.source ? { source: input.source } : {}),
    ...(input.sourceKey ? { sourceKey: input.sourceKey } : {}),
    ...(input.sourceAppType ? { sourceAppType: input.sourceAppType } : {}),
    ...(input.models ? { models: input.models } : {}),
    ...(input.modelConfigs ? { modelConfigs: input.modelConfigs } : {}),
  };
  const created = upsertAIProvider(base);
  if (!input.apiKey) return created;
  return upsertAIProvider({ ...base, id: created.id, apiKeyRef: pointerFor(created.id) });
}

function ccProvider(overrides: Partial<CCSwitchProvider> = {}): CCSwitchProvider {
  return {
    key: "claude:relay-a",
    appType: "claude",
    id: "relay-a",
    name: "Claude 中转",
    protocol: "anthropic",
    baseUrl: "https://relay.example.com/api",
    model: "claude-sonnet-4-5",
    models: ["claude-sonnet-4-5", "claude-opus-4-1"],
    description: "来自 CC Switch 的 Claude 服务",
    isCurrent: true,
    hasApiKey: true,
    importable: true,
    ...overrides,
  };
}

function scanResult(providers: CCSwitchProvider[], overrides: Partial<CCSwitchScanResult> = {}): CCSwitchScanResult {
  return {
    found: true,
    sourcePath: "C:\\Users\\demo\\.cc-switch\\cc-switch.db",
    format: "sqlite",
    providers,
    ...overrides,
  };
}

function chatProvider(): AIProvider {
  return seedProvider({
    name: "对话服务",
    baseUrl: "https://chat.example.com/v1",
    model: "chat-model",
    apiKey: "sk-chat",
  });
}

function q<T extends Element = HTMLElement>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

function qa<T extends Element = HTMLElement>(selector: string): T[] {
  return Array.from(document.querySelectorAll<T>(selector));
}

function renderPanel() {
  return render(
    <I18nProvider>
      <AiSettingsPanel />
    </I18nProvider>
  );
}

function renderView() {
  return renderPanel();
}

/** 兼容旧用例里的「先渲染再打开」写法：面板内嵌后 tab 默认就在 DOM 里。 */
function openConfigModal(): void {
  const tab = screen.queryByRole("tab", { name: "AI 配置" });
  if (tab && tab.getAttribute("aria-selected") !== "true") fireEvent.click(tab);
}

function openParamsModal(): void {
  const tab = screen.getByRole("tab", { name: "AI 参数" });
  if (tab.getAttribute("aria-selected") !== "true") fireEvent.click(tab);
}

async function openImportModal(): Promise<void> {
  renderPanel();
  fireEvent.click(q<HTMLButtonElement>(".ai-provider-import-btn")!);
  await waitFor(() => expect(q(".ai-import-view")).toBeTruthy());
  await waitFor(() => expect(q(".ai-import-loading")).toBeNull());
}

function localStorageDump(): string {
  const parts: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key) parts.push(`${key}=${localStorage.getItem(key) ?? ""}`);
  }
  return parts.join("\n");
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("locale", "zh-CN");
  apiMock.chatWithAI.mockReset();
  apiMock.listAIModels.mockReset();
  apiMock.testAIConnection.mockReset();
  apiMock.scanCCSwitchProviders.mockReset();
  apiMock.importCCSwitchProviders.mockReset();
  secretMock.writeAndVerifySecret.mockReset();
  secretMock.resolveSecret.mockReset();
  secretMock.deleteStoredSecret.mockReset();

  secretMock.writeAndVerifySecret.mockImplementation(async (input: { ownerId: string }) => pointerFor(input.ownerId));
  secretMock.resolveSecret.mockResolvedValue("sk-from-vault");
  secretMock.deleteStoredSecret.mockResolvedValue(undefined);
  apiMock.listAIModels.mockResolvedValue({ models: [], count: 0 });
  apiMock.scanCCSwitchProviders.mockResolvedValue(scanResult([]));
  apiMock.importCCSwitchProviders.mockResolvedValue([]);
});

describe("AiSettingsPanel 服务配置", () => {
  it("新建服务：先 upsert 取 id，再用该 id 写入 secure secret；保存后列表脱敏、密码框回显已保存 Key 供检查/复制", async () => {
    const { container } = renderView();
    expect(q(".ai-provider-list-empty")).toBeTruthy();

    fireEvent.change(q<HTMLInputElement>('input[name="name"]')!, { target: { value: "公司中转" } });
    fireEvent.change(q<HTMLInputElement>('input[name="baseUrl"]')!, {
      target: { value: "https://user:pass@relay.example.com/v1?key=sk-leak" },
    });
    fireEvent.change(q<HTMLInputElement>('input[name="modelConfigName"]')!, { target: { value: "gpt-4o-mini" } });
    fireEvent.change(q<HTMLInputElement>('input[name="ai-api-key"]')!, { target: { value: "sk-secret-123" } });
    expect(q<HTMLInputElement>('input[name="ai-api-key"]')!.type).toBe("password");
    fireEvent.change(q<HTMLInputElement>('input[name="description"]')!, { target: { value: "团队共享" } });

    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);

    await waitFor(() => expect(secretMock.writeAndVerifySecret).toHaveBeenCalledTimes(1));
    const saved = loadSettings().ai;
    expect(saved.providers).toHaveLength(1);
    const provider = saved.providers[0]!;
    expect(provider.name).toBe("公司中转");
    expect(provider.baseUrl).toBe("https://user:pass@relay.example.com/v1?key=sk-leak");
    expect(provider.model).toBe("gpt-4o-mini");
    expect(provider.description).toBe("团队共享");
    expect(provider.apiKeyRef).toEqual(pointerFor(provider.id));
    expect(saved.activeProviderId).toBe(provider.id);
    expect(secretMock.writeAndVerifySecret).toHaveBeenCalledWith({
      namespace: "ai-provider",
      ownerId: provider.id,
      field: "apiKey",
      value: "sk-secret-123",
    });

    await waitFor(() => expect(q<HTMLInputElement>('input[name="ai-api-key"]')!.value).toBe("sk-secret-123"));
    expect(q<HTMLInputElement>('input[name="ai-api-key"]')!.type).toBe("password");
    expect(q<HTMLButtonElement>('.ai-api-key-row .copy-action-btn')).toBeTruthy();
    expect(secretMock.writeAndVerifySecret).toHaveBeenCalledTimes(1);
    expect(qa(".ai-provider-item")).toHaveLength(1);
    expect(q(".ai-provider-item")!.textContent).toContain("公司中转");
    // 列表也不显示凭据与查询串
    expect(q(".ai-provider-item-url")!.textContent).toBe("https://relay.example.com/v1");

    // 非 modal 的内嵌面板：保存后列表/表单留在设置页章节内，不显示任何弹层或对话页控件
    expect(q(".ai-settings-panel")).toBeTruthy();
    expect(q(".modal")).toBeNull();
    expect(q(".modal-overlay")).toBeNull();
    expect(q(".ai-composer")).toBeNull();
    expect(container.textContent).not.toContain("sk-secret-123");
    expect(container.textContent).not.toContain("user:pass");
    expect(container.textContent).not.toContain("sk-leak");
  });

  it("本地服务允许不填 Key（不写凭据库，apiKeyRef 保持缺失）", async () => {
    renderView();
    fireEvent.change(q<HTMLInputElement>('input[name="name"]')!, { target: { value: "本地 Ollama" } });
    fireEvent.change(q<HTMLInputElement>('input[name="baseUrl"]')!, { target: { value: "http://127.0.0.1:11434/v1" } });
    fireEvent.change(q<HTMLInputElement>('input[name="modelConfigName"]')!, { target: { value: "qwen2.5" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);

    await waitFor(() => expect(loadSettings().ai.providers).toHaveLength(1));
    expect(secretMock.writeAndVerifySecret).not.toHaveBeenCalled();
    expect(loadSettings().ai.providers[0]!.apiKeyRef).toBeUndefined();
  });

  it("保存校验：必填缺失或地址非法时不写设置、不写凭据库", async () => {
    renderView();

    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    expect(q(".ai-provider-form .ai-form-error")).toBeTruthy();
    expect(loadSettings().ai.providers).toHaveLength(0);
    expect(secretMock.writeAndVerifySecret).not.toHaveBeenCalled();

    fireEvent.change(q<HTMLInputElement>('input[name="name"]')!, { target: { value: "非法地址服务" } });
    fireEvent.change(q<HTMLInputElement>('input[name="baseUrl"]')!, { target: { value: "relay.example.com/v1" } });
    fireEvent.change(q<HTMLInputElement>('input[name="modelConfigName"]')!, { target: { value: "m" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    expect(loadSettings().ai.providers).toHaveLength(0);
    expect(q(".ai-provider-form .ai-form-error")).toBeTruthy();
  });

  it("编辑已有服务：留空 Key 保留原指针，填入新 Key 则按同一 ownerId 覆盖写入", async () => {
    const seeded = seedProvider({
      name: "旧服务",
      baseUrl: "https://old.example.com/v1",
      model: "old-model",
      apiKey: "sk-old",
    });
    const oldPointer = seeded.apiKeyRef!;
    renderView();
    openConfigModal();

    fireEvent.change(q<HTMLInputElement>('input[name="name"]')!, { target: { value: "改名服务" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    await waitFor(() => expect(loadSettings().ai.providers[0]!.name).toBe("改名服务"));
    expect(secretMock.writeAndVerifySecret).not.toHaveBeenCalled();
    expect(loadSettings().ai.providers[0]!.apiKeyRef).toEqual(oldPointer);

    fireEvent.change(q<HTMLInputElement>('input[name="ai-api-key"]')!, { target: { value: "sk-new" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    await waitFor(() => expect(secretMock.writeAndVerifySecret).toHaveBeenCalledTimes(1));
    expect(secretMock.writeAndVerifySecret).toHaveBeenCalledWith({
      namespace: "ai-provider",
      ownerId: seeded.id,
      field: "apiKey",
      value: "sk-new",
    });
    expect(loadSettings().ai.providers[0]!.apiKeyRef).toEqual(pointerFor(seeded.id));
  });

  it("新建时凭据库写入失败：撤销刚创建的 provider 并展示错误", async () => {
    secretMock.writeAndVerifySecret.mockRejectedValueOnce(new Error("keyring unavailable"));
    renderView();
    fireEvent.change(q<HTMLInputElement>('input[name="name"]')!, { target: { value: "写库失败服务" } });
    fireEvent.change(q<HTMLInputElement>('input[name="baseUrl"]')!, { target: { value: "https://relay.example.com/v1" } });
    fireEvent.change(q<HTMLInputElement>('input[name="modelConfigName"]')!, { target: { value: "m" } });
    fireEvent.change(q<HTMLInputElement>('input[name="ai-api-key"]')!, { target: { value: "sk-x" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);

    await waitFor(() => expect(q(".ai-provider-form .ai-form-error")?.textContent).toBe("keyring unavailable"));
    expect(loadSettings().ai.providers).toHaveLength(0);
    expect(q(".ai-provider-list-empty")).toBeTruthy();
    // 仍停在配置弹层里，表单与错误可见
    expect(q(".ai-settings-panel")).toBeTruthy();
    expect(q<HTMLInputElement>('input[name="name"]')!.value).toBe("写库失败服务");
  });

  it("配置弹层内选中非当前服务后「设为当前」生效", async () => {
    const first = seedProvider({ name: "服务甲", baseUrl: "https://a.example.com/v1", model: "model-a", apiKey: "ka" });
    const second = seedProvider({ name: "服务乙", baseUrl: "https://b.example.com/v1", model: "model-b", apiKey: "kb" });
    setActiveAIProvider(first.id);
    renderView();
    openConfigModal();

    const items = qa<HTMLButtonElement>(".ai-provider-item");
    expect(items).toHaveLength(2);
    expect(items[0]!.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(items[1]!);
    expect(items[1]!.getAttribute("aria-pressed")).toBe("true");
    expect(q<HTMLButtonElement>(".ai-set-active-btn")!.disabled).toBe(false);

    fireEvent.click(q<HTMLButtonElement>(".ai-set-active-btn")!);
    await waitFor(() => expect(loadSettings().ai.activeProviderId).toBe(second.id));
    expect(q<HTMLButtonElement>(".ai-set-active-btn")!.disabled).toBe(true);
    expect(q(".ai-badge-current")!.closest(".ai-provider-item")!.textContent).toContain("服务乙");
  });

  it("测试连接：已有服务自动回显已保存 Key；测试中 busy；成功显示模型/耗时，失败显示原因", async () => {
    const seeded = seedProvider({
      name: "已有服务",
      baseUrl: "https://existing.example.com/v1",
      model: "existing-model",
      apiKey: "stored",
    });
    secretMock.resolveSecret.mockResolvedValue("sk-from-vault");
    renderView();
    openConfigModal();
    await waitFor(() => expect(q<HTMLInputElement>('input[name="ai-api-key"]')!.value).toBe("sk-from-vault"));

    let resolveTest: ((value: { content: string; model?: string; durationMs?: number }) => void) | undefined;
    apiMock.testAIConnection.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTest = resolve;
        })
    );

    fireEvent.click(q<HTMLButtonElement>(".ai-test-btn")!);
    await waitFor(() => expect(q<HTMLButtonElement>(".ai-test-btn")!.disabled).toBe(true));
    expect(secretMock.resolveSecret).toHaveBeenCalledWith(seeded.apiKeyRef);
    expect(apiMock.testAIConnection).toHaveBeenCalledTimes(1);
    const firstTestReq = apiMock.testAIConnection.mock.calls[0]![0];
    expect(firstTestReq).toEqual(
      expect.objectContaining({
        baseUrl: "https://existing.example.com/v1",
        model: "existing-model",
        apiKey: "sk-from-vault",
        apiFormat: "openai-chat",
        permissionMode: "readonly",
      })
    );
    expect(Array.isArray(firstTestReq.messages)).toBe(true);
    expect(firstTestReq.messages.length).toBeGreaterThan(0);

    await act(async () => {
      resolveTest?.({ content: "pong", model: "gpt-4o-mini", durationMs: 321.4 });
    });
    await waitFor(() => expect(q(".ai-test-result")?.getAttribute("data-test-state")).toBe("success"));
    // 成功结果的模型/耗时同时挂在 data 属性上（不依赖 locale 是否已补齐插值模板）
    expect(q(".ai-test-result")!.getAttribute("data-model")).toBe("gpt-4o-mini");
    expect(q(".ai-test-result")!.getAttribute("data-duration-ms")).toBe("321");
    expect(q(".ai-test-result")!.textContent).toBeTruthy();
    expect(q<HTMLButtonElement>(".ai-test-btn")!.disabled).toBe(false);

    // 失败分支：表单里新填的 Key 优先于凭据库里的旧 Key
    fireEvent.change(q<HTMLInputElement>('input[name="ai-api-key"]')!, { target: { value: "sk-form-key" } });
    apiMock.testAIConnection.mockRejectedValueOnce(new Error("HTTP 401: invalid api key"));
    fireEvent.click(q<HTMLButtonElement>(".ai-test-btn")!);
    await waitFor(() => expect(q(".ai-test-result")?.getAttribute("data-test-state")).toBe("error"));
    expect(q(".ai-test-result")!.textContent).toBe("HTTP 401: invalid api key");
    expect(apiMock.testAIConnection.mock.calls[1]![0].apiKey).toBe("sk-form-key");
    expect(secretMock.resolveSecret).toHaveBeenCalledTimes(1);
    expect(q<HTMLButtonElement>(".ai-test-btn")!.disabled).toBe(false);
  });

  it("测试连接按当前权限模式透传 permissionMode，并按当前模型档位传 reasoningEffort", async () => {
    seedProvider({ name: "权限测试服务", baseUrl: "https://perm.example.com/v1", model: "perm-model", apiKey: "k" });
    updateAISettings({ permissionMode: "full" });
    renderView();
    apiMock.testAIConnection.mockResolvedValueOnce({ content: "pong", durationMs: 4 });
    fireEvent.click(q<HTMLButtonElement>(".ai-test-btn")!);
    await waitFor(() => expect(apiMock.testAIConnection).toHaveBeenCalledTimes(1));
    expect(apiMock.testAIConnection.mock.calls[0]![0]).toEqual(
      expect.objectContaining({ permissionMode: "full", reasoningEffort: "", model: "perm-model" })
    );
    await waitFor(() => expect(q(".ai-test-result")?.getAttribute("data-test-state")).toBe("success"));
  });

  it("删除服务需二次确认：取消保留；再次取消仍保留；确认后同时删 secure secret 并清空当前服务", async () => {
    const provider = seedProvider({
      name: "待删服务",
      baseUrl: "https://del.example.com/v1",
      model: "del-model",
      apiKey: "sk-del",
    });
    renderView();
    openConfigModal();
    expect(q(".ai-provider-item.active")).toBeTruthy();

    // 第一段：点删除只进入确认态，不代表已删除
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-delete-btn")!);
    expect(q(".ai-delete-confirm")).toBeTruthy();
    expect(q(".ai-delete-confirm")!.getAttribute("role")).toBe("alertdialog");
    expect(secretMock.deleteStoredSecret).not.toHaveBeenCalled();
    expect(loadSettings().ai.providers).toHaveLength(1);

    // 取消
    fireEvent.click(q<HTMLButtonElement>(".ai-delete-cancel-btn")!);
    expect(q(".ai-delete-confirm")).toBeNull();
    expect(secretMock.deleteStoredSecret).not.toHaveBeenCalled();
    expect(loadSettings().ai.providers).toHaveLength(1);

    // 再次点删除再点取消：只取消确认，面板与 provider 保留（内嵌面板不接管 Esc）
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-delete-btn")!);
    expect(q(".ai-delete-confirm")).toBeTruthy();
    fireEvent.click(q<HTMLButtonElement>(".ai-delete-cancel-btn")!);
    expect(q(".ai-delete-confirm")).toBeNull();
    expect(q(".ai-settings-panel")).toBeTruthy();
    expect(loadSettings().ai.providers).toHaveLength(1);

    // 确认删除
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-delete-btn")!);
    fireEvent.click(q<HTMLButtonElement>(".ai-delete-confirm-btn")!);
    await waitFor(() => expect(loadSettings().ai.providers).toHaveLength(0));
    expect(secretMock.deleteStoredSecret).toHaveBeenCalledTimes(1);
    expect(secretMock.deleteStoredSecret).toHaveBeenCalledWith(provider.apiKeyRef);
    expect(loadSettings().ai.activeProviderId).toBe("");
    await waitFor(() => expect(q(".ai-provider-list-empty")).toBeTruthy());
    expect(q(".ai-provider-item")).toBeNull();
    expect(q(".ai-delete-confirm")).toBeNull();
    expect(q(".ai-settings-panel")).toBeTruthy();
  });

  it("密文删除失败仍移除 provider 并展示失败原因", async () => {
    seedProvider({ name: "密文残留服务", baseUrl: "https://x.example.com/v1", model: "m", apiKey: "k" });
    secretMock.deleteStoredSecret.mockRejectedValueOnce(new Error("vault locked"));
    renderView();
    openConfigModal();
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-delete-btn")!);
    fireEvent.click(q<HTMLButtonElement>(".ai-delete-confirm-btn")!);

    await waitFor(() => expect(loadSettings().ai.providers).toHaveLength(0));
    expect(q(".ai-form-warning")).toBeTruthy();
    expect(q(".ai-form-warning-detail")!.textContent).toBe("vault locked");
    expect(q(".ai-provider-list-empty")).toBeTruthy();
  });

  it("AI 参数弹层：systemPrompt / temperature / maxTokens 校验后写入 updateAISettings，越界不保存", async () => {
    renderView();
    openParamsModal();
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("params");
    const prompt = q<HTMLTextAreaElement>('textarea[name="systemPrompt"]')!;
    const temperature = q<HTMLInputElement>('input[name="temperature"]')!;
    const maxTokens = q<HTMLInputElement>('input[name="maxTokens"]')!;
    expect(prompt.value).toBe(loadSettings().ai.systemPrompt);
    expect(temperature.type).toBe("number");
    expect(temperature.getAttribute("min")).toBe("0");
    expect(temperature.getAttribute("max")).toBe("2");
    expect(temperature.getAttribute("step")).toBe("0.1");
    expect(maxTokens.getAttribute("min")).toBe("1");
    expect(maxTokens.getAttribute("max")).toBe("8192");

    fireEvent.change(prompt, { target: { value: "你是测试助手" } });
    fireEvent.change(temperature, { target: { value: "3" } });
    fireEvent.change(maxTokens, { target: { value: "1024" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-params-save-btn")!);
    expect(q(".ai-params-pane .ai-form-error")).toBeTruthy();
    expect(loadSettings().ai.systemPrompt).not.toBe("你是测试助手");
    expect(loadSettings().ai.maxTokens).not.toBe(1024);

    fireEvent.change(temperature, { target: { value: "0.7" } });
    fireEvent.change(maxTokens, { target: { value: "9000" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-params-save-btn")!);
    expect(q(".ai-params-pane .ai-form-error")).toBeTruthy();
    expect(loadSettings().ai.temperature).not.toBe(0.7);

    fireEvent.change(maxTokens, { target: { value: "4096" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-params-save-btn")!);
    const saved = loadSettings().ai;
    expect(saved.systemPrompt).toBe("你是测试助手");
    expect(saved.temperature).toBe(0.7);
    expect(saved.maxTokens).toBe(4096);
    expect(q(".ai-params-pane .ai-form-error")).toBeNull();
    expect(q(".ai-params-pane .ai-form-notice")).toBeTruthy();
    // 保存后内嵌面板保持 params 页签并显示成功状态
    expect(q(".ai-settings-panel")).toBeTruthy();
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("params");
  });

  it("内嵌面板不是 modal：无 dialog 语义/遮罩，Esc 不关闭面板，页签仍可切换", () => {
    renderView();
    expect(q(".ai-settings-panel")).toBeTruthy();
    expect(q(".modal")).toBeNull();
    expect(q(".modal-overlay")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(q(".ai-settings-panel")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "AI 参数" }));
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("params");
  });
  it("编辑已有服务回显已保存 Key：密码框带值、可切换显示/隐藏、可复制；未改动或留空保存不重写密文", async () => {
    const seeded = seedProvider({
      name: "回显服务",
      baseUrl: "https://echo.example.com/v1",
      model: "echo-model",
      apiKey: "sk-saved-key",
    });
    secretMock.resolveSecret.mockResolvedValue("sk-saved-key");
    renderView();
    openConfigModal();
    const input = () => q<HTMLInputElement>('input[name="ai-api-key"]')!;
    await waitFor(() => expect(input().value).toBe("sk-saved-key"));
    expect(input().type).toBe("password");
    expect(input().placeholder).toBe("已回显已保存的 Key");
    expect(input().closest(".ai-field")!.querySelector(".field-hint")!.textContent).toContain("回显");
    const copyButton = screen.getByRole("button", { name: "复制 API Key" });
    expect(copyButton).toBeTruthy();
    expect((copyButton as HTMLButtonElement).disabled).toBe(false);

    const reveal = screen.getByRole("button", { name: "显示密码" });
    fireEvent.click(reveal);
    expect(input().type).toBe("text");
    expect(input().value).toBe("sk-saved-key");
    expect(reveal.getAttribute("aria-pressed")).toBe("true");
    expect(reveal.getAttribute("title")).toBe("隐藏密码");
    fireEvent.click(reveal);
    expect(input().type).toBe("password");
    expect(reveal.getAttribute("aria-pressed")).toBe("false");

    // 只改名称、Key 未动：不重写凭据库，保存后仍回显
    fireEvent.change(q<HTMLInputElement>('input[name="name"]')!, { target: { value: "回显服务改名" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    await waitFor(() => expect(loadSettings().ai.providers[0]!.name).toBe("回显服务改名"));
    expect(secretMock.writeAndVerifySecret).not.toHaveBeenCalled();
    expect(loadSettings().ai.providers[0]!.apiKeyRef).toEqual(seeded.apiKeyRef);
    await waitFor(() => expect(input().value).toBe("sk-saved-key"));

    // 清空后保存＝沿用原 Key：仍保留原指针并重新回显
    fireEvent.change(input(), { target: { value: "" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    await waitFor(() => expect(input().value).toBe("sk-saved-key"));
    expect(secretMock.writeAndVerifySecret).not.toHaveBeenCalled();
    expect(loadSettings().ai.providers[0]!.apiKeyRef).toEqual(seeded.apiKeyRef);
  });

  it("回显读取失败：显示错误但不改原指针；用户可重新填写并覆盖保存", async () => {
    const seeded = seedProvider({
      name: "读取失败服务",
      baseUrl: "https://locked.example.com/v1",
      model: "locked-model",
      apiKey: "sk-locked",
    });
    secretMock.resolveSecret.mockRejectedValueOnce(new Error("vault locked"));
    renderView();
    openConfigModal();
    await waitFor(() => expect(q(".ai-form-error")?.textContent).toContain("vault locked"));
    expect(q(".ai-form-error")!.textContent).toContain("读取已保存的 API Key 失败");
    expect(q<HTMLInputElement>('input[name="ai-api-key"]')!.value).toBe("");
    fireEvent.change(q<HTMLInputElement>('input[name="ai-api-key"]')!, { target: { value: "sk-new-locked" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    await waitFor(() => expect(secretMock.writeAndVerifySecret).toHaveBeenCalledWith({
      namespace: "ai-provider",
      ownerId: seeded.id,
      field: "apiKey",
      value: "sk-new-locked",
    }));
    await waitFor(() => expect(q<HTMLInputElement>('input[name="ai-api-key"]')!.value).toBe("sk-new-locked"));
  });
});

describe("AiSettingsPanel 多协议", () => {
  it("新建服务：协议下拉可通过标签访问、默认 openai-chat；Base URL 提示随协议变化；保存后测试连接带 apiFormat", async () => {
    renderView();
    openConfigModal();

    const protocolSelect = screen.getByLabelText("接口协议") as HTMLSelectElement;
    expect(protocolSelect.name).toBe("protocol");
    expect(protocolSelect.value).toBe("openai-chat");
    expect(Array.from(protocolSelect.options).map((option) => option.value)).toEqual(["openai-chat", "openai-responses", "anthropic"]);
    expect(Array.from(protocolSelect.options).map((option) => option.textContent)).toEqual([
      "OpenAI Chat Completions（/chat/completions）",
      "OpenAI Responses（/responses）",
      "Anthropic Messages（/v1/messages）",
    ]);

    const baseHint = () => q('input[name="baseUrl"]')!.closest(".ai-field")!.querySelector(".field-hint")!.textContent ?? "";
    expect(baseHint()).toContain("/v1");

    fireEvent.change(protocolSelect, { target: { value: "anthropic" } });
    expect(baseHint()).toContain("https://api.anthropic.com");
    expect(baseHint()).toContain("/v1/messages");

    fireEvent.change(protocolSelect, { target: { value: "openai-responses" } });
    expect(baseHint()).toContain("Responses");
    expect(baseHint()).toContain("/v1");
    expect(baseHint()).not.toContain("api.anthropic.com");

    fireEvent.change(protocolSelect, { target: { value: "anthropic" } });
    fireEvent.change(q<HTMLInputElement>('input[name="name"]')!, { target: { value: "Claude 官方" } });
    fireEvent.change(q<HTMLInputElement>('input[name="baseUrl"]')!, { target: { value: "https://api.anthropic.com" } });
    fireEvent.change(q<HTMLInputElement>('input[name="modelConfigName"]')!, { target: { value: "claude-sonnet-4-5" } });
    fireEvent.change(q<HTMLInputElement>('input[name="ai-api-key"]')!, { target: { value: "sk-ant-form" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);

    await waitFor(() => expect(loadSettings().ai.providers).toHaveLength(1));
    const saved = loadSettings().ai.providers[0]!;
    expect(saved.protocol).toBe("anthropic");
    expect(saved.apiKeyRef).toEqual(pointerFor(saved.id));
    expect(secretMock.writeAndVerifySecret).toHaveBeenCalledWith({
      namespace: "ai-provider",
      ownerId: saved.id,
      field: "apiKey",
      value: "sk-ant-form",
    });
    await waitFor(() => expect(q<HTMLInputElement>('input[name="ai-api-key"]')!.value).toBe("sk-ant-form"));

    // 测试连接：表单当前协议（已保存为 anthropic）传给 apiFormat
    apiMock.testAIConnection.mockResolvedValueOnce({ content: "pong", model: "claude-sonnet-4-5", durationMs: 12 });
    fireEvent.click(q<HTMLButtonElement>(".ai-test-btn")!);
    await waitFor(() => expect(apiMock.testAIConnection).toHaveBeenCalledTimes(1));
    expect(apiMock.testAIConnection.mock.calls[0]![0]).toEqual(
      expect.objectContaining({
        baseUrl: "https://api.anthropic.com",
        model: "claude-sonnet-4-5",
        apiKey: "sk-ant-form",
        apiFormat: "anthropic",
      })
    );
    await waitFor(() => expect(q(".ai-test-result")?.getAttribute("data-test-state")).toBe("success"));
    expect(apiMock.chatWithAI).not.toHaveBeenCalled();
  });

  it("编辑已有服务：表单载入 provider.protocol 与 modelConfigs；改名当前模型同步 config.name，留空 Key 保留原指针，测试连接用表单当前协议", async () => {
    const seeded = seedProvider({
      name: "Claude 旧服务",
      baseUrl: "https://api.anthropic.com",
      model: "claude-sonnet-4-5",
      protocol: "anthropic",
      apiKey: "old",
      models: ["claude-sonnet-4-5", "claude-opus-4-1"],
    });
    renderView();
    openConfigModal();

    const protocolSelect = q<HTMLSelectElement>('select[name="protocol"]')!;
    expect(protocolSelect.value).toBe("anthropic");

    // 不再有顶层「模型名」输入；首个模型默认展开，模型名输入位于展开的模型配置卡片内
    expect(q('input[name="model"]')).toBeNull();
    const modelInput = q<HTMLInputElement>('input[name="modelConfigName"]')!;
    expect(modelInput.name).toBe("modelConfigName");
    expect(modelInput.value).toBe("claude-sonnet-4-5");
    expect(qa(".ai-model-config-card")).toHaveLength(2);
    expect(qa(".ai-model-config-card")[0]!.getAttribute("data-expanded")).toBe("true");
    expect(qa(".ai-model-config-card")[1]!.getAttribute("data-expanded")).toBe("false");
    expect(q('button[aria-label="将 claude-opus-4-1 设为当前模型"]')).toBeNull();
    // 展开第二个模型后可同时看到并编辑两个模型名
    fireEvent.click(screen.getByRole("button", { name: "claude-opus-4-1" }));
    expect(qa<HTMLInputElement>('input[name="modelConfigName"]').map((input) => input.value)).toEqual([
      "claude-sonnet-4-5",
      "claude-opus-4-1",
    ]);

    fireEvent.change(protocolSelect, { target: { value: "openai-responses" } });
    fireEvent.change(modelInput, { target: { value: "gpt-5-codex" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);

    await waitFor(() => expect(loadSettings().ai.providers[0]!.protocol).toBe("openai-responses"));
    const saved = loadSettings().ai.providers[0]!;
    expect(saved.model).toBe("gpt-5-codex");
    expect(saved.apiKeyRef).toEqual(seeded.apiKeyRef);
    expect(saved.modelConfigs.map((config) => config.name)).toEqual(["gpt-5-codex", "claude-opus-4-1"]);
    expect(secretMock.writeAndVerifySecret).not.toHaveBeenCalled();

    // 测试连接用表单当前 protocol
    apiMock.testAIConnection.mockResolvedValueOnce({ content: "pong", model: "gpt-5-codex", durationMs: 5 });
    fireEvent.click(q<HTMLButtonElement>(".ai-test-btn")!);
    await waitFor(() => expect(apiMock.testAIConnection).toHaveBeenCalledTimes(1));
    expect(apiMock.testAIConnection.mock.calls[0]![0]).toEqual(
      expect.objectContaining({ apiFormat: "openai-responses", model: "gpt-5-codex", apiKey: "sk-from-vault" })
    );
    await waitFor(() => expect(q(".ai-test-result")?.getAttribute("data-test-state")).toBe("success"));

    // 仅切换下拉（未保存）时测试连接也跟随表单当前协议
    fireEvent.change(q<HTMLSelectElement>('select[name="protocol"]')!, { target: { value: "anthropic" } });
    apiMock.testAIConnection.mockResolvedValueOnce({ content: "pong", durationMs: 4 });
    fireEvent.click(q<HTMLButtonElement>(".ai-test-btn")!);
    await waitFor(() => expect(apiMock.testAIConnection).toHaveBeenCalledTimes(2));
    expect(apiMock.testAIConnection.mock.calls[1]![0].apiFormat).toBe("anthropic");
    await waitFor(() => expect(q<HTMLButtonElement>(".ai-test-btn")!.disabled).toBe(false));
    // 仅测试连接消费表单协议；未保存的表单改动不写盘
    expect(loadSettings().ai.providers[0]!.protocol).toBe("openai-responses");
    expect(apiMock.chatWithAI).not.toHaveBeenCalled();
  });

  it("服务卡片显示协议短标签、来源 badge 与模型数量；服务表单展示当前服务的模型配置列表", () => {
    seedProvider({
      name: "DSH 服务",
      baseUrl: "https://dsh.example.com/v1",
      model: "dsh-model",
      protocol: "anthropic",
      source: "cc-switch",
      sourceKey: "dsh:1",
      sourceAppType: "dsh",
      models: ["dsh-model", "dsh-pro"],
    });
    seedProvider({
      name: "Codex 导入",
      baseUrl: "https://codex.example.com/v1",
      model: "gpt-5-codex",
      protocol: "openai-responses",
      source: "cc-switch",
      sourceKey: "codex:1",
      sourceAppType: "codex",
    });
    seedProvider({ name: "普通服务", baseUrl: "https://plain.example.com/v1", model: "plain-model" });
    renderView();
    openConfigModal();

    const items = qa<HTMLButtonElement>(".ai-provider-item");
    expect(items).toHaveLength(3);
    expect(items[0]!.textContent).toContain("Anthropic");
    expect(items[0]!.textContent).toContain("来自 CC Switch · DSH");
    expect(items[1]!.textContent).toContain("Responses");
    expect(items[1]!.textContent).toContain("来自 CC Switch · Codex");
    expect(items[2]!.textContent).toContain("Chat");
    expect(items[2]!.textContent).not.toContain("来自 CC Switch");
    const meta = items[0]!.querySelector(".ai-provider-item-meta")!.textContent ?? "";
    expect(meta).toContain("2 个模型");
    expect(meta).not.toContain("dsh-model");
    expect(meta).not.toContain("当前模型");

    // 首个服务选中：两个模型卡片都在，但默认只展开首个；不再有顶层模型名/当前模型 UI
    expect(q('input[name="model"]')).toBeNull();
    const modelInput = q<HTMLInputElement>('input[name="modelConfigName"]')!;
    expect(modelInput.name).toBe("modelConfigName");
    expect(modelInput.value).toBe("dsh-model");
    expect(qa(".ai-model-config-card")).toHaveLength(2);
    expect(qa(".ai-model-config-card")[0]!.getAttribute("data-expanded")).toBe("true");
    expect(qa(".ai-model-config-card")[1]!.getAttribute("data-expanded")).toBe("false");
    expect(qa('input[name="modelConfigName"]')).toHaveLength(1);
    expect(q("input[type='radio']")).toBeNull();
    expect(q(".ai-badge-model-current")).toBeNull();
    expect(q(".ai-model-set-current-btn")).toBeNull();
    expect(q(".ai-add-model-btn")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "dsh-pro" }));
    expect(qa<HTMLInputElement>('input[name="modelConfigName"]').map((input) => input.value)).toEqual(["dsh-model", "dsh-pro"]);
    expect(qa(".ai-model-config-card")[0]!.querySelector<HTMLInputElement>('input[name="contextWindow"]')).toBeTruthy();
    expect(qa(".ai-model-config-card")[1]!.querySelector<HTMLInputElement>('input[name="contextWindow"]')).toBeTruthy();

    // 切到只有单个默认模型的服务：模型配置列表只剩它
    fireEvent.click(items[2]!);
    expect(qa(".ai-model-config-card")).toHaveLength(1);
    expect(qa<HTMLInputElement>('input[name="modelConfigName"]').map((input) => input.value)).toEqual(["plain-model"]);
  });
});

describe("AiSettingsPanel 从 CC Switch 导入", () => {
  it("打开导入页内视图：自动扫描，加载中有状态提示；found=false 显示空态说明、来源路径 title 与格式；重新扫描可恢复", async () => {
    let resolveScan: ((value: CCSwitchScanResult) => void) | undefined;
    apiMock.scanCCSwitchProviders.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveScan = resolve;
        })
    );
    renderView();
    openConfigModal();
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-import-btn")!);

    // 页内视图：不是 modal，无 dialog/遮罩；根面板切到 import 模式并保留「返回设置」
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("import");
    expect(q(".ai-import-view")).toBeTruthy();
    expect(q(".ai-import-title")!.textContent).toBe("从 CC Switch 导入");
    expect(q(".ai-import-back-btn")!.textContent).toBe("返回设置");
    expect(q(".modal")).toBeNull();
    expect(q(".modal-overlay")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(q(".ai-import-loading")!.getAttribute("role")).toBe("status");
    expect(q(".ai-import-loading")!.textContent).toContain("扫描");
    expect(q<HTMLButtonElement>(".ai-import-submit-btn")!.disabled).toBe(true);
    expect(apiMock.scanCCSwitchProviders).toHaveBeenCalledTimes(1);

    const sourcePath = "C:\\Users\\demo\\.cc-switch\\cc-switch.db";
    await act(async () => {
      resolveScan?.(scanResult([], { found: false, sourcePath, format: "sqlite" }));
    });
    await waitFor(() => expect(q(".ai-import-loading")).toBeNull());

    expect(q(".ai-import-empty")!.textContent).toContain("未找到本机 CC Switch 数据");
    expect(q(".ai-import-empty")!.textContent).toContain("CC Switch 已安装并至少配置过一个服务");
    expect(q(".ai-import-source-path")!.textContent).toBe(sourcePath);
    expect(q(".ai-import-source-path")!.getAttribute("title")).toBe(sourcePath);
    expect(q(".ai-import-source-format")!.textContent).toBe("sqlite");
    expect(q(".ai-import-list")).toBeNull();

    // 空态下「重新扫描」可用，拿到数据后列表渲染出来
    apiMock.scanCCSwitchProviders.mockResolvedValueOnce(scanResult([ccProvider()]));
    fireEvent.click(q<HTMLButtonElement>(".ai-import-empty .ai-import-rescan-btn")!);
    await waitFor(() => expect(q(".ai-import-row")).toBeTruthy());
    expect(apiMock.scanCCSwitchProviders).toHaveBeenCalledTimes(2);
    expect(q(".ai-import-empty")).toBeNull();
    expect(q(".ai-import-row")!.textContent).toContain("Claude 中转");
  });

  it("扫描失败显示 errorText（不吞成空结果）；重新扫描成功后恢复列表", async () => {
    apiMock.scanCCSwitchProviders.mockRejectedValueOnce(new Error("EACCES: permission denied"));
    renderView();
    openConfigModal();
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-import-btn")!);

    await waitFor(() => expect(q(".ai-import-state .ai-form-error")).toBeTruthy());
    expect(q(".ai-import-loading")).toBeNull();
    const alert = q(".ai-import-state .ai-form-error")!;
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("扫描 CC Switch 失败");
    expect(alert.textContent).toContain("EACCES: permission denied");
    expect(q(".ai-import-row")).toBeNull();
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("import");
    expect(q(".ai-import-view")).toBeTruthy();

    apiMock.scanCCSwitchProviders.mockResolvedValueOnce(scanResult([ccProvider()]));
    fireEvent.click(q<HTMLButtonElement>(".ai-import-state .ai-import-retry-btn")!);
    await waitFor(() => expect(q(".ai-import-row")).toBeTruthy());
    expect(q(".ai-import-state")).toBeNull();
    expect(apiMock.scanCCSwitchProviders).toHaveBeenCalledTimes(2);
  });

  it("列表渲染：可导入 / 已导入 / 不可导入；checkbox 可访问名称、App/协议/Key 状态、脱敏 Base URL 与 title、skipReason", async () => {
    seedProvider({
      name: "已有 Codex",
      baseUrl: "https://existing.example.com/v1",
      model: "gpt-5-codex",
      protocol: "openai-responses",
      source: "cc-switch",
      sourceKey: "codex:existing",
      sourceAppType: "codex",
    });
    const importable = ccProvider({ baseUrl: "https://user:pass@relay.example.com/api?key=sk-leak#frag" });
    const existing = ccProvider({
      key: "codex:existing",
      appType: "codex",
      id: "existing",
      name: "已有 Codex",
      protocol: "openai-responses",
      baseUrl: "https://existing.example.com/v1",
      model: "gpt-5-codex",
      hasApiKey: false,
    });
    const skipped = ccProvider({
      key: "dsh:local",
      appType: "dsh",
      id: "local",
      name: "DSH 本地",
      protocol: "openai-chat",
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "dsh-model",
      hasApiKey: false,
      importable: false,
      skipReason: "缺少接口地址",
    });
    apiMock.scanCCSwitchProviders.mockResolvedValueOnce(scanResult([importable, existing, skipped]));
    await openImportModal();
    await waitFor(() => expect(qa(".ai-import-row")).toHaveLength(3));

    const row = (key: string) => q(`.ai-import-row[data-key="${key}"]`)!;

    const importableRow = row("claude:relay-a");
    expect(importableRow.getAttribute("data-importable")).toBe("true");
    expect(importableRow.getAttribute("data-imported")).toBe("false");
    expect(importableRow.textContent).toContain("Claude 中转");
    expect(importableRow.textContent).toContain("Claude");
    expect(importableRow.textContent).toContain("Anthropic");
    expect(importableRow.textContent).toContain("claude-sonnet-4-5");
    expect(importableRow.textContent).toContain("https://relay.example.com/api");
    expect(importableRow.textContent).toContain("API Key 已配置");
    expect(importableRow.textContent).not.toContain("user:pass");
    expect(importableRow.textContent).not.toContain("sk-leak");
    expect(importableRow.querySelector(".ai-import-row-url")!.getAttribute("title")).toBe("https://relay.example.com/api");
    const importableCheckbox = screen.getByRole("checkbox", { name: "选择 Claude 中转" }) as HTMLInputElement;
    expect(importableCheckbox.disabled).toBe(false);
    expect(importableCheckbox.checked).toBe(false);

    const existingRow = row("codex:existing");
    expect(existingRow.getAttribute("data-imported")).toBe("true");
    expect(existingRow.textContent).toContain("已导入");
    expect(existingRow.textContent).toContain("Codex");
    expect(existingRow.textContent).toContain("Responses");
    expect(existingRow.textContent).toContain("无需 Key");
    expect((screen.getByRole("checkbox", { name: "选择 已有 Codex" }) as HTMLInputElement).disabled).toBe(true);

    const skippedRow = row("dsh:local");
    expect(skippedRow.getAttribute("data-importable")).toBe("false");
    expect(skippedRow.getAttribute("data-imported")).toBe("false");
    expect(skippedRow.textContent).toContain("DSH");
    expect(skippedRow.textContent).toContain("Chat");
    expect(skippedRow.textContent).toContain("无需 Key");
    expect(skippedRow.textContent).toContain("不可导入：缺少接口地址");
    expect((screen.getByRole("checkbox", { name: "选择 DSH 本地" }) as HTMLInputElement).disabled).toBe(true);

    expect(q(".ai-import-source-path")!.textContent).toContain(".cc-switch");
    expect(q(".ai-import-source-format")!.textContent).toBe("sqlite");
  });

  it("多选与全选：只选可导入且未导入项；已选 N 项、全选/取消全选文案与主按钮禁用态同步", async () => {
    seedProvider({
      name: "已有服务",
      baseUrl: "https://existing.example.com/v1",
      model: "m",
      source: "cc-switch",
      sourceKey: "existing:1",
      sourceAppType: "codex",
    });
    const a = ccProvider({ key: "claude:a", id: "a", name: "Claude A" });
    const b = ccProvider({
      key: "codex:b",
      appType: "codex",
      id: "b",
      name: "Codex B",
      protocol: "openai-responses",
      baseUrl: "https://b.example.com/v1",
      model: "gpt-5-codex",
      hasApiKey: false,
    });
    const existing = ccProvider({
      key: "existing:1",
      appType: "codex",
      id: "existing",
      name: "已有服务",
      protocol: "openai-chat",
      baseUrl: "https://existing.example.com/v1",
      model: "m",
      hasApiKey: false,
    });
    const blocked = ccProvider({
      key: "dsh:blocked",
      appType: "dsh",
      id: "blocked",
      name: "DSH 不可导入",
      importable: false,
      skipReason: "不支持",
    });
    apiMock.scanCCSwitchProviders.mockResolvedValueOnce(scanResult([a, b, existing, blocked]));
    await openImportModal();
    await waitFor(() => expect(qa(".ai-import-row")).toHaveLength(4));

    const submit = q<HTMLButtonElement>(".ai-import-submit-btn")!;
    const selectAll = q<HTMLButtonElement>(".ai-import-select-all-btn")!;
    const count = () => q(".ai-import-selected-count")!.textContent;
    expect(count()).toBe("已选 0 项");
    expect(submit.disabled).toBe(true);
    expect(q(".ai-import-hint")!.textContent).toBe("还未选择要导入的服务");
    expect(selectAll.disabled).toBe(false);
    expect(selectAll.textContent).toBe("全选可导入");

    const cbA = screen.getByRole("checkbox", { name: "选择 Claude A" }) as HTMLInputElement;
    const cbB = screen.getByRole("checkbox", { name: "选择 Codex B" }) as HTMLInputElement;
    fireEvent.click(cbA);
    expect(cbA.checked).toBe(true);
    expect(count()).toBe("已选 1 项");
    expect(submit.disabled).toBe(false);
    expect(q(".ai-import-hint")).toBeNull();
    expect(selectAll.textContent).toBe("全选可导入");

    fireEvent.click(cbB);
    expect(count()).toBe("已选 2 项");
    expect(selectAll.textContent).toBe("取消全选");

    fireEvent.click(selectAll);
    expect(count()).toBe("已选 0 项");
    expect(cbA.checked).toBe(false);
    expect(cbB.checked).toBe(false);
    expect(submit.disabled).toBe(true);
    expect(selectAll.textContent).toBe("全选可导入");

    fireEvent.click(selectAll);
    expect(count()).toBe("已选 2 项");
    expect(cbA.checked).toBe(true);
    expect(cbB.checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: "选择 已有服务" }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("checkbox", { name: "选择 DSH 不可导入" }) as HTMLInputElement).checked).toBe(false);
    expect(submit.disabled).toBe(false);
    expect(selectAll.textContent).toBe("取消全选");

    fireEvent.click(cbA);
    expect(count()).toBe("已选 1 项");
    expect(cbA.checked).toBe(false);
    expect(selectAll.textContent).toBe("全选可导入");
  });

  it("导入所选：先建 provider 再写 secure secret；保留来源字段/协议/models；成功后刷新父级列表并提示；已导入项不再可选", async () => {
    const claude = ccProvider({ apiKey: "sk-ant-imported-secret-123" });
    const codex = ccProvider({
      key: "codex:two",
      appType: "codex",
      id: "two",
      name: "Codex 官方",
      protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-5-codex",
      models: ["gpt-5-codex"],
      description: "Codex 说明",
      hasApiKey: false,
      apiKey: "",
    });
    apiMock.scanCCSwitchProviders.mockResolvedValue(scanResult([{ ...claude, apiKey: undefined }, { ...codex }]));
    let resolveImport: ((value: CCSwitchProvider[]) => void) | undefined;
    apiMock.importCCSwitchProviders.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveImport = resolve;
        })
    );

    renderView();
    openConfigModal();
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-import-btn")!);
    await waitFor(() => expect(qa(".ai-import-row")).toHaveLength(2));

    fireEvent.click(q<HTMLButtonElement>(".ai-import-select-all-btn")!);
    expect(q(".ai-import-selected-count")!.textContent).toBe("已选 2 项");
    fireEvent.click(q<HTMLButtonElement>(".ai-import-submit-btn")!);
    await waitFor(() => expect(apiMock.importCCSwitchProviders).toHaveBeenCalledTimes(1));
    expect(apiMock.importCCSwitchProviders).toHaveBeenCalledWith(["claude:relay-a", "codex:two"]);

    // 导入中：主按钮 busy 文案 + 禁用，勾选/取消禁用；Esc 不打断导入
    const submit = q<HTMLButtonElement>(".ai-import-submit-btn")!;
    expect(submit.disabled).toBe(true);
    expect(submit.textContent).toBe("导入中…");
    expect(q<HTMLButtonElement>(".ai-import-cancel-btn")!.disabled).toBe(true);
    expect(q<HTMLButtonElement>(".ai-import-select-all-btn")!.disabled).toBe(true);
    expect(qa<HTMLInputElement>(".ai-import-checkbox").every((box) => box.disabled)).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(q(".ai-import-view")).toBeTruthy();
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("import");

    await act(async () => {
      resolveImport?.([claude, codex]);
    });
    await waitFor(() => expect(q(".ai-import-view")).toBeNull());
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("providers");

    const ai = loadSettings().ai;
    expect(ai.providers).toHaveLength(2);
    const savedClaude = ai.providers.find((provider) => provider.sourceKey === "claude:relay-a")!;
    const savedCodex = ai.providers.find((provider) => provider.sourceKey === "codex:two")!;
    expect(savedClaude).toBeTruthy();
    expect(savedCodex).toBeTruthy();
    expect(savedClaude.source).toBe("cc-switch");
    expect(savedClaude.sourceKey).toBe("claude:relay-a");
    expect(savedClaude.sourceAppType).toBe("claude");
    expect(savedClaude.protocol).toBe("anthropic");
    expect(savedClaude.name).toBe("Claude 中转");
    expect(savedClaude.baseUrl).toBe("https://relay.example.com/api");
    expect(savedClaude.model).toBe("claude-sonnet-4-5");
    expect(savedClaude.description).toBe("来自 CC Switch 的 Claude 服务");
    expect(savedClaude.model).toBe("claude-sonnet-4-5");
    expect(savedClaude.modelConfigs.map((config) => config.name)).toEqual(["claude-sonnet-4-5", "claude-opus-4-1"]);
    expect(savedClaude.modelConfigs[0]!.inputTypes).toEqual(["text"]);
    expect(savedClaude.modelConfigs[0]!.reasoningLevels.map((level) => level.label)).toEqual(["off", "low", "medium", "high"]);
    expect(savedClaude.apiKeyRef).toEqual(pointerFor(savedClaude.id));
    expect(savedCodex.source).toBe("cc-switch");
    expect(savedCodex.sourceAppType).toBe("codex");
    expect(savedCodex.protocol).toBe("openai-responses");
    expect(savedCodex.model).toBe("gpt-5-codex");
    expect(savedCodex.modelConfigs.map((config) => config.name)).toEqual(["gpt-5-codex"]);
    expect(savedCodex.apiKeyRef).toBeUndefined();
    // 首个导入项自动成为当前服务（原 activeProviderId 为空）
    expect(ai.activeProviderId).toBe(savedClaude.id);
    // 只有带 Key 的那项写凭据库，明文只走 secure secret，不进设置
    expect(secretMock.writeAndVerifySecret).toHaveBeenCalledTimes(1);
    expect(secretMock.writeAndVerifySecret).toHaveBeenCalledWith({
      namespace: "ai-provider",
      ownerId: savedClaude.id,
      field: "apiKey",
      value: "sk-ant-imported-secret-123",
    });
    const dump = localStorageDump();
    expect(dump).not.toContain("sk-ant-imported-secret-123");
    expect(document.body.textContent).not.toContain("sk-ant-imported-secret-123");

    // 回到服务配置：列表已刷新、提示已导入 2 个、表单载入首个导入项
    expect(qa(".ai-provider-item")).toHaveLength(2);
    expect(q(".ai-settings-panel")!.textContent).toContain("已导入 2 个服务");
    expect(q(".ai-settings-panel")!.textContent).toContain("来自 CC Switch · Claude");
    expect(q(".ai-settings-panel")!.textContent).toContain("来自 CC Switch · Codex");
    expect(q<HTMLInputElement>('input[name="name"]')!.value).toBe("Claude 中转");
    expect(q<HTMLSelectElement>('select[name="protocol"]')!.value).toBe("anthropic");
    await waitFor(() => expect(q<HTMLInputElement>('input[name="ai-api-key"]')!.value).toBe("sk-from-vault"));
    expect(q(".ai-form-error")).toBeNull();

    // 再次进入导入：两项都显示「已导入」并禁用，不能重复导入
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-import-btn")!);
    await waitFor(() => expect(qa(".ai-import-row")).toHaveLength(2));
    expect(qa(".ai-import-row").every((row) => row.getAttribute("data-imported") === "true")).toBe(true);
    expect(qa(".ai-import-row .ai-badge-imported")).toHaveLength(2);
    expect(qa<HTMLInputElement>(".ai-import-checkbox").every((box) => box.disabled && !box.checked)).toBe(true);
    expect(q(".ai-import-selected-count")!.textContent).toBe("已选 0 项");
    expect(q<HTMLButtonElement>(".ai-import-select-all-btn")!.disabled).toBe(true);
    expect(q<HTMLButtonElement>(".ai-import-submit-btn")!.disabled).toBe(true);
    expect(localStorageDump()).not.toContain("sk-ant-imported-secret-123");
  });

  it("密钥写入失败：回滚刚建 provider、计入失败并展示脱敏原因、留在导入界面；同批其他项继续导入", async () => {
    const failing = ccProvider({
      key: "claude:bad",
      id: "bad",
      name: "会失败的服务",
      baseUrl: "https://bad.example.com/api",
      model: "claude-bad",
      apiKey: "sk-super-secret-rollback",
    });
    const good = ccProvider({
      key: "codex:good",
      appType: "codex",
      id: "good",
      name: "能成功的服务",
      protocol: "openai-responses",
      baseUrl: "https://good.example.com/v1",
      model: "gpt-5-good",
      apiKey: "sk-good-secret",
      hasApiKey: true,
    });
    apiMock.scanCCSwitchProviders.mockResolvedValueOnce(
      scanResult([
        { ...failing, apiKey: undefined },
        { ...good, apiKey: undefined },
      ])
    );
    apiMock.importCCSwitchProviders.mockResolvedValueOnce([failing, good]);
    secretMock.writeAndVerifySecret.mockImplementationOnce(async () => {
      throw new Error("vault locked for sk-super-secret-rollback");
    });
    await openImportModal();
    await waitFor(() => expect(qa(".ai-import-row")).toHaveLength(2));

    fireEvent.click(q<HTMLButtonElement>(".ai-import-select-all-btn")!);
    fireEvent.click(q<HTMLButtonElement>(".ai-import-submit-btn")!);
    await waitFor(() => expect(q(".ai-import-failures")).toBeTruthy());

    expect(apiMock.importCCSwitchProviders).toHaveBeenCalledWith(["claude:bad", "codex:good"]);
    expect(secretMock.writeAndVerifySecret).toHaveBeenCalledTimes(2);
    const ai = loadSettings().ai;
    expect(ai.providers).toHaveLength(1);
    const kept = ai.providers[0]!;
    expect(kept.sourceKey).toBe("codex:good");
    expect(kept.protocol).toBe("openai-responses");
    expect(kept.apiKeyRef).toEqual(pointerFor(kept.id));
    expect(secretMock.writeAndVerifySecret.mock.calls[1]![0]).toEqual({
      namespace: "ai-provider",
      ownerId: kept.id,
      field: "apiKey",
      value: "sk-good-secret",
    });
    // 失败项已回滚，不保留半截 provider；active 指向唯一成功项
    expect(ai.providers.some((provider) => provider.sourceKey === "claude:bad")).toBe(false);
    expect(ai.activeProviderId).toBe(kept.id);

    // 留在导入界面：汇总成功/失败数量，失败原因脱敏且不含明文 Key
    expect(q(".ai-import-view")).toBeTruthy();
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("import");
    expect(q(".ai-import-view")!.textContent).toContain("导入失败 1 个服务");
    expect(q(".ai-import-view")!.textContent).toContain("已导入 1 个服务");
    expect(q(".ai-import-failures")!.textContent).toContain("会失败的服务");
    expect(q(".ai-import-failures")!.textContent).toContain("vault locked for ***");
    expect(q(".ai-import-failures")!.textContent).not.toContain("sk-super-secret-rollback");
    expect(document.body.textContent).not.toContain("sk-super-secret-rollback");
    expect(localStorageDump()).not.toContain("sk-super-secret-rollback");
    expect(localStorageDump()).not.toContain("sk-good-secret");

    // 行状态：成功项变「已导入」禁用；失败项仍可选，可重试
    expect(q('.ai-import-row[data-key="codex:good"]')!.getAttribute("data-imported")).toBe("true");
    expect((screen.getByRole("checkbox", { name: "选择 能成功的服务" }) as HTMLInputElement).disabled).toBe(true);
    expect(q('.ai-import-row[data-key="claude:bad"]')!.getAttribute("data-imported")).toBe("false");
    const retryCheckbox = screen.getByRole("checkbox", { name: "选择 会失败的服务" }) as HTMLInputElement;
    expect(retryCheckbox.disabled).toBe(false);
    expect(retryCheckbox.checked).toBe(false);
    expect(q(".ai-import-selected-count")!.textContent).toBe("已选 0 项");
    expect(q<HTMLButtonElement>(".ai-import-submit-btn")!.disabled).toBe(true);
    expect(q<HTMLButtonElement>(".ai-import-cancel-btn")!.disabled).toBe(false);

    // 取消回到服务配置：只留成功项并展示导入提示
    fireEvent.click(q<HTMLButtonElement>(".ai-import-cancel-btn")!);
    expect(q(".ai-import-view")).toBeNull();
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("providers");
    expect(qa(".ai-provider-item")).toHaveLength(1);
    expect(q(".ai-settings-panel")!.textContent).toContain("能成功的服务");
    expect(q(".ai-settings-panel")!.textContent).toContain("已导入 1 个服务");
  });

  it("导入接口失败：展示错误原因，不写任何 provider 与密钥；导入视图保留、选择不丢且按钮恢复可用", async () => {
    const provider = ccProvider({ apiKey: "sk-never-written" });
    apiMock.scanCCSwitchProviders.mockResolvedValueOnce(scanResult([{ ...provider, apiKey: undefined }]));
    apiMock.importCCSwitchProviders.mockRejectedValueOnce(new Error("CC Switch 数据库被占用"));
    await openImportModal();
    await waitFor(() => expect(q(".ai-import-row")).toBeTruthy());

    const checkbox = screen.getByRole("checkbox", { name: "选择 Claude 中转" }) as HTMLInputElement;
    fireEvent.click(checkbox);
    fireEvent.click(q<HTMLButtonElement>(".ai-import-submit-btn")!);
    await waitFor(() => expect(q(".ai-import-content .ai-form-error")).toBeTruthy());

    const alert = q(".ai-import-content .ai-form-error")!;
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("导入失败");
    expect(alert.textContent).toContain("CC Switch 数据库被占用");
    expect(loadSettings().ai.providers).toHaveLength(0);
    expect(secretMock.writeAndVerifySecret).not.toHaveBeenCalled();
    expect(q(".ai-import-view")).toBeTruthy();
    expect(q(".ai-import-failures")).toBeNull();
    const submit = q<HTMLButtonElement>(".ai-import-submit-btn")!;
    expect(submit.disabled).toBe(false);
    expect(submit.textContent).toBe("导入所选服务");
    expect(checkbox.checked).toBe(true);
    expect(document.body.textContent).not.toContain("sk-never-written");
    expect(localStorageDump()).not.toContain("sk-never-written");
  });

  it("执行时再次跳过已存在的 sourceKey：不写密钥、不重复建 provider，回到设置并说明跳过数量", async () => {
    const provider = ccProvider({ apiKey: "sk-should-not-write" });
    apiMock.scanCCSwitchProviders.mockResolvedValueOnce(scanResult([{ ...provider, apiKey: undefined }]));
    let resolveImport: ((value: CCSwitchProvider[]) => void) | undefined;
    apiMock.importCCSwitchProviders.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveImport = resolve;
        })
    );
    await openImportModal();
    await waitFor(() => expect(q(".ai-import-row")).toBeTruthy());

    fireEvent.click(screen.getByRole("checkbox", { name: "选择 Claude 中转" }));
    fireEvent.click(q<HTMLButtonElement>(".ai-import-submit-btn")!);
    await waitFor(() => expect(apiMock.importCCSwitchProviders).toHaveBeenCalledTimes(1));

    // 导入请求在途时，别处已导入了同一个 sourceKey：执行落盘前再核一遍，跳过且不写密钥
    const existing = upsertAIProvider({
      name: "并发导入的服务",
      baseUrl: "https://relay.example.com/api",
      model: "claude-sonnet-4-5",
      protocol: "anthropic",
      source: "cc-switch",
      sourceKey: "claude:relay-a",
      sourceAppType: "claude",
    });
    await act(async () => {
      resolveImport?.([provider]);
    });
    await waitFor(() => expect(q(".ai-import-view")).toBeNull());
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("providers");

    expect(secretMock.writeAndVerifySecret).not.toHaveBeenCalled();
    const ai = loadSettings().ai;
    expect(ai.providers).toHaveLength(1);
    expect(ai.providers[0]!.id).toBe(existing.id);
    expect(q(".ai-settings-panel")!.textContent).toContain("已跳过 1 个已导入的服务。");
    expect(qa(".ai-provider-item")).toHaveLength(1);
    expect(localStorageDump()).not.toContain("sk-should-not-write");
  });

  it("导入视图非 modal：无 dialog/遮罩，返回设置与取消都回到 providers，Esc 不关闭内嵌面板", async () => {
    renderView();
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-import-btn")!);
    await waitFor(() => expect(q(".ai-import-empty")).toBeTruthy());
    expect(q(".ai-import-view")).toBeTruthy();
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("import");
    expect(q(".modal")).toBeNull();
    expect(q(".modal-overlay")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(q(".ai-import-back-btn")!.textContent).toBe("返回设置");

    // Esc 不关闭导入视图，也不关闭面板
    fireEvent.keyDown(window, { key: "Escape" });
    expect(q(".ai-import-view")).toBeTruthy();
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("import");

    // 返回设置按钮回到 providers 页签
    fireEvent.click(q<HTMLButtonElement>(".ai-import-back-btn")!);
    expect(q(".ai-import-view")).toBeNull();
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("providers");
    expect(q(".ai-provider-list-pane")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "AI 配置" }).getAttribute("aria-selected")).toBe("true");

    // 再次进入点取消也回到 providers；每次进入都会重新扫描
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-import-btn")!);
    await waitFor(() => expect(q(".ai-import-empty")).toBeTruthy());
    fireEvent.click(q<HTMLButtonElement>(".ai-import-cancel-btn")!);
    expect(q(".ai-import-view")).toBeNull();
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("providers");
    expect(apiMock.scanCCSwitchProviders).toHaveBeenCalledTimes(2);
  });

  it("导入后的服务可展开编辑模型并保留来源字段/Key 指针、内部活跃仍为首个；测试连接用导入协议与活跃模型；删除清理密文", async () => {
    const provider = ccProvider({ apiKey: "sk-imported-edit-secret" });
    apiMock.scanCCSwitchProviders.mockResolvedValueOnce(scanResult([{ ...provider, apiKey: undefined }]));
    apiMock.importCCSwitchProviders.mockResolvedValueOnce([provider]);
    await openImportModal();
    await waitFor(() => expect(q(".ai-import-row")).toBeTruthy());
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 Claude 中转" }));
    fireEvent.click(q<HTMLButtonElement>(".ai-import-submit-btn")!);
    await waitFor(() => expect(q(".ai-import-view")).toBeNull());
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("providers");

    const saved = loadSettings().ai.providers[0]!;
    const originalPointer = saved.apiKeyRef!;
    expect(saved.protocol).toBe("anthropic");
    await waitFor(() => expect(q<HTMLInputElement>('input[name="ai-api-key"]')!.value).toBe("sk-from-vault"));

    // 编辑：展开第二个模型改上下文与名称，留空 Key 保留原指针与来源；不再通过 UI 切换「当前模型」
    expect(saved.modelConfigs.map((config) => config.name)).toEqual(["claude-sonnet-4-5", "claude-opus-4-1"]);
    expect(q(".ai-model-config-card.is-active")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "claude-opus-4-1" }));
    const secondCard = qa(".ai-model-config-card")[1]!;
    expect(secondCard.getAttribute("data-expanded")).toBe("true");
    expect(secondCard.querySelector<HTMLInputElement>('input[name="modelConfigName"]')!.value).toBe("claude-opus-4-1");
    fireEvent.change(secondCard.querySelector<HTMLInputElement>('input[name="contextWindow"]')!, { target: { value: "200K" } });
    fireEvent.change(secondCard.querySelector<HTMLInputElement>('input[name="modelConfigName"]')!, {
      target: { value: "claude-opus-4-1-custom" },
    });
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    await waitFor(() => expect(loadSettings().ai.providers[0]!.modelConfigs[1]!.name).toBe("claude-opus-4-1-custom"));
    const edited = loadSettings().ai.providers[0]!;
    expect(edited.model).toBe("claude-sonnet-4-5");
    expect(edited.protocol).toBe("anthropic");
    expect(edited.source).toBe("cc-switch");
    expect(edited.sourceKey).toBe("claude:relay-a");
    expect(edited.sourceAppType).toBe("claude");
    expect(edited.modelConfigs.map((config) => config.name)).toEqual(["claude-sonnet-4-5", "claude-opus-4-1-custom"]);
    expect(edited.modelConfigs[1]!.contextWindow).toBe("200K");
    expect(edited.apiKeyRef).toEqual(originalPointer);
    expect(secretMock.writeAndVerifySecret).toHaveBeenCalledTimes(1);

    // 测试连接：读回导入时写入的密文指针，按导入协议发请求
    apiMock.testAIConnection.mockResolvedValueOnce({ content: "pong", model: "claude-sonnet-4-5", durationMs: 9 });
    fireEvent.click(q<HTMLButtonElement>(".ai-test-btn")!);
    await waitFor(() => expect(apiMock.testAIConnection).toHaveBeenCalledTimes(1));
    expect(secretMock.resolveSecret).toHaveBeenCalledWith(originalPointer);
    expect(apiMock.testAIConnection.mock.calls[0]![0]).toEqual(
      expect.objectContaining({
        apiFormat: "anthropic",
        model: "claude-sonnet-4-5",
        apiKey: "sk-from-vault",
        baseUrl: "https://relay.example.com/api",
        reasoningEffort: "",
      })
    );
    await waitFor(() => expect(q(".ai-test-result")?.getAttribute("data-test-state")).toBe("success"));

    // 删除：确认后清理系统凭据库里的 Key（沿用现有删除逻辑）
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-delete-btn")!);
    fireEvent.click(q<HTMLButtonElement>(".ai-delete-confirm-btn")!);
    await waitFor(() => expect(loadSettings().ai.providers).toHaveLength(0));
    expect(secretMock.deleteStoredSecret).toHaveBeenCalledTimes(1);
    expect(secretMock.deleteStoredSecret).toHaveBeenCalledWith(originalPointer);
    expect(q(".ai-provider-list-empty")).toBeTruthy();
  });
});

describe("AiSettingsPanel 内嵌面板与页签", () => {
  it("内嵌面板默认 AI 配置页签：tablist/tab/tabpanel ARIA 关联正确，方向键与 Home/End 切换并移动焦点；非 modal 且 Esc 不关闭", () => {
    renderView();
    const panel = q(".ai-settings-panel")!;
    expect(panel).toBeTruthy();
    expect(panel.getAttribute("data-mode")).toBe("providers");
    expect(q(".modal")).toBeNull();
    expect(q(".modal-overlay")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(q(".ai-open-settings-btn")).toBeNull();
    expect(q(".ai-settings-close")).toBeNull();

    const tablist = screen.getByRole("tablist", { name: "AI 设置页签" });
    expect(tablist.className).toContain("ai-settings-tabs");
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["AI 配置", "AI 参数"]);
    const providersTab = screen.getByRole("tab", { name: "AI 配置" });
    const paramsTab = screen.getByRole("tab", { name: "AI 参数" });
    expect(providersTab.getAttribute("aria-selected")).toBe("true");
    expect(paramsTab.getAttribute("aria-selected")).toBe("false");
    expect(providersTab.getAttribute("tabindex")).toBe("0");
    expect(paramsTab.getAttribute("tabindex")).toBe("-1");

    const providersPanel = document.getElementById(providersTab.getAttribute("aria-controls")!)!;
    const paramsPanel = document.getElementById(paramsTab.getAttribute("aria-controls")!)!;
    expect(providersPanel.getAttribute("role")).toBe("tabpanel");
    expect(paramsPanel.getAttribute("role")).toBe("tabpanel");
    expect(providersPanel.getAttribute("aria-labelledby")).toBe(providersTab.id);
    expect(paramsPanel.getAttribute("aria-labelledby")).toBe(paramsTab.id);
    expect(providersPanel.hasAttribute("hidden")).toBe(false);
    expect(paramsPanel.hasAttribute("hidden")).toBe(true);

    providersTab.focus();
    expect(document.activeElement).toBe(providersTab);
    fireEvent.keyDown(providersTab, { key: "ArrowRight" });
    expect(panel.getAttribute("data-mode")).toBe("params");
    expect(providersTab.getAttribute("aria-selected")).toBe("false");
    expect(paramsTab.getAttribute("aria-selected")).toBe("true");
    expect(providersTab.getAttribute("tabindex")).toBe("-1");
    expect(paramsTab.getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(paramsTab);
    expect(document.getElementById(providersPanel.id)!.hasAttribute("hidden")).toBe(true);
    expect(document.getElementById(paramsPanel.id)!.hasAttribute("hidden")).toBe(false);

    fireEvent.keyDown(paramsTab, { key: "ArrowLeft" });
    expect(panel.getAttribute("data-mode")).toBe("providers");
    expect(document.activeElement).toBe(providersTab);
    expect(providersTab.getAttribute("aria-selected")).toBe("true");
    expect(paramsTab.getAttribute("aria-selected")).toBe("false");

    fireEvent.keyDown(providersTab, { key: "End" });
    expect(panel.getAttribute("data-mode")).toBe("params");
    expect(document.activeElement).toBe(paramsTab);
    fireEvent.keyDown(paramsTab, { key: "Home" });
    expect(panel.getAttribute("data-mode")).toBe("providers");
    expect(document.activeElement).toBe(providersTab);

    fireEvent.keyDown(providersTab, { key: "ArrowDown" });
    expect(panel.getAttribute("data-mode")).toBe("providers");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(q(".ai-settings-panel")).toBeTruthy();
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("providers");
  });

  it("AI 配置页签只显示服务配置（两栏+模型配置），AI 参数页签只显示三个参数与保存；来回切页签保留双方未保存草稿", () => {
    const provider = chatProvider();
    const originalPrompt = loadSettings().ai.systemPrompt;
    renderView();

    const panel = q(".ai-settings-panel")!;
    expect(panel.getAttribute("data-mode")).toBe("providers");
    expect(q(".ai-settings-main")).toBeTruthy();
    expect(q(".ai-settings-main .ai-provider-list-pane")).toBeTruthy();
    expect(q(".ai-settings-main .ai-provider-form")).toBeTruthy();
    expect(q(".ai-provider-import-btn")).toBeTruthy();
    expect(q(".ai-provider-item")).toBeTruthy();
    expect(q(".ai-model-configs")).toBeTruthy();
    expect(q(".ai-model-config-card[data-expanded='true']")).toBeTruthy();
    expect(q('input[name="name"]')).toBeTruthy();
    expect(q('input[name="model"]')).toBeNull();
    expect(q('input[name="modelConfigName"]')).toBeTruthy();
    expect(q('select[name="protocol"]')).toBeTruthy();
    expect(q('input[name="baseUrl"]')).toBeTruthy();
    expect(q('input[name="ai-api-key"]')).toBeTruthy();
    expect(q('textarea[name="systemPrompt"]')).toBeNull();
    expect(q('input[name="temperature"]')).toBeNull();
    expect(q('input[name="maxTokens"]')).toBeNull();
    expect(q(".ai-params-pane")).toBeNull();
    expect(q(".ai-params-body")).toBeNull();
    expect(apiMock.scanCCSwitchProviders).not.toHaveBeenCalled();

    // 在 AI 配置页签做未保存编辑（服务名、当前模型名、上下文窗口）
    fireEvent.change(q<HTMLInputElement>('input[name="name"]')!, { target: { value: "暂存服务名" } });
    fireEvent.change(q<HTMLInputElement>('input[name="modelConfigName"]')!, { target: { value: "draft-model" } });
    fireEvent.change(q<HTMLInputElement>('input[name="contextWindow"]')!, { target: { value: "64K" } });
    expect(qa<HTMLInputElement>('input[name="modelConfigName"]')[0]!.value).toBe("draft-model");

    // 切到 AI 参数页签：只显示三参数与保存
    fireEvent.click(screen.getByRole("tab", { name: "AI 参数" }));
    expect(panel.getAttribute("data-mode")).toBe("params");
    expect(q(".ai-params-pane")).toBeTruthy();
    expect(q(".ai-params-save-btn")).toBeTruthy();
    expect(q(".ai-params-desc")).toBeTruthy();
    expect(qa(".ai-params-pane .field-hint")).toHaveLength(3);
    const prompt = q<HTMLTextAreaElement>('textarea[name="systemPrompt"]')!;
    const temperature = q<HTMLInputElement>('input[name="temperature"]')!;
    const maxTokens = q<HTMLInputElement>('input[name="maxTokens"]')!;
    expect(prompt).toBeTruthy();
    expect(temperature.type).toBe("number");
    expect(maxTokens.type).toBe("number");
    expect(Array.from(panel.querySelectorAll("input, textarea, select")).map((el) => (el as HTMLInputElement).name)).toEqual([
      "systemPrompt",
      "temperature",
      "maxTokens",
    ]);
    expect(q(".ai-settings-main")).toBeNull();
    expect(q(".ai-provider-list-pane")).toBeNull();
    expect(q(".ai-provider-list")).toBeNull();
    expect(q(".ai-provider-item")).toBeNull();
    expect(q(".ai-provider-form")).toBeNull();
    expect(q(".ai-provider-import-btn")).toBeNull();
    expect(q(".ai-provider-new-btn")).toBeNull();
    expect(q(".ai-model-configs")).toBeNull();
    expect(q('input[name="name"]')).toBeNull();
    expect(q('input[name="model"]')).toBeNull();
    expect(q('input[name="baseUrl"]')).toBeNull();
    expect(q('input[name="ai-api-key"]')).toBeNull();
    expect(q('input[name="description"]')).toBeNull();
    expect(q('input[name="contextWindow"]')).toBeNull();
    expect(q('input[name="modelConfigName"]')).toBeNull();
    expect(q('select[name="protocol"]')).toBeNull();
    expect(apiMock.scanCCSwitchProviders).not.toHaveBeenCalled();
    expect(apiMock.importCCSwitchProviders).not.toHaveBeenCalled();

    fireEvent.change(prompt, { target: { value: "参数草稿" } });
    fireEvent.change(temperature, { target: { value: "0.5" } });
    fireEvent.change(maxTokens, { target: { value: "1234" } });

    // 切回 AI 配置：provider 表单的未保存编辑仍在
    fireEvent.click(screen.getByRole("tab", { name: "AI 配置" }));
    expect(panel.getAttribute("data-mode")).toBe("providers");
    expect(q<HTMLInputElement>('input[name="name"]')!.value).toBe("暂存服务名");
    expect(q<HTMLInputElement>('input[name="modelConfigName"]')!.value).toBe("draft-model");
    expect(qa<HTMLInputElement>('input[name="modelConfigName"]')[0]!.value).toBe("draft-model");
    expect(q<HTMLInputElement>('input[name="contextWindow"]')!.value).toBe("64K");
    expect(q('textarea[name="systemPrompt"]')).toBeNull();
    expect(q(".ai-params-pane")).toBeNull();

    // 再切回 AI 参数：未保存的参数草稿也仍在，且磁盘设置未被写入
    fireEvent.click(screen.getByRole("tab", { name: "AI 参数" }));
    expect(q<HTMLTextAreaElement>('textarea[name="systemPrompt"]')!.value).toBe("参数草稿");
    expect(q<HTMLInputElement>('input[name="temperature"]')!.value).toBe("0.5");
    expect(q<HTMLInputElement>('input[name="maxTokens"]')!.value).toBe("1234");
    expect(loadSettings().ai.systemPrompt).toBe(originalPrompt);
    expect(loadSettings().ai.providers[0]!.name).toBe(provider.name);
    expect(loadSettings().ai.providers[0]!.model).toBe(provider.model);
  });

  it("AI 参数保存成功：持久化三参数，不改变 permissionMode 与 providers/模型配置；成功提示保留，卸载重挂默认 AI 配置页签、切参数页回显", () => {
    const provider = chatProvider();
    updateAISettings({ permissionMode: "full" });
    const providersBefore = JSON.stringify(loadSettings().ai.providers);
    const first = renderView();
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("providers");
    fireEvent.click(screen.getByRole("tab", { name: "AI 参数" }));

    fireEvent.change(q<HTMLTextAreaElement>('textarea[name="systemPrompt"]')!, { target: { value: "你是参数测试助手" } });
    fireEvent.change(q<HTMLInputElement>('input[name="temperature"]')!, { target: { value: "0.65" } });
    fireEvent.change(q<HTMLInputElement>('input[name="maxTokens"]')!, { target: { value: "3072" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-params-save-btn")!);

    const saved = loadSettings().ai;
    expect(saved.systemPrompt).toBe("你是参数测试助手");
    expect(saved.temperature).toBe(0.65);
    expect(saved.maxTokens).toBe(3072);
    expect(saved.permissionMode).toBe("full");
    expect(localStorage.getItem("cs.settings") ?? "").toContain('"permissionMode":"full"');
    expect(JSON.stringify(saved.providers)).toBe(providersBefore);
    expect(saved.providers[0]!.id).toBe(provider.id);
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("params");
    const notice = q(".ai-params-pane .ai-form-notice")!;
    expect(notice).toBeTruthy();
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.textContent).toBe("对话参数已保存。");
    expect(q(".ai-params-pane .ai-form-error")).toBeNull();

    // 切回配置再切参数：仍显示已保存值
    fireEvent.click(screen.getByRole("tab", { name: "AI 配置" }));
    expect(q(".ai-settings-main")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "AI 参数" }));
    expect(q<HTMLTextAreaElement>('textarea[name="systemPrompt"]')!.value).toBe("你是参数测试助手");
    expect(q<HTMLInputElement>('input[name="temperature"]')!.value).toBe("0.65");
    expect(q<HTMLInputElement>('input[name="maxTokens"]')!.value).toBe("3072");

    // 卸载重挂（模拟离开/回到设置页）：默认回到 AI 配置页签；切到 AI 参数仍是已保存值
    first.unmount();
    renderView();
    expect(q(".ai-settings-panel")!.getAttribute("data-mode")).toBe("providers");
    expect(screen.getByRole("tab", { name: "AI 配置" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "AI 参数" }).getAttribute("aria-selected")).toBe("false");
    expect(q(".ai-settings-main")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "AI 参数" }));
    expect(q<HTMLTextAreaElement>('textarea[name="systemPrompt"]')!.value).toBe("你是参数测试助手");
    expect(q<HTMLInputElement>('input[name="temperature"]')!.value).toBe("0.65");
    expect(q<HTMLInputElement>('input[name="maxTokens"]')!.value).toBe("3072");
    expect(loadSettings().ai.permissionMode).toBe("full");
  });

  it("Provider 配置里的来源 badge 保留（来自 CC Switch · Codex），且面板内无页头设置入口/对话控件", () => {
    seedProvider({
      name: "导入服务",
      baseUrl: "https://relay.example.com/v1",
      model: "gpt-5-codex",
      protocol: "openai-responses",
      source: "cc-switch",
      sourceKey: "codex:1",
      sourceAppType: "codex",
    });
    renderView();
    expect(q(".ai-provider-item .ai-badge-source")!.textContent).toBe("来自 CC Switch · Codex");
    expect(q(".ai-open-settings-btn")).toBeNull();
    expect(q(".ai-composer")).toBeNull();
    expect(q(".ai-page")).toBeNull();
  });
});

describe("AiSettingsPanel 模型配置、获取上游模型列表与选择模型", () => {
  function modelCards(): HTMLElement[] {
    return qa<HTMLElement>(".ai-model-config-card");
  }

  function cardByName(name: string): HTMLElement {
    const card = modelCards().find((item) => item.querySelector(".ai-model-accordion-name")?.textContent === name);
    if (!card) throw new Error(`model card not found: ${name}`);
    return card;
  }

  function toggleFor(name: string): HTMLButtonElement {
    return cardByName(name).querySelector<HTMLButtonElement>(".ai-model-accordion-toggle")!;
  }

  function reasoningRowsIn(card: HTMLElement): HTMLElement[] {
    return Array.from(card.querySelectorAll<HTMLElement>(".ai-reasoning-row:not(.ai-reasoning-row-head)"));
  }

  function modelNameInputs(): HTMLInputElement[] {
    return qa<HTMLInputElement>('input[name="modelConfigName"]');
  }

  function pickerCheckbox(id: string): HTMLInputElement {
    return screen.getByRole("checkbox", { name: `选择模型 ${id}` }) as HTMLInputElement;
  }

  function pickerRowIds(): Array<string | null> {
    return qa(".ai-model-picker-row").map((row) => row.getAttribute("data-model-id"));
  }

  function pickerAddedBadge(id: string): string | null {
    return q(`.ai-model-picker-row[data-model-id="${id}"] .ai-model-picker-added`)?.textContent ?? null;
  }

  async function openPicker(expectCall = true): Promise<void> {
    const before = apiMock.listAIModels.mock.calls.length;
    fireEvent.click(q<HTMLButtonElement>(".ai-fetch-models-btn")!);
    await waitFor(() => expect(q(".ai-model-picker-modal")).toBeTruthy());
    if (expectCall) expect(apiMock.listAIModels.mock.calls.length).toBeGreaterThan(before);
  }

  function cancelPicker(): void {
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
  }

  it("不再显示当前模型语义 UI：无顶层模型名/radio/当前模型 badge/设为当前/添加模型；模型可独立展开收起编辑并保存，活跃模型改名后仍保留", async () => {
    const cfgA = createAIModelConfig("model-a");
    cfgA.contextWindow = "128K";
    cfgA.maxOutputTokens = "16K";
    cfgA.inputTypes = ["text"];
    const cfgB = createAIModelConfig("model-b");
    cfgB.contextWindow = "64K";
    cfgB.maxOutputTokens = "8K";
    cfgB.inputTypes = ["text"];
    const provider = seedProvider({
      name: "多模型服务",
      baseUrl: "https://multi.example.com/v1",
      model: "model-a",
      apiKey: "k",
      modelConfigs: [cfgA, cfgB],
    });
    renderView();

    expect(q('input[name="model"]')).toBeNull();
    expect(q('input[type="radio"]')).toBeNull();
    expect(q(".ai-badge-model-current")).toBeNull();
    expect(q(".ai-model-set-current-btn")).toBeNull();
    expect(q(".ai-add-model-btn")).toBeNull();
    const modelGroup = q(".ai-model-configs")!;
    expect(modelGroup.textContent).not.toContain("当前模型");
    expect(modelGroup.textContent).not.toContain("设为当前");
    expect(q(".ai-fetch-models-btn")!.textContent).toContain("获取上游模型列表");
    expect(q(".ai-fetch-models-btn svg")).toBeTruthy();

    // 默认展开第一个，第二个折叠；折叠时编辑区不在 DOM
    expect(modelCards()).toHaveLength(2);
    expect(toggleFor("model-a").getAttribute("aria-expanded")).toBe("true");
    expect(toggleFor("model-b").getAttribute("aria-expanded")).toBe("false");
    expect(cardByName("model-a").querySelector('input[name="contextWindow"]')).toBeTruthy();
    expect(cardByName("model-b").querySelector('input[name="contextWindow"]')).toBeNull();
    expect(modelNameInputs().map((input) => input.value)).toEqual(["model-a"]);

    // 展开第二个（可多个同时展开），两卡可独立编辑
    fireEvent.click(toggleFor("model-b"));
    expect(toggleFor("model-b").getAttribute("aria-expanded")).toBe("true");
    expect(cardByName("model-a").querySelector('input[name="contextWindow"]')).toBeTruthy();
    expect(cardByName("model-b").querySelector('input[name="contextWindow"]')).toBeTruthy();
    expect(modelNameInputs().map((input) => input.value)).toEqual(["model-a", "model-b"]);

    const cardA = cardByName("model-a");
    fireEvent.change(cardA.querySelector<HTMLInputElement>('input[name="modelConfigName"]')!, { target: { value: "model-a-renamed" } });
    fireEvent.change(cardA.querySelector<HTMLInputElement>('input[name="contextWindow"]')!, { target: { value: "272K" } });
    fireEvent.change(cardA.querySelector<HTMLInputElement>('input[name="maxOutputTokens"]')!, { target: { value: "128K" } });
    fireEvent.click(within(cardA).getByRole("checkbox", { name: "图片" }));

    // 收起再展开：不写 settings、不丢未保存字段
    fireEvent.click(toggleFor("model-a-renamed"));
    expect(toggleFor("model-a-renamed").getAttribute("aria-expanded")).toBe("false");
    expect(cardByName("model-a-renamed").querySelector('input[name="contextWindow"]')).toBeNull();
    expect(loadSettings().ai.providers[0]!.modelConfigs.map((config) => config.name)).toEqual(["model-a", "model-b"]);
    expect(loadSettings().ai.providers[0]!.model).toBe("model-a");
    fireEvent.click(toggleFor("model-a-renamed"));
    const cardAExpanded = cardByName("model-a-renamed");
    expect(cardAExpanded.querySelector<HTMLInputElement>('input[name="contextWindow"]')!.value).toBe("272K");

    const cardB = cardByName("model-b");
    fireEvent.change(cardB.querySelector<HTMLInputElement>('input[name="modelConfigName"]')!, { target: { value: "model-b-renamed" } });
    fireEvent.change(cardB.querySelector<HTMLInputElement>('input[name="maxOutputTokens"]')!, { target: { value: "32K" } });
    fireEvent.click(within(cardB).getByRole("checkbox", { name: "图片" }));

    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    await waitFor(() => expect(loadSettings().ai.providers[0]!.modelConfigs[1]!.name).toBe("model-b-renamed"));
    const saved = loadSettings().ai.providers[0]!;
    // 活跃模型（原 model-a）被改名后，内部仍跟踪同一个 config，并按新 name 保存 provider.model
    expect(saved.model).toBe("model-a-renamed");
    expect(saved.modelConfigs.map((config) => config.name)).toEqual(["model-a-renamed", "model-b-renamed"]);
    const savedA = saved.modelConfigs[0]!;
    expect(savedA.id).toBe(cfgA.id);
    expect(savedA.contextWindow).toBe("272K");
    expect(savedA.maxOutputTokens).toBe("128K");
    expect(savedA.inputTypes).toEqual(["text", "image"]);
    const savedB = saved.modelConfigs[1]!;
    expect(savedB.id).toBe(cfgB.id);
    expect(savedB.maxOutputTokens).toBe("32K");
    expect(savedB.inputTypes).toEqual(["text", "image"]);
    expect(provider.id).toBe(saved.id);
  });

  it("获取上游模型列表：Base URL 为空阻止请求；已有服务留空 Key 走 resolveSecret；loading/busy/防重复点击；表单 Key 优先；新服务空 Key 可请求", async () => {
    const provider = seedProvider({
      name: "上游服务",
      baseUrl: "https://up.example.com/v1",
      model: "model-a",
      apiKey: "old-key",
      modelConfigs: [createAIModelConfig("model-a")],
    });
    renderView();
    await waitFor(() => expect(q<HTMLInputElement>('input[name="ai-api-key"]')!.value).toBe("sk-from-vault"));

    // Base URL 为空：显示错误且不发请求
    fireEvent.change(q<HTMLInputElement>('input[name="baseUrl"]')!, { target: { value: "   " } });
    fireEvent.click(q<HTMLButtonElement>(".ai-fetch-models-btn")!);
    expect(q(".ai-form-error")!.textContent).toBe("请先填写接口 Base URL，再获取模型列表。");
    expect(apiMock.listAIModels).not.toHaveBeenCalled();
    expect(q(".ai-model-picker-modal")).toBeNull();

    // 恢复 Base URL；编辑已有服务留空 Key -> 从凭据库读真实 Key
    fireEvent.change(q<HTMLInputElement>('input[name="baseUrl"]')!, { target: { value: " https://up.example.com/v1 " } });
    let resolveModels: ((value: { models: AIModelOption[]; count: number }) => void) | undefined;
    apiMock.listAIModels.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveModels = resolve;
        })
    );
    fireEvent.click(q<HTMLButtonElement>(".ai-fetch-models-btn")!);
    await waitFor(() => expect(apiMock.listAIModels).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(q(".ai-fetch-models-btn")!.textContent).toContain("获取中…"));
    expect(q<HTMLButtonElement>(".ai-fetch-models-btn")!.disabled).toBe(true);
    expect(q(".ai-fetch-models-btn")!.getAttribute("aria-busy")).toBe("true");
    expect(q(".ai-model-fetch-status")!.getAttribute("role")).toBe("status");
    expect(q(".ai-model-fetch-status")!.textContent).toBe("获取中…");
    // 重复点击在 busy 期间被忽略
    fireEvent.click(q<HTMLButtonElement>(".ai-fetch-models-btn")!);
    expect(apiMock.listAIModels).toHaveBeenCalledTimes(1);
    expect(secretMock.resolveSecret).toHaveBeenCalledWith(provider.apiKeyRef);
    expect(apiMock.listAIModels.mock.calls[0]![0]).toEqual({
      baseUrl: "https://up.example.com/v1",
      apiKey: "sk-from-vault",
      apiFormat: "openai-chat",
    });

    await act(async () => {
      resolveModels?.({ models: [{ id: "model-a" }, { id: "model-b", name: "Model B" }], count: 2 });
    });
    await waitFor(() => expect(q(".ai-model-picker-modal")).toBeTruthy());
    expect(q(".ai-fetch-models-btn")!.getAttribute("aria-busy")).not.toBe("true");
    expect(q<HTMLButtonElement>(".ai-fetch-models-btn")!.disabled).toBe(false);
    expect(q(".ai-model-picker-row")!.textContent).toContain("model-a");
    cancelPicker();
    expect(q(".ai-model-picker-modal")).toBeNull();

    // 表单里填写了新 Key：优先用表单 Key，不再 resolveSecret
    fireEvent.change(q<HTMLInputElement>('input[name="ai-api-key"]')!, { target: { value: "sk-form-key" } });
    apiMock.listAIModels.mockResolvedValueOnce({ models: [], count: 0 });
    fireEvent.click(q<HTMLButtonElement>(".ai-fetch-models-btn")!);
    await waitFor(() => expect(apiMock.listAIModels).toHaveBeenCalledTimes(2));
    expect(apiMock.listAIModels.mock.calls[1]![0].apiKey).toBe("sk-form-key");
    expect(secretMock.resolveSecret).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(q(".ai-model-picker-modal")).toBeTruthy());
    cancelPicker();

    // 新服务留空 Key：允许发送空 key（本地模型）
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-new-btn")!);
    expect(q(".ai-model-picker-modal")).toBeNull();
    fireEvent.change(q<HTMLInputElement>('input[name="baseUrl"]')!, { target: { value: "http://127.0.0.1:11434/v1" } });
    apiMock.listAIModels.mockResolvedValueOnce({ models: [{ id: "local-1" }], count: 1 });
    fireEvent.click(q<HTMLButtonElement>(".ai-fetch-models-btn")!);
    await waitFor(() => expect(apiMock.listAIModels).toHaveBeenCalledTimes(3));
    expect(apiMock.listAIModels.mock.calls[2]![0]).toEqual({
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "",
      apiFormat: "openai-chat",
    });
    expect(secretMock.resolveSecret).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(q(".ai-model-picker-modal")).toBeTruthy());
  });

  it("获取失败或凭据读取失败：表单错误区显示脱敏后的 errorText，不弹窗，按钮恢复可用", async () => {
    seedProvider({
      name: "失败服务",
      baseUrl: "https://fail.example.com/v1",
      model: "model-a",
      apiKey: "sk-secret-123",
      modelConfigs: [createAIModelConfig("model-a")],
    });
    renderView();

    // resolveSecret 失败
    secretMock.resolveSecret.mockRejectedValueOnce(new Error("vault locked: keychain unavailable"));
    fireEvent.click(q<HTMLButtonElement>(".ai-fetch-models-btn")!);
    await waitFor(() => expect(q(".ai-form-error")!.textContent).toContain("vault locked: keychain unavailable"));
    expect(q(".ai-model-picker-modal")).toBeNull();
    expect(apiMock.listAIModels).not.toHaveBeenCalled();
    expect(q<HTMLButtonElement>(".ai-fetch-models-btn")!.disabled).toBe(false);

    // 上游请求失败：错误里的明文 Key 被脱敏
    fireEvent.change(q<HTMLInputElement>('input[name="ai-api-key"]')!, { target: { value: "sk-secret-123" } });
    apiMock.listAIModels.mockRejectedValueOnce(new Error("HTTP 401: invalid api key sk-secret-123"));
    fireEvent.click(q<HTMLButtonElement>(".ai-fetch-models-btn")!);
    await waitFor(() => expect(q(".ai-form-error")!.textContent).toContain("HTTP 401: invalid api key"));
    expect(q(".ai-form-error")!.textContent).not.toContain("sk-secret-123");
    expect(q(".ai-form-error")!.getAttribute("role")).toBe("alert");
    expect(q(".ai-model-picker-modal")).toBeNull();
    expect(q<HTMLButtonElement>(".ai-fetch-models-btn")!.disabled).toBe(false);
    expect(q(".ai-model-fetch-status")!.textContent).toBe("");
  });

  it("选择模型弹窗：上游顺序 + 自定义追加、已添加默认选中、新模型未选；搜索/全选只作用可见行且隐藏选中保留；确认交叉更新保留完整配置、新模型默认配置并自动展开、不立即写 settings；活跃被移除后回退首个", async () => {
    const cfgA = createAIModelConfig("model-a");
    cfgA.contextWindow = "128K";
    cfgA.maxOutputTokens = "16K";
    cfgA.inputTypes = ["text", "image"];
    cfgA.reasoningEnabled = true;
    cfgA.reasoningLevels = [
      { id: "a-off", label: "off", apiValue: "" },
      { id: "a-xhigh", label: "xhigh", apiValue: "xhigh" },
    ];
    const cfgCustom = createAIModelConfig("my-custom");
    cfgCustom.contextWindow = "64K";
    seedProvider({
      name: "选择服务",
      baseUrl: "https://pick.example.com/v1",
      model: "my-custom",
      apiKey: "k",
      modelConfigs: [cfgA, cfgCustom],
    });
    apiMock.listAIModels.mockResolvedValueOnce({
      models: [{ id: "model-a", name: "Model A" }, { id: "new-1", name: "New One" }, { id: "new-2" }],
      count: 3,
    });
    renderView();
    await openPicker();

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(within(dialog).getByRole("heading", { name: "选择模型" })).toBeTruthy();
    expect(dialog.textContent).toContain("以下是模型提供商的可用模型，勾选的模型即为模型列表。");
    expect(within(dialog).getByRole("button", { name: "关闭选择模型" })).toBeTruthy();
    expect(q<HTMLInputElement>('input[name="ai-model-search"]')!.getAttribute("placeholder")).toBe("按模型 ID 或名称搜索");
    expect(q<HTMLInputElement>('input[name="ai-model-search"]')!.getAttribute("aria-label")).toBe("搜索模型");
    expect(q(".ai-model-picker-desc")).toBeTruthy();

    // 行顺序 = 上游顺序 + 已添加但上游未返回的自定义模型追加在后
    expect(pickerRowIds()).toEqual(["model-a", "new-1", "new-2", "my-custom"]);
    expect(pickerCheckbox("model-a").checked).toBe(true); // 已添加
    expect(pickerCheckbox("new-1").checked).toBe(false); // 上游新模型默认未选
    expect(pickerCheckbox("new-2").checked).toBe(false);
    expect(pickerCheckbox("my-custom").checked).toBe(true); // 自定义已添加默认选中
    expect(pickerAddedBadge("model-a")).toBe("已添加");
    expect(pickerAddedBadge("new-1")).toBeNull();
    expect(pickerAddedBadge("new-2")).toBeNull();
    expect(pickerAddedBadge("my-custom")).toBe("已添加");
    expect(q('.ai-model-picker-row[data-model-id="model-a"]')!.textContent).toContain("Model A");
    expect(q('.ai-model-picker-row[data-model-id="new-1"]')!.textContent).toContain("New One");

    // 搜索不区分大小写，匹配 id/name；只过滤显示，不改变隐藏行选中状态
    const search = q<HTMLInputElement>('input[name="ai-model-search"]')!;
    fireEvent.change(search, { target: { value: "NEW" } });
    expect(pickerRowIds()).toEqual(["new-1", "new-2"]);
    const selectAll = q<HTMLInputElement>('input[name="ai-model-picker-select-all"]')!;
    expect(selectAll.checked).toBe(false);
    expect(selectAll.indeterminate).toBe(false);
    fireEvent.click(selectAll); // 全选当前可见两行
    expect(pickerCheckbox("new-1").checked).toBe(true);
    expect(pickerCheckbox("new-2").checked).toBe(true);
    expect(selectAll.checked).toBe(true);

    fireEvent.change(search, { target: { value: "" } });
    expect(pickerRowIds()).toEqual(["model-a", "new-1", "new-2", "my-custom"]);
    expect(pickerCheckbox("model-a").checked).toBe(true); // 隐藏期间一直保持选中
    expect(pickerCheckbox("my-custom").checked).toBe(true);
    expect(pickerCheckbox("new-1").checked).toBe(true);
    expect(pickerCheckbox("new-2").checked).toBe(true);
    expect(q(".ai-model-picker-select-all")!.querySelector<HTMLInputElement>("input")!.checked).toBe(true);

    // 再点全选：取消当前可见所有行（无搜索 = 所有行）
    fireEvent.click(q<HTMLInputElement>('input[name="ai-model-picker-select-all"]')!);
    expect(qa<HTMLInputElement>(".ai-model-picker-check").every((box) => !box.checked)).toBe(true);

    // 按 name 搜索、匹配大小写不敏感；无匹配时显示空态并禁用全选
    fireEvent.change(search, { target: { value: "model a" } });
    expect(pickerRowIds()).toEqual(["model-a"]);
    fireEvent.change(search, { target: { value: "zzz" } });
    expect(q(".ai-model-picker-empty")!.textContent).toBe("没有匹配的模型。");
    expect(q<HTMLInputElement>('input[name="ai-model-picker-select-all"]')!.disabled).toBe(true);
    fireEvent.change(search, { target: { value: "" } });

    // 重新勾选并构造交叉变更：保留 model-a + 新勾 new-1；取消 custom 与 new-2
    fireEvent.click(pickerCheckbox("model-a"));
    fireEvent.click(pickerCheckbox("new-1"));
    expect(pickerCheckbox("model-a").checked).toBe(true);
    expect(pickerCheckbox("new-1").checked).toBe(true);
    expect(pickerCheckbox("my-custom").checked).toBe(false);
    expect(pickerCheckbox("new-2").checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "更新列表" }));
    expect(q(".ai-model-picker-modal")).toBeNull();

    // 不立即写 settings：持久层仍是旧列表、旧活跃模型
    const persisted = loadSettings().ai.providers[0]!;
    expect(persisted.modelConfigs.map((config) => config.name)).toEqual(["model-a", "my-custom"]);
    expect(persisted.model).toBe("my-custom");

    // 表单草稿已更新：顺序 model-a,new-1；new-1 自动展开；被移除的 my-custom 消失
    expect(modelCards().map((card) => card.querySelector(".ai-model-accordion-name")!.textContent)).toEqual(["model-a", "new-1"]);
    expect(toggleFor("model-a").getAttribute("aria-expanded")).toBe("true");
    expect(toggleFor("new-1").getAttribute("aria-expanded")).toBe("true");
    expect(cardByName("model-a").querySelector<HTMLInputElement>('input[name="contextWindow"]')!.value).toBe("128K");
    expect(cardByName("model-a").querySelector<HTMLInputElement>('input[name="maxOutputTokens"]')!.value).toBe("16K");
    expect(
      reasoningRowsIn(cardByName("model-a")).map((row) => row.querySelector<HTMLInputElement>('input[name="reasoningLabel"]')!.value)
    ).toEqual(["off", "xhigh"]);
    expect(cardByName("new-1").querySelector<HTMLInputElement>('input[name="contextWindow"]')!.value).toBe("");

    // 保存后才写入：model-a 完整配置保留，new-1 用默认配置；活跃 my-custom 被移除 -> 回退剩余首个 model-a
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    await waitFor(() => expect(loadSettings().ai.providers[0]!.modelConfigs.map((config) => config.name)).toEqual(["model-a", "new-1"]));
    const saved = loadSettings().ai.providers[0]!;
    expect(saved.model).toBe("model-a");
    const savedA = saved.modelConfigs[0]!;
    expect(savedA.id).toBe(cfgA.id);
    expect(savedA.contextWindow).toBe("128K");
    expect(savedA.maxOutputTokens).toBe("16K");
    expect(savedA.inputTypes).toEqual(["text", "image"]);
    expect(savedA.reasoningEnabled).toBe(true);
    expect(savedA.reasoningLevels).toEqual([
      { id: "a-off", label: "off", apiValue: "" },
      { id: "a-xhigh", label: "xhigh", apiValue: "xhigh" },
    ]);
    const savedNew = saved.modelConfigs[1]!;
    expect(savedNew.name).toBe("new-1");
    expect(savedNew.id).not.toBe(cfgA.id);
    expect(savedNew.contextWindow).toBe("");
    expect(savedNew.maxOutputTokens).toBe("");
    expect(savedNew.inputTypes).toEqual(["text"]);
    expect(savedNew.reasoningEnabled).toBe(true);
    expect(savedNew.reasoningLevels.map((level) => level.label)).toEqual(["off", "low", "medium", "high"]);
  });

  it("选择模型弹窗取消/X/Esc/遮罩只关闭不改配置；重新获取会重置草稿为当前已添加集合", async () => {
    seedProvider({
      name: "取消服务",
      baseUrl: "https://cancel.example.com/v1",
      model: "model-a",
      apiKey: "k",
      modelConfigs: [createAIModelConfig("model-a"), createAIModelConfig("model-b")],
    });
    apiMock.listAIModels.mockResolvedValue({
      models: [{ id: "model-a" }, { id: "model-b" }, { id: "model-c" }],
      count: 3,
    });
    renderView();
    const originalStore = () => loadSettings().ai.providers[0]!.modelConfigs.map((config) => config.name);
    expect(originalStore()).toEqual(["model-a", "model-b"]);

    // 取消按钮
    await openPicker();
    fireEvent.click(pickerCheckbox("model-b"));
    fireEvent.click(pickerCheckbox("model-c"));
    expect(pickerCheckbox("model-c").checked).toBe(true);
    cancelPicker();
    expect(q(".ai-model-picker-modal")).toBeNull();
    expect(modelCards()).toHaveLength(2);
    expect(originalStore()).toEqual(["model-a", "model-b"]);

    // 重新获取：重新调用 API，草稿重置为当前已添加集合 a,b（c 未选，b 恢复选中）
    await openPicker();
    expect(apiMock.listAIModels).toHaveBeenCalledTimes(2);
    expect(pickerCheckbox("model-a").checked).toBe(true);
    expect(pickerCheckbox("model-b").checked).toBe(true);
    expect(pickerCheckbox("model-c").checked).toBe(false);

    // X 关闭
    fireEvent.click(pickerCheckbox("model-b"));
    fireEvent.click(pickerCheckbox("model-c"));
    fireEvent.click(screen.getByRole("button", { name: "关闭选择模型" }));
    expect(q(".ai-model-picker-modal")).toBeNull();
    expect(modelCards()).toHaveLength(2);
    expect(originalStore()).toEqual(["model-a", "model-b"]);

    // Esc 关闭（焦点陷阱/遮罩关闭同属 overlay 取消语义）
    await openPicker();
    fireEvent.click(pickerCheckbox("model-a"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(q(".ai-model-picker-modal")).toBeNull();
    expect(modelCards()).toHaveLength(2);
    expect(modelNameInputs().map((input) => input.value)).toEqual(["model-a"]);

    // 点击遮罩关闭
    await openPicker();
    expect(pickerCheckbox("model-a").checked).toBe(true);
    fireEvent.click(pickerCheckbox("model-a"));
    clickOverlay(q(".ai-model-picker-overlay")!);
    expect(q(".ai-model-picker-modal")).toBeNull();
    expect(modelCards()).toHaveLength(2);
    expect(originalStore()).toEqual(["model-a", "model-b"]);

    // 再次重新获取：草稿仍从当前已添加集合重置
    await openPicker();
    expect(pickerCheckbox("model-a").checked).toBe(true);
    expect(pickerCheckbox("model-b").checked).toBe(true);
    expect(pickerCheckbox("model-c").checked).toBe(false);
    cancelPicker();
  });

  it("全选（无搜索）作用于全部行；选中集合为空时禁用更新列表并显示提示", async () => {
    seedProvider({
      name: "全选服务",
      baseUrl: "https://select-all.example.com/v1",
      model: "model-a",
      apiKey: "k",
      modelConfigs: [createAIModelConfig("model-a"), createAIModelConfig("model-b")],
    });
    apiMock.listAIModels.mockResolvedValueOnce({
      models: [{ id: "model-a" }, { id: "model-b" }, { id: "model-c" }],
      count: 3,
    });
    renderView();
    await openPicker();
    const selectAll = q<HTMLInputElement>('input[name="ai-model-picker-select-all"]')!;
    // a,b 已选、c 未选 -> 全选未勾选但 indeterminate
    expect(selectAll.checked).toBe(false);
    expect(selectAll.indeterminate).toBe(true);
    fireEvent.click(selectAll);
    expect(pickerCheckbox("model-a").checked).toBe(true);
    expect(pickerCheckbox("model-b").checked).toBe(true);
    expect(pickerCheckbox("model-c").checked).toBe(true);
    expect(selectAll.checked).toBe(true);
    expect(selectAll.indeterminate).toBe(false);

    // 再点一次：清空所有行选中 -> 禁用更新并展示提示
    fireEvent.click(selectAll);
    expect(qa<HTMLInputElement>(".ai-model-picker-check").every((box) => !box.checked)).toBe(true);
    const confirm = screen.getByRole("button", { name: "更新列表" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(q(".ai-model-picker-hint")!.textContent).toBe("请至少选择一个模型。");
    expect(q(".ai-model-picker-hint")!.getAttribute("role")).toBe("status");
    // 更新按钮禁用时点击不关闭弹窗
    fireEvent.click(confirm);
    expect(q(".ai-model-picker-modal")).toBeTruthy();

    // 勾选一个恢复可用并隐藏提示
    fireEvent.click(pickerCheckbox("model-c"));
    expect(confirm.disabled).toBe(false);
    expect(q(".ai-model-picker-hint")).toBeNull();
    cancelPicker();
    expect(q(".ai-model-picker-modal")).toBeNull();
  });

  it("上游返回 0 个仍打开选择模型弹窗：已有模型作为已添加自定义保留；空态显示且新服务无模型时禁用更新并提示", async () => {
    seedProvider({
      name: "零结果服务",
      baseUrl: "https://zero.example.com/v1",
      model: "my-custom",
      apiKey: "k",
      modelConfigs: [createAIModelConfig("my-custom")],
    });
    apiMock.listAIModels.mockResolvedValueOnce({ models: [], count: 0 });
    renderView();
    await openPicker();
    expect(pickerRowIds()).toEqual(["my-custom"]);
    expect(pickerCheckbox("my-custom").checked).toBe(true);
    expect(pickerAddedBadge("my-custom")).toBe("已添加");
    expect(q(".ai-model-picker-empty")).toBeNull();
    // 允许保留现有模型
    fireEvent.click(screen.getByRole("button", { name: "更新列表" }));
    expect(q(".ai-model-picker-modal")).toBeNull();
    expect(modelCards().map((card) => card.querySelector(".ai-model-accordion-name")!.textContent)).toEqual(["my-custom"]);
    expect(loadSettings().ai.providers[0]!.modelConfigs.map((config) => config.name)).toEqual(["my-custom"]);

    // 新服务 + 上游 0 个：弹窗仍打开，显示空态、空选择禁用更新并提示
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-new-btn")!);
    fireEvent.change(q<HTMLInputElement>('input[name="baseUrl"]')!, { target: { value: "http://127.0.0.1:11434/v1" } });
    apiMock.listAIModels.mockResolvedValueOnce({ models: [], count: 0 });
    await openPicker();
    expect(pickerRowIds()).toEqual([]);
    expect(q(".ai-model-picker-empty")!.textContent).toBe("上游未返回可用模型。");
    expect(q<HTMLInputElement>('input[name="ai-model-picker-select-all"]')!.disabled).toBe(true);
    expect((screen.getByRole("button", { name: "更新列表" }) as HTMLButtonElement).disabled).toBe(true);
    expect(q(".ai-model-picker-hint")!.textContent).toBe("请至少选择一个模型。");
    cancelPicker();
  });

  it("选择模型更新可保留活跃模型：活跃未被取消时保存继续沿用（即使新增其他模型）", async () => {
    const cfgA = createAIModelConfig("model-a");
    const cfgB = createAIModelConfig("model-b");
    seedProvider({
      name: "保留活跃服务",
      baseUrl: "https://keep-active.example.com/v1",
      model: "model-a",
      apiKey: "k",
      modelConfigs: [cfgA, cfgB],
    });
    apiMock.listAIModels.mockResolvedValueOnce({
      models: [{ id: "model-a" }, { id: "model-b" }, { id: "model-c" }],
      count: 3,
    });
    renderView();
    await openPicker();
    fireEvent.click(pickerCheckbox("model-c"));
    fireEvent.click(screen.getByRole("button", { name: "更新列表" }));
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    await waitFor(() =>
      expect(loadSettings().ai.providers[0]!.modelConfigs.map((config) => config.name)).toEqual(["model-a", "model-b", "model-c"])
    );
    expect(loadSettings().ai.providers[0]!.model).toBe("model-a");
    expect(loadSettings().ai.providers[0]!.modelConfigs[0]!.id).toBe(cfgA.id);
    expect(loadSettings().ai.providers[0]!.modelConfigs[1]!.id).toBe(cfgB.id);
  });

  it("模型配置编辑：上下文窗口/最大输出/输入类型文本+图片/新增 xhigh 档位保存并重载回显；测试连接按当前模型档位传 reasoningEffort", async () => {
    const provider = chatProvider();
    const first = renderView();

    const card = cardByName("chat-model");
    fireEvent.change(card.querySelector<HTMLInputElement>('input[name="contextWindow"]')!, { target: { value: "272K" } });
    fireEvent.change(card.querySelector<HTMLInputElement>('input[name="maxOutputTokens"]')!, { target: { value: "128K" } });
    const textBox = within(card).getByRole("checkbox", { name: "文本" }) as HTMLInputElement;
    const imageBox = within(card).getByRole("checkbox", { name: "图片" }) as HTMLInputElement;
    expect(textBox.checked).toBe(true);
    expect(imageBox.checked).toBe(false);
    fireEvent.click(imageBox);
    expect(textBox.checked).toBe(true);
    expect(imageBox.checked).toBe(true);

    // 默认 4 个档位，添加一行 xhigh -> apiValue xhigh
    expect(reasoningRowsIn(card)).toHaveLength(4);
    fireEvent.click(q<HTMLButtonElement>(".ai-add-level-btn")!);
    expect(reasoningRowsIn(card)).toHaveLength(5);
    const newRow = reasoningRowsIn(card)[4]!;
    const labelInput = newRow.querySelector<HTMLInputElement>('input[name="reasoningLabel"]')!;
    const valueInput = newRow.querySelector<HTMLInputElement>('input[name="reasoningValue"]')!;
    expect(labelInput.value).toBe("");
    expect(valueInput.value).toBe("");
    expect(labelInput.getAttribute("placeholder")).toBe("例如：xhigh");
    expect(valueInput.getAttribute("placeholder")).toBe("留空=不发送");
    fireEvent.change(labelInput, { target: { value: "xhigh" } });
    fireEvent.change(valueInput, { target: { value: "xhigh" } });

    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    await waitFor(() => expect(loadSettings().ai.providers[0]!.modelConfigs[0]!.reasoningLevels).toHaveLength(5));
    const savedConfig = loadSettings().ai.providers[0]!.modelConfigs[0]!;
    expect(savedConfig.contextWindow).toBe("272K");
    expect(savedConfig.maxOutputTokens).toBe("128K");
    expect(savedConfig.inputTypes).toEqual(["text", "image"]);
    expect(savedConfig.reasoningEnabled).toBe(true);
    expect(savedConfig.reasoningLevels.map((level) => level.label)).toEqual(["off", "low", "medium", "high", "xhigh"]);
    expect(savedConfig.reasoningLevels[4]!.apiValue).toBe("xhigh");
    expect(loadSettings().ai.providers[0]!.model).toBe("chat-model");
    expect(q(".ai-form-error")).toBeNull();

    // 卸载重挂后：首个模型默认展开，值从持久化数据读回
    first.unmount();
    renderView();
    const reloadedCard = cardByName("chat-model");
    expect(reloadedCard.querySelector<HTMLInputElement>('input[name="contextWindow"]')!.value).toBe("272K");
    expect(reloadedCard.querySelector<HTMLInputElement>('input[name="maxOutputTokens"]')!.value).toBe("128K");
    expect((within(reloadedCard).getByRole("checkbox", { name: "文本" }) as HTMLInputElement).checked).toBe(true);
    expect((within(reloadedCard).getByRole("checkbox", { name: "图片" }) as HTMLInputElement).checked).toBe(true);
    expect(reasoningRowsIn(reloadedCard).map((row) => row.querySelector<HTMLInputElement>('input[name="reasoningLabel"]')!.value)).toEqual([
      "off",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(reasoningRowsIn(reloadedCard).map((row) => row.querySelector<HTMLInputElement>('input[name="reasoningValue"]')!.value)).toEqual([
      "",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);

    // 默认 off（apiValue 空）时测试连接传空串
    apiMock.testAIConnection.mockResolvedValueOnce({ content: "pong", durationMs: 2 });
    fireEvent.click(q<HTMLButtonElement>(".ai-test-btn")!);
    await waitFor(() => expect(apiMock.testAIConnection).toHaveBeenCalledTimes(1));
    expect(apiMock.testAIConnection.mock.calls[0]![0]).toEqual(expect.objectContaining({ model: "chat-model", reasoningEffort: "" }));
    await waitFor(() => expect(q(".ai-test-result")?.getAttribute("data-test-state")).toBe("success"));

    // 选中 xhigh 档位后：测试连接传 reasoningEffort xhigh
    act(() => {
      setAIProviderReasoningLevel(provider.id, "chat-model", savedConfig.reasoningLevels[4]!.id);
    });
    expect(loadSettings().ai.providers[0]!.reasoningSelections?.["chat-model"]).toBe(savedConfig.reasoningLevels[4]!.id);
    apiMock.testAIConnection.mockResolvedValueOnce({ content: "pong", durationMs: 3 });
    fireEvent.click(q<HTMLButtonElement>(".ai-test-btn")!);
    await waitFor(() => expect(apiMock.testAIConnection).toHaveBeenCalledTimes(2));
    expect(apiMock.testAIConnection.mock.calls[1]![0]).toEqual(expect.objectContaining({ model: "chat-model", reasoningEffort: "xhigh" }));
    await waitFor(() => expect(q(".ai-test-result")?.getAttribute("data-test-state")).toBe("success"));
  });

  it("模型配置校验：空模型名/重名模型/空档位 label/重复档位/无输入类型/启用推理却无档位都拒绝保存且不写 settings；关闭推理后保留的档位不参与校验", async () => {
    const seeded = seedProvider({
      name: "校验服务",
      baseUrl: "https://validate.example.com/v1",
      model: "model-b",
      apiKey: "k",
      modelConfigs: [createAIModelConfig("chat-model"), createAIModelConfig("model-b")],
    });
    renderView();
    const originalConfigs = () => loadSettings().ai.providers[0]!.modelConfigs;
    expect(originalConfigs().map((config) => config.name)).toEqual(["chat-model", "model-b"]);
    // 默认展开首个；展开第二个以编辑
    fireEvent.click(toggleFor("model-b"));
    const cardB = () => modelCards()[1]!;
    expect(cardB().querySelector('input[name="modelConfigName"]')).toBeTruthy();

    // 空模型名
    fireEvent.change(cardB().querySelector<HTMLInputElement>('input[name="modelConfigName"]')!, { target: { value: "   " } });
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    expect(q(".ai-provider-form .ai-form-error")!.textContent).toContain("模型名称不能为空");
    expect(originalConfigs().map((config) => config.name)).toEqual(["chat-model", "model-b"]);

    // 重名模型
    fireEvent.change(cardB().querySelector<HTMLInputElement>('input[name="modelConfigName"]')!, { target: { value: "chat-model" } });
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    expect(q(".ai-provider-form .ai-form-error")!.textContent).toContain("模型名称不能重复：chat-model");
    expect(originalConfigs().map((config) => config.name)).toEqual(["chat-model", "model-b"]);

    // 空档位 label
    fireEvent.change(cardB().querySelector<HTMLInputElement>('input[name="modelConfigName"]')!, { target: { value: "model-b" } });
    fireEvent.change(reasoningRowsIn(cardB())[0]!.querySelector<HTMLInputElement>('input[name="reasoningLabel"]')!, {
      target: { value: "" },
    });
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    expect(q(".ai-provider-form .ai-form-error")!.textContent).toContain("模型「model-b」存在未填写名称的推理档位");
    expect(originalConfigs().map((config) => config.name)).toEqual(["chat-model", "model-b"]);

    // 重复档位 label
    fireEvent.change(reasoningRowsIn(cardB())[0]!.querySelector<HTMLInputElement>('input[name="reasoningLabel"]')!, {
      target: { value: "off" },
    });
    fireEvent.change(reasoningRowsIn(cardB())[1]!.querySelector<HTMLInputElement>('input[name="reasoningLabel"]')!, {
      target: { value: "off" },
    });
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    expect(q(".ai-provider-form .ai-form-error")!.textContent).toContain("推理档位名称不能重复：off");
    expect(originalConfigs().map((config) => config.name)).toEqual(["chat-model", "model-b"]);

    // 无输入类型
    fireEvent.change(reasoningRowsIn(cardB())[1]!.querySelector<HTMLInputElement>('input[name="reasoningLabel"]')!, {
      target: { value: "low" },
    });
    const textBox = within(cardB()).getByRole("checkbox", { name: "文本" }) as HTMLInputElement;
    expect(textBox.checked).toBe(true);
    fireEvent.click(textBox);
    expect(textBox.checked).toBe(false);
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    expect(q(".ai-provider-form .ai-form-error")!.textContent).toContain("模型「model-b」至少选择一种输入类型");
    expect(originalConfigs().map((config) => config.name)).toEqual(["chat-model", "model-b"]);

    // 启用推理却无档位
    fireEvent.click(textBox);
    expect(textBox.checked).toBe(true);
    for (let index = 0; index < 4; index += 1) {
      fireEvent.click(cardB().querySelector<HTMLButtonElement>(".ai-level-remove-btn")!);
    }
    expect(reasoningRowsIn(cardB())).toHaveLength(0);
    expect(q(".ai-reasoning-empty")!.textContent).toContain("还没有档位");
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    expect(q(".ai-provider-form .ai-form-error")!.textContent).toContain("模型「model-b」启用推理等级时至少保留一个档位");
    expect(originalConfigs().map((config) => config.name)).toEqual(["chat-model", "model-b"]);

    // 关闭推理：保留的空档位配置不参与校验；保存成功
    fireEvent.click(within(cardB()).getByRole("checkbox", { name: "启用推理等级" }));
    expect(q(".ai-reasoning-hint")!.textContent).toContain("已关闭推理等级：档位配置保留");
    fireEvent.click(q<HTMLButtonElement>(".ai-provider-save-btn")!);
    await waitFor(() => expect(loadSettings().ai.providers[0]!.modelConfigs[1]!.reasoningEnabled).toBe(false));
    const savedProvider = loadSettings().ai.providers[0]!;
    expect(savedProvider.model).toBe("model-b");
    expect(savedProvider.modelConfigs.map((config) => config.name)).toEqual(["chat-model", "model-b"]);
    expect(savedProvider.modelConfigs[1]!.reasoningEnabled).toBe(false);
    expect(savedProvider.modelConfigs[1]!.reasoningLevels).toEqual([]);
    expect(savedProvider.modelConfigs[1]!.inputTypes).toEqual(["text"]);
    expect(q(".ai-form-error")).toBeNull();
    expect(seeded.id).toBe(savedProvider.id);
  });
});
