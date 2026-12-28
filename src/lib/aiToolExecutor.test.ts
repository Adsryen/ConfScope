/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const goApp = vi.hoisted(() => ({
  WriteSecureSecret: vi.fn(),
  ReadSecureSecret: vi.fn(),
  DeleteSecureSecret: vi.fn(),
  WriteLargeSecret: vi.fn(),
  ReadLargeSecret: vi.fn(),
  DeleteLargeSecret: vi.fn(),
}));
vi.mock("../../wailsjs/go/app/App", () => goApp);

import {
  executeAITool,
  isAIToolAllowed,
  parseAIToolArguments,
  redactAIToolArgsForDisplay,
  type AIToolExecutionResult,
} from "./aiToolExecutor";
import { loadConnections, updateConnection, upsertConnection, type Connection } from "../store/connections";
import { loadSSHProfiles, upsertSSHProfile } from "../store/sshProfiles";
import { createIgnoreKeyPreset, loadSettings, updateAISettings, upsertAIProvider } from "../store/settings";
import { loadConnectionVariables } from "./connectionVariables";
import type { LargeSecretPointer, StoredSecretPointer } from "./credentialSecrets";

interface SecretRefLike {
  namespace: string;
  ownerId: string;
  field: string;
}

function refKey(ref: SecretRefLike): string {
  return `${ref.namespace}.${ref.ownerId}.${ref.field}`;
}

let vault: Map<string, string>;

function localStorageDump(): string {
  const parts: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key) parts.push(`${key}=${localStorage.getItem(key) ?? ""}`);
  }
  return parts.join("\n");
}

function storedConnectionsRaw(): Array<Record<string, unknown>> {
  const raw = localStorage.getItem("cs.connections");
  return raw ? (JSON.parse(raw) as Array<Record<string, unknown>>) : [];
}

function seedConnection(overrides: Partial<Omit<Connection, "id">> = {}): Connection {
  return upsertConnection({
    name: "dev",
    baseUrl: "http://localhost:8848/nacos",
    username: "nacos",
    password: "",
    defaultNamespace: "public",
    ...overrides,
  });
}

function secretPointer(ownerId: string, field: string): StoredSecretPointer {
  return {
    ref: `connection.${ownerId}.${field}`,
    namespace: "connection",
    ownerId,
    field,
    migratedAt: "2026-01-01T00:00:00.000Z",
    status: "stored",
  };
}

async function exec(
  name: string,
  args: Record<string, unknown> | string | undefined,
  permission: "readonly" | "full" = "full",
  confirmed = true
): Promise<AIToolExecutionResult> {
  return executeAITool(name, args, permission, { confirmed });
}

function expectOk(result: AIToolExecutionResult): Record<string, unknown> {
  expect(result.ok).toBe(true);
  expect(result.error).toBeUndefined();
  const parsed = JSON.parse(result.content) as Record<string, unknown>;
  expect(parsed).toEqual(result.data);
  return parsed;
}

beforeEach(() => {
  localStorage.clear();
  vault = new Map();
  goApp.WriteSecureSecret.mockReset();
  goApp.ReadSecureSecret.mockReset();
  goApp.DeleteSecureSecret.mockReset();
  goApp.WriteLargeSecret.mockReset();
  goApp.ReadLargeSecret.mockReset();
  goApp.DeleteLargeSecret.mockReset();

  goApp.WriteSecureSecret.mockImplementation(async (ref: SecretRefLike, value: string) => {
    vault.set(refKey(ref), value);
    return { ref, targetName: "mock", valueSize: value.length, verified: true };
  });
  goApp.ReadSecureSecret.mockImplementation(async (ref: SecretRefLike) => {
    const value = vault.get(refKey(ref));
    if (value === undefined) throw new Error("secret not found");
    return value;
  });
  goApp.DeleteSecureSecret.mockImplementation(async (ref: SecretRefLike) => {
    vault.delete(refKey(ref));
  });
  goApp.WriteLargeSecret.mockImplementation(async (ref: SecretRefLike, value: string) => {
    vault.set(refKey(ref), value);
    return { ref, storage: "mock-large", valueSize: value.length, verified: true };
  });
  goApp.ReadLargeSecret.mockImplementation(async (ref: SecretRefLike) => {
    const value = vault.get(refKey(ref));
    if (value === undefined) throw new Error("large secret not found");
    return value;
  });
  goApp.DeleteLargeSecret.mockImplementation(async (ref: SecretRefLike) => {
    vault.delete(refKey(ref));
  });
});

describe("aiToolExecutor 权限闸门与参数解析", () => {
  it("按工具权限与当前权限判断是否允许", () => {
    expect(isAIToolAllowed("list_connections", "readonly")).toBe(true);
    expect(isAIToolAllowed("list_ssh_profiles", "readonly")).toBe(true);
    expect(isAIToolAllowed("list_app_settings", "readonly")).toBe(true);
    expect(isAIToolAllowed("create_connection", "readonly")).toBe(false);
    expect(isAIToolAllowed("bind_variable_to_connections", "readonly")).toBe(false);
    expect(isAIToolAllowed("create_connection", "full")).toBe(true);
    expect(isAIToolAllowed("list_connections", "full")).toBe(true);
    expect(isAIToolAllowed("list_connections", " FULL ")).toBe(true);
    expect(isAIToolAllowed("unknown_tool", "full")).toBe(false);
    expect(isAIToolAllowed("create_connection", "admin")).toBe(false);
  });

  it("未知工具、未知权限、只读权限拒绝写入工具", async () => {
    const unknown = await exec("not_a_tool", {}, "full", true);
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toContain("未知工具");
    expect(JSON.parse(unknown.content)).toMatchObject({ ok: false });
    expect(unknown.data).toBeUndefined();

    const badPermission = await exec("list_connections", {}, "admin" as "full", false);
    expect(badPermission.ok).toBe(false);
    expect(badPermission.error).toContain("未知权限");

    const denied = await exec(
      "create_connection",
      { name: "x", provider: "nacos", baseUrl: "http://x" },
      "readonly",
      true
    );
    expect(denied.ok).toBe(false);
    expect(denied.error).toContain("只读权限");
    expect(localStorageDump()).toBe("");
    expect(loadConnections()).toEqual([]);
  });

  it("full 工具在未确认时拒绝且不落盘；只读工具在 full 权限下无需确认", async () => {
    const unconfirmed = await exec(
      "create_connection",
      { name: "x", provider: "nacos", baseUrl: "http://x" },
      "full",
      false
    );
    expect(unconfirmed.ok).toBe(false);
    expect(unconfirmed.error).toContain("确认");
    expect(localStorageDump()).toBe("");
    expect(loadConnections()).toEqual([]);
    expect(goApp.WriteSecureSecret).not.toHaveBeenCalled();

    const readonlyWithFull = await exec("list_connections", {}, "full", false);
    expect(readonlyWithFull.ok).toBe(true);
    expect(readonlyWithFull.error).toBeUndefined();
  });

  it("参数解析：undefined/空串为 {}，对象透传，非法 JSON 与数组/非对象报错", () => {
    expect(parseAIToolArguments(undefined)).toEqual({});
    expect(parseAIToolArguments("")).toEqual({});
    expect(parseAIToolArguments("  ")).toEqual({});
    expect(parseAIToolArguments("{}")).toEqual({});
    expect(parseAIToolArguments('{"a":1}')).toEqual({ a: 1 });
    const obj = { a: 1 };
    expect(parseAIToolArguments(obj)).toBe(obj);
    expect(() => parseAIToolArguments("{bad")).toThrow(/JSON/);
    expect(() => parseAIToolArguments("[]")).toThrow(/对象/);
    expect(() => parseAIToolArguments("null")).toThrow(/对象/);
    expect(() => parseAIToolArguments([] as unknown as Record<string, unknown>)).toThrow(/对象/);
  });

  it("executeAITool 对非法参数、缺字段、错类型、未知字段返回 ok:false 且不抛出", async () => {
    const invalidJson = await exec("list_connections", "{bad", "readonly", false);
    expect(invalidJson.ok).toBe(false);
    expect(invalidJson.error).toBeTruthy();
    expect(JSON.parse(invalidJson.content)).toMatchObject({ ok: false });

    const arrayArgs = await executeAITool("list_connections", "[]", "readonly", { confirmed: false });
    expect(arrayArgs.ok).toBe(false);
    expect(arrayArgs.error).toContain("对象");

    const missing = await exec("get_connection", {}, "readonly", false);
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("id");

    const wrongType = await exec("get_connection", { id: 123 }, "readonly", false);
    expect(wrongType.ok).toBe(false);
    expect(wrongType.error).toContain("字符串");

    const unknownField = await exec("get_connection", { id: "c1", extra: true }, "readonly", false);
    expect(unknownField.ok).toBe(false);
    expect(unknownField.error).toContain("extra");
  });
});

