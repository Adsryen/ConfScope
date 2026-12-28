import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadConnections, updateConnection } from "../store/connections";
import { loadSSHProfiles } from "../store/sshProfiles";
import { resolveSSHProfileReferences } from "./sshProfileReferences";

const goApp = vi.hoisted(() => ({
  DeleteLargeSecret: vi.fn(),
}));

vi.mock("../../wailsjs/go/app/App", () => goApp);

class MemoryStorage {
  private values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    this.values.set(key, value);
  }

  removeItem(key: string) {
    this.values.delete(key);
  }

  clear() {
    this.values.clear();
  }
}

async function flushPromises() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

const TIMESTAMP = "2026-06-29T00:00:00.000Z";

function sshPointer(ownerId: string, field: string) {
  return {
    ref: `connection-ssh.${ownerId}.${field}`,
    namespace: "connection-ssh",
    ownerId,
    field,
    migratedAt: TIMESTAMP,
    status: "stored",
    storage: "dpapi-file",
  };
}

function seedStores() {
  localStorage.setItem(
    "cs.sshProfiles",
    JSON.stringify([
      {
        id: "ssh-prod",
        name: "生产跳板机",
        config: { host: "jump.example.com", port: 22, username: "ops", authType: "password", password: "profile-secret" },
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      },
      {
        id: "ssh-test",
        name: "测试跳板机",
        config: { host: "test.example.com", port: 2222, username: "tester", authType: "key", privateKey: "profile-key" },
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      },
      {
        id: "ssh-corp",
        name: "公司堡垒机",
        config: { host: "corp.example.com", port: 2200, username: "admin", authType: "password", password: "corp-secret" },
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      },
    ])
  );
  localStorage.setItem(
    "cs.connections",
    JSON.stringify([
      {
        id: "c_prod",
        name: "prod",
        projectName: "订单系统",
        environmentName: "生产",
        sourceName: "云上内网",
        baseUrl: "http://nacos.internal:8848/nacos",
        username: "nacos-user",
        password: "nacos-secret",
        accessKeyId: "ak-id",
        accessKeySecret: "ak-secret-value",
        tags: ["keep-me"],
        useProxy: true,
        sshProfileId: "ssh-prod",
        sshConfig: {
          host: "legacy-a.internal",
          port: 22,
          username: "legacy",
          authType: "password",
          password: "legacy-inline-secret",
        },
        sshSecretRefs: {
          password: sshPointer("c_prod", "password"),
          privateKey: sshPointer("c_prod", "privateKey"),
        },
      },
      {
        id: "c_billing",
        name: "billing",
        projectName: "账单系统",
        environmentName: "预发",
        sourceName: "办公网",
        baseUrl: "http://nacos-billing:8848/nacos",
        username: "billing-user",
        password: "billing-secret",
        sshProfileId: "ssh-prod",
        sshConfig: {
          host: "legacy-b.internal",
          port: 2200,
          username: "legacy-b",
          authType: "key",
          privateKey: "legacy-inline-private-key",
        },
      },
      {
        id: "c_test",
        name: "test",
        projectName: "测试项目",
        environmentName: "测试",
        sourceName: "测试来源",
        baseUrl: "http://nacos-test:8848/nacos",
        username: "test-user",
        password: "test-secret",
        sshProfileId: "ssh-test",
        sshConfig: {
          host: "keep-inline-target.internal",
          port: 22,
          username: "target",
          authType: "password",
          password: "keep-inline-secret",
        },
      },
      {
        id: "c_corp",
        name: "corp",
        projectName: "办公系统",
        environmentName: "生产",
        sourceName: "办公网",
        baseUrl: "http://nacos-corp:8848/nacos",
        username: "corp-user",
        password: "corp-connection-secret",
        sshProfileId: "ssh-corp",
      },
      {
        id: "c_direct",
        name: "direct",
        projectName: "默认项目",
        environmentName: "未分组",
        sourceName: "直连来源",
        baseUrl: "http://nacos-direct:8848/nacos",
        username: "direct-user",
        password: "direct-secret",
        sshConfig: {
          host: "direct-inline.internal",
          port: 22,
          username: "root",
          authType: "password",
          password: "direct-inline-secret",
        },
      },
    ])
  );
}

