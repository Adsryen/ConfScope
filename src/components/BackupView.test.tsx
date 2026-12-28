/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "../test/react";
import BackupView from "./BackupView";
import { clearViewState, readViewState, viewStateKeys } from "../lib/viewState";
import { I18nProvider } from "../i18n";
import type { Snapshot } from "../api/snapshot";
import { loadOperationHistory } from "../store/operationHistory";
import { formatBytes } from "../lib/formatBytes";
import { formatDateTime } from "../lib/formatDateTime";

vi.mock("../api/snapshot", () => ({
  listSnapshots: vi.fn(),
  deleteSnapshot: vi.fn(),
}));

vi.mock("../api/snapshotWebDAV", () => ({
  testSnapshotWebDAV: vi.fn(),
  listSnapshotWebDAVPackages: vi.fn(),
  uploadSnapshotWebDAVPackage: vi.fn(),
  importSnapshotWebDAVPackage: vi.fn(),
}));

vi.mock("../lib/snapshot", () => ({
  getSnapshotStats: vi.fn((snap: Snapshot) => ({
    totalConfigs: snap.configs.length,
    totalGroups: 1,
    totalNamespaces: 1,
    latestUpdateTime: null,
  })),
  formatSnapshotName: vi.fn((snap: Snapshot) => snap.name),
  formatTime: vi.fn((time: string) => time),
}));

vi.mock("../lib/errorCenter", () => ({
  reportError: vi.fn(),
}));

vi.mock("../lib/toast", () => ({
  toast: vi.fn(),
}));

