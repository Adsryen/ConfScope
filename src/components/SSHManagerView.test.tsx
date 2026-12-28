/**
 * @vitest-environment jsdom
 */
import { act, clickOverlay, dragFromPanelOntoOverlay, fireEvent, render, screen, within } from "../test/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import SSHManagerView from "./SSHManagerView";
import { loadConnections, type Connection } from "../store/connections";
import { loadSSHProfiles } from "../store/sshProfiles";

const goApp = vi.hoisted(() => ({
  TestSSHConnection: vi.fn(),
  ProbeSSHHostKey: vi.fn(),
  TrustSSHHostKey: vi.fn(),
  // 大凭据库（轮142 C）：档案页读回显、保存入库、清空删除都走这三只绑定。
  ReadLargeSecret: vi.fn(),
  WriteLargeSecret: vi.fn(),
  DeleteLargeSecret: vi.fn(),
}));

// 与复测桥（tests/retest/bridge/retestBinding.ts 的 ProbeSSHHostKey 向量）同一批读数：
// ED25519 出示指纹 / 变更记录里的旧指纹 / 桥用过的公钥 base64 / 记录文件路径。
const KNOWN_HOSTS_PATH = "/tmp/confscope-retest/ssh/known_hosts";
const PRESENTED_FINGERPRINT = "SHA256:3W5UxeOXUQTdn6cFDV/NCQ3cRC5oLQNOA/ukyHSIYe0";
const RECORDED_FINGERPRINT = "SHA256:111111111111111111111111111111111111111";
const KEY_BASE64 = "AAAAC3NzaC1lZDI1NTE5AAAAII169OLSMGVXq+oL8ZL3zeAUdxRAgc8eAQSXk/lrno5C";

function probeVector(status: string, host: string, port: number, extra: Record<string, string> = {}) {
  return {
    status,
    host,
    port,
    recordId: `[${host}]:${port}`,
    keyType: "ssh-ed25519",
    knownHostsPath: KNOWN_HOSTS_PATH,
    ...extra,
  };
}

/** mock 链比单个 Promise 多几跳（probe → trust → 再 probe → 拨号），逐个微任务冲刷。 */
async function flushPromises() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

/** 首次未知 → 确认后转 trusted 的有状态探测替身（与桥的 hk-unknown 向量同语义）。 */
function statefulUnknownProbe(trusted: Set<string>) {
  goApp.ProbeSSHHostKey.mockImplementation(async (config: { host?: unknown; port?: unknown }) => {
    const host = String(config?.host ?? "");
    const port = Number(config?.port) > 0 ? Number(config?.port) : 22;
    const recordId = `[${host}]:${port}`;
    if (trusted.has(recordId)) {
      return probeVector("trusted", host, port, { fingerprint: PRESENTED_FINGERPRINT });
    }
    return probeVector("hostKeyUnknown", host, port, {
      keyBase64: KEY_BASE64,
      fingerprint: PRESENTED_FINGERPRINT,
    });
  });
  goApp.TrustSSHHostKey.mockImplementation(async (host: string, port: number) => {
    trusted.add(`[${host}]:${port}`);
  });
}

vi.mock("../../wailsjs/go/app/App", () => goApp);

class MemoryStorage {
  private values = new Map<string, string>();
  private setCounts = new Map<string, number>();
  failOnSet: ((key: string, value: string, attempt: number) => boolean) | null = null;

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    const attempt = (this.setCounts.get(key) ?? 0) + 1;
    this.setCounts.set(key, attempt);
    if (this.failOnSet?.(key, value, attempt)) {
      throw new Error("simulated storage write failure");
    }
    this.values.set(key, value);
  }

  removeItem(key: string) {
    this.values.delete(key);
  }

  clear() {
    this.values.clear();
    this.setCounts.clear();
  }
}

function renderSSHManager(onConnectionsChange?: (connections: Connection[]) => void) {
  localStorage.setItem("locale", "zh-CN");
  return render(
    <I18nProvider>
      <SSHManagerView connections={loadConnections()} onConnectionsChange={onConnectionsChange} />
    </I18nProvider>
  );
}

function inputByLabel(label: string): HTMLInputElement {
  return screen.getByText(label).closest("label")!.querySelector("input")!;
}

function rawList(key: string): Array<Record<string, unknown>> {
  return JSON.parse(localStorage.getItem(key) || "[]") as Array<Record<string, unknown>>;
}

function inlinePointer(ownerId: string, field: "password" | "privateKey") {
  return {
    ref: `connection-ssh.${ownerId}.${field}`,
    namespace: "connection-ssh",
    ownerId,
    field,
    migratedAt: "2026-06-29T00:00:00.000Z",
    status: "stored",
    storage: "dpapi-file",
  };
}

