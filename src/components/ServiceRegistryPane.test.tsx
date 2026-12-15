/**
 * @vitest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  listServicesForConnection: vi.fn(),
  getServiceForConnection: vi.fn(),
}));

vi.mock("../api/nacos", () => api);
vi.mock("../lib/errorCenter", () => ({ reportError: vi.fn() }));

import { I18nProvider } from "../i18n";
import { ServiceRegistryPane } from "./ServiceRegistryPane";
import type { Connection } from "../store/connections";
import type { ServiceDetail } from "../api/serviceRegistry";

const conn = {
  id: "conn-1",
  name: "nacos-prod-01",
  provider: "nacos",
  sourceType: "nacos",
  baseUrl: "http://127.0.0.1:8848",
  defaultGroup: "DEFAULT_GROUP",
} as unknown as Connection;

function detail(overrides: Partial<ServiceDetail> = {}): ServiceDetail {
  return {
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
        instanceId: "i1",
        ip: "10.12.8.41",
        port: 8080,
        weight: 1,
        healthy: true,
        enabled: true,
        ephemeral: true,
        clusterName: "BJ-1",
        metadata: { zone: "bj-1a" },
        heartbeatIntervalMs: 5000,
        heartbeatTimeoutMs: 15000,
        ipDeleteTimeoutMs: 30000,
      },
      {
        instanceId: "i2",
        ip: "10.12.8.42",
        port: 8080,
        weight: 2,
        healthy: false,
        enabled: true,
        ephemeral: true,
        clusterName: "BJ-1",
        metadata: {},
        heartbeatIntervalMs: 5000,
        heartbeatTimeoutMs: 15000,
        ipDeleteTimeoutMs: 30000,
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  api.listServicesForConnection.mockReset();
  api.getServiceForConnection.mockReset();
  localStorage.setItem("locale", "zh-CN");
});

describe("服务注册三列", () => {
  it("不支持的连接只显示「不支持」，不摆空列表", () => {
    render(<I18nProvider><ServiceRegistryPane conn={conn} namespace="public" supported={false} /></I18nProvider>);
    expect(screen.getByText("该连接不支持服务发现")).toBeTruthy();
    expect(screen.queryByText("这个命名空间里还没有注册任何服务")).toBeNull();
  });

  it("读不到服务列表时显示错误与重试，而不是空态", async () => {
    api.listServicesForConnection.mockRejectedValue(new Error("no permission for namespace public"));
    render(<I18nProvider><ServiceRegistryPane conn={conn} namespace="public" supported /></I18nProvider>);
    await waitFor(() => expect(screen.getByText("读取服务列表失败")).toBeTruthy());
    expect(screen.getByText("重试")).toBeTruthy();
    expect(screen.queryByText("这个命名空间里还没有注册任何服务")).toBeNull();
  });

  it("选服务 → 拉实例 → 选实例 → 出节点字段", async () => {
    api.listServicesForConnection.mockResolvedValue({
      totalCount: 2,
      names: ["order-service", "gateway-service"],
      entries: [
        { name: "order-service", group: "DEFAULT_GROUP" },
        { name: "gateway-service", group: "CUSTOM_GROUP" },
      ],
      truncated: false,
    });
    api.getServiceForConnection.mockResolvedValue(detail());

    render(<I18nProvider><ServiceRegistryPane conn={conn} namespace="public" supported /></I18nProvider>);
    fireEvent.click(await screen.findByText("order-service"));

    await waitFor(() => expect(api.getServiceForConnection).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByText("10.12.8.41:8080"));

    expect(screen.getByText("i1")).toBeTruthy();
    expect(screen.getByText("BJ-1")).toBeTruthy();
    expect(screen.getByText("bj-1a")).toBeTruthy();
    // 拿不到的字段必须有一句明确说明，而不是留空
    expect(screen.getByText(/「最后一次心跳时间」与客户端版本不在这两个接口里/)).toBeTruthy();
    // 真实 Nacos 2.x 会带心跳间隔，界面要把它显示出来
    expect(screen.getByText("5 秒（客户端上报）")).toBeTruthy();
    expect(screen.getByText(/只读：本页不提供下线、改权重与改元数据/)).toBeTruthy();
  });

  it("服务行尾显示「健康/总数」，接口没给就不显示", async () => {
    api.listServicesForConnection.mockResolvedValue({
      totalCount: 2,
      names: ["order-service", "gateway-service"],
      entries: [
        { name: "order-service", group: "DEFAULT_GROUP", healthyCount: 1, instanceCount: 2 },
        { name: "gateway-service", group: "DEFAULT_GROUP" },
      ],
      truncated: false,
    });
    const { container } = render(<I18nProvider><ServiceRegistryPane conn={conn} namespace="public" supported /></I18nProvider>);

    await waitFor(() => expect(container.querySelector(".svc-row-count")).toBeTruthy());
    const summary = container.querySelector(".svc-row-count") as HTMLElement;
    expect(summary.textContent).toBe("1/2");
    expect(summary.getAttribute("title")).toBe("1/2 健康");

    const gatewayRow = Array.from(container.querySelectorAll(".svc-row")).find((row) =>
      row.textContent?.includes("gateway-service")
    );
    expect(gatewayRow?.querySelector(".svc-row-count")).toBeNull();
  });

  it("截断时把总数与已加载条数都写出来", async () => {
    api.listServicesForConnection.mockResolvedValue({
      totalCount: 1200,
      names: ["a-service", "b-service"],
      truncated: true,
    });
    render(<I18nProvider><ServiceRegistryPane conn={conn} namespace="public" supported /></I18nProvider>);
    await waitFor(() => expect(screen.getByText(/本次只取到 2 个/)).toBeTruthy());
  });

  it("成功加载后显示「刷新于 …」，并可在不切页签的情况下手动刷新", async () => {
    api.listServicesForConnection.mockResolvedValue({
      totalCount: 1,
      names: ["order-service"],
      entries: [{ name: "order-service", group: "DEFAULT_GROUP" }],
      truncated: false,
    });
    render(<I18nProvider><ServiceRegistryPane conn={conn} namespace="public" supported /></I18nProvider>);

    await waitFor(() => expect(screen.getAllByText(/刷新于/).length).toBeGreaterThan(0));
    const before = api.listServicesForConnection.mock.calls.length;
    // 侧栏列头与错误态各有一个「刷新」，这里取列头那一个（首个）。
    fireEvent.click(screen.getAllByRole("button", { name: "刷新" })[0]);
    await waitFor(() => expect(api.listServicesForConnection.mock.calls.length).toBe(before + 1));
  });

  it("切服务时旧请求晚回来，不能覆盖新选中", async () => {
    api.listServicesForConnection.mockResolvedValue({
      totalCount: 2,
      names: ["slow-service", "fast-service"],
      truncated: false,
    });
    let resolveSlow: (v: unknown) => void = () => {};
    const slow = new Promise((resolve) => {
      resolveSlow = resolve;
    });
    api.getServiceForConnection.mockImplementation(((_conn: unknown, _ns: unknown, _g: unknown, name: string) => {
      if (name === "slow-service") return slow;
      return Promise.resolve(detail());
    }) as never);

    render(<I18nProvider><ServiceRegistryPane conn={conn} namespace="public" supported /></I18nProvider>);

    fireEvent.click(await screen.findByText("slow-service"));
    fireEvent.click(await screen.findByText("fast-service"));
    // 等右列渲染出「已到手的那份」
    await waitFor(() => expect(document.querySelector(".svc-detail")?.textContent ?? "").toContain("10.12.8.41"));
    const settled = document.querySelector(".svc-detail")?.textContent ?? "";

    // 慢的这时候才回来：它已经过期，右列必须保持原样
    resolveSlow(detail({ name: "slow-service" }));
    await new Promise((r) => setTimeout(r, 40));
    expect(document.querySelector(".svc-detail")?.textContent ?? "").toBe(settled);
  });
});