describe("aiToolExecutor 只读连接与 AI 设置脱敏", () => {
  it("list_connections / get_connection 脱敏 Base URL 与全部敏感字段", async () => {
    const conn = seedConnection({
      name: "prod",
      projectName: "订单",
      environmentName: "生产",
      baseUrl: "https://user:pass@nacos.example.com:8848/nacos?token=query-secret#frag",
      username: "nacos-user",
      password: "super-secret-password",
      accessKeyId: "akid-secret-value",
      accessKeySecret: "ak-secret-value",
      securityToken: "sts-secret-value",
      apolloToken: "apollo-secret-value",
      consulToken: "consul-secret-value",
      serviceBaseUrl: "https://svc-user:svc-pass@svc.example.com/nacos?k=svc-query",
      defaultNamespace: "prod-ns",
      defaultGroup: "PROD",
    });

    const list = await exec("list_connections", {}, "readonly", false);
    const listData = expectOk(list);
    const listContent = JSON.stringify(listData);
    for (const secret of [
      "super-secret-password",
      "akid-secret-value",
      "ak-secret-value",
      "sts-secret-value",
      "apollo-secret-value",
      "consul-secret-value",
      "user:pass",
      "query-secret",
      "svc-pass",
      "svc-query",
      "secretRefs",
      "sshSecretRefs",
    ]) {
      expect(listContent).not.toContain(secret);
    }
    const summaries = listData.connections as Array<Record<string, unknown>>;
    expect(listData.count).toBe(1);
    expect(summaries[0]).toMatchObject({
      id: conn.id,
      name: "prod",
      projectName: "订单",
      environmentName: "生产",
      provider: "nacos",
      baseUrl: "https://***@nacos.example.com:8848/nacos",
      defaultNamespace: "prod-ns",
      defaultGroup: "PROD",
      hasPassword: true,
      hasAccessKeyId: true,
      hasAccessKeySecret: true,
      hasSecurityToken: true,
      hasApolloToken: true,
      hasConsulToken: true,
      readonly: false,
    });
    expect(summaries[0]).not.toHaveProperty("password");
    expect(summaries[0]).not.toHaveProperty("secretRefs");

    const detail = await exec("get_connection", { id: conn.id }, "readonly", false);
    const detailData = expectOk(detail);
    const detailContent = JSON.stringify(detailData);
    expect(detailContent).not.toContain("super-secret-password");
    expect(detailContent).not.toContain("user:pass");
    expect(detailContent).not.toContain("secretRefs");
    expect(detailData.connection).toMatchObject({
      id: conn.id,
      username: "nacos-user",
      baseUrl: "https://***@nacos.example.com:8848/nacos",
      serviceBaseUrl: "https://***@svc.example.com/nacos",
      hasPassword: true,
      hasAccessKeySecret: true,
    });
    expect(detailData.connection).not.toHaveProperty("password");
    expect(detailData.connection).not.toHaveProperty("password", undefined);

    const filtered = await exec("list_connections", { project: "订单", environment: "生产", provider: "nacos" }, "readonly", false);
    expect((expectOk(filtered).connections as unknown[]).length).toBe(1);
    const noMatch = await exec("list_connections", { provider: "apollo" }, "readonly", false);
    expect(expectOk(noMatch).count).toBe(0);

    const missing = await exec("get_connection", { id: "missing-id" }, "readonly", false);
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("不存在");
  });

  it("get_ai_settings / list_app_settings 不返回 API Key、凭据指针或原始设置", async () => {
    const provider = upsertAIProvider({
      name: "中转",
      baseUrl: "https://user:pass@relay.example.com/v1?key=leak-key",
      model: "gpt-x",
      protocol: "openai-chat",
      apiKeyRef: {
        ref: "ai-provider.test.apiKey",
        namespace: "ai-provider",
        ownerId: "test",
        field: "apiKey",
        migratedAt: "2026-01-01T00:00:00.000Z",
        status: "stored",
      },
    });
    updateAISettings({ permissionMode: "full", temperature: 0.5, maxTokens: 1024 });

    const aiResult = await exec("get_ai_settings", {}, "readonly", false);
    const aiData = expectOk(aiResult);
    const aiContent = JSON.stringify(aiData);
    expect(aiContent).not.toContain("user:pass");
    expect(aiContent).not.toContain("leak-key");
    expect(aiContent).not.toContain("ai-provider.test.apiKey");
    expect(aiContent).not.toContain("apiKeyRef");
    expect(aiData.activeProviderId).toBe(provider.id);
    expect(aiData.permissionMode).toBe("full");
    expect(aiData.temperature).toBe(0.5);
    expect(aiData.maxTokens).toBe(1024);
    const providers = aiData.providers as Array<Record<string, unknown>>;
    expect(providers[0]).toMatchObject({
      id: provider.id,
      name: "中转",
      protocol: "openai-chat",
      baseUrl: "https://***@relay.example.com/v1",
      hasApiKey: true,
    });
    expect(providers[0]).not.toHaveProperty("apiKeyRef");
    expect(providers[0]).not.toHaveProperty("apiKey");
    expect((aiData.activeProvider as Record<string, unknown>).id).toBe(provider.id);

    const appResult = await exec("list_app_settings", {}, "readonly", false);
    const appData = expectOk(appResult);
    expect(appData).toMatchObject({
      compare: { sortConnections: true, sortNamespaces: true },
      duplicateCheck: { keyDupEnabled: true, exactBodyEnabled: true, ignoredKeyPatterns: [] },
      ignoreKeyRules: { defaultPresetId: "preset-default", activePresetId: "" },
    });
    expect(JSON.stringify(appData)).not.toContain("leak-key");
    expect(JSON.stringify(appData)).not.toContain("ai-provider.test.apiKey");
    expect(appData.ai).toMatchObject({ permissionMode: "full" });
  });
});

