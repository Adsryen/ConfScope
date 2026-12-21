import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  attachUpdateImage,
  checkForUpdates,
  downloadUpdate,
  getAppInfo,
  getFeedbackDiagnostics,
  getDownloadProgress,
  getUpdateInstallCommand,
  launchUpdateInstaller,
  listActiveSSHTunnels,
  quitApplication,
  revealDownloadedArtifact,
  type AppInfo,
  type FeedbackDiagnostics,
  type DownloadProgress,
  type UpdateCheckResult,
  type UpdateHandoff,
} from "../api/app";
import { getTaskManager } from "../lib/taskmanager";
import { closeTunnelAndWait } from "../api/nacos";
import { loadConnections } from "../store/connections";
import { connectionLabel } from "../lib/defaultNameCopy";
import { pushAppDataDocument } from "../lib/appDataDoc";
import { useTranslation } from "../i18n";
import { reportError } from "../lib/errorCenter";
import CopyButton from "./CopyButton";
import { loadSettings, updateUpdateSettings } from "../store/settings";
import { EscapePriority, useEscape } from "../lib/useEscape";
import { useDialogFocus } from "../lib/useDialogFocus";
import { useOverlayDismiss } from "../lib/useOverlayDismiss";
import { errorText } from "../lib/errorText";
import { statusMessageProps } from "../lib/statusSemantics";
import { revealArrival } from "../lib/arriveFlash";
import { openExternalLink } from "../lib/externalLink";
import ExternalLink from "./ExternalLink";
import { buildFeedbackEnvironment, buildNewIssueURL } from "../lib/feedbackDiagnostics";

interface AboutProps {
  onClose?: () => void;
  embedded?: boolean;
  /**
   * 从设置页「检查更新」或新版本提醒跳过来时置真：落地后把「应用更新」这块滚到位、
   * 闪一下并交焦点（轮74 D2）。修前是整页一动不动——来源点的是「更新」，
   * 落地看到的却是 logo 与版本号，得自己在满页信息里重新找那件事。
   */
  arriveAtUpdate?: boolean;
  /** 到达动作已消费，让 App 清掉标记：否则下次从导航栏进关于页也会白闪一下。 */
  onArriveConsumed?: () => void;
}

/*
 * 更新链路只有一条：检查 → 下载 → 校验 → 交接。
 *
 * 为什么没有"下载"这一步的独立按钮：轮62 之前用户点完检查还得再点下载、点完下载
 * 还得自己找文件，四步里有三步是人在替程序做决定；现在一次点击走到底，
 * 唯一保留的人工闸门是 ready 阶段的"现在是否退出"（只有 Windows 安装版会用到）。
 * verifying 不是假状态：Go 侧的 done 事件只在校验通过后才发（fail closed），
 * 进度到 100% 而 done 未到，就是真在校验。
 */
type UpdatePhase = "idle" | "checking" | "upToDate" | "updateAvailable" | "downloading" | "verifying" | "ready" | "error";

/*
 * 忙碌闸门的每条理由。
 *
 * 为什么不再是一条纯文本：用户实测「退出并安装」被拦下时，界面只写
 * 「仍有 1 条 SSH 隧道在线：c_mqze3n5l_19oeti」——内部连接 ID 他认不出是哪条，
 * 而且没有任何可操作的出口，只能自己摸去 SSH 页关掉、再回到这页重敲一遍。
 * 所以隧道那条必须带着连接 ID（用来点名、也用来真的关），其余理由（任务、落盘）
 * 没有可代劳的动作，就只留文本，不给假按钮。
 */
interface BusyReason {
  text: string;
  tunnelIds?: string[];
}

interface WailsRuntime {
  EventsOn?: (eventName: string, callback: (progress: DownloadProgress) => void) => void;
  EventsOff?: (eventName: string) => void;
}

type WindowWithRuntime = Window & { runtime?: WailsRuntime };