/** 种子：2 个连接引用被测档案；另有 2 个别的档案、引用目标档案的连接、内联连接和直连连接。 */
function seedReferencedScenario({ includeOtherProfiles = true }: { includeOtherProfiles?: boolean } = {}) {
  const base = {
    port: 22,
    authType: "password",
    createdAt: "2026-06-29T00:00:00Z",
    updatedAt: "2026-06-29T00:00:00Z",
  };
  const profiles = [
    {
      id: "ssh-prod",
      name: "生产跳板机",
      config: { ...base, host: "jump.example.com", username: "ops", password: "profile-secret" },
    },
    ...(includeOtherProfiles
      ? [
          {
            id: "ssh-test",
            name: "测试跳板机",
            config: { ...base, port: 2222, host: "test.example.com", username: "tester", password: "target-secret" },
          },
          {
            id: "ssh-corp",
            name: "公司堡垒机",
            config: { ...base, port: 2200, host: "corp.example.com", username: "admin", password: "corp-secret" },
          },
        ]
      : []),
  ];
  const connections: Array<Record<string, unknown>> = [
    {
      id: "c_prod",
      name: "prod",
      projectName: "订单系统",
      environmentName: "生产",
      sourceName: "云上内网",
      sourceType: "nacos",
      baseUrl: "http://nacos.internal:8848/nacos",
      username: "nacos-user",
      password: "nacos-secret",
      accessKeyId: "ak-id",
      accessKeySecret: "ak-secret-value",
      defaultNamespace: "public",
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
        password: inlinePointer("c_prod", "password"),
        privateKey: inlinePointer("c_prod", "privateKey"),
      },
    },
    {
      id: "c_billing",
      name: "billing",
      projectName: "账单系统",
      environmentName: "预发",
      sourceName: "办公网",
      sourceType: "nacos",
      baseUrl: "http://nacos-billing:8848/nacos",
      username: "billing-user",
      password: "billing-secret",
      defaultNamespace: "public",
      tags: ["billing-tag"],
      sshProfileId: "ssh-prod",
      sshConfig: {
        host: "legacy-b.internal",
        port: 2200,
        username: "legacy-b",
        authType: "key",
        privateKey: "legacy-inline-private-key",
      },
    },
    ...(includeOtherProfiles
      ? [
          {
            id: "c_test",
            name: "test",
            projectName: "测试项目",
            environmentName: "测试",
            sourceName: "测试来源",
            sourceType: "nacos",
            baseUrl: "http://nacos-test:8848/nacos",
            username: "test-user",
            password: "test-secret",
            defaultNamespace: "public",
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
            sourceType: "nacos",
            baseUrl: "http://nacos-corp:8848/nacos",
            username: "corp-user",
            password: "corp-connection-secret",
            defaultNamespace: "public",
            sshProfileId: "ssh-corp",
          },
        ]
      : []),
    {
      id: "c_direct",
      name: "direct",
      projectName: "默认项目",
      environmentName: "未分组",
      sourceName: "直连来源",
      sourceType: "nacos",
      baseUrl: "http://nacos-direct:8848/nacos",
      username: "direct-user",
      password: "direct-secret",
      defaultNamespace: "public",
      sshConfig: {
        host: "direct-inline.internal",
        port: 22,
        username: "root",
        authType: "password",
        password: "direct-inline-secret",
      },
    },
  ];
  localStorage.setItem("cs.sshProfiles", JSON.stringify(profiles));
  localStorage.setItem("cs.connections", JSON.stringify(connections));
  return { profiles, connections };
}