describe("aiToolExecutor 连接写操作", () => {
  it("create_connection：敏感值只进系统凭据库，返回摘要不含明文", async () => {
    const result = await exec("create_connection", {
      name: "生产 Nacos",
      provider: "nacos",
      baseUrl: "https://nacos.example.com/nacos",
      username: "nacos",
      password: "pw-secret-1",
      accessKeyId: "akid-secret-1",
      accessKeySecret: "ak-secret-1",
      securityToken: "sts-secret-1",
      defaultNamespace: "prod",
    });
    const data = expectOk(result);
    const saved = loadConnections();
    expect(saved).toHaveLength(1);
    const conn = saved[0]!;
    expect(conn.name).toBe("生产 Nacos");
    expect(conn.password).toBe("");
    expect(conn.accessKeyId ?? "").toBe("");
    expect(conn.accessKeySecret ?? "").toBe("");
    expect(conn.securityToken ?? "").toBe("");
    expect(conn.secretRefs?.password).toMatchObject({ namespace: "connection", ownerId: conn.id, field: "password", status: "stored" });
    expect(conn.secretRefs?.accessKeyId?.status).toBe("stored");
    expect(conn.secretRefs?.accessKeySecret?.status).toBe("stored");
    expect(conn.secretRefs?.securityToken?.status).toBe("stored");
    expect(vault.get(refKey({ namespace: "connection", ownerId: conn.id, field: "password" }))).toBe("pw-secret-1");
    expect(vault.get(refKey({ namespace: "connection", ownerId: conn.id, field: "accessKeyId" }))).toBe("akid-secret-1");
    expect(goApp.WriteSecureSecret).toHaveBeenCalledWith(
      { namespace: "connection", ownerId: conn.id, field: "password" },
      "pw-secret-1"
    );
    const dump = localStorageDump();
    for (const secret of ["pw-secret-1", "akid-secret-1", "ak-secret-1", "sts-secret-1"]) {
      expect(dump).not.toContain(secret);
      expect(result.content).not.toContain(secret);
    }
    expect((data.storedSecretFields as string[]).sort()).toEqual(["accessKeyId", "accessKeySecret", "password", "securityToken"]);
    expect(data.connection).toMatchObject({ id: conn.id, hasPassword: true, hasAccessKeySecret: true, hasSecurityToken: true });

    const existing = await exec("create_connection", {
      name: "另一条",
      provider: "nacos",
      baseUrl: "http://other.example.com/nacos",
      password: "pw-second",
      defaultNamespace: "public",
    });
    expectOk(existing);
    expect(loadConnections()).toHaveLength(2);
    const second = loadConnections().find((item) => item.name === "另一条")!;
    expect(second.secretRefs?.password?.ownerId).toBe(second.id);
    expect(localStorageDump()).not.toContain("pw-second");
  });

  it("create_connection：未知/不支持字段与非法枚举在执行前拒绝", async () => {
    const withDescription = await exec("create_connection", {
      name: "x",
      provider: "nacos",
      baseUrl: "http://x",
      description: "not persisted",
    });
    expect(withDescription.ok).toBe(false);
    expect(withDescription.error).toContain("description");
    expect(loadConnections()).toEqual([]);

    const badEnvRole = await exec("create_connection", {
      name: "x",
      provider: "nacos",
      baseUrl: "http://x",
      envRole: "prod",
    });
    expect(badEnvRole.ok).toBe(false);
    expect(badEnvRole.error).toContain("envRole");
    expect(loadConnections()).toEqual([]);

    const badProvider = await exec("create_connection", { name: "x", provider: "local", baseUrl: "/tmp/x" });
    expect(badProvider.ok).toBe(false);
    expect(badProvider.error).toContain("provider");
    expect(goApp.WriteSecureSecret).not.toHaveBeenCalled();
  });

  it("create_connection：新密文写入失败时回滚已写入条目与连接记录，不留半成品", async () => {
    goApp.WriteSecureSecret.mockImplementation(async (ref: SecretRefLike, value: string) => {
      if (ref.field === "accessKeySecret") throw new Error("vault unavailable");
      vault.set(refKey(ref), value);
      return { ref, targetName: "mock", valueSize: value.length, verified: true };
    });
    const result = await exec("create_connection", {
      name: "fail-create",
      provider: "nacos",
      baseUrl: "http://fail.example.com/nacos",
      password: "pw-create-fail",
      accessKeySecret: "ak-create-fail",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("vault unavailable");
    expect(loadConnections()).toEqual([]);
    expect(vault.size).toBe(0);
    expect(goApp.DeleteSecureSecret).toHaveBeenCalledWith(expect.objectContaining({ field: "password" }));
    expect(localStorageDump()).not.toContain("pw-create-fail");
    expect(localStorageDump()).not.toContain("ak-create-fail");
  });

  it("update_connection：写新凭据为指针并清空内联值；空串清除旧指针；拒绝内部字段", async () => {
    const conn = seedConnection({ name: "old-name", password: "old-inline-password", accessKeySecret: "old-ak-secret" });
    const updated = await exec("update_connection", {
      id: conn.id,
      patch: { name: "new-name", username: "operator", password: "new-vault-password" },
    });
    const data = expectOk(updated);
    expect(data.changedFields).toEqual(["name", "username", "password"]);
    expect(data.warnings).toEqual([]);
    let saved = loadConnections().find((item) => item.id === conn.id)!;
    expect(saved.name).toBe("new-name");
    expect(saved.username).toBe("operator");
    expect(saved.password).toBe("");
    expect(saved.secretRefs?.password?.status).toBe("stored");
    expect(saved.secretRefs?.password?.ownerId).toBe(conn.id);
    expect(vault.get(refKey({ namespace: "connection", ownerId: conn.id, field: "password" }))).toBe("new-vault-password");
    expect(localStorageDump()).not.toContain("new-vault-password");
    expect(updated.content).not.toContain("new-vault-password");

    // 清除密码：删除旧密文并摘掉指针，其它敏感字段保持
    const cleared = await exec("update_connection", { id: conn.id, patch: { password: "" } });
    const clearedData = expectOk(cleared);
    expect(clearedData.clearedSecretFields).toEqual(["password"]);
    expect(clearedData.warnings).toEqual([]);
    expect(goApp.DeleteSecureSecret).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "connection", ownerId: conn.id, field: "password" })
    );
    saved = loadConnections().find((item) => item.id === conn.id)!;
    expect(saved.password).toBe("");
    expect(saved.secretRefs?.password).toBeUndefined();
    expect(saved.secretRefs).toBeUndefined();
    expect(storedConnectionsRaw().find((item) => item.id === conn.id)).not.toHaveProperty("secretRefs");
    expect(vault.has(refKey({ namespace: "connection", ownerId: conn.id, field: "password" }))).toBe(false);

    // 未知/内部字段拒绝且不改数据
    const before = JSON.stringify(loadConnections());
    const internal = await exec("update_connection", {
      id: conn.id,
      patch: { secretRefs: { password: secretPointer(conn.id, "password") } },
    });
    expect(internal.ok).toBe(false);
    expect(internal.error).toContain("secretRefs");
    expect(JSON.stringify(loadConnections())).toBe(before);

    const description = await exec("update_connection", { id: conn.id, patch: { description: "x" } });
    expect(description.ok).toBe(false);
    expect(description.error).toContain("description");

    const readOnlyAlias = await exec("update_connection", { id: conn.id, patch: { readOnly: true } });
    expect(readOnlyAlias.ok).toBe(false);
    expect(readOnlyAlias.error).toContain("readonly");

    const missing = await exec("update_connection", { id: "missing", patch: { name: "x" } });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("不存在");
  });

  it("update_connection：清空字段时旧密文缺失/删除失败仍摘指针并清空，保留其它指针并返回 warning", async () => {
    const conn = seedConnection({ name: "clear-test", password: "inline-old", consulToken: "", accessKeySecret: "inline-keep-ak" });
    const pwdPointer = secretPointer(conn.id, "password");
    const consulPointer = secretPointer(conn.id, "consulToken");
    vault.set(refKey(pwdPointer), "old-vault-password");
    vault.set(refKey(consulPointer), "old-vault-consul");
    updateConnection(conn.id, { password: "", consulToken: "", secretRefs: { password: pwdPointer, consulToken: consulPointer } });
    goApp.DeleteSecureSecret.mockRejectedValueOnce(new Error("secret not found"));

    const result = await exec("update_connection", { id: conn.id, patch: { password: "" } });
    const data = expectOk(result);
    expect(data.clearedSecretFields).toEqual(["password"]);
    const warnings = data.warnings as string[];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("password");
    expect(warnings[0]).toContain("secret not found");
    expect(warnings[0]).not.toContain("old-vault-password");
    expect(result.content).not.toContain("old-vault-password");
    let saved = loadConnections().find((item) => item.id === conn.id)!;
    expect(saved.password).toBe("");
    expect(saved.secretRefs?.password).toBeUndefined();
    expect(saved.secretRefs?.consulToken).toEqual(consulPointer);
    expect(saved.accessKeySecret).toBe("inline-keep-ak");
    expect(vault.has(refKey(consulPointer))).toBe(true);

    // unsupported 同样不阻止清空最后一个 pointer，空 refs 落盘时不残留
    goApp.DeleteSecureSecret.mockRejectedValueOnce(new Error("unsupported platform"));
    const second = await exec("update_connection", { id: conn.id, patch: { consulToken: "" } });
    const secondData = expectOk(second);
    expect(secondData.clearedSecretFields).toEqual(["consulToken"]);
    expect(secondData.warnings).toHaveLength(1);
    expect(String((secondData.warnings as string[])[0])).toContain("unsupported platform");
    saved = loadConnections().find((item) => item.id === conn.id)!;
    expect(saved.consulToken).toBe("");
    expect(saved.secretRefs).toBeUndefined();
    expect(storedConnectionsRaw().find((item) => item.id === conn.id)).not.toHaveProperty("secretRefs");
  });

  it("update_connection：新密文写入失败时回滚本次写入且不产生半成品指针/内联", async () => {
    const conn = seedConnection({ name: "write-fail", password: "", accessKeyId: "inline-ak-id" });
    goApp.WriteSecureSecret.mockImplementation(async (ref: SecretRefLike, value: string) => {
      if (ref.field === "accessKeySecret") throw new Error("vault unavailable");
      vault.set(refKey(ref), value);
      return { ref, targetName: "mock", valueSize: value.length, verified: true };
    });

    const result = await exec("update_connection", {
      id: conn.id,
      patch: { password: "new-pw", accessKeySecret: "new-ak-secret" },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("vault unavailable");
    expect(result.content).not.toContain("new-pw");
    expect(result.content).not.toContain("new-ak-secret");
    const saved = loadConnections().find((item) => item.id === conn.id)!;
    expect(saved.password).toBe("");
    expect(saved.accessKeySecret ?? "").toBe("");
    expect(saved.accessKeyId).toBe("inline-ak-id");
    expect(saved.secretRefs).toBeUndefined();
    expect(localStorageDump()).not.toContain("new-pw");
    expect(vault.has(refKey({ namespace: "connection", ownerId: conn.id, field: "password" }))).toBe(false);
    expect(vault.has(refKey({ namespace: "connection", ownerId: conn.id, field: "accessKeySecret" }))).toBe(false);
    expect(goApp.DeleteSecureSecret).toHaveBeenCalledWith(expect.objectContaining({ ownerId: conn.id, field: "password" }));
  });

  it("update_connection：同批清空旧字段与新值写入且新写入失败时，不落盘且旧 pointer 保留", async () => {
    const conn = seedConnection({ consulToken: "", accessKeySecret: "" });
    const consulPointer = secretPointer(conn.id, "consulToken");
    vault.set(refKey(consulPointer), "old-consul-value");
    updateConnection(conn.id, { consulToken: "", secretRefs: { consulToken: consulPointer } });
    goApp.DeleteSecureSecret.mockRejectedValue(new Error("secret not found"));
    goApp.WriteSecureSecret.mockRejectedValue(new Error("vault unavailable"));
    const before = JSON.stringify(loadConnections());

    const result = await exec("update_connection", {
      id: conn.id,
      patch: { consulToken: "", accessKeySecret: "new-secret" },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("vault unavailable");
    expect(JSON.stringify(loadConnections())).toBe(before);
    const saved = loadConnections().find((item) => item.id === conn.id)!;
    expect(saved.secretRefs?.consulToken).toEqual(consulPointer);
    expect(saved.accessKeySecret ?? "").toBe("");
    expect(goApp.DeleteSecureSecret).not.toHaveBeenCalled();
  });

  it("update_connection：仅更新非敏感字段不迁移 inline 凭据到 vault", async () => {
    const conn = seedConnection({
      name: "inline-conn",
      username: "u1",
      password: "inline-password",
      accessKeySecret: "inline-ak-secret",
      apolloToken: "inline-apollo",
      consulToken: "inline-consul",
    });
    const result = await exec("update_connection", { id: conn.id, patch: { name: "renamed", username: "u2" } });
    const data = expectOk(result);
    expect(data).toMatchObject({
      changedFields: ["name", "username"],
      storedSecretFields: [],
      clearedSecretFields: [],
      warnings: [],
    });
    const saved = loadConnections().find((item) => item.id === conn.id)!;
    expect(saved.name).toBe("renamed");
    expect(saved.username).toBe("u2");
    expect(saved.password).toBe("inline-password");
    expect(saved.accessKeySecret).toBe("inline-ak-secret");
    expect(saved.apolloToken).toBe("inline-apollo");
    expect(saved.consulToken).toBe("inline-consul");
    expect(saved.secretRefs).toBeUndefined();
    expect(goApp.WriteSecureSecret).not.toHaveBeenCalled();
    expect(goApp.DeleteSecureSecret).not.toHaveBeenCalled();
    expect(vault.size).toBe(0);
  });

  it("delete_connection：confirmName 不一致拒绝；确认后删除并清理系统凭据", async () => {
    const conn = seedConnection({ name: "待删除连接", password: "old-inline" });
    expectOk(await exec("update_connection", { id: conn.id, patch: { password: "delete-me-secret" } }));
    const pointer = loadConnections().find((item) => item.id === conn.id)!.secretRefs!.password!;

    const wrongName = await exec("delete_connection", { id: conn.id, confirmName: "别的名字" });
    expect(wrongName.ok).toBe(false);
    expect(wrongName.error).toContain("confirmName");
    expect(loadConnections()).toHaveLength(1);
    expect(goApp.DeleteSecureSecret).not.toHaveBeenCalled();

    const deleted = await exec("delete_connection", { id: conn.id, confirmName: "待删除连接" });
    const data = expectOk(deleted);
    expect(data).toMatchObject({ deleted: true, connectionId: conn.id, warnings: [] });
    expect(loadConnections()).toEqual([]);
    expect(goApp.DeleteSecureSecret).toHaveBeenCalledWith(expect.objectContaining({ ownerId: conn.id, field: "password" }));
    expect(vault.get(refKey(pointer))).toBeUndefined();
    expect(localStorageDump()).not.toContain("delete-me-secret");
  });

  it("delete_connection：系统密文缺失/删除失败时仍删除连接并返回 warnings", async () => {
    const conn = seedConnection({ name: "缺密文连接", password: "" });
    const smallPointer = secretPointer(conn.id, "password");
    const largePointer: LargeSecretPointer = {
      ref: `connection-ssh.${conn.id}.password`,
      namespace: "connection-ssh",
      ownerId: conn.id,
      field: "password",
      migratedAt: "2026-01-01T00:00:00.000Z",
      status: "stored",
      storage: "mock-large",
    };
    updateConnection(conn.id, { secretRefs: { password: smallPointer }, sshSecretRefs: { password: largePointer } });
    goApp.DeleteSecureSecret.mockRejectedValueOnce(new Error("secret not found"));
    goApp.DeleteLargeSecret.mockRejectedValueOnce(new Error("large secret not found"));

    const result = await exec("delete_connection", { id: conn.id, confirmName: "缺密文连接" });
    const data = expectOk(result);
    expect(data).toMatchObject({ deleted: true, connectionId: conn.id });
    const warnings = data.warnings as string[];
    expect(warnings).toHaveLength(2);
    expect(warnings.join("\n")).toContain("password");
    expect(warnings.join("\n")).toContain("secret not found");
    expect(warnings.join("\n")).toContain("large secret not found");
    expect(loadConnections()).toEqual([]);
    expect(localStorage.getItem("cs.connections")).toBe("[]");
  });
});

describe("aiToolExecutor 全局变量与批量绑定", () => {
  it("upsert/list/delete 变量：敏感值只进 vault，list 不返回敏感值", async () => {
    const upsert = await exec("upsert_connection_variable", {
      key: "DB_PASSWORD",
      value: "var-secret-value",
      secret: true,
      description: "数据库密码",
    });
    const upsertData = expectOk(upsert);
    const vars = loadConnectionVariables();
    expect(vars).toHaveLength(1);
    const secretVar = vars[0]!;
    expect(secretVar).toMatchObject({ key: "DB_PASSWORD", secret: true, value: "", description: "数据库密码" });
    expect(secretVar.secretRef).toMatchObject({ namespace: "connection-variable", ownerId: secretVar.id, field: "value", status: "stored" });
    expect(vault.get(refKey({ namespace: "connection-variable", ownerId: secretVar.id, field: "value" }))).toBe("var-secret-value");
    expect(localStorageDump()).not.toContain("var-secret-value");
    expect(upsert.content).not.toContain("var-secret-value");
    expect(upsertData.variable).toMatchObject({ key: "DB_PASSWORD", secret: true, hasValue: true, storedInVault: true });
    expect(upsertData.variable).not.toHaveProperty("value");
    expect(upsertData.variable).not.toHaveProperty("secretRef");
    expect(goApp.WriteSecureSecret).toHaveBeenCalledWith(
      { namespace: "connection-variable", ownerId: secretVar.id, field: "value" },
      "var-secret-value"
    );

    expectOk(await exec("upsert_connection_variable", { key: "PLAIN_HOST", value: "plain-visible", secret: false }));

    const list = await exec("list_connection_variables", {}, "readonly", false);
    const listData = expectOk(list);
    const listed = listData.variables as Array<Record<string, unknown>>;
    expect(listed).toHaveLength(2);
    const listedSecret = listed.find((item) => item.key === "DB_PASSWORD")!;
    const listedPlain = listed.find((item) => item.key === "PLAIN_HOST")!;
    expect(listedSecret).toMatchObject({ secret: true, hasValue: true });
    expect(listedSecret).not.toHaveProperty("value");
    expect(listedSecret).not.toHaveProperty("secretRef");
    expect(listedPlain).toMatchObject({ secret: false, value: "plain-visible" });
    expect(list.content).not.toContain("var-secret-value");
    expect(list.content).toContain("plain-visible");

    const badKey = await exec("upsert_connection_variable", { key: "1bad", value: "x", secret: false });
    expect(badKey.ok).toBe(false);
    expect(badKey.error).toContain("格式");
    const reserved = await exec("upsert_connection_variable", { key: "null", value: "x", secret: false });
    expect(reserved.ok).toBe(false);
    expect(reserved.error).toContain("保留字");
    const badArgs = await exec("upsert_connection_variable", { key: "OK_KEY", value: "x", secret: "yes" });
    expect(badArgs.ok).toBe(false);
    expect(badArgs.error).toContain("布尔");

    const removed = await exec("delete_connection_variable", { id: secretVar.id });
    expectOk(removed);
    expect(goApp.DeleteSecureSecret).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "connection-variable", ownerId: secretVar.id, field: "value" })
    );
    expect(vault.has(refKey({ namespace: "connection-variable", ownerId: secretVar.id, field: "value" }))).toBe(false);
    expect(loadConnectionVariables().map((item) => item.key)).toEqual(["PLAIN_HOST"]);

    const missing = await exec("delete_connection_variable", { id: "missing-var" });
    expect(missing.ok).toBe(false);
  });

  it("bind_variable_to_connections：设置 ${KEY}、清理旧 secretRef、保留其它字段、二次执行 skipped", async () => {
    expectOk(await exec("upsert_connection_variable", { key: "SHARED_SECRET", value: "var-secret-value", secret: true }));

    const c1 = seedConnection({ name: "conn-1", username: "old-user", password: "inline-old" });
    const c2 = seedConnection({ name: "conn-2", baseUrl: "http://old.example.com", username: "keep-user" });
    const oldPassword = secretPointer(c1.id, "password");
    const keepConsul = secretPointer(c1.id, "consulToken");
    vault.set(refKey(oldPassword), "old-vault-password");
    vault.set(refKey(keepConsul), "keep-consul-token");
    updateConnection(c1.id, { password: "", secretRefs: { password: oldPassword, consulToken: keepConsul } });

    const result = await exec("bind_variable_to_connections", {
      variableKey: "SHARED_SECRET",
      bindings: [
        { connectionId: c1.id, fields: ["password", "username"] },
        { connectionId: c2.id, fields: ["baseUrl"] },
      ],
    });
    const data = expectOk(result);
    expect(data).toMatchObject({ variableKey: "SHARED_SECRET", updated: 2, skipped: 0, failed: 0, errors: [], warnings: [] });
    expect(result.content).not.toContain("var-secret-value");
    expect(result.content).not.toContain("old-vault-password");
    expect(localStorageDump()).not.toContain("var-secret-value");

    const results = data.results as Array<Record<string, unknown>>;
    expect(results[0]).toMatchObject({ connectionId: c1.id, status: "updated", updatedFields: ["password", "username"], clearedSecretRefs: ["password"], cleanupWarnings: [] });
    expect(results[1]).toMatchObject({ connectionId: c2.id, status: "updated", updatedFields: ["baseUrl"], cleanupWarnings: [] });

    const saved1 = loadConnections().find((item) => item.id === c1.id)!;
    const saved2 = loadConnections().find((item) => item.id === c2.id)!;
    expect(saved1.password).toBe("${SHARED_SECRET}");
    expect(saved1.username).toBe("${SHARED_SECRET}");
    expect(saved1.secretRefs?.password).toBeUndefined();
    expect(saved1.secretRefs?.consulToken).toEqual(keepConsul);
    expect(saved2.baseUrl).toBe("${SHARED_SECRET}");
    expect(saved2.username).toBe("keep-user");
    expect(saved2.password).toBe("");
    expect(goApp.DeleteSecureSecret).toHaveBeenCalledTimes(1);
    expect(goApp.DeleteSecureSecret).toHaveBeenCalledWith(expect.objectContaining({ ownerId: c1.id, field: "password" }));
    expect(vault.has(refKey(oldPassword))).toBe(false);
    expect(vault.has(refKey(keepConsul))).toBe(true);

    const again = await exec("bind_variable_to_connections", {
      variableKey: "SHARED_SECRET",
      bindings: [
        { connectionId: c1.id, fields: ["password", "username"] },
        { connectionId: c2.id, fields: ["baseUrl"] },
      ],
    });
    const againData = expectOk(again);
    expect(againData).toMatchObject({ updated: 0, skipped: 2, failed: 0, warnings: [] });
    expect(goApp.DeleteSecureSecret).toHaveBeenCalledTimes(1);
  });

  it("bind_variable_to_connections：未知变量/连接/字段在执行前汇总报错且不部分修改", async () => {
    expectOk(await exec("upsert_connection_variable", { key: "SHARED", value: "shared-value", secret: false }));
    const conn = seedConnection({ baseUrl: "http://keep.example.com", username: "keep-user" });
    const before = JSON.stringify(loadConnections());

    const bad = await exec("bind_variable_to_connections", {
      variableKey: "NOPE",
      bindings: [
        { connectionId: conn.id, fields: ["baseUrl", "passwordRef"] },
        { connectionId: "missing-conn", fields: ["username"] },
      ],
    });
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("全局变量不存在：NOPE");
    expect(bad.error).toContain("连接字段不支持绑定：passwordRef");
    expect(bad.error).toContain("连接不存在：missing-conn");
    expect(JSON.stringify(loadConnections())).toBe(before);
    expect(goApp.DeleteSecureSecret).not.toHaveBeenCalled();

    const missingField = await exec("bind_variable_to_connections", {
      variableKey: "SHARED",
      bindings: [{ connectionId: conn.id, fields: [] }],
    });
    expect(missingField.ok).toBe(false);
    expect(JSON.stringify(loadConnections())).toBe(before);
  });

  it("bind_variable_to_connections：旧密文缺失/删除失败仍完成绑定并返回非致命 warning", async () => {
    expectOk(await exec("upsert_connection_variable", { key: "SHARED", value: "shared-value", secret: false }));
    const conn = seedConnection({ username: "keep-user", password: "", accessKeySecret: "inline-keep-secret" });
    const oldPassword = secretPointer(conn.id, "password");
    const keepAccessKey = secretPointer(conn.id, "accessKeyId");
    const keepConsul = secretPointer(conn.id, "consulToken");
    vault.set(refKey(oldPassword), "old-vault-value");
    vault.set(refKey(keepAccessKey), "keep-ak-value");
    vault.set(refKey(keepConsul), "keep-consul-value");
    updateConnection(conn.id, {
      password: "",
      accessKeySecret: "inline-keep-secret",
      secretRefs: { password: oldPassword, accessKeyId: keepAccessKey, consulToken: keepConsul },
    });
    goApp.DeleteSecureSecret.mockRejectedValueOnce(new Error("secret not found"));

    const result = await exec("bind_variable_to_connections", {
      variableKey: "SHARED",
      bindings: [{ connectionId: conn.id, fields: ["password", "username"] }],
    });
    const data = expectOk(result);
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(data).toMatchObject({ updated: 1, skipped: 0, failed: 0, errors: [] });
    const results = data.results as Array<Record<string, unknown>>;
    expect(results[0]).toMatchObject({
      connectionId: conn.id,
      status: "updated",
      updatedFields: ["password", "username"],
      skippedFields: [],
      clearedSecretRefs: ["password"],
    });
    const warnings = data.warnings as string[];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("password");
    expect(warnings[0]).toContain("secret not found");
    expect(warnings[0]).not.toContain("old-vault-value");
    expect(warnings[0]).not.toContain("SHARED");
    const cleanupWarnings = results[0]!.cleanupWarnings as string[];
    expect(cleanupWarnings).toHaveLength(1);
    expect(cleanupWarnings[0]).toContain("password");
    expect(cleanupWarnings[0]).not.toContain("old-vault-value");
    expect(cleanupWarnings[0]).not.toContain("SHARED");
    expect(result.content).not.toContain("old-vault-value");
    expect(localStorageDump()).not.toContain("old-vault-value");

    const saved = loadConnections().find((item) => item.id === conn.id)!;
    expect(saved.password).toBe("${SHARED}");
    expect(saved.username).toBe("${SHARED}");
    expect(saved.secretRefs?.password).toBeUndefined();
    expect(saved.secretRefs?.accessKeyId).toEqual(keepAccessKey);
    expect(saved.secretRefs?.consulToken).toEqual(keepConsul);
    expect(saved.accessKeySecret).toBe("inline-keep-secret");
    expect(vault.has(refKey(keepAccessKey))).toBe(true);
    expect(vault.has(refKey(keepConsul))).toBe(true);

    const raw = storedConnectionsRaw().find((item) => item.id === conn.id)!;
    const rawRefs = raw.secretRefs as Record<string, unknown>;
    expect(raw.password).toBe("${SHARED}");
    expect(raw.username).toBe("${SHARED}");
    expect(rawRefs).not.toHaveProperty("password");
    expect(rawRefs).toHaveProperty("accessKeyId");
    expect(rawRefs).toHaveProperty("consulToken");
    expect(raw.accessKeySecret).toBe("inline-keep-secret");
    expect(JSON.stringify(raw)).not.toContain("old-vault-value");

    // 再次绑定：已 ${KEY} 且无 pointer → skipped，不再尝试删除或写入
    const deleteCallsBefore = goApp.DeleteSecureSecret.mock.calls.length;
    const again = await exec("bind_variable_to_connections", {
      variableKey: "SHARED",
      bindings: [{ connectionId: conn.id, fields: ["password", "username"] }],
    });
    const againData = expectOk(again);
    expect(againData).toMatchObject({ updated: 0, skipped: 1, failed: 0, errors: [], warnings: [] });
    expect((againData.results as Array<Record<string, unknown>>)[0]).toMatchObject({ status: "skipped", cleanupWarnings: [] });
    expect(goApp.DeleteSecureSecret).toHaveBeenCalledTimes(deleteCallsBefore);
  });

  it("bind_variable_to_connections：字段已是 ${KEY} 但残留旧指针时仍摘引用；多字段清理失败只告警不中断", async () => {
    expectOk(await exec("upsert_connection_variable", { key: "SHARED", value: "shared-value", secret: false }));
    const conn = seedConnection({ username: "keep-user", password: "${SHARED}", accessKeySecret: "", accessKeyId: "inline-keep-akid" });
    const stalePassword = secretPointer(conn.id, "password");
    const staleAk = secretPointer(conn.id, "accessKeySecret");
    const keepConsul = secretPointer(conn.id, "consulToken");
    vault.set(refKey(stalePassword), "old-vault-value");
    vault.set(refKey(staleAk), "old-ak-value");
    vault.set(refKey(keepConsul), "keep-consul-value");
    updateConnection(conn.id, {
      password: "${SHARED}",
      accessKeySecret: "",
      accessKeyId: "inline-keep-akid",
      secretRefs: { password: stalePassword, accessKeySecret: staleAk, consulToken: keepConsul },
    });
    goApp.DeleteSecureSecret.mockImplementation(async (ref: SecretRefLike) => {
      if (ref.field === "password") throw new Error("Windows 凭据读取失败");
      vault.delete(refKey(ref));
    });

    const result = await exec("bind_variable_to_connections", {
      variableKey: "SHARED",
      bindings: [{ connectionId: conn.id, fields: ["password", "accessKeySecret", "consulToken"] }],
    });
    const data = expectOk(result);
    expect(data).toMatchObject({ updated: 1, skipped: 0, failed: 0, errors: [] });
    const results = data.results as Array<Record<string, unknown>>;
    expect(results[0]).toMatchObject({
      status: "updated",
      updatedFields: ["password", "accessKeySecret", "consulToken"],
      clearedSecretRefs: ["password", "accessKeySecret", "consulToken"],
    });
    const warnings = data.warnings as string[];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("password");
    expect(warnings[0]).toContain("Windows 凭据读取失败");
    expect(warnings[0]).not.toContain("SHARED");
    expect(warnings[0]).not.toContain("old-vault-value");

    const saved = loadConnections().find((item) => item.id === conn.id)!;
    expect(saved.password).toBe("${SHARED}");
    expect(saved.accessKeySecret).toBe("${SHARED}");
    expect(saved.consulToken).toBe("${SHARED}");
    expect(saved.accessKeyId).toBe("inline-keep-akid");
    expect(saved.username).toBe("keep-user");
    expect(saved.secretRefs).toBeUndefined();
    expect(storedConnectionsRaw().find((item) => item.id === conn.id)).not.toHaveProperty("secretRefs");
    expect(vault.has(refKey(staleAk))).toBe(false);
    expect(vault.has(refKey(keepConsul))).toBe(false);
  });

  it("bind_variable_to_connections：连接更新本身抛错仍按 partialFailure 返回 error", async () => {
    expectOk(await exec("upsert_connection_variable", { key: "SHARED", value: "shared-value", secret: false }));
    const conn = seedConnection({ username: "old-user", password: "inline-old" });
    const pointer = secretPointer(conn.id, "password");
    vault.set(refKey(pointer), "old-vault-value");
    updateConnection(conn.id, { password: "", secretRefs: { password: pointer } });
    const before = JSON.stringify(loadConnections());
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new Error("storage quota exceeded");
    });
    let result: AIToolExecutionResult;
    try {
      result = await exec("bind_variable_to_connections", {
        variableKey: "SHARED",
        bindings: [{ connectionId: conn.id, fields: ["password", "username"] }],
      });
    } finally {
      setItemSpy.mockRestore();
    }
    expect(result.ok).toBe(false);
    expect(result.error).toContain("部分连接绑定失败");
    const data = result.data as Record<string, unknown>;
    expect(data).toMatchObject({ updated: 0, skipped: 0, failed: 1 });
    const errors = data.errors as Array<{ connectionId: string; fields: string[]; error: string }>;
    expect(errors).toHaveLength(1);
    expect(errors[0]!.error).toContain("storage quota exceeded");
    const results = data.results as Array<Record<string, unknown>>;
    expect(results[0]).toMatchObject({ connectionId: conn.id, status: "error" });
    expect(JSON.stringify(loadConnections())).toBe(before);
    expect(loadConnections().find((item) => item.id === conn.id)!.secretRefs?.password).toEqual(pointer);
  });
});

