import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { installRetestBridge } from "../retest/bridge/installRetestBridge";
import { loadRetestState } from "../retest/state";
import { dismissStartupDialog, navigate } from "../retest/specs/ui";

/**
 * 服务注册自测：真实 dist + retest 桥 + 在桥之上补三个服务发现绑定。
 *
 * 为什么不在桥里加：桥是「容器化 Nacos」的替身，而这里要验证的是
 * 「三列联动 + 拿不到的字段不展示」，数据形状固定即可，不必再起一个容器。
 */
const SERVICES = ["order-service", "gateway-service", "billing-service"];

const DETAIL = {
  name: "order-service",
  groupName: "DEFAULT_GROUP",
  namespace: "public",
  protectThreshold: 0.6,
  ephemeral: true,
  reachesProtectionThreshold: false,
  snapshotTime: 1765286047000,
  instanceCount: 2,
  healthyCount: 1,
  instances: [
    {
      instanceId: "10.12.8.41#8080#BJ-1#DEFAULT_GROUP@@order-service",
      ip: "10.12.8.41",
      port: 8080,
      weight: 1,
      healthy: true,
      enabled: true,
      ephemeral: true,
      clusterName: "BJ-1",
      metadata: { zone: "bj-1a", version: "1.12.0" },
    },
    {
      instanceId: "10.12.8.42#8080#BJ-1#DEFAULT_GROUP@@order-service",
      ip: "10.12.8.42",
      port: 8080,
      weight: 2,
      healthy: false,
      enabled: true,
      ephemeral: true,
      clusterName: "BJ-1",
      metadata: {},
    },
  ],
};

test("服务注册三列在真实 UI 里可用", async ({ page }) => {
  await installRetestBridge(page, loadRetestState());
  await page.addInitScript(
    (payload: { services: string[]; detail: unknown }) => {
      const target = window as unknown as {
        __servicePayload?: { services: string[]; detail: unknown };
        go?: { app?: { App?: Record<string, (...args: unknown[]) => Promise<unknown>> } };
      };
      target.__servicePayload = payload;
      const app = target.go?.app?.App;
      if (!app) throw new Error("bridge 未安装，go.app.App 不存在");
      app.ConfigCenterServiceCapability = async () => true;
      app.ConfigCenterListServices = async () => {
        const data = target.__servicePayload as { services: string[] };
        return { totalCount: data.services.length, names: data.services, truncated: false };
      };
      app.ConfigCenterGetService = async () => (target.__servicePayload as { detail: unknown }).detail;
    },
    { services: SERVICES, detail: DETAIL }
  );

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await dismissStartupDialog(page);
  await navigate(page, "配置浏览");

  await page.getByRole("tab", { name: "服务" }).click();
  await expect(page.getByText("order-service")).toBeVisible();
  await expect(page.getByText("共 3 个服务")).toBeVisible();

  await page.getByText("order-service").click();
  await expect(page.getByText("1/2 健康")).toBeVisible();

  await page.getByText("10.12.8.41:8080").click();
  await expect(page.getByText("bj-1a")).toBeVisible();
  await expect(page.getByText(/心跳时间、心跳间隔与客户端版本不在这两个接口里/)).toBeVisible();
  await expect(page.getByText("0.6")).toBeVisible();

  const dir = "/home/ryen/Git/ConfScope/UI/measure/row1-services";
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: `${dir}/service-pane.png` });
});