describe("SSHManagerView", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-29T00:00:00Z"));
    vi.spyOn(Math, "random").mockReturnValue(0.123456);
    vi.stubGlobal("localStorage", new MemoryStorage());
    goApp.TestSSHConnection.mockReset();
    goApp.ProbeSSHHostKey.mockReset();
    goApp.TrustSSHHostKey.mockReset();
    goApp.ReadLargeSecret.mockReset();
    goApp.WriteLargeSecret.mockReset();
    goApp.DeleteLargeSecret.mockReset();
    goApp.DeleteLargeSecret.mockResolvedValue(undefined);
    // 默认裁决 trusted：既有用例全部走「探测 → 直通拨号」路径，行为与加探测前一致。
    goApp.ProbeSSHHostKey.mockImplementation(async (config: { host?: unknown; port?: unknown }) => {
      const host = String(config?.host ?? "");
      const port = Number(config?.port) > 0 ? Number(config?.port) : 22;
      return probeVector("trusted", host, port);
    });
  });

  it("creates and edits reusable SSH profiles", async () => {
    renderSSHManager();

    fireEvent.change(inputByLabel("档案名称"), { target: { value: "公司堡垒机" } });
    fireEvent.change(inputByLabel("SSH 服务器地址"), { target: { value: "jump.example.com" } });
    fireEvent.change(inputByLabel("SSH 用户名"), { target: { value: "ops" } });
    fireEvent.change(inputByLabel("SSH 密码"), { target: { value: "secret" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });

    expect(screen.getByText("SSH 配置档案已保存")).toBeInTheDocument();
    expect(screen.getAllByText("公司堡垒机").length).toBeGreaterThan(0);
    expect(screen.getByText("ops@jump.example.com:22")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getAllByText("公司堡垒机")[0]);
    });
    fireEvent.change(inputByLabel("档案名称"), { target: { value: "生产跳板机" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });

    expect(JSON.parse(localStorage.getItem("cs.sshProfiles") || "[]")).toEqual([
      expect.objectContaining({
        name: "生产跳板机",
        config: expect.objectContaining({
          host: "jump.example.com",
          username: "ops",
          password: "secret",
        }),
      }),
    ]);
  });

  it("端口越界时禁用保存、测试连接也只给提示不发请求（R24）", () => {
    renderSSHManager();

    fireEvent.change(inputByLabel("档案名称"), { target: { value: "公司堡垒机" } });
    fireEvent.change(inputByLabel("SSH 服务器地址"), { target: { value: "jump.example.com" } });
    fireEvent.change(inputByLabel("SSH 端口"), { target: { value: "70000" } });

    expect(screen.getByRole("alert")).toHaveTextContent("SSH 端口需在 1–65535 之间（当前 70000）");
    const save = screen.getByRole("button", { name: "保存" });
    expect(save).toBeDisabled();
    expect(save.closest(".btn-guard")).toHaveAttribute("title", "SSH 端口需在 1–65535 之间（当前 70000）");

    fireEvent.click(screen.getByRole("button", { name: "测试 SSH" }));
    expect(goApp.TestSSHConnection).not.toHaveBeenCalled();
    // 行内错误之外，被点掉的「测试 SSH」还要在消息条里给同一句理由（R19 不留无解释的灰按钮）
    expect(document.querySelector(".test-msg.err")).toHaveTextContent("SSH 端口需在 1–65535 之间（当前 70000）");

    // 0 不能被数据层的 `port || 22` 悄悄夹成合法值：档案表单每次 setConfig 都过 normalizeSSHConfig，
    // 一旦回退成 || 写法，0 会变成 22、红字消失、保存重新可点
    fireEvent.change(inputByLabel("SSH 端口"), { target: { value: "0" } });
    expect(inputByLabel("SSH 端口")).toHaveValue(0);
    expect(within(inputByLabel("SSH 端口").closest("label")!).getByRole("alert")).toHaveTextContent("当前 0）");
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();

    // 本地端口留空是合法的：交给系统自动分配，不能因为「空」就拦着保存
    fireEvent.change(inputByLabel("SSH 端口"), { target: { value: "22" } });
    expect(screen.getByRole("button", { name: "保存" })).not.toBeDisabled();
  });

  it("点击被引用档案的删除直接打开引用处理弹窗，展示影响范围与两条出路", async () => {
    seedReferencedScenario();
    renderSSHManager();
    await act(async () => {
      await flushPromises();
    });

    await act(async () => {
      fireEvent.click(screen.getAllByTitle("删除")[0]);
    });

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(within(dialog).getByRole("heading", { name: "处理 SSH 档案引用" })).toBeInTheDocument();
    expect(dialog).toHaveTextContent("当前档案「生产跳板机」正在被 2 个连接引用。");
    expect(dialog).toHaveTextContent("订单系统 / 生产 / 云上内网");
    expect(dialog).toHaveTextContent("账单系统 / 预发 / 办公网");

    expect(within(dialog).getByRole("button", { name: "取消隧道并删除" })).toBeEnabled();
    expect(within(dialog).getByRole("button", { name: "切换并删除" })).toBeEnabled();
    const select = within(dialog).getByLabelText("选择目标 SSH 隧道") as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.value)).toEqual(["ssh-test", "ssh-corp"]);
    expect(select).toHaveValue("ssh-test");
    expect(select).toHaveFocus();
    expect(select.closest(".ssh-reference-option")).toHaveClass("is-highlighted");
    expect(screen.queryByText(/不能直接删除/)).toBeNull();
    expect(localStorage.getItem("cs.connections")).not.toBeNull();
  });

  it("引用弹窗的取消、X、Esc 与遮罩只关闭，不改连接和档案", async () => {
    seedReferencedScenario();
    const beforeConnections = localStorage.getItem("cs.connections");
    const beforeProfiles = localStorage.getItem("cs.sshProfiles");
    const onConnectionsChange = vi.fn();
    renderSSHManager(onConnectionsChange);
    await act(async () => {
      await flushPromises();
    });

    const open = async () => {
      await act(async () => {
        fireEvent.click(screen.getAllByTitle("删除")[0]);
      });
      return screen.getByRole("dialog");
    };
    const expectUntouched = () => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(localStorage.getItem("cs.connections")).toBe(beforeConnections);
      expect(localStorage.getItem("cs.sshProfiles")).toBe(beforeProfiles);
      expect(onConnectionsChange).not.toHaveBeenCalled();
      expect(goApp.DeleteLargeSecret).not.toHaveBeenCalled();
    };

    let dialog = await open();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    });
    expectUntouched();

    dialog = await open();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    });
    expectUntouched();

    dialog = await open();
    await act(async () => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expectUntouched();

    dialog = await open();
    const overlay = document.querySelector(".modal-overlay") as HTMLElement;
    await act(async () => {
      clickOverlay(overlay);
    });
    expectUntouched();

    // 在弹层内按下、拖到遮罩上松手不应被当成点遮罩。
    dialog = await open();
    const overlay2 = document.querySelector(".modal-overlay") as HTMLElement;
    await act(async () => {
      dragFromPanelOntoOverlay(dialog, overlay2);
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(localStorage.getItem("cs.connections")).toBe(beforeConnections);
    expect(localStorage.getItem("cs.sshProfiles")).toBe(beforeProfiles);
  });

  it("快捷操作按入口预设方案：取消隧道聚焦方案 A，切换到其他隧道聚焦方案 B", async () => {
    seedReferencedScenario();
    renderSSHManager();
    await act(async () => {
      await flushPromises();
    });
    expect(screen.getByText("该 SSH 配置档案正在被 2 个连接引用。").closest(".ssh-reference-notice")).not.toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "取消隧道" }));
    });
    let dialog = screen.getByRole("dialog");
    const cancelAction = within(dialog).getByRole("button", { name: "取消隧道并删除" });
    expect(cancelAction.closest(".ssh-reference-option")).toHaveClass("is-highlighted");
    expect(within(dialog).getByRole("button", { name: "切换并删除" }).closest(".ssh-reference-option")).not.toHaveClass("is-highlighted");
    expect(cancelAction).toHaveFocus();

    await act(async () => {
      fireEvent.keyDown(window, { key: "Escape" });
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "切换到其他隧道" }));
    });
    dialog = screen.getByRole("dialog");
    const select = within(dialog).getByLabelText("选择目标 SSH 隧道");
    expect(select.closest(".ssh-reference-option")).toHaveClass("is-highlighted");
    expect(within(dialog).getByRole("button", { name: "取消隧道并删除" }).closest(".ssh-reference-option")).not.toHaveClass("is-highlighted");
    expect(select).toHaveFocus();
  });

  it("无其他 SSH 档案时切换按钮禁用并显示弱提示", async () => {
    seedReferencedScenario({ includeOtherProfiles: false });
    renderSSHManager();
    await act(async () => {
      await flushPromises();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "切换到其他隧道" }));
    });
    const dialog = screen.getByRole("dialog");
    const select = within(dialog).getByLabelText("选择目标 SSH 隧道") as HTMLSelectElement;
    expect(select).toBeDisabled();
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual(["请选择 SSH 档案"]);
    expect(within(dialog).getByText("暂无其他 SSH 档案，可先新建或选择取消隧道")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "切换并删除" })).toBeDisabled();
    expect(select.closest(".ssh-reference-option")).toHaveClass("is-highlighted");
    expect(within(dialog).getByRole("button", { name: "取消隧道并删除" })).toHaveFocus();
  });

  it("取消隧道并删除：清空所有引用连接的隧道与内联凭据，保留其它字段和档案，重置当前草稿", async () => {
    seedReferencedScenario();
    const before = loadConnections();
    const unrelatedBefore = before.filter((conn) => conn.id !== "c_prod" && conn.id !== "c_billing");
    const profilesBefore = loadSSHProfiles();
    const onConnectionsChange = vi.fn();
    renderSSHManager(onConnectionsChange);
    await act(async () => {
      await flushPromises();
    });
    expect(inputByLabel("档案名称")).toHaveValue("生产跳板机");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "取消隧道" }));
    });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消隧道并删除" }));
      await flushPromises();
    });

    expect(screen.getByText("已取消 2 个连接的隧道并删除档案")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(inputByLabel("档案名称")).toHaveValue("");
    expect(screen.queryByText("该 SSH 配置档案正在被 2 个连接引用。")).toBeNull();

    const rawConnections = rawList("cs.connections");
    for (const id of ["c_prod", "c_billing"]) {
      const raw = rawConnections.find((conn) => conn.id === id)!;
      expect("sshProfileId" in raw).toBe(false);
      expect("sshConfig" in raw).toBe(false);
      expect("sshSecretRefs" in raw).toBe(false);
    }
    const rawText = localStorage.getItem("cs.connections") || "";
    expect(rawText).not.toContain("ssh-prod");
    expect(rawText).not.toContain("legacy-a.internal");
    expect(rawText).not.toContain("legacy-b.internal");
    expect(rawText).not.toContain("legacy-inline-secret");
    expect(rawText).not.toContain("legacy-inline-private-key");

    const reloadedConnections = loadConnections();
    const cProd = reloadedConnections.find((conn) => conn.id === "c_prod")!;
    expect(cProd.sshProfileId ?? "").toBe("");
    expect(cProd.sshConfig).toBeUndefined();
    expect(cProd.sshSecretRefs).toBeUndefined();
    expect(cProd).toEqual(
      expect.objectContaining({
        name: "prod",
        password: "nacos-secret",
        accessKeyId: "ak-id",
        accessKeySecret: "ak-secret-value",
        tags: ["keep-me"],
        useProxy: true,
      })
    );
    expect(cProd.secretRefs).toEqual(before.find((conn) => conn.id === "c_prod")!.secretRefs);
    const cBilling = reloadedConnections.find((conn) => conn.id === "c_billing")!;
    expect(cBilling.sshProfileId ?? "").toBe("");
    expect(cBilling.sshConfig).toBeUndefined();
    expect(cBilling.sshSecretRefs).toBeUndefined();
    expect(cBilling.password).toBe("billing-secret");
    expect(cBilling.tags).toEqual(["billing-tag"]);
    expect(reloadedConnections.some((conn) => conn.sshProfileId === "ssh-prod")).toBe(false);
    expect(reloadedConnections.filter((conn) => conn.id !== "c_prod" && conn.id !== "c_billing")).toEqual(unrelatedBefore);

    const reloadedProfiles = loadSSHProfiles();
    expect(reloadedProfiles.map((profile) => profile.id)).toEqual(["ssh-test", "ssh-corp"]);
    expect(reloadedProfiles).toEqual(profilesBefore.filter((profile) => profile.id !== "ssh-prod"));
    expect(rawList("cs.sshProfiles").some((profile) => profile.id === "ssh-prod")).toBe(false);

    expect(onConnectionsChange).toHaveBeenCalledTimes(1);
    expect(onConnectionsChange.mock.calls[0][0].some((conn: Connection) => conn.sshProfileId === "ssh-prod")).toBe(false);
    expect(goApp.DeleteLargeSecret).toHaveBeenCalledTimes(2);
    expect(goApp.DeleteLargeSecret).toHaveBeenCalledWith({ namespace: "connection-ssh", ownerId: "c_prod", field: "password" });
    expect(goApp.DeleteLargeSecret).toHaveBeenCalledWith({ namespace: "connection-ssh", ownerId: "c_prod", field: "privateKey" });
  });

  it("切换并删除：选项排除当前档案，引用连接改指目标并清旧内联隧道，目标保留，当前草稿重置", async () => {
    seedReferencedScenario();
    const before = loadConnections();
    const unrelatedBefore = before.filter((conn) => conn.id !== "c_prod" && conn.id !== "c_billing");
    const onConnectionsChange = vi.fn();
    renderSSHManager(onConnectionsChange);
    await act(async () => {
      await flushPromises();
    });
    expect(inputByLabel("档案名称")).toHaveValue("生产跳板机");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "切换到其他隧道" }));
    });
    const dialog = screen.getByRole("dialog");
    const select = within(dialog).getByLabelText("选择目标 SSH 隧道") as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.value)).toEqual(["ssh-test", "ssh-corp"]);
    expect(select).toHaveFocus();
    fireEvent.change(select, { target: { value: "ssh-corp" } });
    expect(select).toHaveValue("ssh-corp");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "切换并删除" }));
      await flushPromises();
    });

    expect(screen.getByText("已将 2 个连接切换到「公司堡垒机」并删除档案")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(inputByLabel("档案名称")).toHaveValue("");

    const rawConnections = rawList("cs.connections");
    for (const id of ["c_prod", "c_billing"]) {
      const raw = rawConnections.find((conn) => conn.id === id)!;
      expect(raw.sshProfileId).toBe("ssh-corp");
      expect("sshConfig" in raw).toBe(false);
      expect("sshSecretRefs" in raw).toBe(false);
    }
    const rawText = localStorage.getItem("cs.connections") || "";
    expect(rawText).not.toContain("ssh-prod");
    expect(rawText).not.toContain("legacy-a.internal");
    expect(rawText).not.toContain("legacy-b.internal");

    const reloadedConnections = loadConnections();
    const cProd = reloadedConnections.find((conn) => conn.id === "c_prod")!;
    expect(cProd.sshProfileId).toBe("ssh-corp");
    expect(cProd.sshConfig).toBeUndefined();
    expect(cProd.sshSecretRefs).toBeUndefined();
    expect(cProd.password).toBe("nacos-secret");
    expect(cProd.accessKeySecret).toBe("ak-secret-value");
    expect(cProd.tags).toEqual(["keep-me"]);
    const cBilling = reloadedConnections.find((conn) => conn.id === "c_billing")!;
    expect(cBilling.sshProfileId).toBe("ssh-corp");
    expect(cBilling.sshConfig).toBeUndefined();
    expect(cBilling.password).toBe("billing-secret");
    expect(cBilling.tags).toEqual(["billing-tag"]);
    expect(reloadedConnections.filter((conn) => conn.id !== "c_prod" && conn.id !== "c_billing")).toEqual(unrelatedBefore);
    expect(reloadedConnections.some((conn) => conn.sshProfileId === "ssh-prod")).toBe(false);

    const reloadedProfiles = loadSSHProfiles();
    expect(reloadedProfiles.map((profile) => profile.id)).toEqual(["ssh-test", "ssh-corp"]);
    expect(reloadedProfiles.find((profile) => profile.id === "ssh-corp")).toEqual(
      expect.objectContaining({ name: "公司堡垒机", config: expect.objectContaining({ password: "corp-secret" }) })
    );
    expect(onConnectionsChange).toHaveBeenCalledTimes(1);
    expect(goApp.DeleteLargeSecret).toHaveBeenCalledTimes(2);
    expect(goApp.DeleteLargeSecret).toHaveBeenCalledWith({ namespace: "connection-ssh", ownerId: "c_prod", field: "password" });
    expect(goApp.DeleteLargeSecret).toHaveBeenCalledWith({ namespace: "connection-ssh", ownerId: "c_prod", field: "privateKey" });
  });

  it("取消被引用档案时保留正在编辑的其它档案草稿", async () => {
    seedReferencedScenario();
    renderSSHManager();
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      fireEvent.click(screen.getByText("测试跳板机"));
      await flushPromises();
    });
    expect(inputByLabel("档案名称")).toHaveValue("测试跳板机");
    fireEvent.change(inputByLabel("档案名称"), { target: { value: "测试跳板机-未保存草稿" } });

    await act(async () => {
      fireEvent.click(screen.getAllByTitle("删除")[0]);
    });
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("当前档案「生产跳板机」正在被 2 个连接引用。");
    expect(inputByLabel("档案名称")).toHaveValue("测试跳板机-未保存草稿");
    const select = within(dialog).getByLabelText("选择目标 SSH 隧道") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "ssh-corp" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "切换并删除" }));
      await flushPromises();
    });

    expect(screen.getByText("已将 2 个连接切换到「公司堡垒机」并删除档案")).toBeInTheDocument();
    expect(inputByLabel("档案名称")).toHaveValue("测试跳板机-未保存草稿");
    expect(screen.getByText("有未保存的修改")).toBeInTheDocument();
    expect(rawList("cs.sshProfiles").find((profile) => profile.id === "ssh-test")?.name).toBe("测试跳板机");
    expect(loadConnections().find((conn) => conn.id === "c_test")?.sshProfileId).toBe("ssh-test");
  });

  it("执行时引用已为 0：按普通删除处理并显示普通删除成功提示", async () => {
    seedReferencedScenario();
    const onConnectionsChange = vi.fn();
    renderSSHManager(onConnectionsChange);
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "取消隧道" }));
    });

    const raw = rawList("cs.connections");
    for (const conn of raw) {
      if (conn.sshProfileId === "ssh-prod") {
        conn.sshProfileId = "ssh-test";
        delete conn.sshConfig;
        delete conn.sshSecretRefs;
      }
    }
    localStorage.setItem("cs.connections", JSON.stringify(raw));

    await act(async () => {
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消隧道并删除" }));
      await flushPromises();
    });
    expect(screen.getByText("SSH 配置档案已删除")).toBeInTheDocument();
    expect(screen.queryByText("已取消 2 个连接的隧道并删除档案")).toBeNull();
    expect(loadSSHProfiles().some((profile) => profile.id === "ssh-prod")).toBe(false);
    expect(goApp.DeleteLargeSecret).not.toHaveBeenCalled();
    expect(onConnectionsChange).toHaveBeenCalledTimes(1);
    expect(inputByLabel("档案名称")).toHaveValue("");
  });

  it("更新连接异常时在弹窗内报错并回滚，档案保留、凭据不清理", async () => {
    seedReferencedScenario();
    const beforeConnections = loadConnections();
    const beforeProfiles = loadSSHProfiles();
    const storage = localStorage as unknown as MemoryStorage;
    storage.failOnSet = (key, _value, attempt) => key === "cs.connections" && attempt === 2;
    renderSSHManager();
    await act(async () => {
      await flushPromises();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "取消隧道" }));
    });
    const dialog = screen.getByRole("dialog");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "取消隧道并删除" }));
      await flushPromises();
    });

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("更新连接失败，档案未删除：simulated storage write failure");
    expect(screen.queryByText("已取消 2 个连接的隧道并删除档案")).toBeNull();
    expect(loadConnections()).toEqual(beforeConnections);
    expect(loadSSHProfiles()).toEqual(beforeProfiles);
    await flushPromises();
    expect(goApp.DeleteLargeSecret).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("button", { name: "取消隧道并删除" })).toBeEnabled();
  });

  // 轮142 C：用户原话「我在编辑现有的档案配置的时候，我看不到里面配置的数据，连密码也看不到」。
  describe("迁过凭据的档案回显与保存", () => {
    function seedMigratedProfile(password = "vault-secret") {
      localStorage.setItem(
        "cs.sshProfiles",
        JSON.stringify([
          {
            id: "ssh-prod",
            name: "生产跳板机",
            config: { host: "jump.example.com", port: 22, username: "ops", authType: "password", password: "", privateKey: "", passphrase: "" },
            sshSecretRefs: {
              password: {
                ref: "ssh-profile.ssh-prod.password",
                namespace: "ssh-profile",
                ownerId: "ssh-prod",
                field: "password",
                migratedAt: "2026-07-08T00:00:00.000Z",
                status: "stored",
                storage: "dpapi-file",
              },
            },
            createdAt: "2026-06-29T00:00:00Z",
            updatedAt: "2026-06-29T00:00:00Z",
          },
        ])
      );
      goApp.ReadLargeSecret.mockImplementation(async () => password);
    }

    function storedProfiles() {
      return JSON.parse(localStorage.getItem("cs.sshProfiles") || "[]");
    }

    it("reads the vault value back into the form and says where it came from", async () => {
      seedMigratedProfile();
      renderSSHManager();

      await act(async () => {
        fireEvent.click(screen.getByText("生产跳板机"));
      });

      expect(goApp.ReadLargeSecret).toHaveBeenCalledWith({ namespace: "ssh-profile", ownerId: "ssh-prod", field: "password" });
      expect(inputByLabel("SSH 密码")).toHaveValue("vault-secret");
      expect(screen.getByText("已从应用凭据库读回 SSH 密码")).toBeInTheDocument();
      expect(screen.getByText(/保存在应用凭据库中，本地数据文件里不写明文/)).toBeInTheDocument();
    });

    it("keeps the plaintext out of local data when only the profile name was edited", async () => {
      seedMigratedProfile();
      renderSSHManager();

      await act(async () => {
        fireEvent.click(screen.getByText("生产跳板机"));
      });
      fireEvent.change(inputByLabel("档案名称"), { target: { value: "改名后的跳板机" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
      });

      expect(goApp.WriteLargeSecret).not.toHaveBeenCalled();
      const raw = localStorage.getItem("cs.sshProfiles") || "";
      expect(raw).not.toContain("vault-secret");
      expect(storedProfiles()[0]).toEqual(
        expect.objectContaining({
          name: "改名后的跳板机",
          config: expect.objectContaining({ password: "" }),
          sshSecretRefs: expect.objectContaining({ password: expect.objectContaining({ ref: "ssh-profile.ssh-prod.password" }) }),
        })
      );
      // 表单里仍然看得见（值只在内存），否则用户以为刚填的密码被吞了
      expect(inputByLabel("SSH 密码")).toHaveValue("vault-secret");
    });

    it("re-stores a rotated password and clears the inline copy", async () => {
      seedMigratedProfile();
      goApp.WriteLargeSecret.mockResolvedValue({ storage: "dpapi-file", valueSize: 14, verified: true });
      renderSSHManager();

      await act(async () => {
        fireEvent.click(screen.getByText("生产跳板机"));
      });
      fireEvent.change(inputByLabel("SSH 密码"), { target: { value: "rotated-secret" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
      });

      expect(goApp.WriteLargeSecret).toHaveBeenCalledWith({ namespace: "ssh-profile", ownerId: "ssh-prod", field: "password" }, "rotated-secret");
      expect(localStorage.getItem("cs.sshProfiles") || "").not.toContain("rotated-secret");
      expect(inputByLabel("SSH 密码")).toHaveValue("rotated-secret");
    });

    it("tells the user to re-enter when the vault entry is gone, and still lets the form be edited", async () => {
      seedMigratedProfile();
      goApp.ReadLargeSecret.mockRejectedValue(new Error("secret not found"));
      renderSSHManager();

      await act(async () => {
        fireEvent.click(screen.getByText("生产跳板机"));
      });

      expect(inputByLabel("SSH 密码")).toHaveValue("");
      expect(screen.getByRole("alert")).toHaveTextContent("SSH 密码 在应用凭据库中读不到，请重新填写后保存");
      expect(screen.getByRole("button", { name: "保存" })).toBeEnabled();
    });

    it("purges the vault entry when the password is cleared", async () => {
      seedMigratedProfile();
      renderSSHManager();

      await act(async () => {
        fireEvent.click(screen.getByText("生产跳板机"));
      });
      fireEvent.change(inputByLabel("SSH 密码"), { target: { value: "" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
      });

      expect(goApp.DeleteLargeSecret).toHaveBeenCalledWith({ namespace: "ssh-profile", ownerId: "ssh-prod", field: "password" });
      expect(storedProfiles()[0].sshSecretRefs).toBeUndefined();
    });

  it("自动回显凭据库密码后不算已修改：点新建不弹放弃确认", async () => {
    seedMigratedProfile();
    renderSSHManager();
    await act(async () => {
      await flushPromises();
    });
    expect(inputByLabel("SSH 密码")).toHaveValue("vault-secret");
    expect(screen.queryByText("有未保存的修改")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "新建 SSH 档案" }));
    expect(screen.queryByText("放弃未保存的修改？")).toBeNull();
    expect(inputByLabel("档案名称")).toHaveValue("");
  });
  });

  it("tests SSH profiles and shows latency", async () => {
    goApp.TestSSHConnection.mockResolvedValue({ latencyMs: 42 });
    renderSSHManager();

    fireEvent.change(inputByLabel("档案名称"), { target: { value: "公司堡垒机" } });
    fireEvent.change(inputByLabel("SSH 服务器地址"), { target: { value: "jump.example.com" } });
    fireEvent.change(inputByLabel("SSH 用户名"), { target: { value: "ops" } });
    fireEvent.change(inputByLabel("SSH 密码"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "测试 SSH" }));

    // 探测 → 拨号比旧的直通链多一跳，按微任务个数冲刷
    await flushPromises();
    expect(screen.getByText("SSH 连接成功，耗时 42ms")).toBeInTheDocument();
    expect(goApp.TestSSHConnection).toHaveBeenCalledWith(expect.objectContaining({
      host: "jump.example.com",
      username: "ops",
      password: "secret",
    }));
  });

  it("does not block a new SSH test after editing the tested snapshot", async () => {
    let resolveFirst!: (value: { latencyMs: number }) => void;
    goApp.TestSSHConnection
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveFirst = resolve;
      }))
      .mockResolvedValueOnce({ latencyMs: 18 });
    renderSSHManager();
    const inputs = screen.getAllByRole("textbox") as HTMLInputElement[];
    const hostInput = inputs[1];
    const usernameInput = inputs[2];
    const passwordInput = document.querySelector('input[type="password"]') as HTMLInputElement;

    fireEvent.change(hostInput, { target: { value: "jump-a.example.com" } });
    fireEvent.change(usernameInput, { target: { value: "ops" } });
    fireEvent.change(passwordInput, { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "测试 SSH" }));
    expect(screen.getByRole("button", { name: "SSH 测试中…" })).toBeDisabled();

    // 等第一次的探测裁决落地（trusted），拨号已发出（挂起在 resolveFirst 上）
    await flushPromises();

    fireEvent.change(hostInput, { target: { value: "jump-b.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "测试 SSH" }));
    // 第二次的探测也要落地，拨号才算发出
    await flushPromises();

    expect(goApp.TestSSHConnection).toHaveBeenCalledTimes(2);
    expect(goApp.TestSSHConnection).toHaveBeenNthCalledWith(1, expect.objectContaining({ host: "jump-a.example.com" }));
    expect(goApp.TestSSHConnection).toHaveBeenNthCalledWith(2, expect.objectContaining({ host: "jump-b.example.com" }));

    resolveFirst({ latencyMs: 41 });
  });

  it("requires confirmation before saving referenced SSH profile changes", async () => {
    localStorage.setItem("cs.sshProfiles", JSON.stringify([
      {
        id: "ssh-prod",
        name: "生产跳板机",
        config: {
          host: "jump.example.com",
          port: 22,
          username: "ops",
          authType: "password",
          password: "secret",
        },
        createdAt: "2026-06-29T00:00:00Z",
        updatedAt: "2026-06-29T00:00:00Z",
      },
    ]));
    localStorage.setItem("cs.connections", JSON.stringify([
      {
        id: "c_prod",
        name: "prod",
        projectName: "订单系统",
        environmentName: "生产",
        sourceName: "云上内网",
        sourceType: "nacos",
        baseUrl: "http://nacos.internal:8848/nacos",
        username: "",
        password: "",
        defaultNamespace: "",
        sshProfileId: "ssh-prod",
      },
    ]));
    renderSSHManager();

    // 打开档案现在要等一次凭据库回读（轮142 C），不先冲刷就会拿旧闭包里的 draft.id 去保存。
    await act(async () => {
      fireEvent.click(screen.getByText("生产跳板机"));
    });
    fireEvent.change(inputByLabel("SSH 服务器地址"), { target: { value: "jump-new.example.com" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });

    expect(screen.getByText("该 SSH 配置档案正在被 1 个连接引用，保存后这些连接会立即使用新配置。请确认影响范围后再次保存。")).toBeInTheDocument();
    expect(screen.getByText("订单系统 / 生产 / 云上内网")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("cs.sshProfiles") || "[]")[0]).toEqual(expect.objectContaining({
      config: expect.objectContaining({ host: "jump.example.com" }),
    }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "确认保存" }));
    });

    expect(screen.getByText("SSH 配置档案已保存")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("cs.sshProfiles") || "[]")[0]).toEqual(expect.objectContaining({
      config: expect.objectContaining({ host: "jump-new.example.com" }),
    }));
  });

  it("unknown host: shows the confirm dialog with the four facts, and only writes and dials after confirming", async () => {
    const trusted = new Set<string>();
    statefulUnknownProbe(trusted);
    goApp.TestSSHConnection.mockResolvedValue({ latencyMs: 42 });
    renderSSHManager();

    fireEvent.change(inputByLabel("档案名称"), { target: { value: "新堡垒机" } });
    fireEvent.change(inputByLabel("SSH 服务器地址"), { target: { value: "hk-unknown-1.internal" } });
    fireEvent.change(inputByLabel("SSH 端口"), { target: { value: "2223" } });
    fireEvent.change(inputByLabel("SSH 用户名"), { target: { value: "ops" } });
    fireEvent.change(inputByLabel("SSH 密码"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "测试 SSH" }));
    await flushPromises();

    // 弹层把四条事实摆出来：主机:端口、密钥算法、SHA256 指纹、记录文件路径
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("hk-unknown-1.internal:2223");
    expect(dialog).toHaveTextContent("ssh-ed25519");
    expect(dialog).toHaveTextContent(PRESENTED_FINGERPRINT);
    expect(dialog).toHaveTextContent(KNOWN_HOSTS_PATH);
    // 确认前不写记录、不拨号
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(goApp.TestSSHConnection).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "确认并连接" }));
    await flushPromises();

    // 确认 = 以探测给出的身份写入记录，再走完整流程（此时探测已 trusted，直通拨号）
    expect(goApp.TrustSSHHostKey).toHaveBeenCalledWith("hk-unknown-1.internal", 2223, "ssh-ed25519", KEY_BASE64);
    expect(goApp.TestSSHConnection).toHaveBeenCalledTimes(1);
    expect(screen.getByText("SSH 连接成功，耗时 42ms")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trusted).toContain("[hk-unknown-1.internal]:2223");
  });

  it("unknown host: rejecting leaves no record, no dial, and no half-baked connection", async () => {
    const trusted = new Set<string>();
    statefulUnknownProbe(trusted);
    renderSSHManager();

    fireEvent.change(inputByLabel("档案名称"), { target: { value: "新堡垒机" } });
    fireEvent.change(inputByLabel("SSH 服务器地址"), { target: { value: "hk-unknown-2.internal" } });
    fireEvent.change(inputByLabel("SSH 端口"), { target: { value: "2223" } });
    fireEvent.change(inputByLabel("SSH 用户名"), { target: { value: "ops" } });
    fireEvent.change(inputByLabel("SSH 密码"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "测试 SSH" }));
    await flushPromises();

    expect(screen.getByRole("dialog")).toHaveTextContent(PRESENTED_FINGERPRINT);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await flushPromises();

    // 拒绝路径：不写记录、不拨号、弹层关闭、页面给出不建连的原因
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(goApp.TestSSHConnection).not.toHaveBeenCalled();
    expect(trusted.size).toBe(0);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector(".test-msg.err")).toHaveTextContent("未信任该主机密钥，未建立连接。");
    // 测试按钮回到常态且可点，不卡在忙态
    const testButton = screen.getByRole("button", { name: "测试 SSH" });
    expect(testButton).not.toBeDisabled();
  });

  it("changed host key: hard block, facts named, and no bypass button anywhere", async () => {
    goApp.ProbeSSHHostKey.mockResolvedValue(
      probeVector("hostKeyChanged", "hk-changed-1.internal", 2223, {
        keyBase64: KEY_BASE64,
        fingerprint: PRESENTED_FINGERPRINT,
        recordFingerprint: RECORDED_FINGERPRINT,
      }),
    );
    renderSSHManager();

    fireEvent.change(inputByLabel("档案名称"), { target: { value: "变更机" } });
    fireEvent.change(inputByLabel("SSH 服务器地址"), { target: { value: "hk-changed-1.internal" } });
    fireEvent.change(inputByLabel("SSH 端口"), { target: { value: "2223" } });
    fireEvent.change(inputByLabel("SSH 用户名"), { target: { value: "ops" } });
    fireEvent.change(inputByLabel("SSH 密码"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "测试 SSH" }));
    await flushPromises();

    const dialog = screen.getByRole("dialog");
    // 阻断弹层点名：记录指纹、服务端现在出示的指纹、记录文件、要删的记录
    expect(dialog).toHaveTextContent(RECORDED_FINGERPRINT);
    expect(dialog).toHaveTextContent(PRESENTED_FINGERPRINT);
    expect(dialog).toHaveTextContent(KNOWN_HOSTS_PATH);
    expect(dialog).toHaveTextContent("[hk-changed-1.internal]:2223");
    // 全界面不得出现任何放行入口
    for (const label of ["仍然连接", "信任并重试", "仍要连接", "跳过校验"]) {
      expect(screen.queryByText(label)).toBeNull();
    }
    // 确认弹层 footer 只有一个按钮（知道了 ≠ 放行）
    const footerButtons = within(dialog)
      .getAllByRole("button")
      .filter((button) => button.closest(".modal-footer"));
    expect(footerButtons).toHaveLength(1);
    // 不写记录、不拨号
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(goApp.TestSSHConnection).not.toHaveBeenCalled();
    // 行内消息同样点名记录文件与记录 ID（与后端报错口径一致）
    const inline = document.querySelector(".test-msg.err");
    expect(inline).toHaveTextContent(KNOWN_HOSTS_PATH);
    expect(inline).toHaveTextContent("[hk-changed-1.internal]:2223");

    // 关掉阻断弹层后依旧没有建连
    fireEvent.click(footerButtons[0]);
    await flushPromises();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(goApp.TestSSHConnection).not.toHaveBeenCalled();
  });

  function seedProfiles() {
    const base = { port: 22, authType: "password", password: "secret", createdAt: "2026-06-29T00:00:00Z", updatedAt: "2026-06-29T00:00:00Z" };
    localStorage.setItem("cs.sshProfiles", JSON.stringify([
      { id: "ssh-prod", name: "生产跳板机", config: { ...base, host: "jump.example.com", username: "ops" } },
      { id: "ssh-test", name: "测试跳板机", config: { ...base, host: "test.example.com", username: "tester" } },
      { id: "ssh-corp", name: "公司堡垒机", config: { ...base, host: "10.0.0.5", username: "admin" } },
    ]));
  }

  it("未引用档案删除前弹确认：取消保留，确认才移除", async () => {
    seedProfiles();
    renderSSHManager();
    expect(screen.getByText("生产跳板机")).toBeInTheDocument();

    fireEvent.click(screen.getAllByTitle("删除")[0]);
    expect(screen.getByText("删除 SSH 档案？")).toBeInTheDocument();
    expect(screen.getByText(/将移除档案「生产跳板机」/)).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("cs.sshProfiles") || "[]")).toHaveLength(3);

    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));
    expect(JSON.parse(localStorage.getItem("cs.sshProfiles") || "[]")).toHaveLength(3);
    expect(screen.queryByText("删除 SSH 档案？")).toBeNull();

    fireEvent.click(screen.getAllByTitle("删除")[0]);
    await act(async () => {
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "删除" }));
    });
    expect(JSON.parse(localStorage.getItem("cs.sshProfiles") || "[]").map((item: { name: string }) => item.name)).toEqual(["测试跳板机", "公司堡垒机"]);
    expect(screen.getByText("SSH 配置档案已删除")).toBeInTheDocument();
  });

  it("档案列表可按名称、主机或用户名筛选，无匹配时可清空搜索", () => {
    seedProfiles();
    renderSSHManager();
    const search = screen.getByLabelText("搜索档案名称 / 主机 / 用户名");

    fireEvent.change(search, { target: { value: "test.example" } });
    expect(screen.getByText("测试跳板机")).toBeInTheDocument();
    expect(screen.queryByText("生产跳板机")).toBeNull();

    fireEvent.change(search, { target: { value: "ops" } });
    expect(screen.getByText("生产跳板机")).toBeInTheDocument();
    expect(screen.queryByText("测试跳板机")).toBeNull();
    expect(screen.queryByText("公司堡垒机")).toBeNull();

    fireEvent.change(search, { target: { value: "no-such-host" } });
    expect(screen.getByText("没有匹配的 SSH 档案")).toBeInTheDocument();
    expect(screen.queryByText("生产跳板机")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "清空搜索" }));
    expect(screen.getByText("生产跳板机")).toBeInTheDocument();
    expect(screen.getByText("测试跳板机")).toBeInTheDocument();
    expect(screen.getByText("公司堡垒机")).toBeInTheDocument();
  });

  it("首次进入自动选中第一条已有 SSH 档案", async () => {
    seedProfiles();
    renderSSHManager();
    await act(async () => {
      await flushPromises();
    });
    expect(inputByLabel("档案名称")).toHaveValue("生产跳板机");
    expect(inputByLabel("SSH 服务器地址")).toHaveValue("jump.example.com");
    expect(screen.queryByText("有未保存的修改")).toBeNull();
    expect(document.querySelector(".ssh-profile-item.active")?.textContent).toContain("生产跳板机");
  });

  it("有未保存修改时切换档案先确认：取消保留改动，放弃后才打开目标档案", async () => {
    seedProfiles();
    renderSSHManager();
    await act(async () => {
      await flushPromises();
    });
    fireEvent.change(inputByLabel("SSH 服务器地址"), { target: { value: "changed.example.com" } });
    expect(screen.getByText("有未保存的修改")).toBeInTheDocument();

    fireEvent.click(screen.getByText("测试跳板机"));
    expect(screen.getByText("放弃未保存的修改？")).toBeInTheDocument();
    expect(screen.getByText(/打开档案「测试跳板机」会丢弃当前表单里尚未保存的修改/)).toBeInTheDocument();
    expect(inputByLabel("SSH 服务器地址")).toHaveValue("changed.example.com");

    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));
    expect(screen.queryByText("放弃未保存的修改？")).toBeNull();
    expect(inputByLabel("SSH 服务器地址")).toHaveValue("changed.example.com");

    fireEvent.click(screen.getByText("测试跳板机"));
    await act(async () => {
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "放弃修改" }));
      await flushPromises();
    });
    expect(inputByLabel("档案名称")).toHaveValue("测试跳板机");
    expect(inputByLabel("SSH 服务器地址")).toHaveValue("test.example.com");
    expect(screen.queryByText("有未保存的修改")).toBeNull();
  });

  it("有未保存修改时点新建先确认：取消保留表单，放弃后回到空白新建", async () => {
    seedProfiles();
    renderSSHManager();
    await act(async () => {
      await flushPromises();
    });
    fireEvent.change(inputByLabel("档案名称"), { target: { value: "临时修改的跳板机" } });
    expect(screen.getByText("有未保存的修改")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "新建 SSH 档案" }));
    expect(screen.getByText("放弃未保存的修改？")).toBeInTheDocument();
    expect(screen.getByText("新建档案会丢弃当前表单里尚未保存的修改。")).toBeInTheDocument();

    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));
    expect(inputByLabel("档案名称")).toHaveValue("临时修改的跳板机");

    fireEvent.click(screen.getByRole("button", { name: "新建 SSH 档案" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "放弃修改" }));
    expect(inputByLabel("档案名称")).toHaveValue("");
    expect(inputByLabel("SSH 服务器地址")).toHaveValue("");
    expect(screen.queryByText("有未保存的修改")).toBeNull();
  });
});