describe("aiToolExecutor 批量更新连接", () => {
  it("仅更新非敏感白名单字段并返回逐连接结果", async () => {
    const c1 = seedConnection({ name: "c1", password: "keep-password-1", username: "u1" });
    const c2 = seedConnection({ name: "c2", password: "keep-password-2", baseUrl: "http://c2.example.com" });
    const profile = upsertSSHProfile({
      name: "jump",
      config: { host: "jump.example.com", port: 22, username: "ops", authType: "password" },
    });
    const result = await exec("batch_update_connections", {
      updates: [
        {
          connectionId: c1.id,
          patch: {
            name: "renamed-c1",
            baseUrl: "https://new.example.com/nacos",
            username: "new-user",
            defaultNamespace: "ns-2",
            sshProfileId: profile.id,
          },
        },
        { connectionId: c2.id, patch: { projectName: "项目 B", defaultGroup: "GROUP_B" } },
      ],
    });
    const data = expectOk(result);
    expect(data).toMatchObject({ updated: 2, unchanged: 0, failed: 0 });
    expect(result.content).not.toContain("keep-password");
    const saved1 = loadConnections().find((item) => item.id === c1.id)!;
    const saved2 = loadConnections().find((item) => item.id === c2.id)!;
    expect(saved1).toMatchObject({
      name: "renamed-c1",
      baseUrl: "https://new.example.com/nacos",
      username: "new-user",
      defaultNamespace: "ns-2",
      sshProfileId: profile.id,
      password: "keep-password-1",
    });
    expect(saved2).toMatchObject({ name: "c2", projectName: "项目 B", defaultGroup: "GROUP_B", password: "keep-password-2" });
  });

  it("拒绝敏感字段、description、未知连接/档案与错误类型，且整批不落盘", async () => {
    const c1 = seedConnection({ name: "c1", password: "old-password" });
    const c2 = seedConnection({ name: "c2" });
    const before = JSON.stringify(loadConnections());

    const sensitive = await exec("batch_update_connections", {
      updates: [
        { connectionId: c1.id, patch: { name: "should-not-apply" } },
        { connectionId: c2.id, patch: { password: "x" } },
      ],
    });
    expect(sensitive.ok).toBe(false);
    expect(sensitive.error).toContain("password");
    expect(JSON.stringify(loadConnections())).toBe(before);

    const description = await exec("batch_update_connections", {
      updates: [{ connectionId: c1.id, patch: { description: "x" } }],
    });
    expect(description.ok).toBe(false);
    expect(description.error).toContain("description");

    const missingConn = await exec("batch_update_connections", {
      updates: [
        { connectionId: c1.id, patch: { name: "should-not-apply" } },
        { connectionId: "missing", patch: { username: "x" } },
      ],
    });
    expect(missingConn.ok).toBe(false);
    expect(missingConn.error).toContain("连接不存在：missing");
    expect(JSON.stringify(loadConnections())).toBe(before);

    const missingProfile = await exec("batch_update_connections", {
      updates: [{ connectionId: c1.id, patch: { sshProfileId: "ssh-missing" } }],
    });
    expect(missingProfile.ok).toBe(false);
    expect(missingProfile.error).toContain("SSH 档案不存在");
    expect(JSON.stringify(loadConnections())).toBe(before);

    const wrongType = await exec("batch_update_connections", {
      updates: [{ connectionId: c1.id, patch: { name: 123 } }],
    });
    expect(wrongType.ok).toBe(false);
    expect(wrongType.error).toContain("字符串");

    const emptyPatch = await exec("batch_update_connections", {
      updates: [{ connectionId: c1.id, patch: {} }],
    });
    expect(emptyPatch.ok).toBe(false);
    expect(JSON.stringify(loadConnections())).toBe(before);
  });
});

