/**
 * @vitest-environment jsdom
 */
import { fireEvent, render, screen, waitFor, within } from "../test/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import type { Connection } from "../store/connections";
import { createIgnoreKeyPreset, loadSettings, setGlobalDefaultIgnorePreset } from "../store/settings";
import { loadDiffViewPreferences } from "../store/diffPreferences";
import type { IgnoreKeyRule } from "../store/settings";
import DiffView from "./DiffView";
import { listAllConfigsBridge } from "../test/listAllConfigsBridge";

const apiMocks = vi.hoisted(() => ({
  listNamespaces: vi.fn(),
  listConfigs: vi.fn(),
  listAllConfigs: vi.fn(),
  getConfig: vi.fn(),
}));

vi.mock("../api/nacos", async () => {
  const actual = await vi.importActual<typeof import("../api/nacos")>("../api/nacos");
  return {
    ...actual,
    listNamespaces: apiMocks.listNamespaces,
    listConfigs: apiMocks.listConfigs,
    listAllConfigs: apiMocks.listAllConfigs,
    getConfig: apiMocks.getConfig,
  };
});

const toastMocks = vi.hoisted(() => ({ toast: vi.fn() }));

vi.mock("../lib/toast", async () => {
  const actual = await vi.importActual<typeof import("../lib/toast")>("../lib/toast");
  return {
    ...actual,
    toast: (...args: Parameters<typeof actual.toast>) => toastMocks.toast(...args),
  };
});

const LEFT_TEXT = [
  "spring:",
  "  datasource:",
  "    password: old-secret",
  "    url: jdbc:mysql://db-a/app",
  "  cache:",
  "    ttl: 10",
].join("\n");

const RIGHT_TEXT = [
  "spring:",
  "  datasource:",
  "    password: new-secret",
  "    url: jdbc:mysql://db-b/app",
  "  cache:",
  "    ttl: 20",
].join("\n");

const BASE_CONN: Connection = {
  id: "left",
  name: "dev",
  projectName: "Order",
  environmentName: "Development",
  sourceName: "LAN",
  sourceType: "nacos",
  provider: "nacos",
  distribution: "opensource",
  authType: "nacos-password",
  baseUrl: "http://dev.example.com/nacos",
  username: "nacos",
  password: "secret",
  defaultNamespace: "shared",
  defaultGroup: "DEFAULT_GROUP",
};

function connection(id: "left" | "right", patch: Partial<Connection> = {}): Connection {
  return {
    ...BASE_CONN,
    id,
    ...(id === "right"
      ? { name: "prod", environmentName: "Production", sourceName: "Cloud", baseUrl: "http://prod.example.com/nacos" }
      : {}),
    ...patch,
  };
}

function rule(id: string, pattern: string): IgnoreKeyRule {
  return { id, pattern, onlyDataId: "", reason: "", enabled: true };
}

function renderWithParams(connections: Connection[], dataId: string) {
  localStorage.setItem("locale", "zh-CN");
  return render(
    <I18nProvider>
      <DiffView
        connections={connections}
        initialParams={{
          leftConnId: "left",
          rightConnId: "right",
          left: { tenant: "shared", group: "DEFAULT_GROUP", dataId },
          right: { tenant: "shared", group: "DEFAULT_GROUP", dataId },
          autoCompare: true,
        }}
      />
    </I18nProvider>
  );
}

function presetOption(menu: HTMLElement, name: string): HTMLElement {
  const item = within(menu)
    .getAllByRole("menuitemradio")
    .find(
      (candidate) =>
        candidate.classList.contains("ignore-preset-option") &&
        candidate.querySelector(".ignore-preset-item-name")?.textContent === name
    );
  if (!item) throw new Error(`未找到预设选项：${name}`);
  return item;
}

function rightAddButton(key: string): HTMLButtonElement | undefined {
  return screen
    .queryAllByRole("button", { name: `将 ${key} 加入忽略预设` })
    .find((button) => button.closest('[data-gutter-side="right"]')) as HTMLButtonElement | undefined;
}

function statsEls(selector: string): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(selector));
}

