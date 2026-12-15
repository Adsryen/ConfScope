/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const goApp = vi.hoisted(() => ({
  ConfigCenterServiceCapability: vi.fn(),
  ConfigCenterListServices: vi.fn(),
  ConfigCenterGetService: vi.fn(),
}));

vi.mock("../../wailsjs/go/app/App", () => goApp);

import {
  getService,
  healthLabel,
  instanceIdentity,
  listServices,
  serviceCapability,
  type ServiceInstance,
} from "./serviceRegistry";
import type { ConnectionProfile } from "./configCenter";

const profile: ConnectionProfile = {
  id: "conn-1",
  name: "test",
  provider: "nacos",
  distribution: "opensource",
  authType: "none",
  baseUrl: "http://127.0.0.1:8848",
  accessToken: "",
  apiVersion: "v1",
  accessKeyId: "",
  accessKeySecret: "",
  securityToken: "",
  environment: "",
  safetyLevel: "",
  useProxy: false,
  apolloEnv: "",
  apolloAppId: "",
  apolloCluster: "",
  apolloNamespaceName: "",
  consulDatacenter: "",
  consulKeyPrefix: "",
};

beforeEach(() => {
  Object.values(goApp).forEach((fn) => fn.mockReset());
});

describe("服务发现的字段口径", () => {
  it("count 大于返回条数时必须标 truncated（不能当完整列表）", async () => {
    goApp.ConfigCenterListServices.mockResolvedValue({
      totalCount: 5,
      names: ["a", "b"],
      truncated: true,
    });
    const page = await listServices(profile, { namespace: "public", group: "", pageNo: 1, pageSize: 500 });
    expect(page.names).toEqual(["a", "b"]);
    expect(page.truncated).toBe(true);
    expect(page.totalCount).toBe(5);
  });

  it("服务条目带出健康数/总数：缺一项就不带，避免显示成 0/0", async () => {
    goApp.ConfigCenterListServices.mockResolvedValue({
      totalCount: 2,
      names: ["a", "b"],
      entries: [
        { name: "a", group: "DEFAULT_GROUP", healthyCount: 1, instanceCount: 2 },
        { name: "b", group: "DEFAULT_GROUP", healthyCount: 1 },
      ],
      truncated: false,
    });
    const page = await listServices(profile, { namespace: "public", group: "", pageNo: 1, pageSize: 500 });
    expect(page.entries[0]).toMatchObject({ name: "a", healthyCount: 1, instanceCount: 2 });
    expect(page.entries[1].healthyCount).toBeUndefined();
    expect(page.entries[1].instanceCount).toBeUndefined();
  });

  it("老后端没给 truncated 时按 count 与条数自行判断", async () => {
    goApp.ConfigCenterListServices.mockResolvedValue({ totalCount: 9, names: ["a"] });
    const page = await listServices(profile, { namespace: "", group: "", pageNo: 1, pageSize: 500 });
    expect(page.truncated).toBe(true);
  });

  it("实例字段按接口口径归一化：weight 字符串转数字、metadata 转字符串表", async () => {
    goApp.ConfigCenterGetService.mockResolvedValue({
      name: "order-service",
      groupName: "DEFAULT_GROUP",
      namespace: "public",
      protectThreshold: 0.6,
      reachesProtectionThreshold: true,
      snapshotTime: 1765286047000,
      instances: [
        {
          instanceId: "",
          ip: "10.12.8.41",
          port: 8080,
          weight: "2.0",
          healthy: true,
          enabled: true,
          ephemeral: true,
          clusterName: "BJ-1",
          metadata: { zone: "bj-1a", version: 1120 },
        },
      ],
    });

    const detail = await getService(
      profile,
      { provider: "nacos", connectionId: "conn-1", namespace: "public", group: "DEFAULT_GROUP", serviceName: "order-service" },
      { clusters: "", healthyOnly: false }
    );

    expect(detail.instanceCount).toBe(1);
    expect(detail.healthyCount).toBe(1);
    expect(detail.instances[0].weight).toBe(2);
    expect(detail.instances[0].metadata).toEqual({ zone: "bj-1a", version: "1120" });
    expect(detail.protectThreshold).toBe(0.6);
    expect(healthLabel(detail)).toBe("1/1");
  });

  it("instanceId 缺失时按 Nacos 拼接口径回退", () => {
    const instance: ServiceInstance = {
      instanceId: "",
      ip: "10.12.8.41",
      port: 8080,
      weight: 1,
      healthy: true,
      enabled: true,
      ephemeral: true,
      clusterName: "BJ-1",
      metadata: {},
      heartbeatIntervalMs: 5000,
      heartbeatTimeoutMs: 15000,
      ipDeleteTimeoutMs: 30000,
    };
    expect(instanceIdentity(instance)).toBe("10.12.8.41#8080#BJ-1");
  });

  it("能力探测抛错时按「不支持」处理，不把错误抛给调用方", async () => {
    goApp.ConfigCenterServiceCapability.mockRejectedValue(new Error("boom"));
    await expect(serviceCapability(profile)).resolves.toBe(false);
  });
});