describe("aiToolExecutor SSH 档案", () => {
  it("create/list/get/update/bind/delete：凭据只进大凭据库，引用保护生效", async () => {
    const privateKeyValue = "-----BEGIN PRIVATE KEY-----\nsecret-key-material\n-----END PRIVATE KEY-----";
    const created = await exec("create_ssh_profile", {
      name: "生产跳板机",
      host: "jump.example.com",
      port: 2222,
      username: "ops",
      authType: "key",
      privateKey: privateKeyValue,
      passphrase: "key-passphrase",
      localPort: 18080,
    });
    const createdData = expectOk(created);
    const profiles = loadSSHProfiles();
    expect(profiles).toHaveLength(1);
    const profile = profiles[0]!;
    expect(profile).toMatchObject({ name: "生产跳板机" });
    expect(profile.config).toMatchObject({ host: "jump.example.com", port: 2222, username: "ops", authType: "key", localPort: 18080 });
    expect(profile.config.privateKey ?? "").toBe("");
    expect(profile.config.passphrase ?? "").toBe("");
    expect(profile.sshSecretRefs?.privateKey).toMatchObject({ namespace: "ssh-profile", ownerId: profile.id, field: "privateKey", status: "stored" });
    expect(profile.sshSecretRefs?.passphrase?.status).toBe("stored");
    expect(vault.get(refKey({ namespace: "ssh-profile", ownerId: profile.id, field: "privateKey" }))).toBe(privateKeyValue);
    expect(vault.get(refKey({ namespace: "ssh-profile", ownerId: profile.id, field: "passphrase" }))).toBe("key-passphrase");
    expect(localStorageDump()).not.toContain("secret-key-material");
    expect(localStorageDump()).not.toContain("key-passphrase");
    expect(created.content).not.toContain("secret-key-material");
    expect(created.content).not.toContain("key-passphrase");
    expect(createdData.profile).toMatchObject({
      id: profile.id,
      name: "生产跳板机",
      host: "jump.example.com",
      port: 2222,
      username: "ops",
      authType: "key",
      hasPrivateKey: true,
      hasPassphrase: true,
      hasPassword: false,
    });
    expect(createdData.profile).not.toHaveProperty("sshSecretRefs");
    expect(goApp.WriteLargeSecret).toHaveBeenCalledWith(
      { namespace: "ssh-profile", ownerId: profile.id, field: "privateKey" },
      privateKeyValue
    );

    const listed = await exec("list_ssh_profiles", { name: "跳板", host: "example.com" }, "readonly", false);
    const listData = expectOk(listed);
    expect(listData.count).toBe(1);
    expect(listed.content).not.toContain("secret-key-material");
    expect((listData.profiles as Array<Record<string, unknown>>)[0]).not.toHaveProperty("sshSecretRefs");
    const listedNone = await exec("list_ssh_profiles", { host: "other.example.com" }, "readonly", false);
    expect(expectOk(listedNone).count).toBe(0);

    const conn = seedConnection({ name: "业务连接" });
    const beforeBind = await exec("get_ssh_profile", { id: profile.id }, "readonly", false);
    expect(expectOk(beforeBind)).toMatchObject({ referenceCount: 0, referencedBy: [] });

    const bound = await exec("bind_ssh_profile_to_connection", { connectionId: conn.id, sshProfileId: profile.id });
    expectOk(bound);
    expect(loadConnections().find((item) => item.id === conn.id)!.sshProfileId).toBe(profile.id);

    const afterBind = await exec("get_ssh_profile", { id: profile.id }, "readonly", false);
    expect(expectOk(afterBind)).toMatchObject({
      referenceCount: 1,
      referencedBy: [{ id: conn.id, name: "业务连接" }],
    });

    // 被引用时删除必须被拒绝并返回引用信息
    const blocked = await exec("delete_ssh_profile", { id: profile.id });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("引用");
    expect(blocked.error).toContain("解除绑定");
    expect(blocked.data).toMatchObject({ profileId: profile.id, references: [{ id: conn.id, name: "业务连接" }] });
    expect(loadSSHProfiles()).toHaveLength(1);

    // 更新档案：元数据 + 新密码进 vault，原有私钥/口令引用保留；空串清除密码
    const updated = await exec("update_ssh_profile", {
      id: profile.id,
      patch: { name: "新跳板机", host: "new-jump.example.com", password: "new-ssh-password" },
    });
    const updatedData = expectOk(updated);
    expect(updatedData).toMatchObject({ changedFields: ["name", "host", "password"], referencedBy: [{ id: conn.id, name: "业务连接" }] });
    let savedProfile = loadSSHProfiles().find((item) => item.id === profile.id)!;
    expect(savedProfile.name).toBe("新跳板机");
    expect(savedProfile.config.host).toBe("new-jump.example.com");
    expect(savedProfile.config.password ?? "").toBe("");
    expect(savedProfile.sshSecretRefs?.password?.status).toBe("stored");
    expect(savedProfile.sshSecretRefs?.privateKey).toEqual(profile.sshSecretRefs?.privateKey);
    expect(vault.get(refKey({ namespace: "ssh-profile", ownerId: profile.id, field: "password" }))).toBe("new-ssh-password");
    expect(localStorageDump()).not.toContain("new-ssh-password");
    expect(updated.content).not.toContain("new-ssh-password");

    const cleared = await exec("update_ssh_profile", { id: profile.id, patch: { password: "" } });
    expect(expectOk(cleared).warnings).toEqual([]);
    expect(goApp.DeleteLargeSecret).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "ssh-profile", ownerId: profile.id, field: "password" })
    );
    savedProfile = loadSSHProfiles().find((item) => item.id === profile.id)!;
    expect(savedProfile.sshSecretRefs?.password).toBeUndefined();
    expect(savedProfile.sshSecretRefs?.privateKey?.status).toBe("stored");

    const internal = await exec("update_ssh_profile", {
      id: profile.id,
      patch: { sshSecretRefs: {} },
    });
    expect(internal.ok).toBe(false);
    expect(internal.error).toContain("sshSecretRefs");

    // 解绑后可删除
    const unbound = await exec("bind_ssh_profile_to_connection", { connectionId: conn.id, sshProfileId: "" });
    expect(expectOk(unbound)).toMatchObject({ bound: false, changed: true });
    expect(loadConnections().find((item) => item.id === conn.id)!.sshProfileId).toBe("");

    const deleted = await exec("delete_ssh_profile", { id: profile.id });
    expect(expectOk(deleted)).toMatchObject({ deleted: true, id: profile.id, name: "新跳板机", warnings: [] });
    expect(loadSSHProfiles()).toEqual([]);

    const badBind = await exec("bind_ssh_profile_to_connection", { connectionId: conn.id, sshProfileId: "ssh-missing" });
    expect(badBind.ok).toBe(false);
    expect(badBind.error).toContain("SSH 档案不存在");
  });

  it("update_ssh_profile：清空字段时旧大凭据缺失仍清空并摘指针，保留其它大凭据并返回 warning", async () => {
    const keyMaterial = "-----BEGIN PRIVATE KEY-----\nkeep-key-material\n-----END PRIVATE KEY-----";
    const created = await exec("create_ssh_profile", {
      name: "clear-ssh",
      host: "h.example.com",
      username: "ops",
      authType: "password",
      password: "ssh-password",
      privateKey: keyMaterial,
    });
    const profileId = (expectOk(created).profile as Record<string, unknown>).id as string;
    const keepPrivateKey = loadSSHProfiles().find((item) => item.id === profileId)!.sshSecretRefs!.privateKey!;
    goApp.DeleteLargeSecret.mockRejectedValueOnce(new Error("secret not found"));

    const result = await exec("update_ssh_profile", { id: profileId, patch: { password: "" } });
    const data = expectOk(result);
    expect(data.changedFields).toEqual(["password"]);
    const warnings = data.warnings as string[];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("ssh.password");
    expect(warnings[0]).toContain("secret not found");
    expect(warnings[0]).not.toContain("ssh-password");
    expect(result.content).not.toContain("ssh-password");

    const saved = loadSSHProfiles().find((item) => item.id === profileId)!;
    expect(saved.config.password ?? "").toBe("");
    expect(saved.sshSecretRefs?.password).toBeUndefined();
    expect(saved.sshSecretRefs?.privateKey).toEqual(keepPrivateKey);
    expect(vault.has(refKey(keepPrivateKey))).toBe(true);
    expect(localStorageDump()).not.toContain("ssh-password");
  });

  it("update_ssh_profile：新的大凭据写入失败时回滚且不落盘半成品", async () => {
    const created = await exec("create_ssh_profile", {
      name: "write-fail-ssh",
      host: "h.example.com",
      username: "ops",
      authType: "password",
    });
    const profileId = (expectOk(created).profile as Record<string, unknown>).id as string;
    goApp.WriteLargeSecret.mockImplementation(async (ref: SecretRefLike, value: string) => {
      if (ref.field === "privateKey") throw new Error("vault unavailable");
      vault.set(refKey(ref), value);
      return { ref, storage: "mock-large", valueSize: value.length, verified: true };
    });
    const before = JSON.stringify(loadSSHProfiles());

    const result = await exec("update_ssh_profile", {
      id: profileId,
      patch: { password: "new-ssh-password", privateKey: "new-private-key" },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("vault unavailable");
    expect(JSON.stringify(loadSSHProfiles())).toBe(before);
    const saved = loadSSHProfiles().find((item) => item.id === profileId)!;
    expect(saved.sshSecretRefs).toBeUndefined();
    expect(saved.config.password ?? "").toBe("");
    expect(saved.config.privateKey ?? "").toBe("");
    expect(vault.has(refKey({ namespace: "ssh-profile", ownerId: profileId, field: "password" }))).toBe(false);
    expect(goApp.DeleteLargeSecret).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "ssh-profile", ownerId: profileId, field: "password" })
    );
    expect(localStorageDump()).not.toContain("new-ssh-password");
  });

  it("delete_ssh_profile：大凭据缺失仍删除档案并返回 warning", async () => {
    const created = await exec("create_ssh_profile", {
      name: "missing-ssh",
      host: "h.example.com",
      username: "ops",
      authType: "password",
      password: "ssh-password",
    });
    const profileId = (expectOk(created).profile as Record<string, unknown>).id as string;
    goApp.DeleteLargeSecret.mockRejectedValueOnce(new Error("secret not found"));

    const result = await exec("delete_ssh_profile", { id: profileId });
    const data = expectOk(result);
    expect(data).toMatchObject({ deleted: true, id: profileId, name: "missing-ssh" });
    const warnings = data.warnings as string[];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("ssh.password");
    expect(warnings[0]).toContain("secret not found");
    expect(warnings[0]).not.toContain("ssh-password");
    expect(loadSSHProfiles()).toEqual([]);
  });

  it("bind_ssh_profile_to_connection：绑定/解绑只改引用，不读写、迁移或清理 vault 密文", async () => {
    const keyMaterial = "-----BEGIN PRIVATE KEY-----\ninline-key-material\n-----END PRIVATE KEY-----";
    const created = await exec("create_ssh_profile", {
      name: "jump-bind",
      host: "h.example.com",
      username: "ops",
      authType: "key",
      privateKey: keyMaterial,
    });
    const profileId = (expectOk(created).profile as Record<string, unknown>).id as string;
    const conn = seedConnection({ name: "bind-conn", password: "inline-conn-password" });
    goApp.WriteLargeSecret.mockClear();
    goApp.DeleteLargeSecret.mockClear();
    goApp.WriteSecureSecret.mockClear();
    goApp.DeleteSecureSecret.mockClear();

    const bound = await exec("bind_ssh_profile_to_connection", { connectionId: conn.id, sshProfileId: profileId });
    expectOk(bound);
    let saved = loadConnections().find((item) => item.id === conn.id)!;
    expect(saved.sshProfileId).toBe(profileId);
    expect(saved.password).toBe("inline-conn-password");
    expect(saved.secretRefs).toBeUndefined();
    expect(vault.has(refKey({ namespace: "ssh-profile", ownerId: profileId, field: "privateKey" }))).toBe(true);

    const unbound = await exec("bind_ssh_profile_to_connection", { connectionId: conn.id, sshProfileId: "" });
    expect(expectOk(unbound)).toMatchObject({ bound: false, changed: true });
    saved = loadConnections().find((item) => item.id === conn.id)!;
    expect(saved.sshProfileId).toBe("");
    expect(loadSSHProfiles().find((item) => item.id === profileId)).toBeDefined();
    expect(goApp.WriteLargeSecret).not.toHaveBeenCalled();
    expect(goApp.DeleteLargeSecret).not.toHaveBeenCalled();
    expect(goApp.WriteSecureSecret).not.toHaveBeenCalled();
    expect(goApp.DeleteSecureSecret).not.toHaveBeenCalled();
  });

  it("SSH 参数校验：端口/认证方式/未知字段拒绝且不写入", async () => {
    const badPort = await exec("create_ssh_profile", {
      name: "bad",
      host: "h.example.com",
      port: 70000,
      username: "ops",
      authType: "password",
      password: "x",
    });
    expect(badPort.ok).toBe(false);
    expect(badPort.error).toContain("65535");
    expect(loadSSHProfiles()).toEqual([]);
    expect(goApp.WriteLargeSecret).not.toHaveBeenCalled();

    const badAuth = await exec("create_ssh_profile", {
      name: "bad",
      host: "h.example.com",
      username: "ops",
      authType: "token",
    });
    expect(badAuth.ok).toBe(false);
    expect(badAuth.error).toContain("authType");
    expect(loadSSHProfiles()).toEqual([]);

    const unknown = await exec("create_ssh_profile", {
      name: "bad",
      host: "h.example.com",
      username: "ops",
      authType: "password",
      hostKey: "auto-trust",
    });
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toContain("hostKey");
    expect(loadSSHProfiles()).toEqual([]);
  });
});

