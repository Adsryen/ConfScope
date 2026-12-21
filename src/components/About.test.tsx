/**
 * @vitest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "../test/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { clearErrors, subscribeErrors, type AppErrorItem } from "../lib/errorCenter";
import About from "./About";
import { ARRIVE_FLASH_CLASS } from "../lib/arriveFlash";

const apiMocks = vi.hoisted(() => ({
  getAppInfo: vi.fn(),
  getFeedbackDiagnostics: vi.fn(),
  checkForUpdates: vi.fn(),
  downloadUpdate: vi.fn(),
  getDownloadProgress: vi.fn(),
  getUpdateInstallCommand: vi.fn(),
  launchUpdateInstaller: vi.fn(),
  listActiveSSHTunnels: vi.fn(),
  quitApplication: vi.fn(),
  revealDownloadedArtifact: vi.fn(),
  attachUpdateImage: vi.fn(),
}));

vi.mock("../api/app", () => apiMocks);

// 复制环境信息用的是全站唯一的 copyText。这里换成可控壳子，才测得出「挂载时有没有偷写剪贴板」——
// 真实现会在 jsdom 里走 textarea + execCommand 兜底，那条路点了什么都在动用户的内容。
const clipboardMocks = vi.hoisted(() => ({ copyText: vi.fn() }));
vi.mock("../lib/clipboard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/clipboard")>();
  return { ...actual, copyText: clipboardMocks.copyText };
});

// 交接闸门要看「本地数据是否已落盘」，真实现会在 jsdom 里因为拿不到绑定而恒返回 false，
// 那样每个用例都被判成忙碌，测的就不是闸门而是环境了。
const docMocks = vi.hoisted(() => ({ pushAppDataDocument: vi.fn() }));
vi.mock("../lib/appDataDoc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/appDataDoc")>();
  return { ...actual, pushAppDataDocument: docMocks.pushAppDataDocument };
});

// 闸门出口走的是 api/nacos 的 closeTunnelAndWait（清缓存 + 等 Go 侧确认隧道已摘）。
// 真实现要碰 wails 绑定，jsdom 里只会以「拿不到绑定」失败，测不到闸门本身。
const nacosMocks = vi.hoisted(() => ({ closeTunnelAndWait: vi.fn() }));
vi.mock("../api/nacos", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/nacos")>();
  return { ...actual, closeTunnelAndWait: nacosMocks.closeTunnelAndWait };
});

const taskMocks = vi.hoisted(() => ({ listTasks: vi.fn() }));
vi.mock("../lib/taskmanager", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/taskmanager")>();
  return {
    ...actual,
    getTaskManager: () => ({ ...actual.getTaskManager(), listTasks: taskMocks.listTasks }),
  };
});

const PROXY = { httpProxy: "http://127.0.0.1:7890", httpsProxy: "http://127.0.0.1:7890", noProxy: "localhost,127.0.0.1" };

function writeSettings(lastCheckAt: string, skipVersion = "") {
  localStorage.setItem(
    "cs.settings",
    JSON.stringify({
      proxy: PROXY,
      update: { skipVersion, lastCheckAt },
      compare: { sortConnections: true, sortNamespaces: true },
    })
  );
}

/**
 * 连接列表播种：隧道闸门要把 Go 侧隧道表里的内部 ID 翻成人能读的连接名，
 * 靠的就是这一份（src/store/connections.ts 的存储键 cs.connections）。
 */
function writeConnections() {
  localStorage.setItem(
    "cs.connections",
    JSON.stringify([
      {
        id: "tunnel-a",
        name: "本地 Nacos",
        projectName: "演示项目",
        environmentName: "开发环境",
        sourceName: "本地 Nacos",
        baseUrl: "http://127.0.0.1:8848/nacos",
        username: "",
        password: "",
        defaultNamespace: "",
      },
      {
        id: "tunnel-b",
        name: "生产 MSE",
        projectName: "演示项目",
        environmentName: "生产环境",
        sourceName: "生产 MSE",
        baseUrl: "https://mse.example/nacos",
        username: "",
        password: "",
        defaultNamespace: "",
      },
    ])
  );
}

/**
 * 检查更新 → 自己点「下载并安装」。
 *
 * 轮152 起检查只报版本（谁触发都一样），下载与否由用户决定；只关心后半段的用例
 * （交接面板、忙碌闸门、安装命令）用这个 helper 把两步串起来，别各写一遍。
 */
async function checkThenDownload() {
  fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
  fireEvent.click(await screen.findByRole("button", { name: /^下载并安装/ }));
}

/** Windows 安装版走到「下载完成」的交接面板，返回那颗「退出并安装」。 */
async function readyInstallerHandoff(artifactPath = "C:\\Temp\\ConfScope-Setup.exe") {
  disableAutoUpdateCheck();
  apiMocks.checkForUpdates.mockResolvedValue(
    checkResult({ platformKey: "windows-amd64-installer", handoff: "installer" })
  );
  apiMocks.downloadUpdate.mockResolvedValue(artifactPath);
  renderAbout();
  await screen.findByText("v1.0.0");
  await checkThenDownload();
  return screen.findByRole("button", { name: "退出并安装" });
}

/** 上次检查时间写「刚刚」：进页面时的被动自动检查不会跑，用例自己点。 */
function disableAutoUpdateCheck() {
  writeSettings(new Date().toISOString());
}