export default function About({
  onClose = () => {},
  embedded = false,
  arriveAtUpdate = false,
  onArriveConsumed,
}: AboutProps) {
  const { t, locale } = useTranslation();
  const [appInfo, setAppInfo] = useState<AppInfo>({
    name: "ConfScope",
    version: "1.0.0",
    updateSources: [],
  });
  const [appInfoLoaded, setAppInfoLoaded] = useState(false);
  // 反馈通道的环境事实（轮80）。挂载时取一次：这几项在进程生命周期内不会变，
  // 而形态判据住在 Go（portabledata 解析器 + DetectPackageFormat），前端不参与猜测。
  // 取失败**不能**把这扇门一起关掉——用户报错时正是最需要出口的时候，
  // 所以失败只把预览换成一句说明加一颗重读按钮，Issue 链接与段落模板照旧给出去。
  const [feedbackFacts, setFeedbackFacts] = useState<FeedbackDiagnostics | null>(null);
  const [feedbackFactsFailed, setFeedbackFactsFailed] = useState(false);
  const [feedbackReloadSeq, setFeedbackReloadSeq] = useState(0);
  const [updatePhase, setUpdatePhase] = useState<UpdatePhase>("idle");
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  // 轮67 R67-WP2：被忽略的版本不能只在「忽略」那一刻生效完就消失。
  // 关于页读它才能把「已是最新」说清是「本来就最新」还是「被你忽略过」；
  // 这一页是按 mode 挂载的（离开即卸载），挂载时读一次就是新读数，不会停在旧值。
  const [skippedVersion, setSkippedVersion] = useState(() => loadSettings().update.skipVersion);
  // 交接三件事实：落盘路径（Go 给的，不猜）、包管理器命令（Go 拼的，不抄）、忙碌闸门读数（点退出时才查）
  const [artifactPath, setArtifactPath] = useState("");
  const [handoffCommand, setHandoffCommand] = useState("");
  const [busyReasons, setBusyReasons] = useState<BusyReason[]>([]);
  const [closingTunnels, setClosingTunnels] = useState(false);
  const [handoffError, setHandoffError] = useState("");
  const [quitting, setQuitting] = useState(false);

  // Esc 关闭弹框改用分层注册表：散装监听会在冒泡阶段抢 Esc，
  // 连带关掉它下面的弹层（下拉/确认框），一次 Esc 只该关最内层。
  useEscape(!embedded, onClose, EscapePriority.overlay);

  // 焦点陷阱：内嵌在设置页里时它不是弹层，不该吃掉页面其余部分的 Tab。
  const modalRef = useRef<HTMLDivElement>(null);
  /** 「应用更新」这一节：到达高亮的目标，也是焦点交接的落点。 */
  const updateSectionRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogFocus({ active: !embedded, containerRef: modalRef });
  const overlayDismiss = useOverlayDismiss(onClose);

  useEffect(() => {
    let alive = true;
    getAppInfo()
      .then((info) => {
        if (alive) {
          setAppInfo(info);
          setAppInfoLoaded(true);
        }
      })
      .catch(() => {
        if (alive) {
          setAppInfo({ name: "ConfScope", version: "1.0.0", updateSources: [] });
          setAppInfoLoaded(true);
        }
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    getFeedbackDiagnostics()
      .then((facts) => {
        if (alive) {
          setFeedbackFacts(facts);
          setFeedbackFactsFailed(false);
        }
      })
      .catch(() => {
        if (alive) {
          setFeedbackFacts(null);
          setFeedbackFactsFailed(true);
        }
      });
    return () => {
      alive = false;
    };
  }, [feedbackReloadSeq]);

  // 监听 Wails 下载进度事件 + 轮询 fallback
  useEffect(() => {
    if (updatePhase !== "downloading" && updatePhase !== "verifying") return;

    let cleanup: (() => void) | undefined;

    const applyProgress = (p: DownloadProgress) => {
      setDownloadProgress(p);
      if (p.error) {
        setErrorMessage(p.error);
        setUpdatePhase("error");
        return;
      }
      // done 只在校验通过后由 Go 发出：以它为准切到交接面板
      if (p.done) setUpdatePhase("ready");
      else if (p.percent >= 100) setUpdatePhase("verifying");
    };

    // 尝试使用 Wails 事件系统
    const runtime = (window as WindowWithRuntime).runtime;
    if (runtime?.EventsOn) {
      runtime.EventsOn("update:download-progress", applyProgress);
      cleanup = () => {
        if (runtime.EventsOff) runtime.EventsOff("update:download-progress");
      };
    }

    // 轮询作为 fallback
    const timer = setInterval(async () => {
      try {
        const p = await getDownloadProgress();
        applyProgress(p);
        if (p.done || p.error) {
          if (timer) clearInterval(timer);
        }
      } catch {
        // 忽略轮询错误
      }
    }, 300);

    return () => {
      if (cleanup) cleanup();
      if (timer) clearInterval(timer);
    };
  }, [updatePhase]);

  const startDownload = useCallback(
    async (result: UpdateCheckResult) => {
      if (!result.downloadUrl) return;
      setUpdatePhase("downloading");
      setDownloadProgress(null);
      setErrorMessage("");
      setArtifactPath("");
      setHandoffCommand("");
      setBusyReasons([]);
      try {
        const settings = loadSettings();
        // 代理必须与检查同源：过去下载直连，直连不通的人查得到版本却下不动包
        const path = await downloadUpdate(result.downloadUrl, result.sha256, settings.proxy);
        setArtifactPath(path);
        if (result.handoff === "command") {
          setHandoffCommand(await getUpdateInstallCommand(path));
        }
        setUpdatePhase("ready");
      } catch (e) {
        const msg = errorText(e);
        setErrorMessage(msg);
        setUpdatePhase("error");
        reportError({
          title: t("about.updateDownloadFailed"),
          source: t("about.updateTitle"),
          message: msg,
          mergeKey: "update:download",
        });
      }
    },
    [t]
  );

  // 检查更新：只查、只报，不自己下载。
  //
  // 以前"人按了按钮"会一路下到交接面板，结果是用户还没看清是哪个版本、多大、改了什么，
  // 几十 MB 已经开始走了（预览版轮转时更明显：一天好几个 r 号）。现在无论谁触发，
  // 都停在 updateAvailable：把版本号、来源、发布说明摆出来，下载与否由用户点。
  const runUpdateCheck = useCallback(
    async () => {
      setUpdatePhase("checking");
      setUpdateResult(null);
      setErrorMessage("");
      setBusyReasons([]);
      const settings = loadSettings();
      try {
        updateUpdateSettings({ lastCheckAt: new Date().toISOString() });
        const result = await checkForUpdates({
          currentVersion: appInfo.version,
          sources: appInfo.updateSources,
          proxy: settings.proxy,
          includePrerelease: settings.update.includePrerelease,
        });
        setUpdateResult(result);
        updateUpdateSettings({
          lastSeenVersion: result.latestVersion || "",
        });
        if (result.error) {
          setErrorMessage(result.error);
          setUpdatePhase("error");
          reportError({
            title: t("about.updateCheckFailed"),
            source: t("about.updateTitle"),
            message: result.error,
            mergeKey: "update:check",
          });
        } else if (result.hasUpdate) {
          if (!result.mandatory && settings.update.skipVersion === result.latestVersion) {
            setUpdatePhase("upToDate");
          } else {
            setUpdatePhase("updateAvailable");
          }
        } else {
          setUpdatePhase("upToDate");
        }
      } catch (e) {
        const msg = errorText(e);
        setErrorMessage(msg);
        setUpdatePhase("error");
        reportError({
          title: t("about.updateCheckError"),
          source: t("about.updateTitle"),
          message: msg,
          mergeKey: "update:check",
        });
      }
    },
    // 依赖里不再需要 startDownload：检查本身不下手下载了。
    [appInfo.updateSources, appInfo.version, t]
  );

  const skipVersion = useCallback(() => {
    if (!updateResult?.latestVersion) return;
    updateUpdateSettings({ skipVersion: updateResult.latestVersion });
    setSkippedVersion(updateResult.latestVersion);
    setUpdatePhase("upToDate");
  }, [updateResult]);

  // 进入 About 页自动检查（如果距上次检查 > 6 小时或未检查过）
  useEffect(() => {
    if (!appInfoLoaded || updatePhase !== "idle") return;
    const settings = loadSettings();
    const lastCheck = settings.update.lastCheckAt ? new Date(settings.update.lastCheckAt).getTime() : 0;
    const hoursSinceCheck = (Date.now() - lastCheck) / 3600000;
    if (settings.update.lastCheckAt && hoursSinceCheck > 6) {
      runUpdateCheck();
    }
  }, [appInfoLoaded, runUpdateCheck, updatePhase]);

  // 到达高亮：撤销函数存 ref，不挂在 effect 的 cleanup 上。
  // 挂在 cleanup 上的话，onArriveConsumed 一翻转 arriveAtUpdate 就重跑 effect，
  // 上一轮的 cleanup 会在动画播到一半时把类名摘掉——闪烁等于没发生。
  const cancelArriveFlashRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!arriveAtUpdate) return;
    const target = updateSectionRef.current;
    cancelArriveFlashRef.current?.();
    if (target) cancelArriveFlashRef.current = revealArrival(target, { focus: true });
    onArriveConsumed?.();
  }, [arriveAtUpdate, onArriveConsumed]);
  useEffect(
    () => () => {
      cancelArriveFlashRef.current?.();
      cancelArriveFlashRef.current = null;
    },
    []
  );

  // 桌面 webview 里 window.open 开不出窗口（R66），外链一律走共享出口：
  // 有 Wails 运行时就走系统浏览器，都不行时复制链接并提示，不再「点了没反应」。

  // 交接面板的说明文案按出路取，一条出路一句话，不把五种步骤糊在同一个框里。
  const handoffKey = (updateResult?.handoff || "page") as UpdateHandoff;

  // 官方 Release 页：manifest 的 sourceUrl 指向 update.json，直接打开给用户只看得到 JSON。
  const releasePageUrl = useMemo(() => {
    const source = updateResult?.sourceUrl || "";
    const match = /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/releases\/.*$/.exec(source);
    if (match) return `${match[1]}/releases`;
    return "https://github.com/Adsryen/ConfScope/releases";
  }, [updateResult?.sourceUrl]);

  const openReleasePage = useCallback(() => {
    void openExternalLink(releasePageUrl);
  }, [releasePageUrl]);

  // 环境块与 Issue 正文的排版都交给 src/lib/feedbackDiagnostics（判据在那边可脱离组件测）。
  // UI 语言作为其中一行报出去，字段名固定英文，维护者不用按界面语言认两套。
  const feedbackEnvBlock = useMemo(() => (feedbackFacts ? buildFeedbackEnvironment(feedbackFacts, locale) : ""), [feedbackFacts, locale]);
  // 段落标题才是「给用户看的字」，所以 t() 在这里用，而不是塞进排版层。
  const feedbackIssueUrl = useMemo(
    () =>
      buildNewIssueURL(feedbackEnvBlock, [
        `## ${t("about.feedbackSectionSummary")}`,
        "",
        `## ${t("about.feedbackSectionSteps")}`,
        "1. ",
        "",
        `## ${t("about.feedbackSectionExpected")}`,
        "",
      ]),
    [feedbackEnvBlock, t]
  );

  // 忙碌闸门的三个事实源，全都取既有的唯一出口：任务表（写入还在跑）、
  // 隧道表（在 Go 侧）、主数据落盘（pushAppDataDocument 的成功与否）。
  // 隧道表里存的是连接 ID（内部键）。点名时用连接列表翻成「项目 / 环境 / 来源」，
  // 读数在闸门这一刻才取：用户可能在别的页面改过名或删过连接，挂载时的快照会撒谎。
  const describeTunnels = useCallback(
    (ids: string[]): string => {
      const connections = loadConnections();
      return ids
        .map((id) => {
          const conn = connections.find((item) => item.id === id);
          return conn ? connectionLabel(conn, t) : `${id}${t("about.tunnelUnknownConnection")}`;
        })
        .join(t("about.tunnelNameSeparator"));
    },
    [t]
  );

  const collectBusyReasons = useCallback(async (): Promise<BusyReason[]> => {
    const reasons: BusyReason[] = [];
    const running = getTaskManager()
      .listTasks()
      .filter((task) => task.status === "running" || task.status === "pending");
    for (const task of running) {
      reasons.push({ text: t("about.busyTask", { name: task.name }) });
    }
    try {
      const tunnels = await listActiveSSHTunnels();
      if (tunnels.length > 0) {
        reasons.push({
          text: t("about.busyTunnels", { count: tunnels.length, names: describeTunnels(tunnels) }),
          tunnelIds: tunnels,
        });
      }
    } catch {
      // 读不到隧道表（非桌面运行时）：不拿它当理由，交给后面的落盘与退出步骤去报真错
    }
    return reasons;
  }, [describeTunnels, t]);

  // 唯一的人工闸门：现在退出并交给安装程序。
  // 顺序是硬的——先确认没有在写的任务与隧道，再强制落盘，最后才允许退出；
  // 落盘失败绝不退出（主数据是 debounce 写的，带着未落盘的改动退出等于吃掉最后一次变更）。
  const quitAndInstall = useCallback(async () => {
    if (quitting) return;
    setBusyReasons([]);
    setHandoffError("");
    const reasons = await collectBusyReasons();
    if (reasons.length > 0) {
      setBusyReasons(reasons);
      return;
    }
    const flushed = await pushAppDataDocument({ report: false });
    if (!flushed) {
      setBusyReasons([{ text: t("about.busyDataFlush") }]);
      return;
    }
    setQuitting(true);
    try {
      await launchUpdateInstaller(artifactPath);
      await quitApplication();
    } catch (e) {
      setQuitting(false);
      setHandoffError(`${errorText(e)}｜${t("about.manualQuitHint")}`);
    }
  }, [artifactPath, collectBusyReasons, quitting, t]);

  const busyTunnelIds = useMemo(() => busyReasons.flatMap((reason) => reason.tunnelIds ?? []), [busyReasons]);

  /*
   * 被隧道挡住时的出口：关掉这些隧道，然后重跑同一套硬顺序（任务 → 落盘 → 退出）。
   *
   * 关掉它是可自愈的：隧道按需创建（resolveBaseUrl → createTunnelUrl），
   * 传输错误时 withTunnelReconnect 还会自动重建一条——用户下次浏览就又有隧道了，
   * 不值得为「留着这条隧道」把人堵在升级这一步。必须等停机确认（closeTunnelAndWait），
   * 否则紧接着重读隧道表还是它，等于按了没反应。
   */
  const closeTunnelsAndContinue = useCallback(async () => {
    if (closingTunnels || busyTunnelIds.length === 0) return;
    setClosingTunnels(true);
    setHandoffError("");
    const failures: string[] = [];
    for (const id of busyTunnelIds) {
      try {
        await closeTunnelAndWait(id);
      } catch (e) {
        failures.push(`${id}: ${errorText(e)}`);
      }
    }
    setClosingTunnels(false);
    if (failures.length > 0) {
      // 一条都没关掉就说"继续"会骗人：停在闸门上，把底层原因原样报出来
      setHandoffError(t("about.closeTunnelsFailed", { detail: failures.join(t("about.tunnelNameSeparator")) }));
      return;
    }
    await quitAndInstall();
  }, [busyTunnelIds, closingTunnels, quitAndInstall, t]);

  const runHandoff = useCallback(
    async (action: (path: string) => Promise<void>) => {
      setHandoffError("");
      try {
        await action(artifactPath);
      } catch (e) {
        setHandoffError(errorText(e));
      }
    },
    [artifactPath]
  );

  // 进度条：downloading / verifying / ready 共用同一个结构（role + aria 值不能少）
  const renderProgress = (label: string) => (
    <div className="update-downloading">
      <div
        className="update-progress-bar"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={downloadProgress?.percent ?? 0}
      >
        <div className="update-progress-fill" style={{ width: `${downloadProgress?.percent ?? 0}%` }} />
      </div>
      <div className="update-progress-text">
        {(downloadProgress?.total ?? 0) > 0
          ? `${((downloadProgress?.downloaded ?? 0) / 1024 / 1024).toFixed(1)} MB / ${((downloadProgress?.total ?? 0) / 1024 / 1024).toFixed(1)} MB`
          : label}
        <span className="update-progress-pct">{downloadProgress?.percent ?? 0}%</span>
      </div>
    </div>
  );

  // 交接面板：一条出路一套动作。安装版给"退出并安装"闸门，其余给人工步骤。
  const renderHandoffPanel = () => {
    const result = updateResult;
    if (!result) return null;
    const sizeText =
      (downloadProgress?.total ?? 0) > 0 ? `${((downloadProgress?.total ?? 0) / 1024 / 1024).toFixed(1)} MB` : "";

    return (
      <div className="update-handoff">
        <div className="test-msg ok" {...statusMessageProps("success")}>
          <span className="test-msg-text">{t("about.downloadComplete")}</span>
        </div>
        <div className="update-handoff-meta">
          <div className="update-handoff-line">
            <span className="update-handoff-label">{t("about.handoffArtifact")}</span>
            <code className="update-artifact-path" title={artifactPath || result.fileName}>
              {artifactPath || result.fileName || "-"}
            </code>
          </div>
          {sizeText && (
            <div className="update-handoff-line">
              <span className="update-handoff-label">{t("about.handoffSize")}</span>
              <span>{sizeText}</span>
            </div>
          )}
          {result.downgraded && <div className="update-handoff-note">{t("about.downgradedNotice")}</div>}
          <div className="update-handoff-note">{t(`about.handoff.${handoffKey}`)}</div>
        </div>

        {handoffKey === "installer" && (
          <div className="update-actions">
            <button className="btn btn-primary btn-sm" onClick={quitAndInstall} disabled={quitting}>
              {quitting ? t("about.quitting") : t("about.quitAndInstall")}
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => void runHandoff(revealDownloadedArtifact)}>
              {t("about.revealFolder")}
            </button>
          </div>
        )}

        {handoffKey === "reveal" && (
          <div className="update-actions">
            <button className="btn btn-primary btn-sm" onClick={() => void runHandoff(revealDownloadedArtifact)}>
              {t("about.revealFolder")}
            </button>
          </div>
        )}

        {handoffKey === "command" && (
          <div className="update-handoff-command">
            <code title={handoffCommand}>{handoffCommand || t("about.noHandoffCommand")}</code>
            {handoffCommand && <CopyButton text={handoffCommand} />}
          </div>
        )}

        {handoffKey === "image" && (
          <div className="update-actions">
            <button className="btn btn-primary btn-sm" onClick={() => void runHandoff(attachUpdateImage)}>
              {t("about.mountImage")}
            </button>
          </div>
        )}

        {handoffKey === "page" && (
          <div className="update-actions">
            <button className="btn btn-primary btn-sm" onClick={openReleasePage}>
              {t("about.openDownload")}
            </button>
          </div>
        )}

        {busyReasons.length > 0 && (
          <div className="update-busy" role="alert">
            <div className="update-busy-title">{t("about.busyBlocked")}</div>
            <ul className="update-busy-list">
              {busyReasons.map((reason) => (
                // ID 不扔进正文（用户认不出），但留在 title 里：反馈问题时有得可抄。
                <li key={reason.tunnelIds?.join(",") ?? reason.text} title={reason.tunnelIds?.join(", ")}>
                  {reason.text}
                </li>
              ))}
            </ul>
            {busyTunnelIds.length > 0 && (
              <div className="update-busy-actions">
                <button className="btn btn-primary btn-sm" onClick={() => void closeTunnelsAndContinue()} disabled={closingTunnels}>
                  {closingTunnels ? t("about.closingTunnels") : t("about.closeTunnelsAndContinue")}
                </button>
              </div>
            )}
          </div>
        )}

        {handoffError && (
          <div className="test-msg err" {...statusMessageProps("error")}>
            <span className="test-msg-text">{handoffError}</span>
          </div>
        )}
      </div>
    );
  };

  // 「包含预览版」开关：预发布通道（1.13.0-beta-r1 这类轮转版本）默认不参与检查，
  // 用户主动打开才看得到；切换后立刻按新口径重查一次，避免"开了开关但界面没变"。
  const prereleaseToggle = () => {
    const include = loadSettings().update.includePrerelease;
    return (
      <label className="update-prerelease">
        <input
          type="checkbox"
          checked={include}
          onChange={(e) => {
            updateUpdateSettings({ includePrerelease: e.target.checked });
            void runUpdateCheck();
          }}
        />
        <span>{t("about.includePrerelease")}</span>
      </label>
    );
  };

  const renderUpdateSection = () => {
    switch (updatePhase) {
      case "idle":
        return (
          <>
            <button className="btn btn-primary btn-sm" onClick={() => void runUpdateCheck()}>
              {t("about.checkUpdate")}
            </button>
            {prereleaseToggle()}
          </>
        );

      case "checking":
        return (
          <button className="btn btn-primary btn-sm" disabled>
            {t("about.checkingUpdate")}
          </button>
        );

      case "upToDate":
        return (
          <>
            <div className="test-msg ok" {...statusMessageProps("success")}>
              <span className="test-msg-text">
                {skippedVersion ? t("about.noUpdateIgnored", { version: skippedVersion }) : t("about.noUpdate")}
              </span>
            </div>
            <button className="btn btn-ghost btn-sm" onClick={() => void runUpdateCheck()}>
              {t("about.checkUpdate")}
            </button>
            {skippedVersion && (
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  updateUpdateSettings({ skipVersion: "" });
                  setSkippedVersion("");
                }}
              >
                {t("about.restoreUpdateReminder")}
              </button>
            )}
          </>
        );

      case "updateAvailable":
        return (
          <>
            <div className="test-msg ok" {...statusMessageProps("success")}>
              <div className="test-msg-text">
                <div>{t("about.updateAvailable", { version: updateResult!.latestVersion })}</div>
                {updateResult!.sourceName && <div>{t("about.updateSourceHit", { source: updateResult!.sourceName })}</div>}
                {updateResult!.releaseNotes && (
                  <div className="update-release-notes" tabIndex={0} role="region" aria-label={t("about.releaseNotes")}>
                    {updateResult!.releaseNotes}
                  </div>
                )}
              </div>
            </div>
            {/* 清单里没有适配本机的产物时「下载并安装」是无从谈起的：
                这一档只能人去 Release 页挑，摆一颗点了没反应的按钮正是本文件在删的东西。 */}
            {!updateResult!.downloadUrl && (
              <div className="update-handoff-note">{t("about.handoff.page")}</div>
            )}
            <div className="update-actions">
              {updateResult!.downloadUrl ? (
                <button className="btn btn-primary btn-sm" onClick={() => void startDownload(updateResult!)}>
                  {t("about.downloadAndInstall", { version: updateResult!.latestVersion })}
                </button>
              ) : (
                <button className="btn btn-primary btn-sm" onClick={openReleasePage}>
                  {t("about.openDownload")}
                </button>
              )}
              {!updateResult!.mandatory && (
                <button className="btn btn-ghost btn-sm" onClick={skipVersion}>
                  {t("about.skipVersion")}
                </button>
              )}
            </div>
          </>
        );

      case "downloading":
        return renderProgress(t("about.downloadingUpdate"));

      case "verifying":
        return renderProgress(t("about.verifyingUpdate"));

      case "ready":
        return renderHandoffPanel();

      case "error":
        return (
          <>
            <div className="test-msg err" {...statusMessageProps("error")}>
              <span className="test-msg-text">{errorMessage}</span>
            </div>
            <div className="update-actions">
              <button className="btn btn-primary btn-sm" onClick={() => void runUpdateCheck()}>
                {t("common.retry")}
              </button>
              {/* 用共享 CopyButton：复制成功/失败都有反馈（轮6 R51，原来是 fire-and-forget） */}
              <CopyButton text={errorMessage} />
            </div>
          </>
        );
    }
  };

  const featureKeys = ["feature1", "feature2", "feature3", "feature4", "feature5"] as const;

  const content = (
    <>
      <div className="about-topbar">
        <div className="about-topbar-heading">
          <div className="about-topbar-title">{t("about.title")}</div>
          <div className="about-topbar-subtitle">{t("about.pageSubtitle")}</div>
        </div>
        <div className="about-section about-links about-topbar-actions">
          <ExternalLink href="https://github.com/Adsryen/ConfScope" className="btn btn-ghost btn-sm">
            GitHub
          </ExternalLink>
          <ExternalLink href={releasePageUrl} className="btn btn-ghost btn-sm">
            {t("about.openReleases")}
          </ExternalLink>
        </div>
      </div>

      <div className="about-body">
        <div className="about-header">
          <div className="about-logo">
            <img
              src="/appicon.png"
              alt="ConfScope"
              className="about-icon"
              onError={(e) => {
                (e.target as HTMLImageElement).style.display = "none";
                const fallback = document.createElement("div");
                fallback.className = "about-icon-fallback";
                fallback.textContent = "CS";
                (e.target as HTMLImageElement).parentNode?.appendChild(fallback);
              }}
            />
          </div>
          <div className="about-identity">
            <h2 id={titleId}>{appInfo.name}</h2>
            <p className="about-tagline">{t("about.tagline")}</p>
            <div className="about-header-meta">
              <p className="about-version">v{appInfo.version}</p>
              <span className="about-channel">{t("about.stableChannel")}</span>
            </div>
          </div>
          <div className="about-diff-motif" aria-hidden="true">
            <div className="about-diff-head">
              <span>config.yaml</span>
              <span>diff</span>
            </div>
            <div className="about-diff-lines">
              <div className="about-diff-line about-diff-del">- server.port: 8080</div>
              <div className="about-diff-line about-diff-add">+ server.port: 9090</div>
            </div>
          </div>
        </div>

        <div className="about-content">
          <div
            className="about-section about-full about-update"
            ref={updateSectionRef}
            id="about-update"
            tabIndex={-1}
            aria-labelledby="about-update-title"
          >
            <div className="about-update-main">
              <h3 id="about-update-title">{t("about.updateTitle")}</h3>
              <p className="about-update-intro">{t("about.updateIntro")}</p>
              <div className="update-body">{renderUpdateSection()}</div>
              <div className="update-source-label">{t("about.updateSourcesLabel")}</div>
              <div className="update-source-list">
                {(appInfo.updateSources.length ? appInfo.updateSources : []).map((source) => (
                  <span className="badge badge-planned" key={`${source.name}:${source.url}`} title={source.url}>
                    {source.name}
                  </span>
                ))}
              </div>
            </div>
            <div className="about-update-flow">
              <div className="about-update-flow-title">{t("about.updateFlowTitle")}</div>
              <div className="about-update-step">
                <span className="about-step-no">1</span>
                <span>{t("about.updateStepCheck")}</span>
              </div>
              <div className="about-update-step">
                <span className="about-step-no">2</span>
                <span>{t("about.updateStepDownload")}</span>
              </div>
              <div className="about-update-step">
                <span className="about-step-no">3</span>
                <span>{t("about.updateStepInstall")}</span>
              </div>
              <div className="about-update-flow-note">{t("about.updateFlowNote")}</div>
            </div>
          </div>

          <div className="about-section about-features">
            <h3>{t("about.features")}</h3>
            <ul>
              {featureKeys.map((key) => (
                <li key={key}>
                  <span className="about-feature-title">{t(`about.${key}`)}</span>
                  <span className="about-feature-desc">{t(`about.${key}Desc` as "about.feature1Desc")}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="about-section about-tech">
            <h3>{t("about.techStack")}</h3>
            <ul>
              <li>{t("about.tech1")}</li>
              <li>{t("about.tech2")}</li>
              <li>{t("about.tech3")}</li>
            </ul>
          </div>

          <div className="about-section about-centers">
            <h3>{t("about.supportedCenters")}</h3>
            <div className="about-badges">
              <span className="badge badge-success">{t("about.centerNacos")}</span>
              <span className="badge badge-success">{t("about.centerApolloReadOnly")}</span>
              <span className="badge badge-success">{t("about.centerConsulReadOnly")}</span>
            </div>
          </div>

          <div className="about-section about-full about-feedback">
            <div className="about-feedback-main">
              <h3>{t("about.feedback")}</h3>
              <p className="about-feedback-intro">{t("about.feedbackIntro")}</p>
              <div className="feedback-env-scope">{t("about.feedbackPrivacy")}</div>
              <div className="feedback-actions">
                {/* 复制只在用户明确点的时候动剪贴板（全站 CopyButton 口径）：
                    以前想过点「反馈」顺手复制，那会盖掉用户正在复制的东西且毫无提示。 */}
                <CopyButton text={feedbackEnvBlock} label={t("about.copyEnvironment")} ariaLabel={t("about.copyEnvironmentAria")} />
                <ExternalLink href={feedbackIssueUrl} className="btn btn-primary btn-sm">
                  {t("about.feedbackIssue")}
                </ExternalLink>
              </div>
            </div>
            <div className="about-feedback-preview">
              <div className="feedback-preview-label">{t("about.environmentPreview")}</div>
              {feedbackEnvBlock ? (
                <pre className="feedback-env" tabIndex={0} role="region" aria-label={t("about.environmentPreview")}>
                  {feedbackEnvBlock}
                </pre>
              ) : (
                <div className="feedback-env-note" {...statusMessageProps("info")}>
                  <span className="feedback-env-note-text">
                    {t(feedbackFactsFailed ? "about.feedbackEnvFailed" : "about.feedbackEnvLoading")}
                  </span>
                  {/* 读不到就只给一条出路，不给「点了没反应」：预览换成说明，重读按钮只在失败时出现。 */}
                  {feedbackFactsFailed && (
                    <button className="btn btn-ghost btn-sm" onClick={() => setFeedbackReloadSeq((n) => n + 1)}>
                      {t("about.feedbackEnvRetry")}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="about-footer">
          <p>
            {t("about.madeWithPrefix")} <ExternalLink href="https://github.com/Adsryen">Adsryen</ExternalLink>{" "}
            {t("about.madeWithSuffix")}
          </p>
          {!embedded && (
            <button className="btn btn-primary" onClick={onClose}>
              {t("about.close")}
            </button>
          )}
        </div>
      </div>
    </>
  );

  if (embedded) {
    return <div className="page-surface about-page">{content}</div>;
  }

  return (
    <div className="modal-overlay" {...overlayDismiss}>
      <div
        ref={modalRef}
        className="modal about-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
      >
        {content}
      </div>
    </div>
  );
}