describe("aiToolExecutor 应用设置白名单", () => {
  it("list_app_settings 返回预设摘要与重复检查；update_app_settings 仅更新白名单并返回变更", async () => {
    const preset = createIgnoreKeyPreset({
      name: "生产忽略",
      rules: [
        { id: "r1", pattern: "log.*", onlyDataId: "", reason: "", enabled: true },
        { id: "r2", pattern: "debug", onlyDataId: "", reason: "", enabled: false },
      ],
    });
    expectOk(await exec("update_app_settings", { patch: { compare: { sortConnections: false }, ignoreKeyRules: { activePresetId: preset.id } } }));

    const listed = await exec("list_app_settings", {}, "readonly", false);
    const listData = expectOk(listed);
    const presets = (listData.ignoreKeyRules as Record<string, unknown>).presets as Array<Record<string, unknown>>;
    const summary = presets.find((item) => item.id === preset.id)!;
    expect(summary).toMatchObject({ name: "生产忽略", builtIn: false, default: false, active: true, ruleCount: 2, enabledRuleCount: 1 });
    expect(listData.compare).toEqual({ sortConnections: false, sortNamespaces: true });

    const updated = await exec("update_app_settings", {
      patch: {
        compare: { sortConnections: true, sortNamespaces: false },
        ignoreKeyRules: { defaultPresetId: preset.id, activePresetId: "" },
        duplicateCheck: { keyDupEnabled: false, exactBodyEnabled: false, ignoredKeyPatterns: [" a.* ", "b", "a.*"] },
      },
    });
    const updatedData = expectOk(updated);
    const changes = updatedData.changes as Array<Record<string, unknown>>;
    expect(changes.map((item) => item.field).sort()).toEqual(
      [
        "compare.sortConnections",
        "compare.sortNamespaces",
        "ignoreKeyRules.defaultPresetId",
        "ignoreKeyRules.activePresetId",
        "duplicateCheck.keyDupEnabled",
        "duplicateCheck.exactBodyEnabled",
        "duplicateCheck.ignoredKeyPatterns",
      ].sort()
    );
    const saved = loadSettings();
    expect(saved.compare).toEqual({ sortConnections: true, sortNamespaces: false });
    expect(saved.ignoreKeyRules.defaultPresetId).toBe(preset.id);
    expect(saved.ignoreKeyRules.activePresetId).toBe("");
    expect(saved.duplicateCheck).toEqual({ keyDupEnabled: false, exactBodyEnabled: false, ignoredKeyPatterns: ["a.*", "b"] });
  });

  it("update_app_settings 拒绝非白名单、错误类型与不存在的预设，且不改动设置", async () => {
    const before = JSON.stringify(loadSettings());
    const proxy = await exec("update_app_settings", { patch: { proxy: { httpProxy: "http://127.0.0.1:8080" } } });
    expect(proxy.ok).toBe(false);
    expect(proxy.error).toContain("proxy");
    expect(JSON.stringify(loadSettings())).toBe(before);

    const ai = await exec("update_app_settings", { patch: { ai: { permissionMode: "full" } } });
    expect(ai.ok).toBe(false);
    expect(ai.error).toContain("ai");
    expect(JSON.stringify(loadSettings())).toBe(before);

    const mcp = await exec("update_app_settings", { patch: { mcpDiagnostics: { enabled: true } } });
    expect(mcp.ok).toBe(false);
    expect(JSON.stringify(loadSettings())).toBe(before);

    const wrongType = await exec("update_app_settings", { patch: { compare: { sortConnections: "no" } } });
    expect(wrongType.ok).toBe(false);
    expect(wrongType.error).toContain("布尔");
    expect(JSON.stringify(loadSettings())).toBe(before);

    const missingPreset = await exec("update_app_settings", { patch: { ignoreKeyRules: { defaultPresetId: "preset-missing" } } });
    expect(missingPreset.ok).toBe(false);
    expect(missingPreset.error).toContain("不存在");
    expect(JSON.stringify(loadSettings())).toBe(before);

    const missingActive = await exec("update_app_settings", { patch: { ignoreKeyRules: { activePresetId: "preset-missing" } } });
    expect(missingActive.ok).toBe(false);
    expect(missingActive.error).toContain("不存在");
    expect(JSON.stringify(loadSettings())).toBe(before);

    const emptyPattern = await exec("update_app_settings", { patch: { duplicateCheck: { ignoredKeyPatterns: [""] } } });
    expect(emptyPattern.ok).toBe(false);
    expect(JSON.stringify(loadSettings())).toBe(before);

    const emptyPatch = await exec("update_app_settings", { patch: {} });
    expect(emptyPatch.ok).toBe(false);
    expect(emptyPatch.error).toContain("不能为空");
    expect(JSON.stringify(loadSettings())).toBe(before);

    const extra = await exec("update_app_settings", {
      patch: { compare: { sortConnections: true, unknown: 1 } },
    });
    expect(extra.ok).toBe(false);
    expect(extra.error).toContain("unknown");
    expect(JSON.stringify(loadSettings())).toBe(before);
  });
});