/** 上次检查时间写 7 小时前：触发「距上次检查 > 6 小时」的被动自动检查。 */
function enableAutoUpdateCheck() {
  writeSettings(new Date(Date.now() - 7 * 3600000).toISOString());
}

/**
 * Go 侧反馈事实的基线读数（Windows 安装版那一档）。
 * 用例只改自己关心的字段，形状与 internal/app.FeedbackDiagnostics 保持五项一致。
 */
function feedbackFacts(overrides: Record<string, string> = {}) {
  return {
    version: "1.9.13",
    platform: "windows-amd64",
    runtimeMode: "installed",
    packageFormat: "",
    assetName: "confscope-windows-amd64-installer.exe",
    ...overrides,
  };
}

function baseAppInfo(version = "1.0.0") {
  return {
    name: "ConfScope",
    version,
    updateSources: [
      { name: "GitHub 官方", url: "https://github.example/update.json" },
      { name: "国内加速 1", url: "https://mirror.example/update.json" },
    ],
  };
}

/**
 * 更新清单的基线条目：platformKey/handoff/fileName/downgraded 是轮62 起前端唯一的分流依据，
 * 用例只改自己关心的那一个字段，其余保持「Windows 便携版」这一档。
 */
function checkResult(overrides: Record<string, unknown> = {}) {
  return {
    currentVersion: "1.0.0",
    latestVersion: "1.1.0",
    hasUpdate: true,
    sourceName: "国内加速 1",
    sourceUrl: "https://mirror.example/update.json",
    downloadUrl: "https://download.example/ConfScope.exe",
    releaseNotes: "支持检查更新",
    publishedAt: "2026-06-28T00:00:00Z",
    sha256: "abc",
    mandatory: false,
    checkedAt: "2026-06-28T00:00:00Z",
    error: "",
    platformKey: "windows-amd64",
    fileName: "ConfScope.exe",
    handoff: "reveal",
    downgraded: false,
    reason: "",
    ...overrides,
  };
}

function latestError(): AppErrorItem | undefined {
  let errors: AppErrorItem[] = [];
  const unsubscribe = subscribeErrors((items) => {
    errors = items;
  });
  unsubscribe();
  return errors[errors.length - 1];
}

/**
 * props 从组件签名取（不另抄一份形状）：到达高亮那组用例要按线上形态渲染——
 * App 里的关于页是 `embedded` 页面，不是弹层，焦点交接才不会被焦点陷阱掺和。
 */
function renderAbout(locale = "zh-CN", props: Parameters<typeof About>[0] = {}) {
  localStorage.setItem("locale", locale);
  return render(
    <I18nProvider>
      <About onClose={vi.fn()} {...props} />
    </I18nProvider>
  );
}

/** Wails 事件桥：About 优先用 EventsOn，测试用它把进度事件按剧本推进，不必等 300ms 轮询。 */
let progressHandler: ((progress: unknown) => void) | undefined;
function stubWailsRuntime() {
  (window as unknown as { runtime: Record<string, unknown> }).runtime = {
    EventsOn: (_name: string, cb: (progress: unknown) => void) => {
      progressHandler = cb;
    },
    EventsOff: () => {},
  };
}

function emitProgress(progress: unknown) {
  progressHandler?.(progress);
}

/** 挂起的下载：让用例能停在「下完了但还没校验」这一档上。 */
function deferredDownload() {
  let resolve!: (path: string) => void;
  const promise = new Promise<string>((r) => {
    resolve = r;
  });
  apiMocks.downloadUpdate.mockReturnValue(promise);
  return { resolve };
}