describe("resolveSSHProfileReferences", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    goApp.DeleteLargeSecret.mockReset();
    goApp.DeleteLargeSecret.mockResolvedValue(undefined);
    seedStores();
  });

  it("取消隧道并删除：所有引用连接清空隧道字段，其它字段与无关连接保持不变", async () => {
    const before = loadConnections();
    const unrelatedBefore = before.filter((conn) => conn.id !== "c_prod" && conn.id !== "c_billing");
    const profilesBefore = loadSSHProfiles();

    const result = await resolveSSHProfileReferences({ profileId: "ssh-prod", action: "cancel" });
    expect(result).toMatchObject({ action: "cancel", affectedCount: 2 });

    expect(loadSSHProfiles().map((profile) => profile.id)).toEqual(["ssh-test", "ssh-corp"]);
    expect(loadSSHProfiles()).toEqual(profilesBefore.filter((profile) => profile.id !== "ssh-prod"));

    const rawConnections = JSON.parse(localStorage.getItem("cs.connections") ?? "[]") as Array<Record<string, unknown>>;
    for (const id of ["c_prod", "c_billing"]) {
      const raw = rawConnections.find((conn) => conn.id === id)!;
      expect("sshProfileId" in raw).toBe(false);
      expect("sshConfig" in raw).toBe(false);
      expect("sshSecretRefs" in raw).toBe(false);
    }
    const rawText = localStorage.getItem("cs.connections") ?? "";
    expect(rawText).not.toContain("ssh-prod");
    expect(rawText).not.toContain("legacy-a.internal");
    expect(rawText).not.toContain("legacy-b.internal");
    expect(rawText).not.toContain("legacy-inline-secret");
    expect(rawText).not.toContain("legacy-inline-private-key");

    const after = loadConnections();
    const cProd = after.find((conn) => conn.id === "c_prod")!;
    expect(cProd.sshProfileId ?? "").toBe("");
    expect(cProd.sshConfig).toBeUndefined();
    expect(cProd.sshSecretRefs).toBeUndefined();
    expect(cProd).toEqual(
      expect.objectContaining({
        name: "prod",
        projectName: "订单系统",
        environmentName: "生产",
        sourceName: "云上内网",
        baseUrl: "http://nacos.internal:8848/nacos",
        username: "nacos-user",
        password: "nacos-secret",
        accessKeyId: "ak-id",
        accessKeySecret: "ak-secret-value",
        tags: ["keep-me"],
        useProxy: true,
      })
    );
    expect(cProd.secretRefs).toEqual(before.find((conn) => conn.id === "c_prod")!.secretRefs);

    const cBilling = after.find((conn) => conn.id === "c_billing")!;
    expect(cBilling.sshProfileId ?? "").toBe("");
    expect(cBilling.sshConfig).toBeUndefined();
    expect(cBilling.sshSecretRefs).toBeUndefined();
    expect(cBilling.password).toBe("billing-secret");

    expect(after.filter((conn) => conn.id !== "c_prod" && conn.id !== "c_billing")).toEqual(unrelatedBefore);
    expect(after.some((conn) => conn.sshProfileId === "ssh-prod")).toBe(false);

    await flushPromises();
    expect(goApp.DeleteLargeSecret).toHaveBeenCalledTimes(2);
    expect(goApp.DeleteLargeSecret).toHaveBeenCalledWith({ namespace: "connection-ssh", ownerId: "c_prod", field: "password" });
    expect(goApp.DeleteLargeSecret).toHaveBeenCalledWith({ namespace: "connection-ssh", ownerId: "c_prod", field: "privateKey" });
  });

  it("内联大凭据清理失败不阻断已成功的取消与删除，并继续清理其余指针", async () => {
    goApp.DeleteLargeSecret.mockRejectedValueOnce(new Error("vault locked")).mockResolvedValue(undefined);
    const result = await resolveSSHProfileReferences({ profileId: "ssh-prod", action: "cancel" });
    expect(result).toMatchObject({ action: "cancel", affectedCount: 2 });
    await flushPromises();
    expect(goApp.DeleteLargeSecret).toHaveBeenCalledTimes(2);
    expect(loadSSHProfiles().some((profile) => profile.id === "ssh-prod")).toBe(false);
  });

  it("切换并删除：引用连接改指目标档案并清旧内联隧道，目标档案与无关连接保留", async () => {
    const before = loadConnections();
    const unrelatedBefore = before.filter((conn) => conn.id !== "c_prod" && conn.id !== "c_billing");

    const result = await resolveSSHProfileReferences({
      profileId: "ssh-prod",
      action: "switch",
      targetProfileId: "ssh-corp",
    });
    expect(result).toMatchObject({
      action: "switch",
      affectedCount: 2,
      targetProfileId: "ssh-corp",
      targetName: "公司堡垒机",
    });

    expect(loadSSHProfiles().map((profile) => profile.id)).toEqual(["ssh-test", "ssh-corp"]);
    expect(loadSSHProfiles().find((profile) => profile.id === "ssh-corp")?.config.password).toBe("corp-secret");

    const rawConnections = JSON.parse(localStorage.getItem("cs.connections") ?? "[]") as Array<Record<string, unknown>>;
    for (const id of ["c_prod", "c_billing"]) {
      const raw = rawConnections.find((conn) => conn.id === id)!;
      expect(raw.sshProfileId).toBe("ssh-corp");
      expect("sshConfig" in raw).toBe(false);
      expect("sshSecretRefs" in raw).toBe(false);
    }
    const rawText = localStorage.getItem("cs.connections") ?? "";
    expect(rawText).not.toContain("ssh-prod");
    expect(rawText).not.toContain("legacy-a.internal");
    expect(rawText).not.toContain("legacy-b.internal");
    expect(rawText).not.toContain("legacy-inline-secret");
    expect(rawText).not.toContain("legacy-inline-private-key");

    const after = loadConnections();
    const cProd = after.find((conn) => conn.id === "c_prod")!;
    expect(cProd.sshProfileId).toBe("ssh-corp");
    expect(cProd.sshConfig).toBeUndefined();
    expect(cProd.sshSecretRefs).toBeUndefined();
    expect(cProd.password).toBe("nacos-secret");
    expect(cProd.accessKeySecret).toBe("ak-secret-value");
    expect(cProd.tags).toEqual(["keep-me"]);
    const cBilling = after.find((conn) => conn.id === "c_billing")!;
    expect(cBilling.sshProfileId).toBe("ssh-corp");
    expect(cBilling.sshConfig).toBeUndefined();
    expect(cBilling.password).toBe("billing-secret");

    expect(after.filter((conn) => conn.id !== "c_prod" && conn.id !== "c_billing")).toEqual(unrelatedBefore);
    await flushPromises();
    expect(goApp.DeleteLargeSecret).toHaveBeenCalledTimes(2);
    expect(goApp.DeleteLargeSecret).toHaveBeenCalledWith({ namespace: "connection-ssh", ownerId: "c_prod", field: "password" });
    expect(goApp.DeleteLargeSecret).toHaveBeenCalledWith({ namespace: "connection-ssh", ownerId: "c_prod", field: "privateKey" });
  });

  it("执行时引用已为 0：直接按普通删除，不要求目标有效且不改连接", async () => {
    const raw = JSON.parse(localStorage.getItem("cs.connections") ?? "[]") as Array<Record<string, unknown>>;
    for (const conn of raw) {
      if (conn.sshProfileId === "ssh-prod") conn.sshProfileId = "ssh-test";
    }
    localStorage.setItem("cs.connections", JSON.stringify(raw));

    const updateSpy = vi.fn(updateConnection);
    const result = await resolveSSHProfileReferences({
      profileId: "ssh-prod",
      action: "switch",
      targetProfileId: "missing-target",
      deps: { updateConnection: updateSpy },
    });
    expect(result).toMatchObject({ action: "deleted", affectedCount: 0 });
    expect(updateSpy).not.toHaveBeenCalled();
    expect(loadSSHProfiles().some((profile) => profile.id === "ssh-prod")).toBe(false);
    expect(loadConnections().filter((conn) => conn.sshProfileId === "ssh-prod")).toHaveLength(0);
    expect(goApp.DeleteLargeSecret).not.toHaveBeenCalled();
  });

  it("拒绝不存在或等于当前档案的目标，且不做任何修改", async () => {
    const beforeConnections = localStorage.getItem("cs.connections");
    const beforeProfiles = localStorage.getItem("cs.sshProfiles");
    await expect(
      resolveSSHProfileReferences({ profileId: "ssh-prod", action: "switch", targetProfileId: "ssh-prod" })
    ).rejects.toMatchObject({ code: "targetCurrent" });
    await expect(
      resolveSSHProfileReferences({ profileId: "ssh-prod", action: "switch", targetProfileId: "missing-target" })
    ).rejects.toMatchObject({ code: "targetNotFound" });
    await expect(
      resolveSSHProfileReferences({ profileId: "missing-profile", action: "cancel" })
    ).rejects.toMatchObject({ code: "profileNotFound" });
    expect(localStorage.getItem("cs.connections")).toBe(beforeConnections);
    expect(localStorage.getItem("cs.sshProfiles")).toBe(beforeProfiles);
    expect(goApp.DeleteLargeSecret).not.toHaveBeenCalled();
  });

  it("更新中途异常：回滚已更新连接、保留档案，不清理内联凭据", async () => {
    const before = loadConnections();
    const beforeProfiles = loadSSHProfiles();
    let failed = false;
    const result = resolveSSHProfileReferences({
      profileId: "ssh-prod",
      action: "cancel",
      deps: {
        updateConnection: (id, patch, options) => {
          if (id === "c_billing" && !failed) {
            failed = true;
            throw new Error("disk full");
          }
          return updateConnection(id, patch, options);
        },
      },
    });
    await expect(result).rejects.toMatchObject({
      code: "updateFailed",
      rollbackFailures: 0,
      detail: expect.objectContaining({ message: "disk full" }),
    });
    expect(loadConnections()).toEqual(before);
    expect(loadSSHProfiles()).toEqual(beforeProfiles);
    await flushPromises();
    expect(goApp.DeleteLargeSecret).not.toHaveBeenCalled();
  });

  it("删除档案异常：回滚全部连接、档案保留，不清理内联凭据", async () => {
    const before = loadConnections();
    const beforeProfiles = loadSSHProfiles();
    await expect(
      resolveSSHProfileReferences({
        profileId: "ssh-prod",
        action: "switch",
        targetProfileId: "ssh-corp",
        deps: {
          deleteSSHProfile: () => {
            throw new Error("profile store unavailable");
          },
        },
      })
    ).rejects.toMatchObject({
      code: "deleteFailed",
      rollbackFailures: 0,
      detail: expect.objectContaining({ message: "profile store unavailable" }),
    });
    expect(loadConnections()).toEqual(before);
    expect(loadSSHProfiles()).toEqual(beforeProfiles);
    await flushPromises();
    expect(goApp.DeleteLargeSecret).not.toHaveBeenCalled();
  });

  it("回滚也失败时明确报告残留数量", async () => {
    let calls = 0;
    await expect(
      resolveSSHProfileReferences({
        profileId: "ssh-prod",
        action: "cancel",
        deps: {
          updateConnection: (id, patch, options) => {
            calls += 1;
            if (calls >= 2) throw new Error("storage down");
            return updateConnection(id, patch, options);
          },
        },
      })
    ).rejects.toMatchObject({
      code: "updateFailed",
      rollbackFailures: 2,
    });
    expect(calls).toBe(4);
    expect(goApp.DeleteLargeSecret).not.toHaveBeenCalled();
  });
});