describe("BackupView", () => {
  const mockSnapshots: Snapshot[] = [
    {
      id: "snap-1",
      path: "C:\\Users\\tester\\.confscope\\backups\\snap-1",
      name: "dev-nacos_public_20240101",
      description: "",
      createdAt: "2024-01-01T10:00:00Z",
      updatedAt: "2024-01-01T10:00:00Z",
      source: {
        connectionId: "conn-1",
        connectionName: "dev-nacos",
        namespace: "public",
        namespaceId: "public",
      },
      configs: [
        {
          dataId: "app.yaml",
          group: "DEFAULT_GROUP",
          content: "server:\n  port: 8080",
          configType: "yaml",
          updateTime: "2024-01-01 10:00:00",
        },
      ],
    },
  ];

  const renderWithI18n = (ui: React.ReactElement) => {
    return render(<I18nProvider>{ui}</I18nProvider>);
  };

  beforeEach(async () => {
    // 视图状态存在模块内存里（R27）：用例之间必须隔离
    clearViewState();
    localStorage.clear();
    localStorage.setItem("locale", "zh-CN");
    vi.clearAllMocks();
    const { listSnapshots } = await import("../api/snapshot");
    vi.mocked(listSnapshots).mockResolvedValue(mockSnapshots);
  });

  it("renders loading state", () => {
    renderWithI18n(<BackupView />);
    expect(screen.getByText("加载中…")).toBeDefined();
  });

  it("renders snapshots list after loading", async () => {
    renderWithI18n(<BackupView />);
    await waitFor(() => {
      expect(screen.queryByText("加载中…")).toBeNull();
    });
    // 快照名称出现在列表和详情中
    const nameElements = screen.getAllByText("dev-nacos_public_20240101");
    expect(nameElements.length).toBeGreaterThan(0);
  });

  it("shows empty state when no snapshots", async () => {
    const { listSnapshots } = await import("../api/snapshot");
    vi.mocked(listSnapshots).mockResolvedValue([]);

    renderWithI18n(<BackupView />);
    await waitFor(() => {
      expect(screen.getByText("暂无本地备份")).toBeDefined();
    });
  });

  it("shows snapshot detail when clicked", async () => {
    renderWithI18n(<BackupView />);
    await waitFor(() => {
      expect(screen.queryByText("加载中…")).toBeNull();
    });

    // 点击第一个快照项
    const items = screen.getAllByText("dev-nacos_public_20240101");
    items[0].click();

    await waitFor(() => {
      expect(screen.getByText("配置列表")).toBeDefined();
    });
    expect(screen.getByText("app.yaml")).toBeDefined();
  });

  it("快照行键盘可达：Tab 停得住，Enter 等价于点这一行（R61）", async () => {
    const { container } = renderWithI18n(<BackupView />);
    await waitFor(() => {
      expect(screen.queryByText("加载中…")).toBeNull();
    });

    const row = container.querySelector(".backup-item") as HTMLElement;
    // 行内还嵌着删除按钮，所以是 group 而不是 button（button 的子树会被无障碍树当装饰隐藏）
    expect(row).toHaveAttribute("role", "group");
    expect(row).toHaveAttribute("tabindex", "0");

    fireEvent.keyDown(row, { key: "Enter" });

    await waitFor(() => {
      expect(screen.getByText("配置列表")).toBeDefined();
    });
    expect(row).toHaveAttribute("aria-current", "true");
  });

  it("falls back source namespace display to namespaceId and then public", async () => {
    const { listSnapshots } = await import("../api/snapshot");
    vi.mocked(listSnapshots).mockResolvedValue([
      {
        ...mockSnapshots[0],
        id: "snap-namespace-id",
        name: "namespace-id-snapshot",
        source: {
          ...mockSnapshots[0].source,
          connectionName: "namespace-id-source",
          namespace: "",
          namespaceId: "tenant-a",
        },
      },
      {
        ...mockSnapshots[0],
        id: "snap-public",
        name: "public-fallback-snapshot",
        source: {
          ...mockSnapshots[0].source,
          connectionName: "public-source",
          namespace: "",
          namespaceId: "",
        },
      },
    ]);

    renderWithI18n(<BackupView />);

    expect((await screen.findAllByText("namespace-id-snapshot")).length).toBeGreaterThan(0);
    expect(
      screen.getAllByText((content) => content.includes("namespace-id-source") && content.includes("tenant-a")).length
    ).toBeGreaterThan(0);

    fireEvent.click(screen.getByText("public-fallback-snapshot"));

    await waitFor(() => {
      expect(screen.getAllByText((content) => content.includes("public-source") && content.includes("public")).length).toBeGreaterThan(0);
    });
  });

  it("shows error state on load failure", async () => {
    const { listSnapshots } = await import("../api/snapshot");
    vi.mocked(listSnapshots).mockRejectedValue(new Error("网络错误"));

    renderWithI18n(<BackupView />);
    await waitFor(() => {
      expect(screen.getByText("加载失败")).toBeDefined();
    });
  });

  it("navigates a snapshot config to DiffView with local snapshot metadata", async () => {
    const onNavigateToDiff = vi.fn();

    renderWithI18n(<BackupView onNavigateToDiff={onNavigateToDiff} />);

    const configList = await screen.findByText("配置列表");
    const detail = configList.closest(".backup-detail") as HTMLElement;
    fireEvent.click(within(detail).getByRole("button", { name: "与云端对比" }));

    expect(onNavigateToDiff).toHaveBeenCalledWith({
      snapshot: mockSnapshots[0],
      config: mockSnapshots[0].configs[0],
      sourceConnectionId: "conn-1",
      sourceConnectionName: "dev-nacos",
      snapshotPath: "C:\\Users\\tester\\.confscope\\backups\\snap-1",
      namespace: "",
      group: "DEFAULT_GROUP",
      dataId: "app.yaml",
    });
  });

  it("starts an apply plan from a snapshot config", async () => {
    const onStartApply = vi.fn();
    localStorage.setItem("locale", "en-US");

    renderWithI18n(<BackupView onStartApply={onStartApply} />);

    const configList = await screen.findByText("Config list");
    const detail = configList.closest(".backup-detail") as HTMLElement;
    fireEvent.click(within(detail).getByRole("button", { name: "Generate Change Plan" }));

    expect(onStartApply).toHaveBeenCalledWith({
      sourceType: "backup",
      scope: "config",
      source: {
        provider: "local",
        connectionId: "snapshot:snap-1",
        connectionName: "dev-nacos_public_20240101",
        namespace: "",
        label: "dev-nacos_public_20240101 / public",
      },
      target: {
        provider: "nacos",
        connectionId: "conn-1",
        connectionName: "dev-nacos",
        namespace: "",
        label: "dev-nacos / public",
      },
      items: [
        {
          provider: "nacos",
          connectionId: "conn-1",
          namespace: "",
          group: "DEFAULT_GROUP",
          dataId: "app.yaml",
          key: "__document",
          sourceRef: {
            provider: "local",
            connectionId: "snapshot:snap-1",
            namespace: "",
            group: "DEFAULT_GROUP",
            dataId: "app.yaml",
            key: "__document",
          },
          targetRef: {
            provider: "nacos",
            connectionId: "conn-1",
            namespace: "",
            group: "DEFAULT_GROUP",
            dataId: "app.yaml",
            key: "__document",
          },
        },
      ],
      rangeSummary: {
        count: 1,
        skippedCount: 0,
        riskLevel: "low",
        riskReasons: [],
      },
      origin: {
        mode: "backup",
        returnMode: "backup",
      },
    });
  });

  it("records snapshot delete as not rollbackable", async () => {
    const { deleteSnapshot } = await import("../api/snapshot");
    vi.mocked(deleteSnapshot).mockResolvedValue(undefined);

    renderWithI18n(<BackupView />);

    fireEvent.click(await screen.findByTitle("删除快照"));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));

    await waitFor(() => {
      expect(deleteSnapshot).toHaveBeenCalledWith("snap-1");
    });

    expect(loadOperationHistory()[0]).toMatchObject({
      type: "snapshot_delete",
      result: "success",
      connectionId: "conn-1",
      connectionName: "dev-nacos",
      namespace: "public",
      group: "*",
      dataId: "*",
      rollbackable: false,
      rollbackReason: "operationHistory.rollbackSnapshotOnly",
      resourceId: "snap-1",
      resourceName: "dev-nacos_public_20240101",
    });
  });

  it("saves and tests the independent snapshot WebDAV target", async () => {
    const snapshotWebDAV = await import("../api/snapshotWebDAV");
    vi.mocked(snapshotWebDAV.testSnapshotWebDAV).mockResolvedValue(undefined);
    localStorage.setItem("locale", "en-US");
    localStorage.setItem("cs.appDataBackup", JSON.stringify({ webdav: { url: "https://app.example.com" }, activities: [] }));

    renderWithI18n(<BackupView />);

    fireEvent.click(await screen.findByRole("button", { name: "Remote backup" }));
    fireEvent.change(screen.getByLabelText("WebDAV URL"), { target: { value: " https://dav.example.com " } });
    fireEvent.change(screen.getByLabelText("WebDAV username"), { target: { value: "ops" } });
    fireEvent.change(screen.getByLabelText("WebDAV password"), { target: { value: "dav-secret" } });
    fireEvent.change(screen.getByLabelText("Remote folder"), { target: { value: "snapshots" } });

    fireEvent.click(screen.getByRole("button", { name: "Save WebDAV target" }));
    fireEvent.click(screen.getByRole("button", { name: "Test WebDAV" }));

    await waitFor(() => expect(snapshotWebDAV.testSnapshotWebDAV).toHaveBeenCalled());
    expect(snapshotWebDAV.testSnapshotWebDAV).toHaveBeenCalledWith({
      enabled: true,
      url: "https://dav.example.com",
      username: "ops",
      password: "dav-secret",
      rootPath: "/snapshots",
    });
    expect(localStorage.getItem("cs.snapshotWebDAV")).toContain("dav-secret");
    expect(localStorage.getItem("cs.appDataBackup")).toContain("https://app.example.com");
  });

  it("clears migrated snapshot WebDAV password secret refs when a replacement password is saved", async () => {
    localStorage.setItem("locale", "en-US");
    localStorage.setItem(
      "cs.snapshotWebDAV",
      JSON.stringify({
        webdav: {
          enabled: true,
          url: "https://dav.example.com",
          username: "ops",
          password: "",
          rootPath: "/snapshots",
          passwordSecretRef: {
            namespace: "snapshot-webdav",
            ownerId: "default",
            field: "password",
            ref: "snapshot-webdav.default.password",
            migratedAt: "2026-07-08T00:00:00.000Z",
            status: "stored",
          },
        },
        activities: [],
      })
    );

    renderWithI18n(<BackupView />);

    fireEvent.click(await screen.findByRole("button", { name: "Remote backup" }));
    fireEvent.change(screen.getByLabelText("WebDAV password"), { target: { value: "replacement-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Save WebDAV target" }));

    const stored = JSON.parse(localStorage.getItem("cs.snapshotWebDAV") || "{}");
    expect(stored.webdav.password).toBe("replacement-secret");
    expect(stored.webdav.passwordSecretRef).toBeUndefined();
  });

  it("uploads and imports encrypted config snapshot packages without persisting package passwords", async () => {
    const { listSnapshots } = await import("../api/snapshot");
    const snapshotWebDAV = await import("../api/snapshotWebDAV");
    vi.mocked(snapshotWebDAV.uploadSnapshotWebDAVPackage).mockResolvedValue({
      name: "snap.cssnapshot",
      path: "/snapshots/snap.cssnapshot",
      size: 120,
      modifiedAt: "2026-07-08T08:00:00Z",
      snapshotId: "snap-1",
      snapshotName: "dev-nacos_public_20240101",
      provider: "nacos",
      connectionId: "conn-1",
      connectionName: "dev-nacos",
      configCount: 1,
      createdAt: "2024-01-01T10:00:00Z",
    });
    vi.mocked(snapshotWebDAV.listSnapshotWebDAVPackages).mockResolvedValue([
      {
        name: "snap.cssnapshot",
        path: "/snapshots/snap.cssnapshot",
        size: 120,
        modifiedAt: "2026-07-08T08:00:00Z",
        snapshotId: "snap-1",
        snapshotName: "dev-nacos_public_20240101",
        provider: "nacos",
        connectionId: "conn-1",
        connectionName: "dev-nacos",
        configCount: 1,
        createdAt: "2024-01-01T10:00:00Z",
      },
      {
        name: "app.csbackup",
        path: "/snapshots/app.csbackup",
        size: 10,
        modifiedAt: "2026-07-08T08:00:00Z",
        snapshotId: "",
        snapshotName: "",
        provider: "",
        connectionId: "",
        connectionName: "",
        configCount: 0,
        createdAt: "",
      },
    ]);
    vi.mocked(snapshotWebDAV.importSnapshotWebDAVPackage).mockResolvedValue({
      ...mockSnapshots[0],
      id: "snap-imported",
      remoteSnapshotId: "snap-1",
    });
    localStorage.setItem("locale", "en-US");

    renderWithI18n(<BackupView />);

    // 连接设置收进了「Remote backup」抽屉
    fireEvent.click(await screen.findByRole("button", { name: "Remote backup" }));
    fireEvent.change(screen.getByLabelText("WebDAV URL"), { target: { value: "https://dav.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Save WebDAV target" }));
    fireEvent.click(screen.getByRole("button", { name: "Close remote backup" }));
    // 上传时才在弹层里输入打包密码
    fireEvent.click(await screen.findByRole("button", { name: "Upload selected snapshot" }));
    fireEvent.change(screen.getByLabelText("Snapshot package password"), { target: { value: "package-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Start upload" }));

    await waitFor(() =>
      expect(snapshotWebDAV.uploadSnapshotWebDAVPackage).toHaveBeenCalledWith(expect.anything(), "snap-1", "package-pass")
    );
    expect(localStorage.getItem("cs.snapshotWebDAV")).not.toContain("package-pass");

    fireEvent.click(screen.getByRole("button", { name: "Remote backup" }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh remote snapshots" }));
    expect(await screen.findByText("snap.cssnapshot")).toBeInTheDocument();
    expect(screen.queryByText("app.csbackup")).toBeNull();

    // 导入是新的独立弹层，打包密码要重新输入
    fireEvent.click(screen.getByRole("button", { name: "Import snap.cssnapshot" }));
    fireEvent.change(screen.getByLabelText("Snapshot package password"), { target: { value: "package-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Start import" }));

    await waitFor(() =>
      expect(snapshotWebDAV.importSnapshotWebDAVPackage).toHaveBeenCalledWith(
        expect.anything(),
        "/snapshots/snap.cssnapshot",
        "package-pass"
      )
    );
    expect(vi.mocked(listSnapshots).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  // 轮67 R67-WP4：远端快照行原先是「1 个配置 · 2097152 字节 · Thu, 22 Oct 2026 09:42:16 GMT」，
  // 字节数没有量级、时间是服务器原始 RFC1123 串（英文月份 + GMT），两列都没法读。
  it("远端快照行按量级显示体积、按本机时间显示服务器时间", async () => {
    const snapshotWebDAV = await import("../api/snapshotWebDAV");
    vi.mocked(snapshotWebDAV.listSnapshotWebDAVPackages).mockResolvedValue([
      {
        name: "snap.cssnapshot",
        path: "/snapshots/snap.cssnapshot",
        size: 2097152,
        modifiedAt: "Thu, 22 Oct 2026 09:42:16 GMT",
        snapshotId: "snap-1",
        snapshotName: "dev-nacos_public_20240101",
        provider: "nacos",
        connectionId: "conn-1",
        connectionName: "dev-nacos",
        configCount: 1,
        createdAt: "2024-01-01T10:00:00Z",
      },
    ]);
    localStorage.setItem("locale", "en-US");
    localStorage.setItem(
      "cs.snapshotWebDAV",
      JSON.stringify({
        webdav: { enabled: true, url: "https://dav.example.com", username: "ops", password: "dav-secret", rootPath: "/snapshots" },
        activities: [],
      })
    );

    renderWithI18n(<BackupView />);

    fireEvent.click(await screen.findByRole("button", { name: "Remote backup" }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh remote snapshots" }));

    const meta = await screen.findByText(
      `nacos · 1 configs · ${formatBytes(2097152)} · ${formatDateTime("Thu, 22 Oct 2026 09:42:16 GMT")}`
    );
    expect(meta.textContent).toBe("nacos · 1 configs · 2.00 MB · 2026-10-22 17:42:16");
    expect(meta.textContent).not.toMatch(/2097152|GMT/);
  });

  it("切走再回来：选中的快照与列表滚动位置都还在（R27）", async () => {
    const { listSnapshots } = await import("../api/snapshot");
    const secondSnapshot: Snapshot = {
      ...mockSnapshots[0],
      id: "snap-2",
      name: "dev-nacos_public_20240102",
      configs: [
        {
          dataId: "gateway.yaml",
          group: "DEFAULT_GROUP",
          content: "server:\n  port: 9090",
          configType: "yaml",
          updateTime: "2024-01-02 10:00:00",
        },
      ],
    };
    vi.mocked(listSnapshots).mockResolvedValue([mockSnapshots[0], secondSnapshot]);

    const first = renderWithI18n(<BackupView />);
    await first.findByText("dev-nacos_public_20240102");
    const items = Array.from(first.container.querySelectorAll<HTMLElement>(".backup-item"));
    fireEvent.click(items[1]);
    await screen.findByText("gateway.yaml");
    expect(items[1].className).toContain("active");

    const list = first.container.querySelector(".backup-list") as HTMLElement;
    list.scrollTop = 220;
    fireEvent.scroll(list);
    expect(readViewState<Snapshot>("backup.selectedSnapshot")?.id).toBe("snap-2");
    expect(readViewState<number>("backup.scroll.list")).toBe(220);
    first.unmount();

    const second = renderWithI18n(<BackupView />);
    await second.findByText("gateway.yaml");
    const restoredItems = Array.from(second.container.querySelectorAll<HTMLElement>(".backup-item"));
    expect(restoredItems[1].className).toContain("active");
    expect((second.container.querySelector(".backup-list") as HTMLElement).scrollTop).toBe(220);
  });

  it("快照包密码不进记忆层，切回来要重输（R27）", async () => {
    const first = renderWithI18n(<BackupView />);
    // 加载完成后会自动选中第一个快照；打包密码只在「上传当前快照」弹层里出现
    fireEvent.click(await screen.findByRole("button", { name: "上传当前快照" }));
    const passwordInput = await screen.findByLabelText("快照包密码");
    fireEvent.change(passwordInput, { target: { value: "s3cret" } });
    expect(readViewState<Snapshot>("backup.selectedSnapshot")?.id).toBe("snap-1");

    const leaked = viewStateKeys().filter((key) => {
      const value = readViewState(key);
      const text = typeof value === "string" ? value : JSON.stringify(value);
      return text.includes("s3cret");
    });
    expect(leaked).toEqual([]);
    first.unmount();

    const second = renderWithI18n(<BackupView />);
    fireEvent.click(await screen.findByRole("button", { name: "上传当前快照" }));
    await second.findByLabelText("快照包密码");
    expect((second.container.querySelector(".backup-item") as HTMLElement).className).toContain("active");
    expect((screen.getByLabelText("快照包密码") as HTMLInputElement).value).toBe("");
  });

  // ── 快照列表排序：默认最新在前 + 搜索框旁的排序切换按钮 ──
  const makeSnapshot = (id: string, createdAt: string | undefined, overrides: Partial<Snapshot> = {}): Snapshot => ({
    ...mockSnapshots[0],
    id,
    name: `snapshot-${id}`,
    createdAt: createdAt as string,
    updatedAt: createdAt ?? "",
    ...overrides,
  });

  const listedNames = (container: HTMLElement): string[] =>
    Array.from(container.querySelectorAll<HTMLElement>(".backup-item .backup-item-name")).map((el) => el.textContent ?? "");

  const sortButton = () => screen.getByRole("button", { name: /点击切换为|switch to/i });

  it("默认按真实 createdAt 降序：乱序 fixture 最新在前，同时间稳定，非法/缺失时间沉底不崩", async () => {
    const { listSnapshots } = await import("../api/snapshot");
    const shuffled: Snapshot[] = [
      makeSnapshot("old", "2024-01-01T10:00:00Z"),
      makeSnapshot("tie-a", "2026-03-01T00:00:00Z"),
      makeSnapshot("invalid", "not-a-date"),
      makeSnapshot("newest", "2026-12-25T09:00:00+08:00"), // = 2026-12-25T01:00:00Z
      makeSnapshot("tie-b", "2026-03-01T00:00:00Z"),
      makeSnapshot("missing", ""),
    ];
    vi.mocked(listSnapshots).mockResolvedValue(shuffled);

    const { container } = renderWithI18n(<BackupView />);
    await waitFor(() => expect(screen.queryByText("加载中…")).toBeNull());

    expect(listedNames(container)).toEqual([
      "snapshot-newest",
      "snapshot-tie-a",
      "snapshot-tie-b",
      "snapshot-old",
      "snapshot-invalid",
      "snapshot-missing",
    ]);
    // 首次加载自动选中的是列表第一条（最新的一条），详情与之联动
    expect((container.querySelector(".backup-item") as HTMLElement).className).toContain("active");
    expect(readViewState<Snapshot>("backup.selectedSnapshot")?.id).toBe("newest");
    expect(screen.getByText("snapshot-newest", { selector: ".backup-detail-title" })).toBeDefined();
  });

  it("排序按钮在搜索框同一行：原生 button + 图标 + 动态 aria-label/title，反复点击最新↔最早", async () => {
    const { listSnapshots, deleteSnapshot } = await import("../api/snapshot");
    const shuffled: Snapshot[] = [
      makeSnapshot("old", "2024-01-01T10:00:00Z"),
      makeSnapshot("newest", "2026-12-25T01:00:00Z"),
      makeSnapshot("mid", "2025-06-15T12:00:00Z"),
    ];
    vi.mocked(listSnapshots).mockResolvedValue(shuffled);

    const { container } = renderWithI18n(<BackupView />);
    await waitFor(() => expect(screen.queryByText("加载中…")).toBeNull());
    expect(listedNames(container)).toEqual(["snapshot-newest", "snapshot-mid", "snapshot-old"]);

    const button = sortButton();
    // 与搜索框同一行（同一父容器）且是原生 type=button
    expect(button.tagName).toBe("BUTTON");
    expect(button).toHaveAttribute("type", "button");
    expect(button.parentElement?.className).toBe("backup-search-row");
    expect(button.parentElement?.querySelector('input[type="text"].backup-search-input')).not.toBeNull();
    // 按钮内是真实 SVG 图标且对读屏隐藏，可访问名来自 aria-label（不是只有 title）
    const icon = button.querySelector("svg.backup-sort-toggle-icon");
    expect(icon).not.toBeNull();
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon).toHaveAttribute("data-sort-icon", "arrow-down-wide-narrow");
    expect(button).toHaveAttribute("aria-label", "当前最新在前，点击切换为最早在前");
    expect(button).toHaveAttribute("title", "当前最新在前，点击切换为最早在前");
    expect(button).toHaveAttribute("aria-pressed", "false");
    expect(button).toHaveTextContent("最新在前");

    // 第一次点击：切到最早在前
    fireEvent.click(button);
    expect(listedNames(container)).toEqual(["snapshot-old", "snapshot-mid", "snapshot-newest"]);
    expect(button).toHaveAttribute("aria-label", "当前最早在前，点击切换为最新在前");
    expect(button).toHaveAttribute("title", "当前最早在前，点击切换为最新在前");
    expect(button).toHaveAttribute("aria-pressed", "true");
    expect(button.querySelector("svg.backup-sort-toggle-icon")).toHaveAttribute("data-sort-icon", "arrow-up-narrow-wide");
    expect(button).toHaveTextContent("最早在前");

    // 再点切回；连续反复多次仍两态交替
    for (let i = 0; i < 4; i += 1) {
      fireEvent.click(button);
      const newest = Boolean(button.getAttribute("aria-pressed") === "false");
      expect(listedNames(container)).toEqual(
        newest ? ["snapshot-newest", "snapshot-mid", "snapshot-old"] : ["snapshot-old", "snapshot-mid", "snapshot-newest"]
      );
      expect(button.querySelector("svg.backup-sort-toggle-icon")).toHaveAttribute(
        "data-sort-icon",
        newest ? "arrow-down-wide-narrow" : "arrow-up-narrow-wide"
      );
      expect(button).toHaveAttribute("aria-label", newest ? "当前最新在前，点击切换为最早在前" : "当前最早在前，点击切换为最新在前");
      expect(button).toHaveAttribute("aria-pressed", newest ? "false" : "true");
    }
    // 最后一次点击后应为最早在前
    expect(listedNames(container)).toEqual(["snapshot-old", "snapshot-mid", "snapshot-newest"]);

    // 排序只改展示：不重新拉取、不删除、不改 mock 数据源顺序、不把偏好写进 storage/视图状态
    expect(listSnapshots).toHaveBeenCalledTimes(1);
    expect(deleteSnapshot).not.toHaveBeenCalled();
    expect(shuffled.map((s) => s.id)).toEqual(["old", "newest", "mid"]);
    expect(readViewState("backup.sortOrder")).toBeUndefined();
    expect(localStorage.getItem("backup.sortOrder")).toBeNull();
  });

  it("搜索结果保持当前选定顺序，清空搜索恢复全量顺序；无匹配时按钮仍可用", async () => {
    const { listSnapshots } = await import("../api/snapshot");
    const shuffled: Snapshot[] = [
      makeSnapshot("mid", "2025-06-15T12:00:00Z", {
        name: "beta-mid",
        source: { ...mockSnapshots[0].source, connectionId: "conn-beta", connectionName: "beta-center" },
      }),
      makeSnapshot("old", "2024-01-01T10:00:00Z", {
        name: "alpha-old",
        source: { ...mockSnapshots[0].source, connectionId: "conn-alpha", connectionName: "alpha-center" },
      }),
      makeSnapshot("newest", "2026-12-25T01:00:00Z", {
        name: "alpha-newest",
        source: { ...mockSnapshots[0].source, connectionId: "conn-alpha", connectionName: "alpha-center" },
      }),
    ];
    vi.mocked(listSnapshots).mockResolvedValue(shuffled);

    const { container } = renderWithI18n(<BackupView />);
    await waitFor(() => expect(screen.queryByText("加载中…")).toBeNull());
    const search = screen.getByLabelText("搜索名称 / 来源连接 / 命名空间");
    const button = sortButton();

    // 默认最新在前；搜索 alpha → 过滤掉 beta，但保留当前降序
    expect(listedNames(container)).toEqual(["alpha-newest", "beta-mid", "alpha-old"]);
    fireEvent.change(search, { target: { value: "alpha" } });
    await waitFor(() => expect(listedNames(container)).toEqual(["alpha-newest", "alpha-old"]));

    // 搜索态下切到最早在前 → 命中项按升序
    fireEvent.click(button);
    await waitFor(() => expect(listedNames(container)).toEqual(["alpha-old", "alpha-newest"]));
    expect(button).toHaveAttribute("aria-label", "当前最早在前，点击切换为最新在前");

    // 改为搜索 beta → 只剩 mid；再切回最新在前
    fireEvent.change(search, { target: { value: "beta" } });
    await waitFor(() => expect(listedNames(container)).toEqual(["beta-mid"]));
    fireEvent.click(button);
    expect(listedNames(container)).toEqual(["beta-mid"]);
    expect(button).toHaveAttribute("aria-pressed", "false");

    // 无匹配：按钮仍保留可用，切换状态照常；清空搜索后恢复全量并按当前（最早在前）顺序展示
    fireEvent.change(search, { target: { value: "no-such-snapshot" } });
    expect(screen.getByText("没有匹配的快照")).toBeDefined();
    expect(listedNames(container)).toEqual([]);
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-pressed", "true");
    expect(button).toHaveAttribute("aria-label", "当前最早在前，点击切换为最新在前");
    fireEvent.click(screen.getByRole("button", { name: "清空搜索" }));
    await waitFor(() => expect(listedNames(container)).toEqual(["alpha-old", "beta-mid", "alpha-newest"]));
    expect((search as HTMLInputElement).value).toBe("");
    expect(button).toHaveAttribute("aria-pressed", "true");
  });

  it("用户切到最早在前后，刷新列表/删除后仍保持当前排序，不回退默认", async () => {
    const { listSnapshots, deleteSnapshot } = await import("../api/snapshot");
    const a = makeSnapshot("old", "2024-01-01T10:00:00Z");
    const b = makeSnapshot("mid", "2025-06-15T12:00:00Z");
    const c = makeSnapshot("newest", "2026-12-25T01:00:00Z");
    vi.mocked(listSnapshots).mockResolvedValueOnce([b, a, c]).mockResolvedValueOnce([c, a, b]).mockResolvedValueOnce([b, c]);
    vi.mocked(deleteSnapshot).mockResolvedValue(undefined);

    const { container } = renderWithI18n(<BackupView />);
    await waitFor(() => expect(screen.queryByText("加载中…")).toBeNull());
    expect(listedNames(container)).toEqual(["snapshot-newest", "snapshot-mid", "snapshot-old"]);

    fireEvent.click(sortButton());
    expect(listedNames(container)).toEqual(["snapshot-old", "snapshot-mid", "snapshot-newest"]);

    // 手动刷新后仍是最早在前
    fireEvent.click(screen.getByTitle("刷新"));
    await waitFor(() => expect(listSnapshots).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText("加载中…")).toBeNull());
    expect(listedNames(container)).toEqual(["snapshot-old", "snapshot-mid", "snapshot-newest"]);
    expect(sortButton()).toHaveAttribute("aria-pressed", "true");
    expect(sortButton().querySelector("svg")).toHaveAttribute("data-sort-icon", "arrow-up-narrow-wide");

    // 删除旧快照后列表更新，仍保持最早在前
    const oldRow = container.querySelectorAll<HTMLElement>(".backup-item")[0];
    fireEvent.click(within(oldRow).getByTitle("删除快照"));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(deleteSnapshot).toHaveBeenCalledWith("old"));
    await waitFor(() => expect(listedNames(container)).toEqual(["snapshot-mid", "snapshot-newest"]));
    expect(sortButton()).toHaveAttribute("aria-pressed", "true");
    expect(sortButton().querySelector("svg")).toHaveAttribute("data-sort-icon", "arrow-up-narrow-wide");
  });

  it("重新挂载回到默认最新在前，英文 locale 的按钮文案与 aria 同步", async () => {
    const { listSnapshots } = await import("../api/snapshot");
    const shuffled: Snapshot[] = [makeSnapshot("old", "2024-01-01T10:00:00Z"), makeSnapshot("newest", "2026-12-25T01:00:00Z")];
    vi.mocked(listSnapshots).mockResolvedValue(shuffled);
    localStorage.setItem("locale", "en-US");

    const first = renderWithI18n(<BackupView />);
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
    expect(listedNames(first.container)).toEqual(["snapshot-newest", "snapshot-old"]);
    const button = sortButton();
    expect(button).toHaveAttribute("aria-label", "Newest first — switch to oldest first");
    expect(button).toHaveTextContent("Newest first");
    fireEvent.click(button);
    expect(listedNames(first.container)).toEqual(["snapshot-old", "snapshot-newest"]);
    expect(button).toHaveAttribute("aria-label", "Oldest first — switch to newest first");
    expect(button).toHaveAttribute("title", "Oldest first — switch to newest first");
    expect(button).toHaveTextContent("Oldest first");
    first.unmount();

    const second = renderWithI18n(<BackupView />);
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
    expect(listedNames(second.container)).toEqual(["snapshot-newest", "snapshot-old"]);
    expect(sortButton()).toHaveAttribute("aria-label", "Newest first — switch to oldest first");
    expect(sortButton()).toHaveAttribute("aria-pressed", "false");
  });

  it("marks required snapshot WebDAV URL and package password with accessible asterisks and aria-required; optional WebDAV fields stay unmarked", async () => {
    localStorage.setItem("locale", "en-US");
    renderWithI18n(<BackupView />);
    fireEvent.click(await screen.findByRole("button", { name: "Remote backup" }));
    expect(screen.getByText(/Fields marked \* are required/)).toBeInTheDocument();
    const drawer = document.querySelector<HTMLElement>(".backup-drawer")!;
    const labelRootFor = (input: HTMLElement): HTMLElement => {
      const labelledBy = input.getAttribute("aria-labelledby");
      const root = labelledBy ? document.getElementById(labelledBy) : input.closest("label");
      expect(root, "input 缺少 label 关联").toBeTruthy();
      const markRoot = (root as HTMLElement).closest(".pwd-label") ?? (root as HTMLElement).closest("label") ?? root;
      return markRoot as HTMLElement;
    };
    const urlInput = screen.getByLabelText("WebDAV URL") as HTMLInputElement;
    expect(urlInput.getAttribute("aria-required")).toBe("true");
    const urlMark = labelRootFor(urlInput).querySelector<HTMLElement>(".field-required-mark")!;
    expect(urlMark.textContent).toBe("*");
    expect(urlMark.getAttribute("aria-hidden")).toBe("true");
    expect(urlMark.classList.contains("required-mark")).toBe(true);
    for (const label of ["WebDAV username", "WebDAV password", "Remote folder"]) {
      const input = screen.getByLabelText(label) as HTMLInputElement;
      expect(input.hasAttribute("aria-required"), `${label} 是可选字段，不应 aria-required`).toBe(false);
      expect(labelRootFor(input).querySelector(".field-required-mark"), `${label} 是可选字段，不应有 *`).toBeNull();
    }
    expect(drawer.querySelectorAll(".field-required-mark")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Close remote backup" }));
    fireEvent.click(await screen.findByRole("button", { name: "Upload selected snapshot" }));
    const packageInput = screen.getByLabelText("Snapshot package password") as HTMLInputElement;
    expect(packageInput.getAttribute("aria-required")).toBe("true");
    const packageMark = labelRootFor(packageInput).querySelector<HTMLElement>(".field-required-mark")!;
    expect(packageMark.textContent).toBe("*");
    expect(packageMark.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByText(/Fields marked \* are required/)).toBeInTheDocument();
  });
});