describe("About", () => {
  beforeEach(() => {
    localStorage.clear();
    clearErrors();
    for (const fn of Object.values(apiMocks)) fn.mockReset();
    taskMocks.listTasks.mockReset();
    docMocks.pushAppDataDocument.mockReset();
    taskMocks.listTasks.mockReturnValue([]);
    docMocks.pushAppDataDocument.mockResolvedValue(true);

    apiMocks.getAppInfo.mockResolvedValue(baseAppInfo());
    clipboardMocks.copyText.mockReset();
    clipboardMocks.copyText.mockResolvedValue(true);
    apiMocks.getFeedbackDiagnostics.mockResolvedValue(feedbackFacts());
    apiMocks.checkForUpdates.mockResolvedValue(checkResult());
    apiMocks.downloadUpdate.mockResolvedValue("C:\\Temp\\ConfScope.exe");
    apiMocks.getDownloadProgress.mockResolvedValue({ downloaded: 0, total: 0, percent: 0, done: false, error: "" });
    apiMocks.getUpdateInstallCommand.mockResolvedValue('sudo apt install "/tmp/confscope.deb"');
    apiMocks.listActiveSSHTunnels.mockResolvedValue([]);
    apiMocks.launchUpdateInstaller.mockResolvedValue(undefined);
    apiMocks.quitApplication.mockResolvedValue(undefined);
    apiMocks.revealDownloadedArtifact.mockResolvedValue(undefined);
    apiMocks.attachUpdateImage.mockResolvedValue(undefined);
  });

  afterEach(() => {
    delete (window as unknown as { runtime?: Record<string, unknown> }).runtime;
    progressHandler = undefined;
    vi.restoreAllMocks();
  });

  it("检查更新只报版本与说明，下载与否由用户点", async () => {
    writeSettings("");
    stubWailsRuntime();

    renderAbout();

    expect(await screen.findByText("v1.0.0")).toBeInTheDocument();
    expect(screen.getByText("GitHub 官方")).toBeInTheDocument();
    expect(screen.getByText("国内加速 1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));

    await waitFor(() => {
      expect(apiMocks.checkForUpdates).toHaveBeenCalledWith({
        currentVersion: "1.0.0",
        sources: [
          { name: "GitHub 官方", url: "https://github.example/update.json" },
          { name: "国内加速 1", url: "https://mirror.example/update.json" },
        ],
        proxy: PROXY,
        // 预发布开关默认关：字段要出现在请求里，值必须是 false
        includePrerelease: false,
      });
    });

    // 轮152 的口径：查到就先摆出来（版本号、来源、说明），不代用户下载
    expect(await screen.findByText("发现新版本 v1.1.0")).toBeInTheDocument();
    expect(screen.getByText("支持检查更新")).toBeInTheDocument();
    expect(apiMocks.downloadUpdate).not.toHaveBeenCalled();

    // 用户决定要更新，才走下载：代理必须与检查同源（查得到却下不动就卡在这一步）
    fireEvent.click(screen.getByRole("button", { name: "下载并安装 v1.1.0" }));
    await waitFor(() => {
      expect(apiMocks.downloadUpdate).toHaveBeenCalledWith("https://download.example/ConfScope.exe", "abc", PROXY);
    });
    expect(await screen.findByText("下载完成，校验通过")).toBeInTheDocument();
    // 交接面板已经出现，就不该再留一颗「下载并安装」让人重复触发
    expect(screen.queryByRole("button", { name: "下载并安装 v1.1.0" })).not.toBeInTheDocument();
    expect(screen.getByText(/ConfScope.exe/)).toBeInTheDocument();
  });

  it("校验中不是假状态：进度到 100% 而 done 未到就停在 verifying", async () => {
    disableAutoUpdateCheck();
    stubWailsRuntime();
    const { resolve } = deferredDownload();

    renderAbout();
    await screen.findByText("v1.0.0");
    await checkThenDownload();

    await waitFor(() => expect(screen.getByRole("progressbar", { name: "下载中…" })).toBeInTheDocument());
    emitProgress({ downloaded: 10, total: 10, percent: 100, done: false, error: "" });

    expect(await screen.findByRole("progressbar", { name: "校验中…" })).toBeInTheDocument();
    expect(screen.queryByText("下载完成，校验通过")).not.toBeInTheDocument();
    expect(apiMocks.revealDownloadedArtifact).not.toHaveBeenCalled();

    // done 只在校验通过后由 Go 发出：它到了才允许交接
    emitProgress({ downloaded: 10, total: 10, percent: 100, done: true, error: "" });
    expect(await screen.findByText("下载完成，校验通过")).toBeInTheDocument();
    resolve("C:\\Temp\\ConfScope.exe");
  });

  it("下载进度报错就落回错误态并给出重试", async () => {
    disableAutoUpdateCheck();
    stubWailsRuntime();
    const { resolve } = deferredDownload();

    renderAbout();
    await screen.findByText("v1.0.0");
    await checkThenDownload();
    await waitFor(() => expect(screen.getByRole("progressbar", { name: "下载中…" })).toBeInTheDocument());

    emitProgress({ downloaded: 3, total: 10, percent: 30, done: false, error: "connection reset" });

    expect(await screen.findByText("connection reset")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
    resolve("C:\\Temp\\ConfScope.exe");
  });

  it("进页面被动自动检查只报有新版本，不偷跑下载流量", async () => {
    enableAutoUpdateCheck();

    renderAbout();

    await waitFor(() => {
      expect(apiMocks.checkForUpdates).toHaveBeenCalledWith(expect.objectContaining({ currentVersion: "1.0.0" }));
    });
    expect(await screen.findByText("发现新版本 v1.1.0")).toBeInTheDocument();
    expect(apiMocks.downloadUpdate).not.toHaveBeenCalled();
    // 一路走到底只属于显式按钮，被动检查时这一步交给用户
    expect(screen.getByRole("button", { name: "下载并安装 v1.1.0" })).toBeInTheDocument();
  });

  it("Linux 包管理器安装：交接面板摆出命令与复制，不给重启按钮", async () => {
    disableAutoUpdateCheck();
    apiMocks.checkForUpdates.mockResolvedValue(
      checkResult({
        platformKey: "linux-amd64-deb",
        handoff: "command",
        fileName: "confscope-amd64.deb",
        downloadUrl: "https://download.example/confscope-amd64.deb",
      })
    );
    apiMocks.downloadUpdate.mockResolvedValue("/tmp/confscope-amd64.deb");

    renderAbout();
    await screen.findByText("v1.0.0");
    await checkThenDownload();

    expect(await screen.findByText('sudo apt install "/tmp/confscope.deb"')).toBeInTheDocument();
    await waitFor(() => expect(apiMocks.getUpdateInstallCommand).toHaveBeenCalledWith("/tmp/confscope-amd64.deb"));
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "退出并安装" })).not.toBeInTheDocument();
    expect(apiMocks.quitApplication).not.toHaveBeenCalled();
  });

  it("命令取不到时说明要人工安装，而不是摆一条空命令", async () => {
    disableAutoUpdateCheck();
    apiMocks.checkForUpdates.mockResolvedValue(checkResult({ platformKey: "linux-amd64-rpm", handoff: "command" }));
    apiMocks.getUpdateInstallCommand.mockResolvedValue("");

    renderAbout();
    await screen.findByText("v1.0.0");
    await checkThenDownload();

    expect(await screen.findByText("未能生成安装命令，请在终端手动安装该文件。")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "复制" })).not.toBeInTheDocument();
  });

  it("Windows 安装版：忙碌闸门先拦住退出，三件事都空了才交给安装程序", async () => {
    disableAutoUpdateCheck();
    apiMocks.checkForUpdates.mockResolvedValue(
      checkResult({
        platformKey: "windows-amd64-installer",
        handoff: "installer",
        fileName: "confscope-windows-amd64-installer.exe",
        downloadUrl: "https://download.example/confscope-windows-amd64-installer.exe",
      })
    );
    apiMocks.downloadUpdate.mockResolvedValue("C:\\Temp\\confscope-installer.exe");

    renderAbout();
    await screen.findByText("v1.0.0");
    await checkThenDownload();

    const quitButton = await screen.findByRole("button", { name: "退出并安装" });

    // ① 还有任务在写远端配置：退出等于打断一次半截的变更
    taskMocks.listTasks.mockReturnValue([{ name: "批量写入配置", status: "running" }] as never);
    fireEvent.click(quitButton);
    expect(await screen.findByText("任务「批量写入配置」尚未结束")).toBeInTheDocument();
    expect(apiMocks.launchUpdateInstaller).not.toHaveBeenCalled();
    expect(apiMocks.quitApplication).not.toHaveBeenCalled();

    // ② 还有 SSH 隧道在线：连带断掉用户的端口转发。
    //    点名必须用人能读的连接名——内部 ID 甩在正文里用户认不出是哪条（1.9.8 实测）；
    //    连接已被删除的那条退回 ID，但要说清为什么只能给 ID。
    writeConnections();
    taskMocks.listTasks.mockReturnValue([]);
    apiMocks.listActiveSSHTunnels.mockResolvedValue(["tunnel-a", "tunnel-gone"]);
    fireEvent.click(quitButton);
    expect(
      await screen.findByText("仍有 2 条 SSH 隧道在线：演示项目 / 开发环境 / 本地 Nacos；tunnel-gone（这条连接已不在列表里）")
    ).toBeInTheDocument();
    expect(apiMocks.launchUpdateInstaller).not.toHaveBeenCalled();
    // 出口只在这条理由存在时给（任务/落盘那两条没有可代劳的动作，不给假按钮）
    expect(screen.getByRole("button", { name: "关闭这些隧道并继续" })).toBeInTheDocument();

    // ③ 主数据还没落盘：带着未写的改动退出就是吃掉最后一次变更
    apiMocks.listActiveSSHTunnels.mockResolvedValue([]);
    docMocks.pushAppDataDocument.mockResolvedValue(false);
    fireEvent.click(quitButton);
    expect(await screen.findByText("本地数据尚未写入磁盘，现在退出会丢掉最后一次变更")).toBeInTheDocument();
    expect(apiMocks.launchUpdateInstaller).not.toHaveBeenCalled();
    expect(apiMocks.quitApplication).not.toHaveBeenCalled();

    // ④ 都空了才走：先交给安装程序，再退出自己
    docMocks.pushAppDataDocument.mockResolvedValue(true);
    fireEvent.click(quitButton);
    await waitFor(() => expect(apiMocks.launchUpdateInstaller).toHaveBeenCalledWith("C:\\Temp\\confscope-installer.exe"));
    expect(apiMocks.quitApplication).toHaveBeenCalled();
    expect(
      apiMocks.launchUpdateInstaller.mock.invocationCallOrder[0] < apiMocks.quitApplication.mock.invocationCallOrder[0]
    ).toBe(true);
  });

  it("隧道挡住退出时给得出出口：关掉隧道后重走闸门，顺序一步不乱", async () => {
    writeConnections();
    // 第一次读隧道表是在线的；关掉后再读必须空了（Go 侧隧道表才是事实源）
    apiMocks.listActiveSSHTunnels.mockResolvedValueOnce(["tunnel-a", "tunnel-b"]).mockResolvedValue([]);
    nacosMocks.closeTunnelAndWait.mockResolvedValue(undefined);

    const quitButton = await readyInstallerHandoff();
    fireEvent.click(quitButton);
    expect(await screen.findByText("仍有 2 条 SSH 隧道在线：演示项目 / 开发环境 / 本地 Nacos；演示项目 / 生产环境 / 生产 MSE")).toBeInTheDocument();
    // 内部 ID 不再进正文（要抄的话 title 里还在）
    expect(screen.queryByText(/tunnel-a/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "关闭这些隧道并继续" }));

    await waitFor(() => expect(nacosMocks.closeTunnelAndWait).toHaveBeenCalledWith("tunnel-a"));
    expect(nacosMocks.closeTunnelAndWait).toHaveBeenCalledWith("tunnel-b");
    // 关完不是终点：必须重跑同一套硬顺序（任务 → 落盘 → 交给安装程序 → 退出）
    await waitFor(() => expect(apiMocks.launchUpdateInstaller).toHaveBeenCalledWith("C:\\Temp\\ConfScope-Setup.exe"));
    expect(apiMocks.quitApplication).toHaveBeenCalled();
    expect(screen.queryByText("仍有操作在进行中，已阻止退出：")).not.toBeInTheDocument();
    expect(
      nacosMocks.closeTunnelAndWait.mock.invocationCallOrder[0] < docMocks.pushAppDataDocument.mock.invocationCallOrder[0]
    ).toBe(true);
    expect(
      docMocks.pushAppDataDocument.mock.invocationCallOrder[0] < apiMocks.launchUpdateInstaller.mock.invocationCallOrder[0]
    ).toBe(true);
  });

  it("隧道关不掉就停在闸门上报底层原因，绝不假装继续退出", async () => {
    writeConnections();
    nacosMocks.closeTunnelAndWait.mockRejectedValue(new Error("tunnel stop refused"));

    const quitButton = await readyInstallerHandoff();
    apiMocks.listActiveSSHTunnels.mockResolvedValue(["tunnel-a"]);
    fireEvent.click(quitButton);

    expect(await screen.findByText("仍有 1 条 SSH 隧道在线：演示项目 / 开发环境 / 本地 Nacos")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭这些隧道并继续" }));

    expect(await screen.findByText(/tunnel stop refused/)).toBeInTheDocument();
    expect(apiMocks.quitApplication).not.toHaveBeenCalled();
    expect(apiMocks.launchUpdateInstaller).not.toHaveBeenCalled();
  });

  it("关隧道要等 Go 侧确认摘掉后才重跑闸门，不等就会演成「点了没反应」", async () => {
    writeConnections();
    // 停机确认悬着不返回：这一档只有真等下去才测得出来（桥与 Go 都是同步摘表，测不到这个时序）
    let settleStop!: () => void;
    nacosMocks.closeTunnelAndWait.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settleStop = resolve;
        })
    );
    apiMocks.listActiveSSHTunnels.mockResolvedValueOnce(["tunnel-a"]).mockResolvedValue([]);

    const quitButton = await readyInstallerHandoff();
    fireEvent.click(quitButton);
    expect(await screen.findByText("仍有 1 条 SSH 隧道在线：演示项目 / 开发环境 / 本地 Nacos")).toBeInTheDocument();
    const readsBefore = apiMocks.listActiveSSHTunnels.mock.calls.length;

    fireEvent.click(screen.getByRole("button", { name: "关闭这些隧道并继续" }));
    await waitFor(() => expect(nacosMocks.closeTunnelAndWait).toHaveBeenCalledWith("tunnel-a"));
    await new Promise((resolve) => setTimeout(resolve, 30));

    // 停机还没确认 ⇒ 闸门一条都不许重跑，更不能悄悄退出去
    expect(apiMocks.listActiveSSHTunnels.mock.calls.length, "隧道还没停确认就重读隧道表，等于关掉又报忙碌/点了没反应").toBe(readsBefore);
    expect(apiMocks.launchUpdateInstaller).not.toHaveBeenCalled();

    settleStop();
    await waitFor(() => expect(apiMocks.launchUpdateInstaller).toHaveBeenCalledWith("C:\\Temp\\ConfScope-Setup.exe"));
    expect(apiMocks.quitApplication).toHaveBeenCalled();
  });

  it("只有任务在跑时没有隧道可关，就不摆那颗关闭按钮", async () => {
    taskMocks.listTasks.mockReturnValue([{ name: "批量写入配置", status: "running" }] as never);

    const quitButton = await readyInstallerHandoff();
    fireEvent.click(quitButton);

    expect(await screen.findByText("任务「批量写入配置」尚未结束")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "关闭这些隧道并继续" })).not.toBeInTheDocument();
  });

  it("退出失败时把人工出路说清楚，不留「点了没反应」", async () => {
    disableAutoUpdateCheck();
    apiMocks.checkForUpdates.mockResolvedValue(checkResult({ handoff: "installer", platformKey: "windows-amd64-installer" }));
    apiMocks.launchUpdateInstaller.mockRejectedValue(new Error("installer blocked by policy"));

    renderAbout();
    await screen.findByText("v1.0.0");
    await checkThenDownload();

    fireEvent.click(await screen.findByRole("button", { name: "退出并安装" }));

    expect(await screen.findByText(/installer blocked by policy/)).toBeInTheDocument();
    expect(screen.getByText(/也可以自行退出应用后双击运行该安装程序。/)).toBeInTheDocument();
    expect(apiMocks.quitApplication).not.toHaveBeenCalled();
  });

  it("读不到隧道表时不拿它当理由，该交接照样交接", async () => {
    disableAutoUpdateCheck();
    apiMocks.checkForUpdates.mockResolvedValue(checkResult({ handoff: "installer", platformKey: "windows-amd64-installer" }));
    apiMocks.listActiveSSHTunnels.mockRejectedValue(new Error("no runtime"));

    renderAbout();
    await screen.findByText("v1.0.0");
    await checkThenDownload();
    fireEvent.click(await screen.findByRole("button", { name: "退出并安装" }));

    await waitFor(() => expect(apiMocks.launchUpdateInstaller).toHaveBeenCalled());
    expect(apiMocks.quitApplication).toHaveBeenCalled();
  });

  it("便携版出路把文件交给人工覆盖，绝不自替换二进制", async () => {
    disableAutoUpdateCheck();
    apiMocks.checkForUpdates.mockResolvedValue(
      checkResult({ handoff: "reveal", platformKey: "windows-amd64", downgraded: true, reason: "preferred-entry-missing:windows-amd64-installer" })
    );

    renderAbout();
    await screen.findByText("v1.0.0");
    await checkThenDownload();

    const reveal = await screen.findByRole("button", { name: "打开所在文件夹" });
    expect(screen.getByText(/请在文件夹里替换当前程序后重新启动。/)).toBeInTheDocument();
    // 首选条目缺失（旧 tag 没有安装包）必须说人话，而不是让用户自己猜为什么下的是 exe
    expect(screen.getByText(/已退回通用产物/)).toBeInTheDocument();

    fireEvent.click(reveal);
    await waitFor(() => expect(apiMocks.revealDownloadedArtifact).toHaveBeenCalledWith("C:\\Temp\\ConfScope.exe"));
    expect(apiMocks.quitApplication).not.toHaveBeenCalled();
    expect(apiMocks.launchUpdateInstaller).not.toHaveBeenCalled();
  });

  it("mac 出路给挂载镜像，不给命令也不给安装程序", async () => {
    disableAutoUpdateCheck();
    apiMocks.checkForUpdates.mockResolvedValue(
      checkResult({ platformKey: "darwin-arm64", handoff: "image", fileName: "ConfScope.dmg" })
    );
    apiMocks.downloadUpdate.mockResolvedValue("/tmp/ConfScope.dmg");

    renderAbout();
    await screen.findByText("v1.0.0");
    await checkThenDownload();

    const mount = await screen.findByRole("button", { name: "挂载镜像" });
    expect(screen.getByText(/拖进「应用程序」覆盖旧版本。/)).toBeInTheDocument();
    fireEvent.click(mount);
    await waitFor(() => expect(apiMocks.attachUpdateImage).toHaveBeenCalledWith("/tmp/ConfScope.dmg"));
    expect(screen.queryByRole("button", { name: "退出并安装" })).not.toBeInTheDocument();
  });

  it("清单里没有可用条目时不摆假下载按钮，直接给 Release 页出路", async () => {
    disableAutoUpdateCheck();
    apiMocks.checkForUpdates.mockResolvedValue(
      checkResult({
        platformKey: "none",
        handoff: "page",
        fileName: "",
        downloadUrl: "",
        sourceUrl: "https://github.com/Adsryen/ConfScope/releases/download/v1.1.0/update.json",
        reason: "no-asset-for-platform",
      })
    );
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    renderAbout();
    await screen.findByText("v1.0.0");
    // 点了「检查更新」也变不出一个不存在的产物：必须停在有新版本可读，而不是转圈或报错
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));

    expect(await screen.findByText("发现新版本 v1.1.0")).toBeInTheDocument();
    expect(apiMocks.downloadUpdate).not.toHaveBeenCalled();
    expect(screen.getByText(/清单里没有适配当前平台的安装包/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "下载并安装 v1.1.0" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "打开下载页" }));

    await waitFor(() =>
      expect(openSpy).toHaveBeenCalledWith("https://github.com/Adsryen/ConfScope/releases", "_blank", "noopener,noreferrer")
    );
    // Release 页才是人能看懂的落点，update.json 不是
    expect(openSpy).not.toHaveBeenCalledWith(
      "https://github.com/Adsryen/ConfScope/releases/download/v1.1.0/update.json",
      "_blank",
      "noopener,noreferrer"
    );
    expect(apiMocks.launchUpdateInstaller).not.toHaveBeenCalled();
  });

  it("shows the latest-state message when no update exists", async () => {
    disableAutoUpdateCheck();
    apiMocks.checkForUpdates.mockResolvedValue(
      checkResult({ latestVersion: "1.0.0", hasUpdate: false, downloadUrl: "", handoff: "", platformKey: "windows-amd64" })
    );

    renderAbout();
    await screen.findByText("v1.0.0");
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));

    expect(await screen.findByText("当前已是最新版本")).toBeInTheDocument();
    expect(apiMocks.downloadUpdate).not.toHaveBeenCalled();
  });

  // ── 轮67 R67-WP2：忽略不能是死胡同 ──

  it("忽略过版本时，「已是最新」要说清是被哪个版本挡住的", async () => {
    writeSettings(new Date().toISOString(), "1.1.0");
    apiMocks.checkForUpdates.mockResolvedValue(
      checkResult({ latestVersion: "1.1.0", hasUpdate: false, downloadUrl: "", handoff: "", platformKey: "windows-amd64" })
    );

    renderAbout();
    await screen.findByText("v1.0.0");
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));

    expect(await screen.findByText(/已忽略 v1\.1\.0/)).toBeInTheDocument();
    // 忽略不是死胡同：恢复提醒的入口跟着更新一起收在关于页，不再指向已移除的设置章节。
    expect(screen.queryByText(/设置 · 应用更新/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "恢复提醒" }));
    expect(screen.getByText("当前已是最新版本")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "恢复提醒" })).toBeNull();
  });

  it("点「忽略此版本」后当场改口，不留下「本来就是最新」的假象", async () => {
    disableAutoUpdateCheck();
    apiMocks.checkForUpdates.mockResolvedValue(checkResult({ latestVersion: "1.1.0", hasUpdate: true, downloadUrl: "" }));

    renderAbout();
    await screen.findByText("v1.0.0");
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));

    fireEvent.click(await screen.findByRole("button", { name: "忽略此版本" }));

    expect(await screen.findByText(/已忽略 v1\.1\.0/)).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("cs.settings") || "{}").update.skipVersion).toBe("1.1.0");
  });

  it("没忽略过版本时仍说「当前已是最新版本」", async () => {
    disableAutoUpdateCheck();
    apiMocks.checkForUpdates.mockResolvedValue(
      checkResult({ latestVersion: "1.0.0", hasUpdate: false, downloadUrl: "", handoff: "", platformKey: "windows-amd64" })
    );

    renderAbout();
    await screen.findByText("v1.0.0");
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));

    expect(await screen.findByText("当前已是最新版本")).toBeInTheDocument();
    expect(screen.queryByText(/已忽略/)).not.toBeInTheDocument();
  });

  it("uses loaded app version for automatic update checks", async () => {
    enableAutoUpdateCheck();
    apiMocks.getAppInfo.mockResolvedValue(baseAppInfo("1.3.0"));
    apiMocks.checkForUpdates.mockResolvedValue(
      checkResult({ currentVersion: "1.3.0", latestVersion: "1.3.0", hasUpdate: false, downloadUrl: "", handoff: "" })
    );

    renderAbout();

    expect(await screen.findByText("v1.3.0")).toBeInTheDocument();
    await waitFor(() => {
      expect(apiMocks.checkForUpdates).toHaveBeenCalledWith(expect.objectContaining({ currentVersion: "1.3.0" }));
    });
    expect(apiMocks.checkForUpdates).not.toHaveBeenCalledWith(expect.objectContaining({ currentVersion: "1.0.0" }));
    expect(await screen.findByText("当前已是最新版本")).toBeInTheDocument();
  });

  it("reports update result errors with localized message-center titles", async () => {
    disableAutoUpdateCheck();
    apiMocks.checkForUpdates.mockResolvedValue(checkResult({ latestVersion: "", hasUpdate: false, error: "registry timeout" }));

    renderAbout("en-US");
    await screen.findByText("v1.0.0");
    fireEvent.click(screen.getByRole("button", { name: "Check for Updates" }));


    expect(await screen.findByText("registry timeout")).toBeInTheDocument();
    expect(latestError()).toMatchObject({ title: "Update check failed", source: "App Updates" });
  });

  it("reports thrown update check errors with localized message-center titles", async () => {
    disableAutoUpdateCheck();
    apiMocks.checkForUpdates.mockRejectedValueOnce(new Error("network offline"));

    renderAbout("en-US");
    await screen.findByText("v1.0.0");
    fireEvent.click(screen.getByRole("button", { name: "Check for Updates" }));


    expect(await screen.findByText("network offline")).toBeInTheDocument();
    expect(latestError()).toMatchObject({ title: "Update check error", source: "App Updates" });
  });

  it("reports update download errors with localized message-center titles", async () => {
    disableAutoUpdateCheck();
    apiMocks.downloadUpdate.mockRejectedValueOnce(new Error("download timeout"));

    renderAbout("en-US");
    await screen.findByText("v1.0.0");
    fireEvent.click(screen.getByRole("button", { name: "Check for Updates" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Download & install/i }));

    expect(await screen.findByText("download timeout")).toBeInTheDocument();
    expect(latestError()).toMatchObject({ title: "Update download failed", source: "App Updates" });
    expect(screen.queryByText("Download complete, verification passed")).not.toBeInTheDocument();
  });

  it("shows Apollo and Consul as read-only supported instead of planned", async () => {
    disableAutoUpdateCheck();

    renderAbout("en-US");

    await screen.findByText("v1.0.0");
    expect(screen.getByText("Nacos")).toBeInTheDocument();
    expect(screen.getByText("Apollo Read-only")).toBeInTheDocument();
    expect(screen.getByText("Consul KV Read-only")).toBeInTheDocument();
    expect(screen.queryByText("Apollo 🔜")).not.toBeInTheDocument();
    expect(screen.queryByText("Consul Planned")).not.toBeInTheDocument();
  });

  it("关于弹层是真 dialog，Tab 走一圈留在框内（R38）", async () => {
    disableAutoUpdateCheck();
    renderAbout();
    await screen.findByText("v1.0.0");

    // 标题（<h2>ConfScope</h2>）通过 aria-labelledby 成为可播报名称，读屏进得来说得出这是什么
    const dialog = screen.getByRole("dialog", { name: "ConfScope" });
    expect(dialog).toHaveAttribute("aria-modal", "true");

    const items = [
      ...dialog.querySelectorAll<HTMLElement>(`a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])`),
    ];
    expect(items.length).toBeGreaterThan(0);
    items[items.length - 1].focus();
    fireEvent.keyDown(items[items.length - 1], { key: "Tab" });
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  // 轮74 D2：设置页「检查更新」和后台新版提醒都把人送到关于页。
  // 落地必须停在「应用更新」这一节——来源点的就是「更新」，不能让用户在满页信息里重新找那件事。
  it("带着到达标记进来：落点在「应用更新」，闪一下、焦点交给它、并回报已消费", async () => {
    disableAutoUpdateCheck();
    const onArriveConsumed = vi.fn();

    renderAbout("zh-CN", { embedded: true, arriveAtUpdate: true, onArriveConsumed });

    await screen.findByText("v1.0.0");
    const target = document.getElementById("about-update");
    expect(target).not.toBeNull();
    expect(target).toHaveClass(ARRIVE_FLASH_CLASS);
    // 焦点交接：读屏与 Tab 从这一节继续，不必从页头重走一遍
    expect(document.activeElement).toBe(target);
    expect(onArriveConsumed).toHaveBeenCalledTimes(1);
  });

  it("普通进关于页不闪，也不替 App 消费到达标记", async () => {
    disableAutoUpdateCheck();
    const onArriveConsumed = vi.fn();

    renderAbout("zh-CN", { embedded: true, onArriveConsumed });

    await screen.findByText("v1.0.0");
    const target = document.getElementById("about-update");
    expect(target).not.toHaveClass(ARRIVE_FLASH_CLASS);
    expect(document.activeElement).not.toBe(target);
    expect(onArriveConsumed).not.toHaveBeenCalled();
  });

  it("App 清掉标记的那次重渲染，不能把正在播的闪烁掐掉", async () => {
    disableAutoUpdateCheck();

    const view = renderAbout("zh-CN", { embedded: true, arriveAtUpdate: true, onArriveConsumed: vi.fn() });
    await screen.findByText("v1.0.0");
    const target = document.getElementById("about-update")!;
    expect(target).toHaveClass(ARRIVE_FLASH_CLASS);

    // onArriveConsumed 一置假，arriveAtUpdate 就从真翻到假：
    // 这一轮只是清标记，不是离开页面。把撤销挂在 effect cleanup 上，动画会在这里半路断掉。
    view.rerender(
      <I18nProvider>
        <About embedded arriveAtUpdate={false} onArriveConsumed={vi.fn()} />
      </I18nProvider>
    );
    expect(target).toHaveClass(ARRIVE_FLASH_CLASS);
  });

  it("闪完自己收掉类名，不给这一节留下常亮底色", async () => {
    disableAutoUpdateCheck();

    renderAbout("zh-CN", { embedded: true, arriveAtUpdate: true, onArriveConsumed: vi.fn() });

    await screen.findByText("v1.0.0");
    const target = document.getElementById("about-update")!;
    expect(target).toHaveClass(ARRIVE_FLASH_CLASS);
    await waitFor(() => expect(target).not.toHaveClass(ARRIVE_FLASH_CLASS), { timeout: 4000 });
  });

  it("反馈那一节把运行环境排出来，Issue 正文预填的就是屏幕上看到的这一份", async () => {
    disableAutoUpdateCheck();
    renderAbout("zh-CN", { embedded: true });
    await screen.findByText("v1.0.0");

    const preview = await screen.findByRole("region", { name: "运行环境信息预览" });
    expect(preview.textContent).toContain("- ConfScope version: 1.9.13");
    expect(preview.textContent).toContain("- Package: confscope-windows-amd64-installer.exe");

    const issue = screen.getByRole("link", { name: "提交 Issue（自动带上环境信息）" });
    const body = decodeURIComponent(issue.getAttribute("href")!.split("?body=")[1]);
    // 「预填的 == 预览的」是这一节的全部信任基础：用户贴之前看得见内容，才知道自己没有泄露什么
    expect(body).toContain(preview.textContent!.trim().split("\n")[0]);
    expect(body).toContain("## 复现步骤");
  });

  it("挂载不写剪贴板，明确点「复制环境信息」才动", async () => {
    disableAutoUpdateCheck();
    renderAbout("zh-CN", { embedded: true });
    await screen.findByText("v1.0.0");
    expect(clipboardMocks.copyText).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "复制运行环境信息" }));
    await waitFor(() => expect(clipboardMocks.copyText).toHaveBeenCalledTimes(1));
    expect(clipboardMocks.copyText.mock.calls[0][0]).toContain("- Platform: windows-amd64");
  });

  it("环境信息没读到也不关这扇门：给说明、给重读，复制按钮不许空转", async () => {
    disableAutoUpdateCheck();
    apiMocks.getFeedbackDiagnostics.mockRejectedValueOnce(new Error("binding not ready"));
    renderAbout("zh-CN", { embedded: true });
    await screen.findByText("v1.0.0");

    expect(await screen.findByText(/运行环境信息没读到/)).toBeTruthy();
    // 没内容就不摆一颗点了没反应的按钮：CopyButton 自己按 text 空串禁用
    expect(screen.getByRole("button", { name: "复制运行环境信息" })).toBeDisabled();
    // Issue 出口仍在，且只剩段落模板——读不到事实不等于不许反馈
    const issue = screen.getByRole("link", { name: "提交 Issue（自动带上环境信息）" });
    expect(decodeURIComponent(issue.getAttribute("href")!.split("?body=")[1])).toContain("## 问题描述");

    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    expect(await screen.findByRole("region", { name: "运行环境信息预览" })).toBeTruthy();
    expect(apiMocks.getFeedbackDiagnostics).toHaveBeenCalledTimes(2);
  });

  it("同一屏只有一个 Issue 出口，另一颗按钮换成下载页", async () => {
    disableAutoUpdateCheck();
    renderAbout("zh-CN", { embedded: true });
    await screen.findByText("v1.0.0");

    const links = screen.getAllByRole("link");
    const issueLinks = links.filter((l) => (l.getAttribute("href") ?? "").includes("/issues"));
    expect(issueLinks).toHaveLength(1);
    expect(links.some((l) => l.getAttribute("href") === "https://github.com/Adsryen/ConfScope/releases")).toBe(true);
  });
});
