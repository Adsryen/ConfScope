/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const vault = vi.hoisted(() => new Map<string, string>());

vi.mock("./credentialSecrets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./credentialSecrets")>();
  return {
    ...actual,
    writeAndVerifySecret: vi.fn(async (input: { namespace: string; ownerId: string; field: string; value: string }) => {
      const ref = `${input.namespace}.${input.ownerId}.${input.field}`;
      vault.set(ref, input.value);
      return { namespace: input.namespace, ownerId: input.ownerId, field: input.field, ref, migratedAt: "2026-12-25T00:00:00.000Z", status: "stored" as const };
    }),
    resolveSecret: vi.fn(async (pointer: { ref: string }) => {
      const value = vault.get(pointer.ref);
      if (value === undefined) throw new Error("missing secret");
      return value;
    }),
    deleteStoredSecret: vi.fn(async (pointer: { ref: string }) => {
      vault.delete(pointer.ref);
    }),
  };
});

import {
  deleteConnectionVariable,
  interpolateConnectionVariables,
  loadConnectionVariables,
  loadConnectionVariableValues,
  referencedVariableKeys,
  resolveConnectionVariables,
  saveConnectionVariable,
  validateConnectionVariableKey,
} from "./connectionVariables";
import { loadSettings } from "../store/settings";
import type { Connection } from "../store/connections";

function connection(patch: Partial<Connection> = {}): Connection {
  return { id: "c1", name: "dev", baseUrl: "http://dev.example.com/nacos", username: "nacos", password: "secret", defaultNamespace: "public", ...patch };
}

describe("connectionVariables", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("locale", "zh-CN");
    vault.clear();
  });

  it("校验变量名并解析引用键", () => {
    expect(validateConnectionVariableKey("NACOS_USER")).toBe("");
    expect(validateConnectionVariableKey("_a1")).toBe("");
    expect(validateConnectionVariableKey("")).toBe("empty");
    expect(validateConnectionVariableKey("1BAD")).toBe("invalid");
    expect(validateConnectionVariableKey("accessid-prl")).toBe("");
    expect(validateConnectionVariableKey("bad-name")).toBe("");
    expect(validateConnectionVariableKey("bad.name")).toBe("invalid");
    expect(validateConnectionVariableKey("-leading")).toBe("invalid");
    expect(validateConnectionVariableKey("null")).toBe("reserved");
    expect(referencedVariableKeys("${HOST}:${PORT}/x?u=${USER}&again=${USER}")).toEqual(["HOST", "PORT", "USER"]);
    expect(referencedVariableKeys("${accessid-prl}/${app_env}")).toEqual(["accessid-prl", "app_env"]);
    expect(interpolateConnectionVariables({ url: "https://${HOST}/x", missing: "${NOPE}" }, { HOST: "example.com" })).toEqual({
      url: "https://example.com/x",
      missing: "${NOPE}",
    });
  });

  it("普通变量可变生效；敏感变量只保存凭据库指针，运行时统一解析连接字段", async () => {
    await saveConnectionVariable({ key: "NACOS_USER", value: "shared-user", secret: false, description: "共享账号" });
    await saveConnectionVariable({ key: "NACOS_PASSWORD", value: "very-secret-password", secret: true });
    await saveConnectionVariable({ key: "BASE_HOST", value: "dev.example.com", secret: false });
    const stored = JSON.stringify(loadSettings());
    expect(stored).not.toContain("very-secret-password");
    expect(loadConnectionVariables()).toHaveLength(3);
    expect(await loadConnectionVariableValues()).toEqual({
      NACOS_USER: "shared-user",
      NACOS_PASSWORD: "very-secret-password",
      BASE_HOST: "dev.example.com",
    });
    const resolved = await resolveConnectionVariables(
      connection({ baseUrl: "http://${BASE_HOST}/nacos", username: "${NACOS_USER}", password: "${NACOS_PASSWORD}" })
    );
    expect(resolved.baseUrl).toBe("http://dev.example.com/nacos");
    expect(resolved.username).toBe("shared-user");
    expect(resolved.password).toBe("very-secret-password");
    // 改一处变量值，下一条连接解析立即使用新值；原连接不被 mutate。
    const raw = connection({ baseUrl: "http://${BASE_HOST}/nacos", username: "${NACOS_USER}" });
    const user = loadConnectionVariables().find((item) => item.key === "NACOS_USER")!;
    await saveConnectionVariable({ id: user.id, key: "NACOS_USER", value: "changed-user", secret: false });
    expect((await resolveConnectionVariables(raw)).username).toBe("changed-user");
    expect(raw.username).toBe("${NACOS_USER}");
    // 编辑敏感变量时留空保留原凭据；重新填写则更新。
    const pass = loadConnectionVariables().find((item) => item.key === "NACOS_PASSWORD")!;
    await saveConnectionVariable({ id: pass.id, key: "NACOS_PASSWORD", value: "", secret: true });
    expect((await loadConnectionVariableValues()).NACOS_PASSWORD).toBe("very-secret-password");
    await saveConnectionVariable({ id: pass.id, key: "NACOS_PASSWORD", value: "rotated-password", secret: true });
    expect((await loadConnectionVariableValues()).NACOS_PASSWORD).toBe("rotated-password");
    expect(JSON.stringify(loadSettings())).not.toContain("rotated-password");
  });

  it("拒绝空名/非法名/重复变量名；删除敏感变量同时清理凭据库", async () => {
    await expect(saveConnectionVariable({ key: " ", value: "x", secret: false })).rejects.toThrow("变量名不能为空");
    await expect(saveConnectionVariable({ key: "1bad", value: "x", secret: false })).rejects.toThrow("变量名只能");
    await saveConnectionVariable({ key: "API_KEY", value: "sk-test", secret: true });
    await expect(saveConnectionVariable({ key: "API_KEY", value: "x", secret: false })).rejects.toThrow("已存在");
    expect(vault.size).toBe(1);
    const item = loadConnectionVariables()[0];
    await deleteConnectionVariable(item.id);
    expect(loadConnectionVariables()).toHaveLength(0);
    expect(vault.size).toBe(0);
  });
});
