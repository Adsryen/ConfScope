/**
 * @vitest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor, within } from "../test/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import ConnectionManager from "./ConnectionManager";

const apiMocks = vi.hoisted(() => ({
  clearToken: vi.fn(),
  listNamespaces: vi.fn(),
  testConnection: vi.fn(),
}));

vi.mock("../api/nacos", () => apiMocks);

/*
 * 系统凭据库（轮142 C）：连接页的读回显、入库、清空删除都走这六只绑定。
 * 默认全部 reject「unsupported」——绝大多数用例压根没有指针，碰不到库；
 * 真要让库工作的那几条自己 mockResolvedValue 覆盖。
 */
const vaultMocks = vi.hoisted(() => ({
  WriteSecureSecret: vi.fn(),
  ReadSecureSecret: vi.fn(),
  DeleteSecureSecret: vi.fn(),
  WriteLargeSecret: vi.fn(),
  ReadLargeSecret: vi.fn(),
  DeleteLargeSecret: vi.fn(),
}));

vi.mock("../../wailsjs/go/app/App", () => vaultMocks);

const clipboardMocks = vi.hoisted(() => ({
  copyText: vi.fn(),
}));

vi.mock("../lib/clipboard", () => clipboardMocks);

const appApiMocks = vi.hoisted(() => ({
  selectLocalSnapshotDirectory: vi.fn(),
  validateLocalSnapshotDirectory: vi.fn(),
}));

vi.mock("../api/app", () => appApiMocks);

function renderManager(onChange = vi.fn(), onClose = vi.fn(), locale = "zh-CN") {
  localStorage.setItem("locale", locale);
  return {
    onChange,
    onClose,
    ...render(
      <I18nProvider>
        <ConnectionManager onChange={onChange} onClose={onClose} />
      </I18nProvider>
    ),
  };
}

function fieldByLabel(label: string): HTMLInputElement {
  return screen.getByText(label).closest("label")!.querySelector("input")!;
}

function controlByLabel(label: string): HTMLInputElement | HTMLSelectElement {
  return screen.getByText(label).closest("label")!.querySelector("input, select")!;
}

function setProject(name: string) {
  const label = screen.getByText("项目").closest("label")!;
  const select = label.querySelector("select");
  if (select) {
    fireEvent.change(select, { target: { value: "__new__" } });
  }
  const input = label.querySelector("input")!;
  fireEvent.change(input, { target: { value: name } });
}

function saveConnection(fields: { name: string; project?: string; environment?: string; source?: string; baseUrl?: string }) {
  fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: fields.name } });
  if (fields.project) setProject(fields.project);
  if (fields.environment) fireEvent.change(controlByLabel("环境"), { target: { value: fields.environment } });
  if (fields.source) fireEvent.change(fieldByLabel("来源名称"), { target: { value: fields.source } });
  fireEvent.change(fieldByLabel("目标地址"), {
    target: { value: fields.baseUrl ?? `http://${fields.name}.example.com/nacos` },
  });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
}

function connectionList() {
  return screen.getByText("已保存连接").closest(".conn-list") as HTMLElement;
}

function fieldLabel(label: string): HTMLElement {
  return screen.getByText(label).closest(".field-label") as HTMLElement;
}