describe("redactAIToolArgsForDisplay", () => {
  it("敏感键打码，普通参数与普通变量值保留，且不修改原对象", () => {
    const args = {
      id: "c1",
      patch: {
        name: "新名字",
        password: "plain-password",
        accessKeySecret: "ak-secret",
        securityToken: "sts-token",
        apolloToken: "apollo-token",
        consulToken: "consul-token",
        readonly: false,
      },
    };
    const redacted = redactAIToolArgsForDisplay("update_connection", args);
    expect(redacted).toEqual({
      id: "c1",
      patch: {
        name: "新名字",
        password: "••••••",
        accessKeySecret: "••••••",
        securityToken: "••••••",
        apolloToken: "••••••",
        consulToken: "••••••",
        readonly: false,
      },
    });
    expect(args.patch.password).toBe("plain-password");

    const ssh = redactAIToolArgsForDisplay("create_ssh_profile", {
      name: "跳板机",
      host: "jump.example.com",
      password: "ssh-password",
      privateKey: "-----BEGIN PRIVATE KEY-----",
      passphrase: "ssh-passphrase",
    });
    expect(ssh).toEqual({
      name: "跳板机",
      host: "jump.example.com",
      password: "••••••",
      privateKey: "••••••",
      passphrase: "••••••",
    });

    expect(
      redactAIToolArgsForDisplay("upsert_connection_variable", { key: "SECRET_KEY", value: "s3cr3t-value", secret: true })
    ).toEqual({ key: "SECRET_KEY", value: "••••••", secret: true });
    expect(
      redactAIToolArgsForDisplay("upsert_connection_variable", { key: "PLAIN_KEY", value: "visible-value", secret: false })
    ).toEqual({ key: "PLAIN_KEY", value: "visible-value", secret: false });
    expect(
      redactAIToolArgsForDisplay("update_app_settings", { patch: { compare: { sortConnections: false } } })
    ).toEqual({ patch: { compare: { sortConnections: false } } });
  });
});