const EMPTY_PAGE = {
  totalCount: 1,
  pageNumber: 1,
  pagesAvailable: 1,
  pageItems: [{ dataId: "app.yaml", group: "DEFAULT_GROUP", content: "", configType: "yaml" }],
};

describe("DiffView 忽略预设切换与行号加入当前预设", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("locale", "zh-CN");
    apiMocks.listNamespaces.mockReset();
    apiMocks.listConfigs.mockReset();
    apiMocks.listAllConfigs.mockReset();
    apiMocks.getConfig.mockReset();
    toastMocks.toast.mockReset();
    apiMocks.listAllConfigs.mockImplementation(listAllConfigsBridge(apiMocks.listConfigs));
    apiMocks.listNamespaces.mockResolvedValue([
      { namespace: "shared", namespaceShowName: "共享命名空间", configCount: 1, kind: 0 },
    ]);
    apiMocks.listConfigs.mockResolvedValue(EMPTY_PAGE);
    apiMocks.getConfig.mockImplementation(async (conn: Connection) => (conn.id === "left" ? LEFT_TEXT : RIGHT_TEXT));
  });

  it("自动模式按目标连接默认解析，手动切换后统计即时变化，跟随连接默认可恢复", async () => {
    const prod = createIgnoreKeyPreset({
      name: "生产通用",
      rules: [rule("rule-prod-password", "spring.datasource.password")],
    });
    const loose = createIgnoreKeyPreset({
      name: "预发宽松",
      rules: [rule("rule-loose-datasource", "spring.datasource.*")],
    });
    const globalBase = createIgnoreKeyPreset({
      name: "全局基础",
      rules: [rule("rule-global-cache", "spring.cache.*")],
    });
    expect(setGlobalDefaultIgnorePreset(globalBase.id)).toBe(true);
    // 目标（右）连接默认优先于来源（左）连接默认，也优先于全局默认。
    const conns = [
      connection("left", { defaultIgnorePresetId: loose.id }),
      connection("right", { defaultIgnorePresetId: prod.id }),
    ];

    renderWithParams(conns, "app.yaml");

    const trigger = await screen.findByRole("button", { name: "忽略键规则 · 生产通用（1）" });
    expect(trigger).toHaveAttribute("title", expect.stringContaining("来自目标连接「Production」"));
    expect(await screen.findByText("new-secret")).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector(".stat-mod")).toHaveTextContent("~2 修改"));
    expect(document.querySelector(".stat-ignored")).toHaveTextContent("已忽略 1 项（按无差异显示）");
    const ignoredBefore = statsEls(".diff-row.ignored").map((row) => row.textContent ?? "").join("\n");
    expect(ignoredBefore).toContain("password");
    expect(ignoredBefore).not.toContain("db-b/app");
    expect(ignoredBefore).not.toContain("ttl");
    expect(loadSettings().ignoreKeyRules.activePresetId).toBe("");
    // 自动解析只是展示/标注，不改写连接默认或全局默认；初始对比仍各取一次正文。
    expect(apiMocks.getConfig).toHaveBeenCalledTimes(2);
    const listAllCallsBeforeSwitch = apiMocks.listAllConfigs.mock.calls.length;

    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "当前忽略预设" });
    const autoItem = within(menu).getByRole("menuitemradio", { name: /跟随连接默认/ });
    expect(autoItem).toHaveAttribute("aria-checked", "true");
    fireEvent.click(presetOption(menu, "预发宽松"));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "忽略键规则 · 预发宽松（1）" })).toBeInTheDocument()
    );
    expect(loadSettings().ignoreKeyRules.activePresetId).toBe(loose.id);
    await waitFor(() => expect(document.querySelector(".stat-mod")).toHaveTextContent("~1 修改"));
    expect(document.querySelector(".stat-ignored")).toHaveTextContent("已忽略 2 项（按无差异显示）");
    const ignoredLoose = statsEls(".diff-row.ignored").map((row) => row.textContent ?? "").join("\n");
    expect(ignoredLoose).toContain("password");
    expect(ignoredLoose).toContain("db-b/app");
    expect(ignoredLoose).not.toContain("ttl");
    // 纯本地重算：切换预设不重新取正文或配置列表。
    expect(apiMocks.getConfig).toHaveBeenCalledTimes(2);
    expect(apiMocks.listAllConfigs).toHaveBeenCalledTimes(listAllCallsBeforeSwitch);

    fireEvent.click(screen.getByRole("button", { name: "忽略键规则 · 预发宽松（1）" }));
    const reopen = screen.getByRole("menu", { name: "当前忽略预设" });
    fireEvent.click(within(reopen).getByRole("menuitemradio", { name: /跟随连接默认/ }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "忽略键规则 · 生产通用（1）" })).toBeInTheDocument()
    );
    expect(loadSettings().ignoreKeyRules.activePresetId).toBe("");
    await waitFor(() => expect(document.querySelector(".stat-mod")).toHaveTextContent("~2 修改"));
    expect(document.querySelector(".stat-ignored")).toHaveTextContent("已忽略 1 项（按无差异显示）");
    expect(statsEls(".diff-row.ignored").map((row) => row.textContent ?? "").join("\n")).not.toContain("db-b/app");
  });

  it("保留显示/隐藏已忽略行的可见性开关，并即时同步到 DiffPanel", async () => {
    const prod = createIgnoreKeyPreset({
      name: "生产通用",
      rules: [rule("rule-prod-password", "spring.datasource.password")],
    });
    renderWithParams([connection("left"), connection("right", { defaultIgnorePresetId: prod.id })], "app.yaml");
    expect(await screen.findByText("new-secret")).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector(".diff-row.ignored")).not.toBeNull());

    const toggle = screen.getByRole("checkbox", { name: "显示已忽略的行（灰显为无差异）" }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    fireEvent.click(toggle);
    await waitFor(() => expect(document.querySelector(".diff-row.ignored")).toBeNull());
    expect(loadSettings().ignoreKeyRules.showIgnored).toBe(false);
    // 只是隐藏显示，忽略规则与统计口径不变。
    expect(document.querySelector(".stat-ignored")).toHaveTextContent("已忽略 1 项（按无差异显示）");
    expect(document.querySelector(".stat-mod")).toHaveTextContent("~2 修改");

    fireEvent.click(screen.getByRole("checkbox", { name: "显示已忽略的行（灰显为无差异）" }));
    await waitFor(() => expect(document.querySelector(".diff-row.ignored")).not.toBeNull());
    expect(loadSettings().ignoreKeyRules.showIgnored).toBe(true);
  });

  it("YAML 文本模式行号加入：默认写入当前生效预设的仅当前文件规则，全部配置为空 onlyDataId，重复尝试不追加", async () => {
    const prod = createIgnoreKeyPreset({ name: "生产通用", rules: [] });
    const leftDefault = createIgnoreKeyPreset({ name: "来源默认", rules: [] });
    // 保持自动模式：请求应落到解析出的目标连接默认预设，而不是新建/修改全局选择。
    const conns = [
      connection("left", { defaultIgnorePresetId: leftDefault.id }),
      connection("right", { defaultIgnorePresetId: prod.id }),
    ];
    renderWithParams(conns, "app.yaml");

    expect(await screen.findByRole("button", { name: "忽略键规则 · 生产通用（0）" })).toBeInTheDocument();
    expect(await screen.findByText("new-secret")).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector(".stat-mod")).toHaveTextContent("~3 修改"));
    expect(document.querySelector(".stat-ignored")).toBeNull();

    const getCallsBeforeAdd = apiMocks.getConfig.mock.calls.length;
    const listAllCallsBeforeAdd = apiMocks.listAllConfigs.mock.calls.length;
    expect(getCallsBeforeAdd).toBe(2);

    const passwordBtn = rightAddButton("spring.datasource.password");
    expect(passwordBtn).toBeTruthy();
    const passwordGutter = passwordBtn!.closest(".diff-gutter-with-action") as HTMLElement;
    const passwordLineNo = passwordGutter.getAttribute("data-line-no");
    expect(passwordLineNo).toBeTruthy();
    fireEvent.click(passwordBtn!);
    const addMenu = screen.getByRole("menu", { name: "加入忽略键规则" });
    expect(within(addMenu).getByText("spring.datasource.password")).toBeInTheDocument();
    expect(within(addMenu).getByText(/当前预设「生产通用」/)).toBeInTheDocument();
    fireEvent.click(within(addMenu).getByRole("menuitem", { name: "仅当前 dataId · 只忽略 app.yaml 中的此键" }));

    await waitFor(() => {
      const saved = loadSettings().ignoreKeyRules.presets.find((preset) => preset.id === prod.id);
      expect(saved?.rules).toEqual([
        expect.objectContaining({ pattern: "spring.datasource.password", onlyDataId: "app.yaml", reason: "", enabled: true }),
      ]);
    });
    await waitFor(() => expect(document.querySelector(".stat-mod")).toHaveTextContent("~2 修改"));
    expect(document.querySelector(".stat-ignored")).toHaveTextContent("已忽略 1 项（按无差异显示）");
    const firstIgnored = document.querySelector(".diff-row.ignored");
    expect(firstIgnored?.textContent).toContain("password");
    expect(firstIgnored?.classList.contains("modify")).toBe(false);
    expect(screen.getByRole("button", { name: "忽略键规则 · 生产通用（1）" })).toBeInTheDocument();
    expect(loadSettings().ignoreKeyRules.activePresetId).toBe("");
    expect(loadSettings().ignoreKeyRules.presets.find((preset) => preset.id === prod.id)?.rules).toHaveLength(1);
    expect(loadSettings().ignoreKeyRules.presets.find((preset) => preset.id === leftDefault.id)?.rules).toEqual([]);
    expect(toastMocks.toast).toHaveBeenCalledTimes(1);
    expect(toastMocks.toast).toHaveBeenLastCalledWith(
      "已将 spring.datasource.password 加入「生产通用」· 仅 app.yaml",
      "info"
    );
    expect(screen.queryByRole("menu", { name: "加入忽略键规则" })).toBeNull();

    // 重复添加同一键同一范围：gutter 已不给可用的 ＋；右键菜单点禁用项不会发出第二条 toast。
    const ignoredGutters = statsEls('.diff-gutter-with-action[data-gutter-side="right"]');
    const ignoredPasswordGutter = ignoredGutters.find(
      (gutter) => gutter.getAttribute("data-line-no") === passwordLineNo
    );
    expect(ignoredPasswordGutter?.querySelector(".diff-gutter-add")).toBeNull();
    fireEvent.contextMenu(ignoredPasswordGutter!, { clientX: 90, clientY: 70 });
    const blockedMenu = screen.getByRole("menu", { name: "加入忽略键规则" });
    expect(within(blockedMenu).getByText("已在当前预设中")).toBeInTheDocument();
    const blockedScoped = within(blockedMenu).getByRole("menuitem", { name: "仅当前 dataId · 只忽略 app.yaml 中的此键" });
    expect(blockedScoped).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(blockedScoped);
    expect(toastMocks.toast).toHaveBeenCalledTimes(1);
    expect(loadSettings().ignoreKeyRules.presets.find((preset) => preset.id === prod.id)?.rules).toHaveLength(1);
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu", { name: "加入忽略键规则" })).toBeNull();

    // 另一条键选择「全部配置」：onlyDataId 为空串。
    const urlBtn = rightAddButton("spring.datasource.url");
    expect(urlBtn).toBeTruthy();
    const urlLineNo = urlBtn!.closest(".diff-gutter-with-action")?.getAttribute("data-line-no");
    fireEvent.click(urlBtn!);
    const allMenu = screen.getByRole("menu", { name: "加入忽略键规则" });
    expect(within(allMenu).getByText("spring.datasource.url")).toBeInTheDocument();
    fireEvent.click(within(allMenu).getByRole("menuitem", { name: "全部配置 · 所有 dataId 中的同一键名都按无差异" }));

    await waitFor(() => {
      const saved = loadSettings().ignoreKeyRules.presets.find((preset) => preset.id === prod.id);
      expect(saved?.rules).toEqual([
        expect.objectContaining({ pattern: "spring.datasource.password", onlyDataId: "app.yaml" }),
        expect.objectContaining({ pattern: "spring.datasource.url", onlyDataId: "", reason: "", enabled: true }),
      ]);
    });
    await waitFor(() => expect(document.querySelector(".stat-mod")).toHaveTextContent("~1 修改"));
    expect(document.querySelector(".stat-ignored")).toHaveTextContent("已忽略 2 项（按无差异显示）");
    const ignoredAll = statsEls(".diff-row.ignored").map((row) => row.textContent ?? "").join("\n");
    expect(ignoredAll).toContain("password");
    expect(ignoredAll).toContain("url");
    expect(ignoredAll).not.toContain("ttl");
    expect(screen.getByRole("button", { name: "忽略键规则 · 生产通用（2）" })).toBeInTheDocument();
    expect(loadSettings().ignoreKeyRules.activePresetId).toBe("");
    expect(toastMocks.toast).toHaveBeenCalledTimes(2);
    expect(toastMocks.toast).toHaveBeenLastCalledWith(
      "已将 spring.datasource.url 加入「生产通用」· 全部配置",
      "info"
    );

    // 同键再次尝试「全部配置」同样被已忽略态拦住，不追加规则或 toast。
    const ignoredUrlGutter = statsEls('.diff-gutter-with-action[data-gutter-side="right"]').find(
      (gutter) => gutter.getAttribute("data-line-no") === urlLineNo
    );
    expect(ignoredUrlGutter?.querySelector(".diff-gutter-add")).toBeNull();
    fireEvent.contextMenu(ignoredUrlGutter!, { clientX: 90, clientY: 70 });
    const duplicateAllMenu = screen.getByRole("menu", { name: "加入忽略键规则" });
    const blockedAll = within(duplicateAllMenu).getByRole("menuitem", { name: "全部配置 · 所有 dataId 中的同一键名都按无差异" });
    expect(blockedAll).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(blockedAll);
    expect(toastMocks.toast).toHaveBeenCalledTimes(2);
    expect(loadSettings().ignoreKeyRules.presets.find((preset) => preset.id === prod.id)?.rules).toHaveLength(2);

    // 加入/统计/行标注都是本地重算：没有重新取正文，也没有重新枚举配置列表。
    expect(apiMocks.getConfig).toHaveBeenCalledTimes(getCallsBeforeAdd);
    expect(apiMocks.listAllConfigs).toHaveBeenCalledTimes(listAllCallsBeforeAdd);
  });

  it("手动选中的预设是写入目标，行号加入后保持手动选择", async () => {
    const prod = createIgnoreKeyPreset({ name: "生产通用", rules: [] });
    const manual = createIgnoreKeyPreset({ name: "手工方案", rules: [] });
    renderWithParams([connection("left"), connection("right", { defaultIgnorePresetId: prod.id })], "app.yaml");
    expect(await screen.findByText("new-secret")).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector(".stat-mod")).toHaveTextContent("~3 修改"));

    fireEvent.click(screen.getByRole("button", { name: "忽略键规则 · 生产通用（0）" }));
    fireEvent.click(presetOption(screen.getByRole("menu", { name: "当前忽略预设" }), "手工方案"));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "忽略键规则 · 手工方案（0）" })).toBeInTheDocument()
    );
    expect(loadSettings().ignoreKeyRules.activePresetId).toBe(manual.id);

    const btn = rightAddButton("spring.datasource.password");
    expect(btn).toBeTruthy();
    fireEvent.click(btn!);
    const menu = screen.getByRole("menu", { name: "加入忽略键规则" });
    expect(within(menu).getByText(/当前预设「手工方案」/)).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "仅当前 dataId · 只忽略 app.yaml 中的此键" }));

    await waitFor(() =>
      expect(loadSettings().ignoreKeyRules.presets.find((preset) => preset.id === manual.id)?.rules).toEqual([
        expect.objectContaining({ pattern: "spring.datasource.password", onlyDataId: "app.yaml" }),
      ])
    );
    expect(loadSettings().ignoreKeyRules.presets.find((preset) => preset.id === prod.id)?.rules).toEqual([]);
    expect(loadSettings().ignoreKeyRules.activePresetId).toBe(manual.id);
    await waitFor(() => expect(document.querySelector(".stat-mod")).toHaveTextContent("~2 修改"));
    expect(screen.getByRole("button", { name: "忽略键规则 · 手工方案（1）" })).toBeInTheDocument();
  });

  it("批量对比：工具栏显示生效预设，行号加入落到选中项 dataId 并同步逐文件统计，不重取数据", async () => {
    const prod = createIgnoreKeyPreset({ name: "生产通用", rules: [] });
    renderWithParams([connection("left"), connection("right", { defaultIgnorePresetId: prod.id })], "");

    expect(await screen.findByRole("button", { name: "忽略键规则 · 生产通用（0）" })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "对比选中（1）" }));
    expect(await screen.findByText("已生成 1 个文件对比")).toBeInTheDocument();
    await waitFor(() => expect(rightAddButton("spring.datasource.password")).toBeTruthy());
    const navModBefore = document.querySelector(".batch-diff-nav-stats .stat-mod");
    expect(navModBefore).toHaveTextContent("~3 修改");

    const getCalls = apiMocks.getConfig.mock.calls.length;
    const listAllCalls = apiMocks.listAllConfigs.mock.calls.length;
    expect(getCalls).toBe(2);
    fireEvent.click(rightAddButton("spring.datasource.password")!);
    const menu = screen.getByRole("menu", { name: "加入忽略键规则" });
    expect(within(menu).getByText(/app\.yaml · 当前预设「生产通用」/)).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "仅当前 dataId · 只忽略 app.yaml 中的此键" }));

    await waitFor(() =>
      expect(loadSettings().ignoreKeyRules.presets.find((preset) => preset.id === prod.id)?.rules).toEqual([
        expect.objectContaining({ pattern: "spring.datasource.password", onlyDataId: "app.yaml" }),
      ])
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "忽略键规则 · 生产通用（1）" })).toBeInTheDocument()
    );
    await waitFor(() => expect(document.querySelector(".batch-diff-main .stat-ignored")).toHaveTextContent("已忽略 1 项（按无差异显示）"));
    expect(document.querySelector(".batch-diff-nav-stats .stat-mod")).toHaveTextContent("~2 修改");
    expect(document.querySelector(".batch-diff-main .stat-mod")).toHaveTextContent("~2 修改");
    const ignoredRows = statsEls(".batch-diff-main .diff-row.ignored").map((row) => row.textContent ?? "").join("\n");
    expect(ignoredRows).toContain("password");
    expect(ignoredRows).not.toContain("db-b/app");
    expect(apiMocks.getConfig).toHaveBeenCalledTimes(getCalls);
    expect(apiMocks.listAllConfigs).toHaveBeenCalledTimes(listAllCalls);
  });

  it.each(["lines", "key"] as const)("批量 %s 模式仍按当前预设标注并更新逐文件统计与行号候选", async (mode) => {
    localStorage.setItem(
      "cs.diffViewPreferences",
      JSON.stringify({
        selectedProject: "Order",
        mode,
        left: { connId: "left", tenant: "shared", dataId: "", group: "DEFAULT_GROUP", usesDefaultNamespace: false },
        right: { connId: "right", tenant: "shared", dataId: "", group: "DEFAULT_GROUP", usesDefaultNamespace: false },
      })
    );
    const prod = createIgnoreKeyPreset({
      name: "生产通用",
      rules: [rule("rule-prod-password", "spring.datasource.password")],
    });
    renderWithParams([connection("left"), connection("right", { defaultIgnorePresetId: prod.id })], "");

    expect(await screen.findByRole("button", { name: "忽略键规则 · 生产通用（1）" })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "对比选中（1）" }));
    expect(await screen.findByText("已生成 1 个文件对比")).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector(".batch-diff-main .stat-ignored")).toHaveTextContent("已忽略 1 项（按无差异显示）"));
    const ignoredRows = statsEls(".batch-diff-main .diff-row.ignored").map((row) => row.textContent ?? "").join("\n");
    if (mode === "lines") {
      // 忽略顺序整行：展示与标注的都是排序后的原始整行。
      expect(document.querySelector(".batch-diff-main .stat-mod")).toHaveTextContent("~2 修改");
      expect(document.querySelector(".batch-diff-nav-stats .stat-mod")).toHaveTextContent("~2 修改");
      expect(ignoredRows).toContain("password");
      expect(ignoredRows).not.toContain("ttl");
    } else {
      // 仅 Key：keysDoc 两侧键名本来就一致；忽略后显示为无差异，逐文件统计只剩真实差异 0。
      expect(document.querySelector(".batch-diff-main .diff-same")).toHaveTextContent("两侧内容完全一致");
      expect(document.querySelector(".batch-diff-nav-stats .stat-mod")).toHaveTextContent("~0 修改");
      expect(ignoredRows).toContain("spring.datasource.password");
      expect(ignoredRows).not.toContain("spring.cache.ttl");
    }
    // 有生效规则时仍保留未忽略行的键路径，gutter 可继续「加入当前预设」。
    expect(rightAddButton("spring.datasource.url")).toBeTruthy();
    expect(rightAddButton("spring.cache.ttl")).toBeTruthy();
    expect(rightAddButton("spring.datasource.password")).toBeUndefined();
  });

  it("行号菜单快速通配：*.password 按全部配置写入当前生效预设并即时灰显，不重新取数", async () => {
    const prod = createIgnoreKeyPreset({ name: "生产通用", rules: [] });
    const conns = [connection("left", { defaultIgnorePresetId: prod.id }), connection("right")];
    renderWithParams(conns, "app.yaml");
    expect(await screen.findByRole("button", { name: "忽略键规则 · 生产通用（0）" })).toBeInTheDocument();
    expect(await screen.findByText("new-secret")).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector(".stat-mod")).toHaveTextContent("~3 修改"));
    const callsBefore = apiMocks.getConfig.mock.calls.length;

    const passwordBtn = rightAddButton("spring.datasource.password");
    expect(passwordBtn).toBeTruthy();
    fireEvent.click(passwordBtn!);
    const menu = screen.getByRole("menu", { name: "加入忽略键规则" });
    expect(within(menu).getByText("快速通配")).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "spring.datasource.* · 当前父节点下所有键" })).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "*.password · 所有同名键都按无差异" }));

    await waitFor(() => {
      const saved = loadSettings().ignoreKeyRules.presets.find((preset) => preset.id === prod.id);
      expect(saved?.rules).toEqual([
        expect.objectContaining({ pattern: "*.password", onlyDataId: "", reason: "", enabled: true }),
      ]);
    });
    await waitFor(() => expect(document.querySelector(".stat-mod")).toHaveTextContent("~2 修改"));
    expect(document.querySelector(".stat-ignored")).toHaveTextContent("已忽略 1 项（按无差异显示）");
    expect(document.querySelector(".diff-row.ignored")?.textContent).toContain("password");
    expect(screen.getByRole("button", { name: "忽略键规则 · 生产通用（1）" })).toBeInTheDocument();
    expect(apiMocks.getConfig).toHaveBeenCalledTimes(callsBefore);
    expect(toastMocks.toast).toHaveBeenLastCalledWith("已将 *.password 加入「生产通用」· 全部配置", "info");
  });

  it("临时关闭忽略规则：预设与规则保持原样但不再忽略/统计，重新打开恢复，不重取数", async () => {
    const prod = createIgnoreKeyPreset({ name: "生产通用", rules: [rule("rule-prod-password", "*.password")] });
    const conns = [connection("left", { defaultIgnorePresetId: prod.id }), connection("right")];
    renderWithParams(conns, "app.yaml");
    expect(await screen.findByText("new-secret")).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector(".stat-mod")).toHaveTextContent("~2 修改"));
    expect(document.querySelector(".stat-ignored")).toHaveTextContent("已忽略 1 项（按无差异显示）");
    const callsBefore = apiMocks.getConfig.mock.calls.length;

    fireEvent.click(screen.getByRole("button", { name: "忽略键规则 · 生产通用（1）" }));
    const master = screen.getByRole("menuitemcheckbox", { name: /启用忽略规则/ });
    expect(master).toHaveAttribute("aria-checked", "true");
    fireEvent.click(master);
    await waitFor(() => expect(document.querySelector(".stat-ignored")).toBeNull());
    expect(document.querySelector(".stat-mod")).toHaveTextContent("~3 修改");
    expect(document.querySelector(".diff-row.ignored")).toBeNull();
    expect(screen.getByRole("button", { name: "忽略键规则 · 已关闭" })).toHaveClass("is-disabled");
    expect(apiMocks.getConfig).toHaveBeenCalledTimes(callsBefore);
    expect(loadSettings().ignoreKeyRules.presets.find((preset) => preset.id === prod.id)?.rules).toHaveLength(1);
    expect(loadSettings().ignoreKeyRules.presets.find((preset) => preset.id === prod.id)?.rules[0].enabled).toBe(true);

    // 菜单保持打开；再次点击总开关恢复忽略。
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /启用忽略规则/ }));
    await waitFor(() => expect(document.querySelector(".stat-ignored")).toHaveTextContent("已忽略 1 项（按无差异显示）"));
    expect(document.querySelector(".stat-mod")).toHaveTextContent("~2 修改");
    expect(screen.getByRole("button", { name: "忽略键规则 · 生产通用（1）" })).toBeInTheDocument();
    expect(apiMocks.getConfig).toHaveBeenCalledTimes(callsBefore);
  });

  it("注释处理三态：忽略纯注释行 / 含行尾注释后只按代码差异统计，灰显带标签，偏好持久化且不重取数", async () => {
    const leftText = ["# dev comment", "server:", "  port: 8080 # dev port", "  url: http://a/#frag"].join("\n");
    const rightText = ["# prod comment", "server:", "  port: 8080 # prod port", "  url: http://a/#frag"].join("\n");
    apiMocks.getConfig.mockImplementation(async (conn: Connection) => (conn.id === "left" ? leftText : rightText));
    renderWithParams([connection("left"), connection("right")], "app.yaml");
    expect((await screen.findAllByText("server:")).length).toBeGreaterThanOrEqual(2);
    await waitFor(() => expect(document.querySelector(".stat-mod")).toHaveTextContent("~2 修改"));
    const callsBefore = apiMocks.getConfig.mock.calls.length;

    const trigger = screen.getByRole("button", { name: "注释处理" });
    fireEvent.click(trigger);
    expect(screen.getByRole("menu", { name: "注释处理" })).toHaveTextContent("仅影响本次对比的差异判定");
    fireEvent.click(screen.getByRole("menuitemradio", { name: /忽略纯注释行/ }));
    await waitFor(() => expect(document.querySelector(".stat-mod")).toHaveTextContent("~1 修改"));
    expect(document.querySelector(".stat-ignored")).toHaveTextContent("已忽略 1 项（按无差异显示）");
    const ignoredPure = Array.from(document.querySelectorAll(".diff-row.ignored")).map((row) => row.textContent ?? "").join("\n");
    expect(ignoredPure).toContain("# dev comment");
    expect(ignoredPure).not.toContain("port: 8080");
    expect(document.querySelector('[data-ignore-kind="pure"] .diff-ignored-tag')).toHaveTextContent("注释");

    fireEvent.click(screen.getByRole("button", { name: "忽略注释 · 纯注释行" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /忽略注释（含行尾注释）/ }));
    await waitFor(() => expect(document.querySelector(".diff-same")).toHaveTextContent("两侧内容完全一致"));
    expect(document.querySelector(".stat-ignored")).toHaveTextContent("已忽略 2 项（按无差异显示）");
    const ignoredAll = Array.from(document.querySelectorAll(".diff-row.ignored")).map((row) => row.textContent ?? "").join("\n");
    expect(ignoredAll).toContain("# dev comment");
    expect(ignoredAll).toContain("port: 8080");
    expect(document.querySelector('[data-ignore-kind="inline"] .diff-ignored-tag')).toHaveTextContent("行尾注释");
    expect(screen.getByRole("button", { name: "忽略注释 · 含行尾注释" })).toHaveClass("is-active");
    await waitFor(() => expect(loadDiffViewPreferences().ignoreComments).toBe("all"));
    expect(apiMocks.getConfig).toHaveBeenCalledTimes(callsBefore);

    // 切回参与对比，真实差异与修改数恢复。
    fireEvent.click(screen.getByRole("button", { name: "忽略注释 · 含行尾注释" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /参与对比/ }));
    await waitFor(() => expect(document.querySelector(".stat-mod")).toHaveTextContent("~2 修改"));
    expect(document.querySelector(".diff-row.ignored")).toBeNull();
    expect(apiMocks.getConfig).toHaveBeenCalledTimes(callsBefore);
  });
});