describe("ConnectionManager", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.spyOn(Math, "random").mockReturnValue(0.123456);
    vi.setSystemTime(new Date("2026-06-27T00:00:00Z"));
    apiMocks.clearToken.mockReset();
    apiMocks.listNamespaces.mockReset();
    apiMocks.testConnection.mockReset();
    apiMocks.listNamespaces.mockResolvedValue([{ namespace: "dev-tenant", namespaceShowName: "开发命名空间", configCount: 3, kind: 0 }]);
    clipboardMocks.copyText.mockReset();
    appApiMocks.selectLocalSnapshotDirectory.mockReset();
    appApiMocks.validateLocalSnapshotDirectory.mockReset();
    // 默认「系统凭据库不可用」＝迁移前的老形状：绝大多数用例根本没有指针，碰不到库。
    for (const fn of Object.values(vaultMocks)) {
      fn.mockReset().mockRejectedValue(new Error("secure store unsupported"));
    }
  });

  it("renders empty state and closes with Escape", () => {
    const onClose = vi.fn();
    renderManager(vi.fn(), onClose);

    expect(screen.getByText("连接管理")).toBeInTheDocument();
    expect(screen.getByText("暂无连接，右侧新建一个")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("saves a new connection and notifies parent", () => {
    const onChange = vi.fn();
    renderManager(onChange);

    fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "dev" } });
    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "云上内网" } });
    fireEvent.change(fieldByLabel("目标地址"), {
      target: { value: "http://dev.example.com/nacos" },
    });
    fireEvent.change(fieldByLabel("用户名"), { target: { value: "nacos" } });
    fireEvent.change(fieldByLabel("密码"), { target: { value: "secret" } });

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(within(connectionList()).getByText("云上内网")).toBeInTheDocument();
    expect(connectionList()).toHaveTextContent("备注: dev");
    expect(screen.getByText("http://dev.example.com/nacos")).toBeInTheDocument();
    expect(onChange).toHaveBeenCalledWith([
      expect.objectContaining({
        name: "dev",
        sourceName: "云上内网",
        baseUrl: "http://dev.example.com/nacos",
        username: "nacos",
        password: "secret",
      }),
    ]);
    expect(apiMocks.clearToken).toHaveBeenCalledWith(expect.stringMatching(/^c_/), "http://dev.example.com/nacos");
  });

  it("saves project environment and source metadata", () => {
    const onChange = vi.fn();
    renderManager(onChange);

    saveConnection({
      name: "prod-public",
      project: "订单系统",
      environment: "生产",
      source: "云上公网",
      baseUrl: "https://prod.example.com/nacos",
    });

    expect(within(connectionList()).getByText("订单系统")).toBeInTheDocument();
    expect(within(connectionList()).getAllByText("生产").length).toBeGreaterThanOrEqual(1);
    expect(within(connectionList()).getByText("云上公网")).toBeInTheDocument();
    expect(onChange).toHaveBeenCalledWith([
      expect.objectContaining({
        name: "prod-public",
        projectName: "订单系统",
        environmentName: "生产",
        sourceName: "云上公网",
      }),
    ]);
  });

  it("saves explicit environment role and write confirm policy", () => {
    const onChange = vi.fn();
    renderManager(onChange);

    fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "hz-core-01" } });
    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "云上公网" } });
    fireEvent.change(fieldByLabel("目标地址"), { target: { value: "https://hz-core.example.com/nacos" } });
    fireEvent.change(controlByLabel("环境角色"), { target: { value: "production" } });
    fireEvent.change(controlByLabel("写入确认策略"), { target: { value: "always" } });

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    const saved = onChange.mock.calls[onChange.mock.calls.length - 1][0];
    expect(saved[0]).toEqual(expect.objectContaining({ name: "hz-core-01", envRole: "production", writeConfirmPolicy: "always" }));
  });

  it("keeps the new fields absent when left undeclared", () => {
    const onChange = vi.fn();
    renderManager(onChange);

    fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "plain-dev" } });
    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "云上内网" } });
    fireEvent.change(fieldByLabel("目标地址"), { target: { value: "http://plain.example.com/nacos" } });

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    const saved = onChange.mock.calls[onChange.mock.calls.length - 1][0];
    expect(saved[0]).not.toHaveProperty("envRole");
    expect(saved[0]).not.toHaveProperty("writeConfirmPolicy");
  });

  it("reflects saved explicit fields into the edit form", async () => {
    localStorage.setItem(
      "cs.connections",
      JSON.stringify([
        {
          id: "seed-prod",
          name: "hz-core-01",
          projectName: "订单系统",
          environmentName: "生产",
          sourceName: "云上公网",
          sourceType: "nacos",
          provider: "nacos",
          baseUrl: "https://hz-core.example.com/nacos",
          username: "nacos",
          password: "secret",
          defaultNamespace: "",
          envRole: "production",
          writeConfirmPolicy: "always",
        },
      ])
    );
    renderManager(vi.fn());
    // 项目文件夹默认折叠：先点开「订单系统」才看得到里面的连接。
    fireEvent.click(within(connectionList()).getByText("订单系统"));

    const item = within(connectionList()).getByText("云上公网").closest(".conn-item") as HTMLElement;
    // 打开表单要先读一次凭据库（轮142 C），所以这一下点击不再是同步铺好草稿。
    await act(async () => {
      fireEvent.click(item);
    });

    expect(controlByLabel("环境角色")).toHaveValue("production");
    expect(controlByLabel("写入确认策略")).toHaveValue("always");
  });

  it("loads namespaces in the connection form and saves the selected default namespace", async () => {
    const onChange = vi.fn();
    renderManager(onChange);

    fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "dev" } });
    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "云上内网" } });
    fireEvent.change(fieldByLabel("目标地址"), {
      target: { value: "http://dev.example.com/nacos" },
    });
    fireEvent.change(fieldByLabel("用户名"), { target: { value: "nacos" } });
    fireEvent.change(fieldByLabel("密码"), { target: { value: "secret" } });

    fireEvent.click(screen.getByRole("button", { name: "加载命名空间" }));

    await screen.findByRole("option", { name: "开发命名空间 / dev-tenant (3)" });
    const namespaceSelect = screen.getByRole("option", { name: "开发命名空间 / dev-tenant (3)" }).closest("select") as HTMLSelectElement;
    fireEvent.change(namespaceSelect, { target: { value: "dev-tenant" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(apiMocks.listNamespaces).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: "http://dev.example.com/nacos",
        username: "nacos",
        password: "secret",
      })
    );
    expect(onChange).toHaveBeenCalledWith([
      expect.objectContaining({
        defaultNamespace: "dev-tenant",
      }),
    ]);
  });

  it("shows saved projects in the project dropdown", () => {
    renderManager();

    saveConnection({
      name: "prod-public",
      project: "订单系统",
      environment: "生产",
      source: "云上公网",
      baseUrl: "https://prod.example.com/nacos",
    });

    fireEvent.click(screen.getByRole("button", { name: "新增来源" }));

    const project = screen.getByRole("combobox", { name: "项目" });
    expect(project).toHaveValue("订单系统");
    expect(within(project).getByRole("option", { name: "订单系统" })).toBeInTheDocument();
    expect(within(project).getByRole("option", { name: "新建项目…" })).toBeInTheDocument();
  });

  it("starts a new source under the selected environment", () => {
    renderManager();

    saveConnection({
      name: "prod-public",
      project: "订单系统",
      environment: "生产",
      source: "云上公网",
    });

    const envTitle = connectionList().querySelector(".conn-env-name")?.closest(".conn-env-title") as HTMLElement;
    fireEvent.click(within(envTitle).getByTitle("为环境 生产 新增来源"));

    expect(controlByLabel("项目").value).toBe("订单系统");
    expect(controlByLabel("环境").value).toBe("生产");
    expect(fieldByLabel("来源名称").value).toBe("");
  });

  // R29：树里的 + 只写一个符号，补 aria-label 后又不能和侧栏主按钮同名，否则读屏里三处「新增来源」分不清彼此。
  it("三处新增来源各自报出落点，不再撞成同一个可访问名", () => {
    renderManager();

    saveConnection({
      name: "prod-public",
      project: "订单系统",
      environment: "生产",
      source: "云上公网",
    });

    expect(screen.getAllByRole("button", { name: "为项目 订单系统 新增来源" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "为环境 生产 新增来源" })).toHaveLength(1);
    // 主按钮保持短名「新增来源」，它没有上下文可报，落在空白表单上
    expect(screen.getByRole("button", { name: "新增来源" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "新增来源" })).toHaveLength(1);
  });

  // 轮93：这颗按钮的可访问名只写在 title 上。按 W3C accname，<button> 有文本内容时名字取自文本，
  // title 只在名字为空时兜底 —— 读屏念的是字形「✎」而不是「重命名项目」。用例同时钉两件事：
  // 按可访问名拿得到这一颗（不是靠 getByTitle 蒙对），以及拿到之后真的点得进重命名。
  it("树内的重命名按钮用可访问名就能拿到，点下去进入重命名", () => {
    renderManager();

    saveConnection({
      name: "prod-public",
      project: "订单系统",
      environment: "生产",
      source: "云上公网",
    });

    const renameButtons = screen.getAllByRole("button", { name: "重命名项目" });
    expect(renameButtons, "重命名按钮的可访问名必须唯一且来自 aria-label").toHaveLength(1);
    expect(screen.queryByRole("textbox", { name: "重命名项目" })).not.toBeInTheDocument();

    fireEvent.click(renameButtons[0]);

    const input = screen.getByRole("textbox", { name: "重命名项目" });
    expect(input).toHaveValue("订单系统");
  });

  it("uses fixed environment options", () => {
    renderManager();

    const environment = screen.getByRole("combobox", { name: "环境" });

    expect(environment).toHaveValue("开发");
    expect(within(environment).getByRole("option", { name: "开发" })).toBeInTheDocument();
    expect(within(environment).getByRole("option", { name: "测试" })).toBeInTheDocument();
    expect(within(environment).getByRole("option", { name: "预发" })).toBeInTheDocument();
    expect(within(environment).getByRole("option", { name: "生产" })).toBeInTheDocument();
    expect(within(environment).getByRole("option", { name: "灰度" })).toBeInTheDocument();
    expect(within(environment).getByRole("option", { name: "本地" })).toBeInTheDocument();
    expect(within(environment).queryByRole("option", { name: "未分组" })).not.toBeInTheDocument();
  });

  it("defaults the source entry to local snapshot for local snapshot sources", () => {
    renderManager();

    fireEvent.change(screen.getByRole("combobox", { name: "配置中心" }), {
      target: { value: "local" },
    });

    expect(fieldByLabel("来源名称")).toHaveValue("本地快照");
    const preset = screen.getByRole("combobox", { name: "来源入口" });
    expect(preset).toHaveValue("本地快照");
    expect(within(preset).getByRole("option", { name: "本地快照" })).toBeInTheDocument();
    expect(within(preset).queryByRole("option", { name: "云上公网" })).not.toBeInTheDocument();
  });

  it("enables Apollo provider fields and saves them", async () => {
    const onChange = vi.fn();
    apiMocks.testConnection.mockResolvedValueOnce({ accessToken: "", tokenTtl: 0, globalAdmin: false });
    renderManager(onChange);

    const providerSelect = screen.getByRole("combobox", { name: "配置中心" });
    const apolloOption = within(providerSelect).getByRole("option", { name: "Apollo" });
    expect(apolloOption).not.toBeDisabled();

    fireEvent.change(providerSelect, { target: { value: "apollo" } });

    expect(screen.queryByRole("combobox", { name: "Nacos 类型" })).not.toBeInTheDocument();
    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "Apollo OpenAPI" } });
    fireEvent.change(fieldByLabel("目标地址"), { target: { value: "http://localhost:8070" } });
    fireEvent.change(fieldByLabel("Apollo Token"), { target: { value: "apollo-token" } });
    fireEvent.change(fieldByLabel("Apollo 环境"), { target: { value: "DEV" } });
    fireEvent.change(fieldByLabel("Apollo App ID"), { target: { value: "order-service" } });
    fireEvent.change(fieldByLabel("Apollo 集群"), { target: { value: "default" } });
    fireEvent.change(fieldByLabel("Apollo Namespace"), { target: { value: "application" } });

    fireEvent.click(screen.getByRole("button", { name: "连接测试" }));

    await screen.findByText("连接测试成功");
    expect(apiMocks.testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "apollo",
        baseUrl: "http://localhost:8070",
        apolloToken: "apollo-token",
        apolloEnv: "DEV",
        apolloAppId: "order-service",
        apolloCluster: "default",
        apolloNamespaceName: "application",
        defaultNamespace: "order-service",
      })
    );

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(onChange).toHaveBeenCalledWith([
      expect.objectContaining({
        provider: "apollo",
        sourceName: "Apollo OpenAPI",
        baseUrl: "http://localhost:8070",
        apolloToken: "apollo-token",
        apolloEnv: "DEV",
        apolloAppId: "order-service",
        apolloCluster: "default",
        apolloNamespaceName: "application",
        defaultNamespace: "order-service",
      }),
    ]);
  });

  it("enables Consul provider fields and saves them", async () => {
    const onChange = vi.fn();
    apiMocks.testConnection.mockResolvedValueOnce({ accessToken: "", tokenTtl: 0, globalAdmin: false });
    renderManager(onChange);

    const providerSelect = screen.getByRole("combobox", { name: "配置中心" });
    const consulOption = within(providerSelect).getByRole("option", { name: "Consul" });
    expect(consulOption).not.toBeDisabled();

    fireEvent.change(providerSelect, { target: { value: "consul" } });

    expect(screen.queryByRole("combobox", { name: "Nacos 类型" })).not.toBeInTheDocument();
    expect(screen.queryByText("Apollo Token")).not.toBeInTheDocument();
    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "Consul KV" } });
    fireEvent.change(fieldByLabel("目标地址"), { target: { value: "http://localhost:8500" } });
    fireEvent.change(fieldByLabel("Consul Token"), { target: { value: "consul-token" } });
    fireEvent.change(fieldByLabel("Consul Datacenter"), { target: { value: "dc1" } });
    fireEvent.change(fieldByLabel("Consul Key Prefix"), { target: { value: "apps/order/" } });

    fireEvent.click(screen.getByRole("button", { name: "连接测试" }));

    await screen.findByText("连接测试成功");
    expect(apiMocks.testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "consul",
        baseUrl: "http://localhost:8500",
        consulToken: "consul-token",
        consulDatacenter: "dc1",
        consulKeyPrefix: "apps/order/",
        defaultNamespace: "dc1",
      })
    );

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(onChange).toHaveBeenCalledWith([
      expect.objectContaining({
        provider: "consul",
        sourceName: "Consul KV",
        baseUrl: "http://localhost:8500",
        consulToken: "consul-token",
        consulDatacenter: "dc1",
        consulKeyPrefix: "apps/order/",
        defaultNamespace: "dc1",
      }),
    ]);
  });

  it("keeps a custom source name when switching to local snapshot", () => {
    renderManager();

    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "生产备份-202406" } });
    fireEvent.change(screen.getByRole("combobox", { name: "配置中心" }), {
      target: { value: "local" },
    });

    expect(fieldByLabel("来源名称")).toHaveValue("生产备份-202406");
    expect(screen.getByRole("combobox", { name: "来源入口" })).toHaveValue("");
  });

  it("marks required fields with a red asterisk", () => {
    renderManager();

    expect(within(fieldLabel("备注（可选）")).queryByText("*")).not.toBeInTheDocument();
    expect(within(fieldLabel("项目")).getByText("*")).toBeInTheDocument();
    expect(within(fieldLabel("环境")).getByText("*")).toBeInTheDocument();
    expect(within(fieldLabel("配置中心")).getByText("*")).toBeInTheDocument();
    expect(within(fieldLabel("来源名称")).getByText("*")).toBeInTheDocument();
    expect(within(fieldLabel("目标地址")).getByText("*")).toBeInTheDocument();
  });

  it("renames project inline and keeps environments fixed in the sidebar", () => {
    const onChange = vi.fn();
    renderManager(onChange);

    saveConnection({
      name: "prod-public",
      project: "订单系统",
      environment: "生产",
      source: "云上公网",
    });

    const projectTitle = within(connectionList()).getByText("订单系统").closest(".conn-group-title") as HTMLElement;
    fireEvent.click(within(projectTitle).getByTitle("重命名项目"));
    fireEvent.change(within(projectTitle).getByDisplayValue("订单系统"), { target: { value: "交易平台" } });
    fireEvent.keyDown(within(projectTitle).getByDisplayValue("交易平台"), { key: "Enter" });

    expect(within(connectionList()).getByText("交易平台")).toBeInTheDocument();
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ projectName: "交易平台" })]);

    const envTitle = connectionList().querySelector(".conn-env-name")?.closest(".conn-env-title") as HTMLElement;
    expect(within(envTitle).queryByTitle("重命名环境")).not.toBeInTheDocument();
    expect(within(connectionList()).getAllByText("生产").length).toBeGreaterThanOrEqual(1);
  });

  it("requires name and address before saving", () => {
    renderManager();

    fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(screen.getByText("来源名称和目标地址不能为空")).toBeInTheDocument();
  });

  it("deletes a saved connection only after second confirmation click", () => {
    renderManager();

    fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "dev" } });
    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "云上内网" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    const item = within(connectionList()).getByText("云上内网").closest(".conn-item")!;
    fireEvent.click(within(item as HTMLElement).getByTitle("删除"));

    expect(within(item as HTMLElement).getByRole("button", { name: "确定要删除连接「云上内网」吗？" })).toBeInTheDocument();

    fireEvent.click(within(item as HTMLElement).getByRole("button", { name: "确定要删除连接「云上内网」吗？" }));

    expect(screen.queryByText("dev")).not.toBeInTheDocument();
  });

  it("duplicates a saved connection as a new editable draft", async () => {
    const onChange = vi.fn();
    renderManager(onChange);

    saveConnection({
      name: "dev-inner",
      project: "订单系统",
      environment: "开发",
      source: "云上内网",
      baseUrl: "http://dev.example.com/nacos",
    });

    const item = within(connectionList()).getByText("云上内网").closest(".conn-item") as HTMLElement;
    // 复制件要先把源记录的凭据读回明文（轮142 C），点击是异步的。
    await act(async () => {
      fireEvent.click(within(item).getByTitle("复制连接"));
    });

    expect(screen.getByText("新建连接")).toBeInTheDocument();
    expect(fieldByLabel("来源名称")).toHaveValue("云上内网 副本");
    expect(fieldByLabel("备注（可选）")).toHaveValue("dev-inner 副本");
    expect(controlByLabel("项目")).toHaveValue("订单系统");
    expect(controlByLabel("环境")).toHaveValue("开发");
    expect(fieldByLabel("目标地址")).toHaveValue("http://dev.example.com/nacos");
    expect(screen.getByText("已复制为新连接草稿，修改后保存即可生成新连接")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });

    const savedList = onChange.mock.calls[onChange.mock.calls.length - 1][0];
    expect(savedList).toHaveLength(2);
    expect(savedList).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceName: "云上内网", name: "dev-inner" }),
        expect.objectContaining({ sourceName: "云上内网 副本", name: "dev-inner 副本" }),
      ])
    );
  });

  it("shows connection test success and failure as a link trace", async () => {
    apiMocks.testConnection.mockResolvedValueOnce({
      accessToken: "token",
      tokenTtl: 18000,
      globalAdmin: true,
    });
    renderManager();

    fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "dev" } });
    fireEvent.click(screen.getByRole("button", { name: "连接测试" }));

    expect(await screen.findByText("连接测试成功")).toBeInTheDocument();
    expect(screen.getByText("连接参数检查")).toBeInTheDocument();
    expect(screen.getByText("Nacos 接口")).toBeInTheDocument();
    expect(screen.getByText("连接成功，当前账号为管理员账号。")).toBeInTheDocument();

    apiMocks.testConnection.mockRejectedValueOnce(new Error("403"));
    fireEvent.click(screen.getByRole("button", { name: "连接测试" }));

    expect(await screen.findByText("连接测试失败")).toBeInTheDocument();
    expect(screen.getByText("403")).toBeInTheDocument();
  });

  it("localizes connection test traces and copied trace text", async () => {
    apiMocks.testConnection.mockResolvedValueOnce({
      accessToken: "token",
      tokenTtl: 18000,
      globalAdmin: true,
    });
    clipboardMocks.copyText.mockResolvedValue(true);
    renderManager(vi.fn(), vi.fn(), "en-US");

    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));

    expect(await screen.findByText("Connection test succeeded")).toBeInTheDocument();
    expect(screen.getByText("Connection parameter check")).toBeInTheDocument();
    expect(screen.getByText("Nacos API")).toBeInTheDocument();
    expect(screen.getByText("Connected successfully. Current account is an administrator.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy Trace" }));
    expect(clipboardMocks.copyText).toHaveBeenCalledWith(expect.stringContaining("Connection test succeeded"));
    expect(clipboardMocks.copyText).toHaveBeenCalledWith(expect.stringContaining("[Checked] Connection parameter check"));

    apiMocks.testConnection.mockRejectedValueOnce(new Error("403 forbidden"));
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));

    expect(await screen.findByText("Connection test failed")).toBeInTheDocument();
    expect(screen.getByText("Config center API test failed.")).toBeInTheDocument();
    expect(screen.getByText("403 forbidden")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy Trace" }));
    expect(clipboardMocks.copyText).toHaveBeenCalledWith(expect.stringContaining("[Failed] Nacos API"));
  });

  it("copies the full connection test trace", async () => {
    apiMocks.testConnection.mockRejectedValueOnce(new Error("403 forbidden"));
    clipboardMocks.copyText.mockResolvedValueOnce(true);
    renderManager();

    fireEvent.click(screen.getByRole("button", { name: "连接测试" }));
    await screen.findByText("连接测试失败");

    fireEvent.click(screen.getByRole("button", { name: "复制链路" }));

    expect(clipboardMocks.copyText).toHaveBeenCalledWith(expect.stringContaining("连接测试失败"));
    expect(clipboardMocks.copyText).toHaveBeenCalledWith(expect.stringContaining("Nacos 接口"));
    expect(clipboardMocks.copyText).toHaveBeenCalledWith(expect.stringContaining("403 forbidden"));
  });

  it("keeps full long connection test errors in the copied trace", async () => {
    const rawError = `Nacos 返回 403: ${"x".repeat(500)}`;
    apiMocks.testConnection.mockRejectedValueOnce(new Error(rawError));
    clipboardMocks.copyText.mockResolvedValueOnce(true);
    renderManager();

    fireEvent.click(screen.getByRole("button", { name: "连接测试" }));

    expect(await screen.findByText("连接测试失败")).toBeInTheDocument();
    expect(screen.getByText((text) => text.includes("Nacos 返回 403:"))).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "复制链路" }));

    expect(clipboardMocks.copyText).toHaveBeenCalledWith(expect.stringContaining(rawError));
  });

  it("classifies localhost tunnel reset errors as remote-forward failures", async () => {
    const rawError =
      '登录请求失败: Post "http://localhost:1811/nacos/v1/auth/login": read tcp 127.0.0.1:12442->127.0.0.1:1811: wsarecv: An existing connection was forcibly closed by the remote host.';
    apiMocks.testConnection.mockRejectedValueOnce(new Error(rawError));
    clipboardMocks.copyText.mockResolvedValueOnce(true);
    renderManager();

    fireEvent.change(screen.getByRole("combobox", { name: "连接方式" }), { target: { value: "ssh" } });
    fireEvent.change(fieldByLabel("SSH 服务器地址"), { target: { value: "jump.example.com" } });
    fireEvent.change(fieldByLabel("SSH 用户名"), { target: { value: "ops" } });
    fireEvent.change(fieldByLabel("SSH 密码"), { target: { value: "ssh-secret" } });

    fireEvent.click(screen.getByRole("button", { name: "连接测试" }));

    expect(await screen.findByText("连接测试失败")).toBeInTheDocument();
    expect(screen.getByText("SSH 配置").closest(".test-trace-step")).toHaveClass("ok");
    expect(screen.getByText("本地隧道入口").closest(".test-trace-step")).toHaveClass("ok");
    expect(screen.getByText("远端目标连通性").closest(".test-trace-step")).toHaveClass("error");
    expect(screen.getByText("Nacos 接口").closest(".test-trace-step")).toHaveClass("skipped");

    fireEvent.click(screen.getByRole("button", { name: "复制链路" }));
    expect(clipboardMocks.copyText).toHaveBeenCalledWith(expect.stringContaining("远端目标连通性"));
    expect(clipboardMocks.copyText).toHaveBeenCalledWith(expect.stringContaining(rawError));
  });

  it("classifies MSE AccessKey rejection as a config-center auth failure, not a local tunnel failure", async () => {
    const rawError =
      "阿里云 AccessKey 鉴权未通过: 请求已带 AccessKey 签名仍被拒绝：请确认这个 AccessKey 属于该实例所在的阿里云账号、仍在有效期内，并且拥有该命名空间的配置读写权限";
    apiMocks.testConnection.mockRejectedValueOnce(new Error(rawError));
    renderManager();

    fireEvent.change(screen.getByRole("combobox", { name: "连接方式" }), { target: { value: "ssh" } });
    fireEvent.change(fieldByLabel("SSH 服务器地址"), { target: { value: "jump.example.com" } });
    fireEvent.change(fieldByLabel("SSH 用户名"), { target: { value: "ops" } });
    fireEvent.change(fieldByLabel("SSH 密码"), { target: { value: "ssh-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "连接测试" }));

    expect(await screen.findByText("连接测试失败")).toBeInTheDocument();
    expect(screen.getByText("已到达配置中心链路，接口返回失败，请按接口错误排查鉴权、路径、命名空间或 MSE 签名配置。")).toBeInTheDocument();
    expect(screen.getByText("SSH 配置").closest(".test-trace-step")).toHaveClass("ok");
    expect(screen.getByText("本地隧道入口").closest(".test-trace-step")).toHaveClass("ok");
    expect(screen.getByText("远端目标连通性").closest(".test-trace-step")).toHaveClass("ok");
    expect(screen.getByText("Nacos 接口").closest(".test-trace-step")).toHaveClass("error");
    expect(screen.getByText((text) => text.includes("阿里云 AccessKey 鉴权未通过"))).toBeInTheDocument();
  });

  it("hides the previous connection test result after editing the tested session", async () => {
    apiMocks.testConnection.mockResolvedValueOnce({
      accessToken: "token",
      tokenTtl: 18000,
      globalAdmin: false,
    });
    renderManager();

    fireEvent.change(fieldByLabel("目标地址"), { target: { value: "http://first.example.com/nacos" } });
    fireEvent.click(screen.getByRole("button", { name: "连接测试" }));

    expect(await screen.findByText("连接测试成功")).toBeInTheDocument();

    fireEvent.change(fieldByLabel("目标地址"), { target: { value: "http://second.example.com/nacos" } });

    expect(screen.queryByText("连接测试成功")).not.toBeInTheDocument();
    expect(screen.queryByText("连接成功。")).not.toBeInTheDocument();
  });

  it("does not block a new connection test after editing the tested snapshot", async () => {
    let resolveFirst!: (value: { accessToken: string; tokenTtl: number; globalAdmin: boolean }) => void;
    apiMocks.testConnection
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce({ accessToken: "token-2", tokenTtl: 18000, globalAdmin: false });
    renderManager();

    fireEvent.change(fieldByLabel("目标地址"), { target: { value: "http://first.example.com/nacos" } });
    fireEvent.click(screen.getByRole("button", { name: "连接测试" }));
    expect(screen.getByRole("button", { name: /测试中/ })).toBeDisabled();

    fireEvent.change(fieldByLabel("目标地址"), { target: { value: "http://second.example.com/nacos" } });
    fireEvent.click(screen.getByRole("button", { name: "连接测试" }));

    expect(apiMocks.testConnection).toHaveBeenCalledTimes(2);
    expect(apiMocks.testConnection).toHaveBeenNthCalledWith(1, expect.objectContaining({ baseUrl: "http://first.example.com/nacos" }));
    expect(apiMocks.testConnection).toHaveBeenNthCalledWith(2, expect.objectContaining({ baseUrl: "http://second.example.com/nacos" }));

    resolveFirst({ accessToken: "token-1", tokenTtl: 18000, globalAdmin: true });
    await waitFor(() => expect(apiMocks.testConnection).toHaveBeenCalledTimes(2));
  });

  it("saves SSH tunnel settings with the connection", async () => {
    const onChange = vi.fn();
    renderManager(onChange);

    fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "ssh-dev" } });
    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "云上内网" } });
    fireEvent.change(screen.getByRole("combobox", { name: "连接方式" }), { target: { value: "ssh" } });
    fireEvent.change(fieldByLabel("SSH 服务器地址"), { target: { value: "jump.example.com" } });
    fireEvent.change(fieldByLabel("SSH 用户名"), { target: { value: "ops" } });
    fireEvent.change(fieldByLabel("SSH 密码"), { target: { value: "ssh-secret" } });

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith([
        expect.objectContaining({
          name: "ssh-dev",
          sourceName: "云上内网",
          sshConfig: expect.objectContaining({
            host: "jump.example.com",
            username: "ops",
            password: "ssh-secret",
          }),
        }),
      ]);
    });
    expect(screen.getByTitle("SSH 隧道配置")).toBeInTheDocument();
  });

  it("SSH 端口越界时行内报错、保存禁用并说明原因（R24）", () => {
    const onChange = vi.fn();
    renderManager(onChange);

    fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "ssh-dev" } });
    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "云上内网" } });
    fireEvent.change(screen.getByRole("combobox", { name: "连接方式" }), { target: { value: "ssh" } });
    fireEvent.change(fieldByLabel("SSH 服务器地址"), { target: { value: "jump.example.com" } });
    fireEvent.change(fieldByLabel("SSH 端口"), { target: { value: "999999" } });

    const portField = fieldByLabel("SSH 端口").closest("label")!;
    expect(within(portField).getByRole("alert")).toHaveTextContent("SSH 端口需在 1–65535 之间（当前 999999）");

    const save = screen.getByRole("button", { name: "保存" });
    expect(save).toBeDisabled();
    // disabled 按钮自己弹不出 title，原因必须挂在包裹它的 .btn-guard 上（R19）
    expect(save.closest(".btn-guard")).toHaveAttribute("title", "SSH 端口需在 1–65535 之间（当前 999999）");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("端口越界时「连接测试」同样被拦住并给出同一句理由（R24）", async () => {
    const onChange = vi.fn();
    renderManager(onChange);

    fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "ssh-dev" } });
    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "云上内网" } });
    fireEvent.change(screen.getByRole("combobox", { name: "连接方式" }), { target: { value: "ssh" } });
    fireEvent.change(fieldByLabel("SSH 服务器地址"), { target: { value: "jump.example.com" } });
    fireEvent.change(fieldByLabel("SSH 端口"), { target: { value: "999999" } });

    // 保存按钮点不动，这条可点路径才是拦截逻辑的真守卫；少了它，越界端口会直接发给后端。
    const testButton = screen.getByRole("button", { name: "连接测试" });
    expect(testButton).not.toBeDisabled();
    fireEvent.click(testButton);

    // 同一句话在输入框下方和结果条上各出现一次，这里只关心结果条那一份（证明拦截真的可见）。
    expect(await screen.findByText("SSH 端口需在 1–65535 之间（当前 999999）", { selector: ".test-msg-text" })).toBeInTheDocument();
    expect(apiMocks.testConnection).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("越界端口时回车提交也被 save() 的拦截兜住（R24）", () => {
    const onChange = vi.fn();
    renderManager(onChange);

    fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "ssh-dev" } });
    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "云上内网" } });
    fireEvent.change(fieldByLabel("目标地址"), { target: { value: "http://dev.example.com/nacos" } });
    fireEvent.change(screen.getByRole("combobox", { name: "连接方式" }), { target: { value: "ssh" } });
    fireEvent.change(fieldByLabel("SSH 服务器地址"), { target: { value: "jump.example.com" } });
    fireEvent.change(fieldByLabel("SSH 端口"), { target: { value: "999999" } });

    // 保存按钮 disabled 拦不住键盘：回车直接调 save()，这条路径才是那三行拦截的真守卫。
    fireEvent.keyDown(fieldByLabel("来源名称"), { key: "Enter" });

    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByText("SSH 端口需在 1–65535 之间（当前 999999）", { selector: ".test-msg-text" })).toBeInTheDocument();
  });

  it("SSH 端口填 0 不再被静默吞成 22（R24）", () => {
    const onChange = vi.fn();
    renderManager(onChange);

    fireEvent.change(screen.getByRole("combobox", { name: "连接方式" }), { target: { value: "ssh" } });
    fireEvent.change(fieldByLabel("SSH 服务器地址"), { target: { value: "jump.example.com" } });
    fireEvent.change(fieldByLabel("SSH 端口"), { target: { value: "0" } });

    expect(fieldByLabel("SSH 端口")).toHaveValue(0); // 旧写法 parseInt("0") || 22 会直接显示 22
    expect(screen.getByRole("button", { name: "保存为 SSH 配置档案" })).toBeDisabled();

    fireEvent.change(fieldByLabel("SSH 端口"), { target: { value: "2222" } });
    expect(screen.getByRole("button", { name: "保存为 SSH 配置档案" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "保存" })).not.toBeDisabled();
  });

  it("localizes the saved connection SSH badge title", () => {
    localStorage.setItem(
      "cs.connections",
      JSON.stringify([
        {
          id: "ssh-conn",
          name: "ssh-dev",
          sourceName: "Cloud Intranet",
          projectName: "Order Service",
          environmentName: "Development",
          baseUrl: "http://dev.example.com/nacos",
          username: "",
          password: "",
          defaultNamespace: "",
          sshConfig: {
            host: "jump.example.com",
            port: 22,
            username: "ops",
            authType: "password",
            password: "ssh-secret",
          },
        },
      ])
    );

    renderManager(vi.fn(), vi.fn(), "en-US");
    const listElEn = document.querySelector(".conn-list") as HTMLElement;
    fireEvent.click(within(listElEn).getByText("Order Service"));

    expect(screen.getByTitle("SSH Tunnel Config")).toBeInTheDocument();
    expect(screen.queryByTitle("SSH 隧道")).not.toBeInTheDocument();
  });

  it("saves inline SSH settings as a reusable profile and references it from the connection", async () => {
    const onChange = vi.fn();
    renderManager(onChange);

    fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "ssh-dev" } });
    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "云上内网" } });
    fireEvent.change(screen.getByRole("combobox", { name: "连接方式" }), { target: { value: "ssh" } });
    fireEvent.change(fieldByLabel("SSH 服务器地址"), { target: { value: "jump.example.com" } });
    fireEvent.change(fieldByLabel("SSH 用户名"), { target: { value: "ops" } });
    fireEvent.change(fieldByLabel("SSH 密码"), { target: { value: "ssh-secret" } });

    fireEvent.click(screen.getByRole("button", { name: "保存为 SSH 配置档案" }));

    expect(screen.getByText("SSH 配置档案已保存")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "SSH 配置档案" })).toHaveDisplayValue("ssh-dev (ops@jump.example.com:22)");

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    const saved = onChange.mock.calls[onChange.mock.calls.length - 1]?.[0][0];
    expect(saved).toEqual(
      expect.objectContaining({
        name: "ssh-dev",
        sourceName: "云上内网",
        sshProfileId: expect.stringMatching(/^ssh_/),
      })
    );
    expect(saved.sshConfig).toBeUndefined();
    expect(JSON.parse(localStorage.getItem("cs.sshProfiles") || "[]")).toEqual([
      expect.objectContaining({
        name: "ssh-dev",
        config: expect.objectContaining({
          host: "jump.example.com",
          username: "ops",
          password: "ssh-secret",
        }),
      }),
    ]);
  });

  it("saves Aliyun MSE Nacos AccessKey settings", async () => {
    const onChange = vi.fn();
    renderManager(onChange);

    fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "mse-dev" } });
    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "云上公网" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Nacos 类型" }), { target: { value: "aliyun-mse" } });
    fireEvent.change(fieldByLabel("目标地址"), { target: { value: "https://mse.example.com/nacos" } });
    fireEvent.change(fieldByLabel("AccessKey ID"), { target: { value: "ak-test" } });
    fireEvent.change(fieldByLabel("AccessKey Secret"), { target: { value: "sk-test" } });
    fireEvent.change(fieldByLabel("Security Token（可选）"), { target: { value: "sts-token" } });

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(onChange).toHaveBeenCalledWith([
      expect.objectContaining({
        name: "mse-dev",
        sourceName: "云上公网",
        distribution: "aliyun-mse",
        authType: "aliyun-aksk",
        baseUrl: "https://mse.example.com/nacos",
        accessKeyId: "ak-test",
        accessKeySecret: "sk-test",
        securityToken: "sts-token",
      }),
    ]);
  });

  it("requires local snapshot validation before saving a local source", async () => {
    const onChange = vi.fn();
    appApiMocks.validateLocalSnapshotDirectory.mockResolvedValueOnce({
      valid: true,
      path: "C:\\backup\\order-prod",
      message: "ok",
      configCount: 2,
      hasManifest: true,
      matchedMarkers: ["manifest.json"],
      checkedAt: "2026-06-29T00:00:00Z",
    });
    renderManager(onChange);

    fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "local-prod" } });
    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "本地快照" } });
    fireEvent.change(screen.getByRole("combobox", { name: "配置中心" }), {
      target: { value: "local" },
    });
    fireEvent.change(screen.getByPlaceholderText("输入或选择本地文件夹路径"), {
      target: { value: "C:\\backup\\order-prod" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(screen.getByText("请先校验本地快照目录，校验通过后再保存")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "校验目录" }));
    await waitFor(() => {
      expect(screen.getAllByText("目录有效，找到 2 个配置文件").length).toBeGreaterThan(0);
    });

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(onChange).toHaveBeenLastCalledWith([
      expect.objectContaining({
        name: "local-prod",
        sourceName: "本地快照",
        sourceType: "local-snapshot",
        localPath: "C:\\backup\\order-prod",
        forceLocalSnapshot: false,
        baseUrl: "C:\\backup\\order-prod",
        localValidation: expect.objectContaining({
          valid: true,
          configCount: 2,
        }),
      }),
    ]);
  });

  it("allows forcing a local snapshot folder when validation fails", async () => {
    const onChange = vi.fn();
    appApiMocks.validateLocalSnapshotDirectory.mockResolvedValueOnce({
      valid: false,
      path: "C:\\backup\\loose",
      message: "未找到快照清单或标准目录结构",
      configCount: 1,
      hasManifest: false,
      matchedMarkers: [],
      checkedAt: "2026-06-29T00:00:00Z",
    });
    renderManager(onChange);

    fireEvent.change(fieldByLabel("来源名称"), { target: { value: "临时本地目录" } });
    fireEvent.change(screen.getByRole("combobox", { name: "配置中心" }), {
      target: { value: "local" },
    });
    fireEvent.change(screen.getByPlaceholderText("输入或选择本地文件夹路径"), {
      target: { value: "C:\\backup\\loose" },
    });
    fireEvent.click(screen.getByRole("button", { name: "校验目录" }));
    await waitFor(() => {
      expect(screen.getAllByText("未找到快照清单或标准目录结构").length).toBeGreaterThan(0);
    });

    fireEvent.click(screen.getByLabelText("强制使用此目录"));
    expect(screen.getByText("目录校验不通过时仍允许保存。后续读取或对比可能失败，请确认目录结构可被识别。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(onChange).toHaveBeenLastCalledWith([
      expect.objectContaining({
        sourceName: "临时本地目录",
        sourceType: "local-snapshot",
        localPath: "C:\\backup\\loose",
        forceLocalSnapshot: true,
        localValidation: expect.objectContaining({
          valid: false,
          message: "未找到快照清单或标准目录结构",
        }),
      }),
    ]);
  });

  it("localizes local snapshot validation failures by backend code", async () => {
    appApiMocks.validateLocalSnapshotDirectory.mockResolvedValueOnce({
      valid: false,
      path: "C:\\backup\\loose",
      code: "missing_structure",
      message: "未找到快照清单或标准目录结构",
      configCount: 0,
      hasManifest: false,
      matchedMarkers: [],
      checkedAt: "2026-06-29T00:00:00Z",
    });
    renderManager(vi.fn(), vi.fn(), "en-US");

    fireEvent.change(screen.getByRole("combobox", { name: "Config Center" }), {
      target: { value: "local" },
    });
    fireEvent.change(screen.getByPlaceholderText("Enter or choose a local folder path"), {
      target: { value: "C:\\backup\\loose" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Validate" }));

    await waitFor(() => {
      expect(screen.getAllByText("Snapshot manifest or standard directory structure was not found").length).toBeGreaterThan(0);
    });
    expect(screen.queryByText("未找到快照清单或标准目录结构")).not.toBeInTheDocument();
  });

  it("localizes strict snapshot schema validation failures by backend code", async () => {
    appApiMocks.validateLocalSnapshotDirectory.mockResolvedValueOnce({
      valid: false,
      path: "C:\\backup\\broken",
      code: "missing_schema_fields",
      message: "metadata.json 缺少必要字段",
      configCount: 0,
      hasManifest: true,
      matchedMarkers: ["metadata.json"],
      schemaVersion: 1,
      layout: "confscope-v1",
      legacy: false,
      checkedAt: "2026-07-06T00:00:00Z",
    });
    renderManager(vi.fn(), vi.fn(), "en-US");

    fireEvent.change(screen.getByRole("combobox", { name: "Config Center" }), {
      target: { value: "local" },
    });
    fireEvent.change(screen.getByPlaceholderText("Enter or choose a local folder path"), {
      target: { value: "C:\\backup\\broken" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Validate" }));

    await waitFor(() => {
      expect(screen.getAllByText("metadata.json is missing required snapshot schema fields").length).toBeGreaterThan(0);
    });
    expect(screen.queryByText("metadata.json 缺少必要字段")).not.toBeInTheDocument();
  });

  it("validates automatically after choosing a local snapshot folder", async () => {
    appApiMocks.selectLocalSnapshotDirectory.mockResolvedValueOnce("C:\\backup\\picked-prod");
    appApiMocks.validateLocalSnapshotDirectory.mockResolvedValueOnce({
      valid: true,
      path: "C:\\backup\\picked-prod",
      message: "ok",
      configCount: 3,
      hasManifest: true,
      matchedMarkers: ["confscope.snapshot.json"],
      checkedAt: "2026-06-29T00:00:00Z",
    });
    renderManager();

    fireEvent.change(screen.getByRole("combobox", { name: "配置中心" }), {
      target: { value: "local" },
    });
    fireEvent.click(screen.getByRole("button", { name: "选择文件夹" }));

    await waitFor(() => {
      expect(appApiMocks.validateLocalSnapshotDirectory).toHaveBeenCalledWith("C:\\backup\\picked-prod");
    });
    expect(screen.getByPlaceholderText("输入或选择本地文件夹路径")).toHaveValue("C:\\backup\\picked-prod");
    expect(screen.getAllByText("目录有效，找到 3 个配置文件").length).toBeGreaterThan(0);
    expect(screen.getByText("C:\\backup\\picked-prod")).toBeInTheDocument();
  });

  describe("容器级 Enter 与输入法组合态（R11/R20）", () => {
    beforeEach(() => {
      localStorage.clear();
      apiMocks.listNamespaces.mockReset();
      apiMocks.listNamespaces.mockResolvedValue([]);
    });

    /** 按「包含某个选项」定位原生下拉，避免依赖字段标签的文案顺序。 */
    function selectByOptionText(root: ParentNode, optionText: string): HTMLSelectElement {
      const found = [...root.querySelectorAll<HTMLSelectElement>("select")].find((el) =>
        [...el.options].some((o) => o.text === optionText)
      );
      if (!found) throw new Error(`未找到包含选项「${optionText}」的下拉，用例前置条件失效`);
      return found;
    }

    /** 切到 SSH 连接方式 → 展开配置 → 认证方式改「密钥认证」，让私钥 textarea 出现在表单里。 */
    function openPrivateKeyField(): HTMLTextAreaElement {
      const form = document.querySelector(".conn-form") as HTMLElement;
      fireEvent.change(selectByOptionText(form, "通过 SSH 隧道"), { target: { value: "ssh" } });
      // 切到 SSH 时配置区已自动展开，只有收起状态才需要点一次标题
      if (!document.querySelector(".ssh-config")) {
        fireEvent.click(screen.getByRole("button", { name: /SSH 隧道配置/ }));
      }
      const section = document.querySelector(".ssh-config") as HTMLElement | null;
      if (!section) throw new Error("SSH 配置区未展开，用例前置条件失效");
      fireEvent.change(selectByOptionText(section, "密钥认证"), { target: { value: "key" } });
      const area = document.querySelector<HTMLTextAreaElement>("textarea.ssh-key");
      if (!area) throw new Error("私钥输入框未出现，用例前置条件失效");
      return area;
    }

    it("私钥 textarea 里回车保留换行，不会误触发保存", () => {
      renderManager();
      const area = openPrivateKeyField();
      area.focus();

      // fireEvent 返回 false 表示 defaultPrevented：回车必须留给浏览器换行
      expect(fireEvent.keyDown(area, { key: "Enter" })).toBe(true);
      expect(screen.queryByText("来源名称和目标地址不能为空")).not.toBeInTheDocument();
    });

    it("下拉与复选框上的回车也归元素自己，容器不再抢先提交", () => {
      renderManager();

      const providerSelect = document.querySelector<HTMLSelectElement>(".conn-form select")!;
      fireEvent.keyDown(providerSelect, { key: "Enter" });
      expect(screen.queryByText("来源名称和目标地址不能为空")).not.toBeInTheDocument();

      const checkbox = document.querySelector<HTMLInputElement>('.conn-form input[type="checkbox"]')!;
      fireEvent.keyDown(checkbox, { key: "Enter" });
      expect(screen.queryByText("来源名称和目标地址不能为空")).not.toBeInTheDocument();
    });

    it("单行输入框回车仍然等价于点保存（保留原便利行为）", () => {
      renderManager();

      fireEvent.keyDown(fieldByLabel("来源名称"), { key: "Enter" });

      expect(screen.getByText("来源名称和目标地址不能为空")).toBeInTheDocument();
    });

    it("输入法组合态在单行输入框回车只上屏候选词，不提交表单", () => {
      renderManager();
      const input = fieldByLabel("来源名称");

      fireEvent.keyDown(input, { key: "Enter", isComposing: true });
      fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });

      expect(screen.queryByText("来源名称和目标地址不能为空")).not.toBeInTheDocument();
    });

    it("输入法组合态不提交项目重命名，也不退出重命名", () => {
      const onChange = vi.fn();
      renderManager(onChange);
      saveConnection({ name: "prod-public", project: "订单系统", source: "云上公网" });

      const title = within(connectionList()).getByText("订单系统").closest(".conn-group-title") as HTMLElement;
      fireEvent.click(within(title).getByTitle("重命名项目"));
      const input = within(title).getByDisplayValue("订单系统") as HTMLInputElement;

      fireEvent.change(input, { target: { value: "交易平台" } });
      fireEvent.keyDown(input, { key: "Enter", isComposing: true });
      // 仍在重命名态、也没有提交
      expect(within(title).getByDisplayValue("交易平台")).toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalledWith([expect.objectContaining({ projectName: "交易平台" })]);

      fireEvent.keyDown(input, { key: "Escape", isComposing: true });
      expect(within(title).getByDisplayValue("交易平台")).toBeInTheDocument();

      fireEvent.keyDown(input, { key: "Enter" });
      expect(within(connectionList()).getByText("交易平台")).toBeInTheDocument();
    });

    it("重命名输入框里的 Esc 只退出重命名，不关整个连接管理面板（波37 R61）", () => {
      const { onChange, onClose } = renderManager();
      saveConnection({ name: "prod-public", project: "订单系统", source: "云上公网" });

      const title = within(connectionList()).getByText("订单系统").closest(".conn-group-title") as HTMLElement;
      fireEvent.click(within(title).getByTitle("重命名项目"));
      const input = within(title).getByDisplayValue("订单系统") as HTMLInputElement;

      fireEvent.change(input, { target: { value: "交易平台" } });
      fireEvent.keyDown(input, { key: "Escape" });

      // 面板以 overlay 优先级注册，输入框里裸写的 Esc 分支在捕获阶段就被吃掉：
      // 改前按这一次 Esc 会把整个连接管理关掉，重命名还留在半途。
      expect(onClose, "瞬时层没登记时 Esc 会穿透去关外层面板").not.toHaveBeenCalled();
      expect(within(title).queryByDisplayValue("交易平台")).not.toBeInTheDocument();
      expect(within(connectionList()).getByText("订单系统")).toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalledWith([expect.objectContaining({ projectName: "交易平台" })]);
    });
  });

  /*
   * 轮142 C：连接页与隧道档案页同一个根因——「迁移凭据」把值搬进系统库、本地只剩指针，
   * 而编辑入口从没读回来过，点开一条迁过的连接看到的是空密码/空 AK-SK。
   */
  describe("迁过凭据的连接回显与保存", () => {
    function pointer(field: string) {
      return {
        ref: `connection.seed-conn.${field}`,
        namespace: "connection",
        ownerId: "seed-conn",
        field,
        migratedAt: "2026-07-08T00:00:00.000Z",
        status: "stored",
        storage: "credential-manager",
      };
    }

    function seedMigratedConnection() {
      // authType 必须是 aliyun-aksk：AK/SK 两个输入框只在认证方式为 AK/SK 时渲染。
      localStorage.setItem(
        "cs.connections",
        JSON.stringify([
          {
            id: "seed-conn",
            name: "hz-core-01",
            projectName: "订单系统",
            environmentName: "生产",
            sourceName: "云上公网",
            provider: "nacos",
            baseUrl: "https://hz-core.example.com/nacos",
            username: "",
            password: "",
            authType: "aliyun-aksk",
            accessKeyId: "",
            accessKeySecret: "",
            defaultNamespace: "",
            secretRefs: { accessKeyId: pointer("accessKeyId"), accessKeySecret: pointer("accessKeySecret") },
          },
        ])
      );
      vaultMocks.ReadSecureSecret.mockImplementation(async (ref: { field: string }) =>
        ref.field === "accessKeyId" ? "AKIA-example" : "vault-secret-key"
      );
    }

    function storedConnections() {
      return JSON.parse(localStorage.getItem("cs.connections") || "[]");
    }

    async function openSeedConnection() {
      const listEl = connectionList();
      if (!listEl.querySelector(".conn-item")) fireEvent.click(within(listEl).getByText("订单系统"));
      const item = within(listEl).getByText("云上公网").closest(".conn-item") as HTMLElement;
      await act(async () => {
        fireEvent.click(item);
      });
    }

    it("打开迁过的连接时从库里读回 AK/SK，并说清值来自哪里", async () => {
      seedMigratedConnection();
      renderManager(vi.fn());

      await openSeedConnection();

      expect(vaultMocks.ReadSecureSecret).toHaveBeenCalledWith({ namespace: "connection", ownerId: "seed-conn", field: "accessKeySecret" });
      expect(fieldByLabel("AccessKey Secret")).toHaveValue("vault-secret-key");
      expect(screen.getByText(/已从系统凭据库读回/)).toBeInTheDocument();
      expect(screen.getByText(/保存在系统凭据库中，本地数据文件里不写明文/)).toBeInTheDocument();
    });

    it("只改备注保存：本地数据里不出现明文，指针原样留着", async () => {
      seedMigratedConnection();
      renderManager(vi.fn());

      await openSeedConnection();
      fireEvent.change(fieldByLabel("备注（可选）"), { target: { value: "换了个名字" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
      });

      expect(vaultMocks.WriteSecureSecret).not.toHaveBeenCalled();
      expect(localStorage.getItem("cs.connections") || "").not.toContain("vault-secret-key");
      const saved = storedConnections()[0];
      expect(saved.name).toBe("换了个名字");
      expect(saved.accessKeySecret).toBe("");
      expect(saved.secretRefs.accessKeySecret.ref).toBe("connection.seed-conn.accessKeySecret");
    });

    it("改过的 AK 写进库并把内联明文清掉", async () => {
      seedMigratedConnection();
      vaultMocks.WriteSecureSecret.mockResolvedValue({ storage: "credential-manager", valueSize: 14, verified: true });
      renderManager(vi.fn());

      await openSeedConnection();
      fireEvent.change(fieldByLabel("AccessKey ID"), { target: { value: "AKIA-rotated" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
      });

      expect(vaultMocks.WriteSecureSecret).toHaveBeenCalledWith(
        { namespace: "connection", ownerId: "seed-conn", field: "accessKeyId" },
        "AKIA-rotated"
      );
      const saved = storedConnections()[0];
      expect(saved.accessKeyId).toBe("");
      expect(localStorage.getItem("cs.connections") || "").not.toContain("AKIA-rotated");
    });

    it("库里条目没了就直说读不到，表单照常能改能存", async () => {
      seedMigratedConnection();
      vaultMocks.ReadSecureSecret.mockRejectedValue(new Error("secret not found"));
      renderManager(vi.fn());

      await openSeedConnection();

      expect(fieldByLabel("AccessKey Secret")).toHaveValue("");
      expect(screen.getByRole("alert")).toHaveTextContent("在系统凭据库里读不到，请重新填写后保存");
      expect(screen.getByRole("button", { name: "保存" })).toBeEnabled();
    });

    it("清空 AK 会删掉库条目并摘掉指针", async () => {
      seedMigratedConnection();
      renderManager(vi.fn());

      await openSeedConnection();
      fireEvent.change(fieldByLabel("AccessKey ID"), { target: { value: "" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
      });

      expect(vaultMocks.DeleteSecureSecret).toHaveBeenCalledWith({
        namespace: "connection",
        ownerId: "seed-conn",
        field: "accessKeyId",
      });
      expect(storedConnections()[0].secretRefs.accessKeyId).toBeUndefined();
    });

    it("复制件不带源记录的指针，凭据以明文进新草稿", async () => {
      seedMigratedConnection();
      const onChange = renderManager(vi.fn()).onChange;
      fireEvent.click(within(connectionList()).getByText("订单系统"));
      const item = within(connectionList()).getByText("云上公网").closest(".conn-item") as HTMLElement;

      await act(async () => {
        fireEvent.click(within(item).getByTitle("复制连接"));
      });
      expect(fieldByLabel("AccessKey Secret")).toHaveValue("vault-secret-key");

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
      });

      const savedList = onChange.mock.calls[onChange.mock.calls.length - 1][0];
      const copy = savedList.find((c: { id: string }) => c.id !== "seed-conn");
      expect(copy.secretRefs).toBeUndefined();
      expect(copy.accessKeySecret).toBe("vault-secret-key");
    });
  });
});

describe("服务发现基址", () => {
  it("默认与主地址相同：保存时 serviceBaseUrl 为空", async () => {
    const onChange = vi.fn();
    renderManager(onChange);
    await screen.findByText("已保存连接");
    fireEvent.click(screen.getByText("新增来源"));
    saveConnection({ name: "svc-base-default", project: "订单系统", environment: "开发", source: "云上公网" });
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    const saved = onChange.mock.calls.at(-1)?.[0] as Array<{ serviceBaseUrl?: string; name?: string }>;
    const conn = saved.find((item) => item.name === "svc-base-default");
    expect(conn).toBeTruthy();
    expect(conn?.serviceBaseUrl ?? "").toBe("");
  });

  it("选控制台 8080 时按主地址推导（丢掉 /nacos）", async () => {
    const onChange = vi.fn();
    renderManager(onChange);
    await screen.findByText("已保存连接");
    fireEvent.click(screen.getByText("新增来源"));
    fireEvent.change(fieldByLabel("目标地址"), { target: { value: "http://10.12.8.31:8848/nacos" } });
    fireEvent.change(controlByLabel("服务发现基址"), { target: { value: "console" } });
    saveConnection({ name: "svc-base-console", project: "订单系统", environment: "开发", source: "云上公网", baseUrl: "http://10.12.8.31:8848/nacos" });
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    const saved = onChange.mock.calls.at(-1)?.[0] as Array<{ serviceBaseUrl?: string; name?: string }>;
    const conn = saved.find((item) => item.name === "svc-base-console");
    expect(conn?.serviceBaseUrl).toBe("http://10.12.8.31:8080");
  });

  it("选自定义时出现输入框，填什么存什么", async () => {
    const onChange = vi.fn();
    renderManager(onChange);
    await screen.findByText("已保存连接");
    fireEvent.click(screen.getByText("新增来源"));
    fireEvent.change(controlByLabel("服务发现基址"), { target: { value: "custom" } });
    const input = screen.getByPlaceholderText("https://mse-xxx.aliyuncs.com/nacos") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "https://mse.example.com/nacos" } });
    saveConnection({ name: "svc-base-custom", project: "订单系统", environment: "开发", source: "云上公网" });
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    const saved = onChange.mock.calls.at(-1)?.[0] as Array<{ serviceBaseUrl?: string; name?: string }>;
    const conn = saved.find((item) => item.name === "svc-base-custom");
    expect(conn?.serviceBaseUrl).toBe("https://mse.example.com/nacos");
  });
});

describe("连接列表项目折叠与连接模糊搜索", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.spyOn(Math, "random").mockReturnValue(0.123456);
    vi.setSystemTime(new Date("2026-06-27T00:00:00Z"));
  });

  async function seedThreeConnections() {
    renderManager();
    const add = async (fields: { name: string; project: string; environment: string; source: string; baseUrl: string }) => {
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "新增来源" }));
        saveConnection(fields);
      });
      await screen.findByText(fields.source);
    };
    await add({ name: "dev-note", project: "订单系统", environment: "开发", source: "订单公网", baseUrl: "http://orders.example.com/nacos" });
    await add({ name: "prod-note", project: "订单系统", environment: "生产", source: "订单生产", baseUrl: "http://10.1.1.1:8848/nacos" });
    await add({ name: "test-note", project: "支付平台", environment: "测试", source: "支付测试", baseUrl: "http://pay-test.example.com/nacos" });
  }

  it("按项目折叠：折叠后隐藏该项目的环境与连接，再点展开恢复，其它项目不受影响", async () => {
    await seedThreeConnections();
    const list = connectionList();
    expect(list.querySelectorAll(".conn-item")).toHaveLength(3);

    const orderTitle = within(list).getByText("订单系统").closest(".conn-group-title") as HTMLElement;
    expect(within(orderTitle).getByText("2")).toBeInTheDocument();
    const collapseBtn = within(orderTitle).getByRole("button", { name: "折叠项目 订单系统" });
    expect(collapseBtn).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(collapseBtn);
    const expandBtn = within(orderTitle).getByRole("button", { name: "展开项目 订单系统" });
    expect(expandBtn).toHaveAttribute("aria-expanded", "false");
    expect(list.querySelectorAll(".conn-item")).toHaveLength(1);
    expect(within(list).queryByText("订单公网")).toBeNull();
    expect(within(list).queryByText("订单生产")).toBeNull();
    expect(within(list).getByText("支付测试")).toBeInTheDocument();

    fireEvent.click(expandBtn);
    expect(list.querySelectorAll(".conn-item")).toHaveLength(3);
    expect(within(list).getByText("订单公网")).toBeInTheDocument();
    expect(within(list).getByText("订单生产")).toBeInTheDocument();
  });

  it("连接模糊搜索：名称/项目/地址子串、散落字符与多关键词都能命中", async () => {
    await seedThreeConnections();
    const list = connectionList();
    const search = within(list).getByLabelText("搜索连接名称 / 项目 / 环境 / 地址");

    fireEvent.change(search, { target: { value: "支付测试" } });
    expect(list.querySelectorAll(".conn-item")).toHaveLength(1);
    expect(within(list).getByText("支付测试")).toBeInTheDocument();
    expect(within(list).queryByText("订单系统")).toBeNull();

    // 模糊：两个字符按顺序散落在名称里也算命中
    fireEvent.change(search, { target: { value: "付测" } });
    expect(list.querySelectorAll(".conn-item")).toHaveLength(1);
    expect(within(list).getByText("支付测试")).toBeInTheDocument();

    // 多关键词 AND：一个落在项目名，一个落在目标地址
    fireEvent.change(search, { target: { value: "订单 10.1.1" } });
    expect(list.querySelectorAll(".conn-item")).toHaveLength(1);
    expect(within(list).getByText("订单生产")).toBeInTheDocument();

    // 地址大小写不敏感
    fireEvent.change(search, { target: { value: "ORDERS.EXAMPLE" } });
    expect(list.querySelectorAll(".conn-item")).toHaveLength(1);
    expect(within(list).getByText("订单公网")).toBeInTheDocument();

    // 无匹配给空态，点重置恢复全部
    fireEvent.change(search, { target: { value: "definitely-no-match" } });
    expect(list.querySelectorAll(".conn-item")).toHaveLength(0);
    expect(within(list).getByText("没有匹配的连接")).toBeInTheDocument();
    fireEvent.click(within(list).getByRole("button", { name: "清空搜索条件" }));
    expect((search as HTMLInputElement).value).toBe("");
    expect(list.querySelectorAll(".conn-item")).toHaveLength(3);
  });

  it("搜索时临时展开命中项目，清空搜索后恢复原折叠状态", async () => {
    await seedThreeConnections();
    const list = connectionList();
    fireEvent.click(within(list).getByRole("button", { name: "折叠项目 订单系统" }));
    expect(list.querySelectorAll(".conn-item")).toHaveLength(1);

    const search = within(list).getByLabelText("搜索连接名称 / 项目 / 环境 / 地址");
    fireEvent.change(search, { target: { value: "订单" } });
    expect(list.querySelectorAll(".conn-item")).toHaveLength(2);
    expect(within(list).getByText("订单公网")).toBeInTheDocument();
    expect(within(list).getByText("订单生产")).toBeInTheDocument();
    // 搜索时折叠开关暂时收起（结果一律展开），不会偷偷改掉底层折叠状态
    expect(within(list).queryByRole("button", { name: "折叠项目 订单系统" })).toBeNull();
    expect(within(list).queryByRole("button", { name: "展开项目 订单系统" })).toBeNull();

    fireEvent.click(within(list).getByRole("button", { name: "清空搜索" }));
    expect(list.querySelectorAll(".conn-item")).toHaveLength(1);
    expect(within(list).getByRole("button", { name: "展开项目 订单系统" })).toBeEnabled();
  });

  it("项目文件夹默认全部折叠：只露出项目标题与数量，点标题或箭头才展开", () => {
    localStorage.setItem("cs.connections", JSON.stringify([
      { id: "c1", name: "订单开发", projectName: "订单系统", environmentName: "开发", sourceName: "云上公网", provider: "nacos", baseUrl: "http://orders.example.com/nacos", username: "", password: "", defaultNamespace: "" },
      { id: "c2", name: "订单生产", projectName: "订单系统", environmentName: "生产", sourceName: "云上内网", provider: "nacos", baseUrl: "http://10.0.0.8:8848/nacos", username: "", password: "", defaultNamespace: "" },
      { id: "c3", name: "支付测试", projectName: "支付平台", environmentName: "测试", sourceName: "支付测试", provider: "nacos", baseUrl: "http://pay.example.com/nacos", username: "", password: "", defaultNamespace: "" },
    ]));
    renderManager();
    const list = connectionList();
    expect(list.querySelectorAll(".conn-item")).toHaveLength(0);
    expect(list.querySelectorAll(".conn-env-group")).toHaveLength(0);
    expect(within(list).getByRole("button", { name: "展开项目 订单系统" })).toHaveAttribute("aria-expanded", "false");
    expect(within(list).getByRole("button", { name: "展开项目 支付平台" })).toHaveAttribute("aria-expanded", "false");

    // 点项目名称整行即可展开该项目，其它项目保持折叠
    fireEvent.click(within(list).getByText("订单系统"));
    expect(list.querySelectorAll(".conn-item")).toHaveLength(2);
    expect(within(list).getByText("云上公网")).toBeInTheDocument();
    expect(within(list).getByText("云上内网")).toBeInTheDocument();
    expect(within(list).queryByText("支付测试")).toBeNull();
    expect(within(list).getByRole("button", { name: "折叠项目 订单系统" })).toHaveAttribute("aria-expanded", "true");
    expect(within(list).getByRole("button", { name: "展开项目 支付平台" })).toHaveAttribute("aria-expanded", "false");

    // 再点标题收起；箭头按钮同样可以展开
    fireEvent.click(within(list).getByText("订单系统"));
    expect(list.querySelectorAll(".conn-item")).toHaveLength(0);
    fireEvent.click(within(list).getByRole("button", { name: "展开项目 支付平台" }));
    expect(list.querySelectorAll(".conn-item")).toHaveLength(1);
    expect(within(list).getByText("支付测试")).toBeInTheDocument();
  });
});
