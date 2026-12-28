import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { clickableRowProps } from "../lib/clickableRow";
import {
  Connection,
  DEFAULT_ENVIRONMENT_NAME,
  DEFAULT_PROJECT_NAME,
  SSHConfig,
  connectionEnvironmentName,
  connectionProjectName,
  connectionSourceName,
  deleteConnection,
  loadConnections,
  renameProject,
  upsertConnection,
} from "../store/connections";
import { loadSSHProfiles, normalizeSSHConfig, sshProfileLabel, upsertSSHProfile, type SSHProfile } from "../store/sshProfiles";
import {
  CONNECTION_SECRET_FIELDS,
  CONNECTION_SECRET_LABEL_KEYS,
  SSH_SECRET_FIELDS,
  SSH_SECRET_LABEL_KEYS,
  connectionSecretPatch,
  loadConnectionSecretsForEdit,
  loadSSHSecretsForEdit,
  settleConnectionSecrets,
  settleSSHSecrets,
  sshSecretPatch,
  type ConnectionSecretField,
  type SecretEditNotice,
  type SSHSecretField,
} from "../lib/credentialSecrets";
import { clearToken, listNamespaces, probeServiceForConnection, testConnection, type Namespace } from "../api/nacos";
import { selectLocalSnapshotDirectory, validateLocalSnapshotDirectory, type LocalSnapshotValidation } from "../api/app";
import { useTranslation } from "../i18n";
import { localizeDefaultName, sourceLabel } from "../lib/defaultNameCopy";
import { ignorePresetOptions } from "../lib/ignoreKeyPresets";
import { openIgnorePresetSettings } from "../lib/ignorePresetNavigation";
import { useSettings } from "../lib/useSettings";
import CopyButton from "./CopyButton";
import NumberField from "./NumberField";
import ConnectionVariablesDialog from "./ConnectionVariablesDialog";
import { loadConnectionVariables } from "../lib/connectionVariables";
import { PORT_MAX, PORT_MIN, SSH_DEFAULT_PORT, portIssue, sshPortIssues } from "../lib/ports";
import { environmentTone } from "../lib/envTone";
import { isReadOnlySource } from "../lib/configCapabilities";
import { isSameSnapshotPath } from "../lib/localSnapshotPath";
import BusyLabel from "./BusyLabel";
import TestTraceView, { TestTrace, TraceStep } from "./TestTraceView";
import PasswordField from "./PasswordField";
import { EscapePriority, isImeComposing, useEscape } from "../lib/useEscape";
import { useDialogFocus } from "../lib/useDialogFocus";
import { useOverlayDismiss } from "../lib/useOverlayDismiss";
import { errorText } from "../lib/errorText";
import { statusMessageProps } from "../lib/statusSemantics";

interface Props {
  onClose: () => void;
  onChange: (conns: Connection[]) => void;
  embedded?: boolean;
}

type Draft = Omit<Connection, "id"> & {
  id?: string;
  /**
   * 打开表单那一刻读回来的小凭据值＝保存时判定「用户动没动」的基线（轮142 C）。
   * 只活在内存：Draft 整份 spread 进 upsertConnection，落盘前由 normalizeConnection 的白名单丢掉。
   */
  secretBaseline?: Record<string, string>;
  /** 内联 SSH 大凭据的同一份基线（namespace connection-ssh）。 */
  sshSecretBaseline?: Record<string, string>;
};

/**
 * 是否为「单行文本类输入框」——只有它值得把 Enter 当成提交表单。
 * 排除 checkbox / radio / file / button / submit 这些自带激活语义的类型；
 * textarea 天然不等于 input，因此私钥多行粘贴不受影响。
 */
function isSingleLineTextField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLInputElement)) return false;
  if (target.disabled || target.readOnly) return false;
  const type = (target.type || "text").toLowerCase();
  return !["checkbox", "radio", "file", "button", "submit", "reset"].includes(type);
}

const emptyDraft = (environmentName = DEFAULT_ENVIRONMENT_NAME): Draft => ({
  name: "",
  projectName: DEFAULT_PROJECT_NAME,
  environmentName,
  sourceName: "",
  sourceType: "nacos",
  readonly: false,
  isDefaultSource: false,
  tags: [],
  provider: "nacos",
  distribution: "opensource",
  authType: "nacos-password",
  baseUrl: "http://localhost:8848/nacos",
  username: "nacos",
  password: "",
  defaultNamespace: "",
  defaultGroup: "",
  serviceBaseUrl: "",
  mseInstanceId: "",
  mseRegion: "",
  sshConfig: undefined,
  sshProfileId: "",
  useProxy: false,
  apolloEnv: "DEV",
  apolloAppId: "",
  apolloCluster: "default",
  apolloNamespaceName: "application",
  apolloToken: "",
  consulToken: "",
  consulDatacenter: "dc1",
  consulKeyPrefix: "",
});

type HelpPopover = { text: string; top: number; left: number };
type Translate = (key: string, params?: Record<string, string | number>) => string;

function providerDefaultNamespace(draft: Pick<Draft, "provider" | "defaultNamespace" | "apolloAppId" | "consulDatacenter">): string {
  if (draft.provider === "apollo") return draft.apolloAppId?.trim() || "";
  if (draft.provider === "consul") return draft.consulDatacenter?.trim() || "";
  return draft.defaultNamespace ?? "";
}

function latencyText(t: Translate, startedAt: number): string {
  return t("connection.testLatency", { time: Math.max(0, Date.now() - startedAt) });
}

function TestButton({ onClick, running }: { onClick: () => void; running: boolean }) {
  const { t } = useTranslation();
  const [elapsed, setElapsed] = useState(0);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (running) {
      setElapsed(0);
      intervalRef.current = setInterval(() => setElapsed((v) => v + 1), 1000);
    } else {
      if (intervalRef.current) clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [running]);

  const slow = elapsed > 3;
  const label = running
    ? slow
      ? `${t("connection.retrying")} (${elapsed}s)...`
      : `${t("connection.testing")} (${elapsed}s)...`
    : t("connection.test");

  return (
    <button className={`btn btn-ghost${slow ? " warn" : ""}`} onClick={onClick} disabled={running}>
      {label}
    </button>
  );
}

function displayTestMessage(text: string): string {
  const value = text.trim();
  if (value.length <= 360) return value;
  return `${value.slice(0, 360)}...`;
}

function localSnapshotValidationMessage(
  result: Pick<LocalSnapshotValidation, "valid" | "code" | "message" | "configCount">,
  t: Translate
): string {
  const keyByCode: Record<string, string> = {
    empty_path: "connection.localValidationEmptyPath",
    not_found: "connection.localValidationNotFound",
    not_directory: "connection.localValidationNotDirectory",
    missing_structure: "connection.localValidationMissingStructure",
    missing_configs: "connection.localValidationMissingConfigs",
    invalid_metadata: "connection.localValidationInvalidMetadata",
    unsupported_schema_version: "connection.localValidationUnsupportedSchema",
    missing_schema_fields: "connection.localValidationMissingSchemaFields",
    legacy_valid: "connection.localValidationLegacyOk",
  };
  const key = result.code ? keyByCode[result.code] : undefined;
  if (key) return t(key);
  if (result.valid) return t("connection.localValidationOk").replace("{count}", String(result.configCount));
  return result.message;
}

function elapsedMs(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt);
}

function traceSshConfig(snapshot: Draft): SSHConfig | undefined {
  return snapshot.sshProfileId ? undefined : normalizeSSHConfig(snapshot.sshConfig);
}

function traceHasSSH(snapshot: Draft): boolean {
  const sshConfig = traceSshConfig(snapshot);
  return !!snapshot.sshProfileId || !!sshConfig?.host;
}

function traceProviderName(snapshot: Draft, t: Translate): string {
  if (snapshot.provider === "apollo") return "Apollo";
  if (snapshot.provider === "consul") return "Consul";
  return snapshot.distribution === "aliyun-mse" ? t("connection.aliyunMseNacos") : "Nacos";
}

function sshTraceDetail(snapshot: Draft, t: Translate): string {
  const sshConfig = traceSshConfig(snapshot);
  if (snapshot.sshProfileId) return t("connection.traceSshProfileSelected");
  if (!sshConfig?.host) return t("connection.traceSshNotConfigured");
  return `${sshConfig.host}:${sshConfig.port} / ${sshConfig.username}`;
}

function looksLikeTunnelForwardError(message: string): boolean {
  const text = message.toLowerCase();
  return (
    (text.includes("localhost") || text.includes("127.0.0.1")) &&
    (text.includes("wsarecv") ||
      text.includes("forcibly closed") ||
      text.includes("connection reset") ||
      text.includes("connection refused") ||
      text.includes("broken pipe") ||
      text.includes("eof"))
  );
}

function looksLikeConfigCenterResponse(message: string): boolean {
  const text = message.toLowerCase();
  return (
    text.includes("nacos 返回") ||
    text.includes("apollo 返回") ||
    text.includes("consul 返回") ||
    text.includes("http status") ||
    text.includes('"status":') ||
    text.includes("check signature") ||
    text.includes("invalid access key") ||
    text.includes("invalid signature") ||
    text.includes("forbidden") ||
    text.includes("unauthorized") ||
    // MSE 的鉴权拒绝已由 Go 侧翻译成面向用户的错误（不是原始英文报文）：
    // 能拿到这句话说明请求已经穿过隧道并被配置中心回应，不能归因成 SSH/本地转发失败。
    text.includes("accesskey 鉴权未通过") ||
    text.includes("mse 连接缺少 accesskey") ||
    text.includes("accesskeyid can't be null") ||
    text.includes("invalid access key") ||
    text.includes("check signature failed")
  );
}

function buildConnectionTrace(snapshot: Draft, startedAt: number, ok: boolean, detail: string, t: Translate): TestTrace {
  const hasSSH = traceHasSSH(snapshot);
  const tunnelForwardError = hasSSH && !ok && looksLikeTunnelForwardError(detail);
  const configCenterResponse = ok || looksLikeConfigCenterResponse(detail);
  const sshSetupError = hasSSH && !ok && !tunnelForwardError && !configCenterResponse;
  const interfaceName =
    snapshot.provider === "apollo"
      ? "Apollo OpenAPI"
      : snapshot.provider === "consul"
        ? "Consul HTTP API"
      : snapshot.distribution === "aliyun-mse"
        ? t("connection.traceMseNacosApi")
        : t("connection.traceNacosApi");
  const steps: TraceStep[] = [
    {
      name: t("connection.traceConnectionParams"),
      status: "checked",
      detail: t("connection.traceConnectionParamsDetail", {
        provider: traceProviderName(snapshot, t),
        baseUrl: snapshot.baseUrl,
      }),
    },
  ];
  if (hasSSH) {
    steps.push({
      name: t("connection.traceSshConfig"),
      status: "ok",
      detail: sshTraceDetail(snapshot, t),
    });
    steps.push({
      name: t("connection.traceLocalTunnel"),
      status: sshSetupError ? "error" : "ok",
      detail: tunnelForwardError
        ? t("connection.traceLocalTunnelForwardFailed")
        : configCenterResponse
          ? t("connection.traceLocalTunnelForwarded")
          : t("connection.traceLocalTunnelUnknown"),
    });
    steps.push({
      name: t("connection.traceRemoteTarget"),
      status: tunnelForwardError ? "error" : sshSetupError ? "skipped" : "ok",
      detail: tunnelForwardError
        ? t("connection.traceRemoteTargetForwardFailed", { error: detail })
        : sshSetupError
          ? t("connection.traceRemoteTargetSkipped")
          : ok
            ? t("connection.traceRemoteTargetConnected")
            : t("connection.traceRemoteTargetConfirmed"),
    });
  }
  steps.push({
    name: interfaceName,
    status: tunnelForwardError || sshSetupError ? "skipped" : ok ? "ok" : "error",
    detail: tunnelForwardError
      ? t("connection.traceApiSkippedRemoteFailed")
      : sshSetupError
        ? t("connection.traceApiSkippedSshFailed")
        : detail,
    latencyMs: elapsedMs(startedAt),
  });
  return {
    ok,
    title: ok ? t("connection.traceSuccessTitle") : t("connection.traceFailureTitle"),
    summary: ok
      ? hasSSH
        ? t("connection.traceSuccessSshSummary")
        : t("connection.traceSuccessDirectSummary")
      : tunnelForwardError
        ? t("connection.traceFailureTunnelSummary")
        : sshSetupError
          ? t("connection.traceFailureSshSummary")
          : hasSSH
            ? t("connection.traceFailureSshApiSummary")
            : t("connection.traceFailureDirectSummary"),
    steps,
  };
}

function connectionTestKey(draft: Draft): string {
  const sshConfig = normalizeSSHConfig(draft.sshConfig);
  return JSON.stringify({
    id: draft.id ?? "",
    sourceType: draft.sourceType ?? "nacos",
    baseUrl: draft.baseUrl ?? "",
    localPath: draft.localPath ?? "",
    distribution: draft.distribution ?? "opensource",
    authType: draft.authType ?? "none",
    username: draft.username ?? "",
    accessKeyId: draft.accessKeyId ?? "",
    securityToken: draft.securityToken ?? "",
    defaultNamespace: providerDefaultNamespace(draft),
    defaultGroup: draft.provider === "nacos" ? (draft.defaultGroup ?? "") : "",
    sshProfileId: draft.sshProfileId ?? "",
    sshConfig: sshConfig.host ? sshConfig : undefined,
    forceLocalSnapshot: !!draft.forceLocalSnapshot,
    apolloEnv: draft.apolloEnv ?? "",
    apolloAppId: draft.apolloAppId ?? "",
    apolloCluster: draft.apolloCluster ?? "",
    apolloNamespaceName: draft.apolloNamespaceName ?? "",
    apolloToken: draft.apolloToken ?? "",
    consulToken: draft.consulToken ?? "",
    consulDatacenter: draft.consulDatacenter ?? "",
    consulKeyPrefix: draft.consulKeyPrefix ?? "",
  });
}

function namespaceLoadKey(draft: Draft): string {
  const sshConfig = normalizeSSHConfig(draft.sshConfig);
  return JSON.stringify({
    id: draft.id ?? "",
    sourceType: draft.sourceType ?? "nacos",
    baseUrl: draft.baseUrl ?? "",
    distribution: draft.distribution ?? "opensource",
    authType: draft.authType ?? "none",
    username: draft.username ?? "",
    accessKeyId: draft.accessKeyId ?? "",
    securityToken: draft.securityToken ?? "",
    sshProfileId: draft.sshProfileId ?? "",
    sshConfig: sshConfig.host ? sshConfig : undefined,
    apolloEnv: draft.apolloEnv ?? "",
    apolloAppId: draft.apolloAppId ?? "",
    apolloCluster: draft.apolloCluster ?? "",
    apolloNamespaceName: draft.apolloNamespaceName ?? "",
    apolloToken: draft.apolloToken ?? "",
    consulToken: draft.consulToken ?? "",
    consulDatacenter: draft.consulDatacenter ?? "",
    consulKeyPrefix: draft.consulKeyPrefix ?? "",
  });
}

function sourceAddress(conn: Pick<Connection, "sourceType" | "localPath" | "baseUrl">): string {
  return conn.sourceType === "local-snapshot" ? conn.localPath || conn.baseUrl : conn.baseUrl;
}

function connectionLabelMeta(conn: Pick<Connection, "name" | "sourceName">): string {
  const sourceName = conn.sourceName?.trim();
  const label = conn.name?.trim();
  return label && label !== sourceName ? label : "";
}

function normalizedConnSearchText(value: string): string {
  return value.toLowerCase().normalize("NFKC");
}

/** 模糊匹配的加分项：查询词按字符顺序散落在文本里也算命中（如「阿里中服」匹配「阿里云-中间件服务器」）。 */
function isOrderedSubsequence(needle: string, haystack: string): boolean {
  let index = 0;
  for (const ch of haystack) {
    if (ch === needle[index]) index += 1;
    if (index === needle.length) return true;
  }
  return needle.length === 0;
}

function copyLabel(value: string | undefined, fallback: string, suffix: string): string {
  const base = value?.trim() || fallback;
  return base.includes(suffix) ? base : `${base}${suffix}`;
}

function getHelpPopover(text: string, target: HTMLElement): HelpPopover {
  const rect = target.getBoundingClientRect();
  const width = Math.min(320, Math.max(220, window.innerWidth - 24));
  const left = Math.min(Math.max(rect.left + rect.width / 2 - width / 2, 12), window.innerWidth - width - 12);
  const estimatedHeight = 92;
  const top =
    rect.top > estimatedHeight + 18 ? rect.top - estimatedHeight - 8 : Math.min(rect.bottom + 8, window.innerHeight - estimatedHeight - 12);
  return { text, top, left };
}

function HelpTip({ text, onShow, onHide }: { text: string; onShow: (popover: HelpPopover) => void; onHide: () => void }) {
  const show = (target: EventTarget & HTMLElement) => onShow(getHelpPopover(text, target));
  return (
    <span
      className="help-tip"
      title={text}
      aria-hidden="true"
      onMouseEnter={(e) => show(e.currentTarget)}
      onFocus={(e) => show(e.currentTarget)}
      onMouseLeave={onHide}
      onBlur={onHide}
    >
      ?
    </span>
  );
}

function FieldLabel({
  children,
  tip,
  required = false,
  id,
  onHelpShow,
  onHelpHide,
}: {
  children: ReactNode;
  tip?: string;
  required?: boolean;
  /**
   * 标题元素的 id（轮67 R67-WP9）：给那些「同一只 <label> 里还坐着动作按钮」的框用。
   * label 内其它交互元素的文字会被浏览器的 accname 算法并进输入框的名字，
   * 唯一干净的来源是显式 `aria-labelledby` 指向这只只有标题文字的元素。
   */
  id?: string;
  onHelpShow: (popover: HelpPopover) => void;
  onHelpHide: () => void;
}) {
  return (
    <span className="field-label" id={id}>
      <span>{children}</span>
      {required && (
        <span className="required-mark" aria-hidden="true">
          *
        </span>
      )}
      {tip && <HelpTip text={tip} onShow={onHelpShow} onHide={onHelpHide} />}
    </span>
  );
}

const sshLockIconPaths = ["M8 10V7.5a4 4 0 0 1 8 0V10", "M5.5 10h13v9h-13z", "M12 13.5v2"];

/**
 * SSH 徽标前的线性锁（轮79 E3）。
 *
 * 以前这里挂的是彩色 emoji 🔒：它与全站线性图标不同族，会进徽标的可访问名（读屏念「锁 号 SSH」），
 * 且 Windows/macOS 两套字形宽窄不同。图标语言只留一套：`fill:none` + `stroke:currentColor`，与
 * `PasswordField` 的眼睛、`ConfigBrowser` 的工具图标同一档。
 */
function SshLockIcon() {
  return (
    <svg className="conn-ssh-badge-icon" viewBox="0 0 24 24" aria-hidden="true">
      {sshLockIconPaths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

export default function ConnectionManager({ onClose, onChange, embedded = false }: Props) {
  const { t } = useTranslation();
  // 忽略键预设是全局设置：挂载读一次 + 订阅更新，保证设置页改完预设后这里立刻跟上。
  const settings = useSettings();
  const defaultNewEnvironment = t("connection.environmentDev");
  // 轮47 R47-02：惰性初值。原来 useState(loadConnections()) 每次渲染都解析一遍磁盘再丢弃
  // （实测每轮 5.8 µs，60 条连接时 69.8 µs）——React 只消费首帧返回值，其余全是白读。
  // 这份列表的重取入口是 refresh()（写侧显式调用），不依赖渲染期读盘。
  const [list, setList] = useState<Connection[]>(() => loadConnections());
  const [sshProfiles, setSSHProfiles] = useState<SSHProfile[]>(() => loadSSHProfiles());
  // 连接全局变量：数量显示在左栏入口按钮上；弹层保存/删除后由 handleVariablesChanged 刷新。
  const [varsOpen, setVarsOpen] = useState(false);
  const [varsCount, setVarsCount] = useState(() => loadConnectionVariables().length);
  const [draft, setDraft] = useState<Draft>(emptyDraft(defaultNewEnvironment));
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // 测试连接的第二行：服务发现链路单独报（「配置通、服务不通」是真实故障形态）
  const [serviceProbe, setServiceProbe] = useState<{ ok: boolean; text: string } | null>(null);
  const [testTrace, setTestTrace] = useState<TestTrace | null>(null);
  const [testResultKey, setTestResultKey] = useState<string | null>(null);
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [helpPopover, setHelpPopover] = useState<HelpPopover | null>(null);
  const [localValidation, setLocalValidation] = useState<LocalSnapshotValidation | null>(null);
  const [validatingLocal, setValidatingLocal] = useState(false);
  const [selectingLocalDir, setSelectingLocalDir] = useState(false);
  const [namespaceLoadingKey, setNamespaceLoadingKey] = useState<string | null>(null);
  const [namespaceResultKey, setNamespaceResultKey] = useState<string | null>(null);
  const [namespaceOptions, setNamespaceOptions] = useState<Namespace[]>([]);
  const [namespaceError, setNamespaceError] = useState<string | null>(null);
  // 连点/回车连发保护（r145 B4）：凭据结算是异步的，第二次 save 会拿同一份草稿再落一次盘。
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [activeProject, setActiveProject] = useState(emptyDraft(defaultNewEnvironment).projectName ?? DEFAULT_PROJECT_NAME);
  // 项目文件夹默认全部折叠：只记「当前已展开」的项目名；新建 / 保存 / 打开连接时会自动加入展开集合。
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set());
  const [connectionSearch, setConnectionSearch] = useState("");
  const [activeEnvironment, setActiveEnvironment] = useState(emptyDraft(defaultNewEnvironment).environmentName ?? defaultNewEnvironment);
  const [creatingProject, setCreatingProject] = useState(false);
  const [renamingProject, setRenamingProject] = useState<{ oldName: string; value: string } | null>(null);
  // 待确认删除的连接 id（点一次 × 进入确认态，再点才删）
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const [serviceBaseModeChoice, setServiceBaseModeChoice] = useState<"" | "same" | "console" | "custom">("");
  const [showSSHConfig, setShowSSHConfig] = useState(false);
  // 读库是异步的：用户在读回来之前切到别的连接/新建表单时，这一份过期结果必须丢掉（轮142 C）。
  const openSeqRef = useRef(0);
  const currentTestKey = connectionTestKey(draft);
  const currentNamespaceKey = namespaceLoadKey(draft);
  const currentTestKeyRef = useRef(currentTestKey);
  const currentNamespaceKeyRef = useRef(currentNamespaceKey);
  const testingCurrent = testingKey === currentTestKey;
  const loadingNamespaces = namespaceLoadingKey === currentNamespaceKey;
  const visibleNamespaces = namespaceResultKey === currentNamespaceKey ? namespaceOptions : [];
  const visibleNamespaceError = namespaceResultKey === currentNamespaceKey ? namespaceError : null;
  const visibleTestTrace = testResultKey === currentTestKey ? testTrace : null;
  const visibleTestMsg = testResultKey === null || testResultKey === currentTestKey ? testMsg : null;

  useEffect(() => {
    currentTestKeyRef.current = currentTestKey;
  }, [currentTestKey]);

  useEffect(() => {
    currentNamespaceKeyRef.current = currentNamespaceKey;
  }, [currentNamespaceKey]);

  // Esc 关闭弹框改用分层注册表：表单内的自绘下拉/候选弹层（dropdown 优先级）展开时先吃掉 Esc，
  // 不会再出现「一次 Esc 同时收起下拉并关掉整个连接弹框」；内嵌在设置页时不参与。
  useEscape(!embedded, onClose, EscapePriority.overlay);

  // 行内重命名是面板内部的瞬时编辑层，必须自己登记（R61）：焦点在这个输入框里按 Esc，
  // 只想退出重命名，不该连整个连接管理面板一起关掉。门控与上面那条对齐——
  // 面板内嵌在设置页时不参与，否则会替设置页其余表单吃掉 Esc。
  useEscape(!embedded && !!renamingProject, () => setRenamingProject(null), EscapePriority.find);

  // 焦点陷阱：内嵌在设置页里时不参与，否则会替设置页其余表单吃掉 Tab。
  const modalRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // 轮67 R67-WP9：本地快照目录与默认命名空间这两只框，动作按钮就坐在同一只 <label> 里
  // （选目录/校验/加载命名空间/重试/复制）。名字来源改成显式指向标题元素，
  // 读屏念出来的才是「默认命名空间 ID（留空=public）」而不是「…加载命名空间」。
  // 「项目」这一栏更特殊：同一只 <label> 里并排坐着下拉框和新建时的文本框（按条件只显其一），
  // HTML 的隐式关联只认子树里第一只 labelable 后代——文本框因此在读屏里彻底没名字。
  // 两只都显式指向标题元素，切到「新建项目」时也念得出「项目」。
  const projectCaptionId = useId();
  const localPathCaptionId = useId();
  const namespaceCaptionId = useId();
  useDialogFocus({ active: !embedded, containerRef: modalRef });
  const overlayDismiss = useOverlayDismiss(onClose);

  const set = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    if ("localPath" in patch || "sourceType" in patch) setLocalValidation(null);
  };

  const setDistribution = (distribution: Draft["distribution"]) => {
    setDraft((d) => ({
      ...d,
      distribution,
      authType: distribution === "aliyun-mse" ? "aliyun-aksk" : "nacos-password",
      username: distribution === "aliyun-mse" ? "" : d.username || "nacos",
      password: distribution === "aliyun-mse" ? "" : d.password,
    }));
  };

  const presetOptions = ignorePresetOptions(settings);
  const globalPresetName = presetOptions.find((opt) => opt.isGlobalDefault)?.name ?? t("ignorePresets.managerTitle");
  const draftPresetId = draft.defaultIgnorePresetId ?? "";
  // 被删除/未知的引用：保留原值并补一个占位项，避免原生 select 落到空选中且控制台告警。
  const draftPresetMissing = draftPresetId !== "" && !presetOptions.some((opt) => opt.id === draftPresetId);

  const setSSH = (patch: Partial<SSHConfig>) => {
    setDraft((d) => ({
      ...d,
      sshProfileId: "",
      sshConfig: {
        host: "",
        port: SSH_DEFAULT_PORT,
        username: "root",
        authType: "password" as const,
        ...d.sshConfig,
        ...patch,
      },
    }));
  };

  const selectedSSHProfile = sshProfiles.find((profile) => profile.id === draft.sshProfileId);

  const setSSHProfile = (profileId: string) => {
    if (!profileId) {
      setDraft((d) => ({
        ...d,
        sshProfileId: "",
        sshConfig: d.sshConfig ?? {
          host: "",
          port: SSH_DEFAULT_PORT,
          username: "root",
          authType: "password",
        },
      }));
      setShowSSHConfig(true);
      return;
    }
    setDraft((d) => ({ ...d, sshProfileId: profileId, sshConfig: undefined }));
    setShowSSHConfig(true);
  };

  const copySSHProfileToInline = async () => {
    if (!selectedSSHProfile) return;
    // 档案的凭据多半已在系统库里（config 里是空的）：不先读回来就复制，
    // 内联草稿会带着一份缺口令的配置（轮142 C）。
    const snapshot = await loadSSHSecretsForEdit(selectedSSHProfile.config, selectedSSHProfile.sshSecretRefs);
    setDraft((d) => ({
      ...d,
      sshProfileId: "",
      sshConfig: { ...selectedSSHProfile.config, ...sshSecretPatch(snapshot.values) },
      /*
       * 连接自己原来那份大凭据指针一并摘掉：此刻语义是「改用这份档案的值内联」，
       * 留着旧指针会在保存时把刚复制进来的值判成「没动」→ 内联清空 → 值哪儿都不在。
       * 库里那条旧条目就此没人引用，同一个 (namespace, ownerId, field) 下次入库会直接覆盖。
       */
      sshSecretRefs: undefined,
      sshSecretBaseline: snapshot.baseline,
    }));
    setShowSSHConfig(true);
    const message = secretHydrationMessage([
      {
        fields: SSH_SECRET_FIELDS,
        values: snapshot.values,
        unavailable: snapshot.unavailable,
        labelOf: sshSecretLabel,
        inlineValueOf: (field) => selectedSSHProfile.config[field as SSHSecretField] ?? "",
      },
    ]);
    if (message) setTestMsg(message);
  };

  const saveInlineSSHAsProfile = () => {
    // 先按原值查端口，再 normalizeSSHConfig：normalize 里 `port || 22` 会把 0 悄悄夹成合法默认值，
    // 检查顺序反了就等于把刚立的规则又吞回去（R24）
    const blockedPort = sshPortIssues(draft.sshConfig, { port: t("connection.sshPort"), localPort: t("connection.localPortShort") })[0];
    if (blockedPort) {
      setTestMsg({ ok: false, text: blockedPort });
      return;
    }
    const config = normalizeSSHConfig(draft.sshConfig);
    if (!config.host.trim() || !config.username.trim()) {
      setTestMsg({ ok: false, text: t("connection.sshProfileRequired") });
      return;
    }
    const profile = upsertSSHProfile({
      name: draft.name?.trim() || draft.sourceName?.trim() || `${config.username}@${config.host}`,
      config,
    });
    setSSHProfiles(loadSSHProfiles());
    setDraft((d) => ({ ...d, sshProfileId: profile.id, sshConfig: undefined }));
    setShowSSHConfig(true);
    setTestMsg({ ok: true, text: t("connection.sshProfileSaved") });
  };

  const setAccessMode = (mode: "direct" | "ssh") => {
    if (mode === "direct") {
      setDraft((d) => ({ ...d, sourceType: "nacos", sshConfig: undefined, sshProfileId: "" }));
      setShowSSHConfig(false);
      return;
    }

    setDraft((d) => ({
      ...d,
      sourceType: "nacos",
      sshConfig: d.sshProfileId
        ? undefined
        : (d.sshConfig ?? {
            host: "",
            port: SSH_DEFAULT_PORT,
            username: "root",
            authType: "password",
          }),
    }));
    setShowSSHConfig(true);
  };

  const connSearchTokens = normalizedConnSearchText(connectionSearch.trim()).split(/\s+/).filter(Boolean);
  const connectionMatchesSearch = (conn: Connection): boolean => {
    if (connSearchTokens.length === 0) return true;
    const haystack = normalizedConnSearchText(
      [
        sourceLabel(conn, t),
        connectionLabelMeta(conn),
        conn.name,
        conn.sourceName,
        conn.projectName,
        connectionProjectName(conn),
        conn.environmentName,
        connectionEnvironmentName(conn),
        localizeDefaultName(connectionEnvironmentName(conn), t),
        sourceAddress(conn),
        conn.provider ?? "",
        conn.sourceType ?? "",
        conn.defaultNamespace ?? "",
        conn.defaultGroup ?? "",
        conn.username ?? "",
        ...(conn.tags ?? []),
      ]
        .filter(Boolean)
        .join(" ")
    );
    return connSearchTokens.every((token) => haystack.includes(token) || (token.length >= 2 && isOrderedSubsequence(token, haystack)));
  };
  const allGroupedConnections = list.reduce<{ project: string; environments: { environment: string; connections: Connection[] }[] }[]>(
    (projects, conn) => {
      const project = connectionProjectName(conn);
      const environment = connectionEnvironmentName(conn);
      let projectGroup = projects.find((item) => item.project === project);
      if (!projectGroup) {
        projectGroup = { project, environments: [] };
        projects.push(projectGroup);
      }
      let envGroup = projectGroup.environments.find((item) => item.environment === environment);
      if (!envGroup) {
        envGroup = { environment, connections: [] };
        projectGroup.environments.push(envGroup);
      }
      envGroup.connections.push(conn);
      return projects;
    },
    []
  );
  const projectOptions = allGroupedConnections.map((project) => project.project);
  const groupedConnections =
    connSearchTokens.length === 0
      ? allGroupedConnections
      : allGroupedConnections
          .map((project) => ({
            project: project.project,
            environments: project.environments
              .map((env) => ({ environment: env.environment, connections: env.connections.filter(connectionMatchesSearch) }))
              .filter((env) => env.connections.length > 0),
          }))
          .filter((project) => project.environments.length > 0);
  // 搜索时临时忽略折叠状态，保证命中项一定可见；清空搜索后恢复各项目原来的折叠/展开。
  const isProjectCollapsed = (projectName: string) => connSearchTokens.length === 0 && !expandedProjects.has(projectName);
  const environmentPresets = [
    t("connection.environmentDev"),
    t("connection.environmentTest"),
    t("connection.environmentStaging"),
    t("connection.environmentProd"),
    t("connection.environmentCanary"),
    t("connection.environmentLocal"),
  ];
  const currentEnvironment = draft.environmentName?.trim();
  const environmentOptions = Array.from(
    new Set(
      currentEnvironment && !environmentPresets.includes(currentEnvironment)
        ? [currentEnvironment, ...environmentPresets]
        : environmentPresets
    )
  );
  const accessMode = showSSHConfig || draft.sshConfig || draft.sshProfileId ? "ssh" : "direct";

  // 「服务发现基址」的三个选项：与主地址相同 / 控制台 8080（自建 Nacos 3 常见形态）/ 自定义。
  // 控制台地址由主地址推导——把端口换成 8080、丢掉 /nacos 之类前缀；
  // 推不出来就退化成自定义输入，避免给出一个错的地址。
  const consoleBaseHint = (() => {
    const base = (draft.baseUrl ?? "").trim();
    if (!base) return "";
    try {
      const parsed = new URL(base);
      parsed.port = "8080";
      parsed.pathname = "";
      parsed.search = "";
      return `${parsed.protocol}//${parsed.host}`;
    } catch {
      return "";
    }
  })();
  const normalizedServiceBase = (draft.serviceBaseUrl ?? "").trim().replace(/\/+$/, "");
  const derivedServiceBaseMode =
    normalizedServiceBase === "" ? "same" : consoleBaseHint && normalizedServiceBase === consoleBaseHint ? "console" : "custom";
  // 用户手选过的档位优先：选「自定义…」但还没填字时，值仍是空串，
  // 但界面必须停在自定义（否则输入框会瞬间消失，永远填不进去）。
  const serviceBaseMode = serviceBaseModeChoice || derivedServiceBaseMode;
  const nacosSourceNamePresets = [
    { label: t("connection.sourcePresetPublic"), mode: "direct" as const },
    { label: t("connection.sourcePresetCloudIntranet"), mode: "direct" as const },
    { label: t("connection.sourcePresetCompanyIntranet"), mode: "direct" as const },
    { label: t("connection.sourcePresetOffice"), mode: "direct" as const },
  ];
  const localSnapshotSourceNamePreset = { label: t("connection.sourcePresetLocalSnapshot"), mode: "direct" as const };
  const sourceNamePresets = draft.provider === "local" ? [localSnapshotSourceNamePreset] : nacosSourceNamePresets;
  const selectedSourcePreset = sourceNamePresets.some((item) => item.label === draft.sourceName) ? (draft.sourceName ?? "") : "";
  /*
   * 本地快照用另一套表单（r145 D1~D6）。
   *
   * 它是离线目录：没有地址、没有鉴权、也写不回任何环境。原先跟 Nacos 才有关系的字段全留在页面上，
   * 「安全」区块底下只剩孤零零一句「未启用代理」，「写入确认策略」选的是一条永远不会生效的策略——
   * 用户得自己判断哪几格跟自己无关。
   *
   * 「来源入口」下拉保留：本地快照这一档它只剩「本地快照」一个预设，但那是「一键回到默认来源名称」的入口，
   * 拆掉就少一个功能（轮145 试过，两条既有判据当场红）。
   */
  const isLocalSnapshotDraft = draft.provider === "local";
  // 改了目录就等于还没校验过：先在这里说清楚，而不是等点保存时被一句拦截闷住（轮145 D 组的静默失败）。
  const snapshotPathNeedsValidation =
    isLocalSnapshotDraft && !!draft.localPath?.trim() && (!localValidation?.valid || !isSameSnapshotPath(localValidation.path, draft.localPath));
  const currentProjectName = (draft.projectName ?? DEFAULT_PROJECT_NAME).trim();
  const selectedProjectOption = !creatingProject && projectOptions.includes(currentProjectName) ? currentProjectName : "__new__";
  const showProjectInput = creatingProject || projectOptions.length === 0 || selectedProjectOption === "__new__";

  function deriveSourceType(provider: Draft["provider"]): Draft["sourceType"] {
    if (provider === "local") return "local-snapshot";
    return "nacos";
  }

  const setProvider = (provider: Draft["provider"]) => {
    const sourceType = deriveSourceType(provider);
    setDraft((d) => {
      const wasUsingNacosPreset = nacosSourceNamePresets.some((item) => item.label === d.sourceName);
      const wasUsingLocalSnapshotPreset = d.sourceName === localSnapshotSourceNamePreset.label;
      const shouldDefaultLocalName = sourceType === "local-snapshot" && (!d.sourceName?.trim() || wasUsingNacosPreset);
      const shouldClearLocalName = sourceType !== "local-snapshot" && wasUsingLocalSnapshotPreset;

      return {
        ...d,
        provider,
        sourceType,
        distribution: provider === "apollo" || provider === "consul" ? "opensource" : d.distribution,
        authType: provider === "apollo" || provider === "consul" ? "none" : d.authType,
        username: provider === "apollo" || provider === "consul" ? "" : d.username,
        password: provider === "apollo" || provider === "consul" ? "" : d.password,
        apolloEnv: provider === "apollo" ? d.apolloEnv || "DEV" : d.apolloEnv,
        apolloCluster: provider === "apollo" ? d.apolloCluster || "default" : d.apolloCluster,
        apolloNamespaceName: provider === "apollo" ? d.apolloNamespaceName || "application" : d.apolloNamespaceName,
        consulDatacenter: provider === "consul" ? d.consulDatacenter || "dc1" : d.consulDatacenter,
        sourceName: shouldDefaultLocalName ? localSnapshotSourceNamePreset.label : shouldClearLocalName ? "" : d.sourceName,
      };
    });
    setLocalValidation(null);
  };

  const refresh = () => {
    const next = loadConnections();
    setList(next);
    onChange(next);
  };

  const openVariables = () => {
    setVarsCount(loadConnectionVariables().length);
    setVarsOpen(true);
  };

  const closeVariables = () => {
    setVarsOpen(false);
    setVarsCount(loadConnectionVariables().length);
  };

  /**
   * 变量保存/删除之后：连接字段里的 `${KEY}` 和凭据在运行时解析，已经缓存的令牌与版本缓存
   * 可能属于旧变量值，全部清掉，下一次请求按新值重新鉴权/拉取。连接列表本身不变，照常回传给宿主。
   */
  const handleVariablesChanged = () => {
    setVarsCount(loadConnectionVariables().length);
    const next = loadConnections();
    setList(next);
    onChange(next);
    for (const c of next) clearToken(c.id, c.baseUrl);
  };

  // 凭据字段展示名（轮142 C）。两张表不能混用：小凭据的 password 是 Nacos 密码，大凭据的 password 是 SSH 口令。
  const connectionSecretLabel = (field: string) => t(CONNECTION_SECRET_LABEL_KEYS[field as ConnectionSecretField]);
  const sshSecretLabel = (field: string) => t(SSH_SECRET_LABEL_KEYS[field as SSHSecretField]);
  const joinFieldNames = (names: string[]) => Array.from(new Set(names)).join(" / ");

  /**
   * 打开表单读回凭据后的就近说明（轮142 C）：
   * 读不回来必须说——否则用户以为「这条连接的密码本来就是空的」，抄一遍别处的密码盖上；
   * 读回来了也要说一句，免得有人把这些值当本地数据拷走（它其实只在内存里）。
   */
  const secretHydrationMessage = (
    groups: {
      fields: readonly string[];
      values: Record<string, string>;
      unavailable: { field: string }[];
      labelOf: (field: string) => string;
      inlineValueOf: (field: string) => string;
    }[]
  ): { ok: boolean; text: string } | null => {
    const unreadable: string[] = [];
    const loaded: string[] = [];
    for (const group of groups) {
      for (const field of group.fields) {
        if ((group.values[field] ?? "") && !group.inlineValueOf(field)) loaded.push(group.labelOf(field));
      }
      for (const notice of group.unavailable) unreadable.push(group.labelOf(notice.field));
    }
    if (unreadable.length > 0) {
      return { ok: false, text: t("credentials.editUnreadable", { fields: joinFieldNames(unreadable) }) };
    }
    if (loaded.length > 0) {
      return { ok: true, text: t("credentials.editLoaded", { fields: joinFieldNames(loaded) }) };
    }
    return null;
  };

  // 凭据来源的就近说明（轮142 C）：值在系统凭据库里、本地数据只剩指针时，得说清「这里不是空的」。
  const secretSourceNote = (labels: string[]) =>
    labels.length === 0 ? null : (
      <div className="settings-panel-note secret-source-note">
        {t("credentials.vaultNote", { fields: joinFieldNames(labels) })}
      </div>
    );
  const storedConnectionSecretLabels = (fields: readonly ConnectionSecretField[]) =>
    fields.filter((field) => draft.secretRefs?.[field]?.status === "stored").map((field) => t(CONNECTION_SECRET_LABEL_KEYS[field]));
  const storedSSHSecretLabels = (fields: readonly SSHSecretField[]) =>
    fields.filter((field) => draft.sshSecretRefs?.[field]?.status === "stored").map((field) => t(SSH_SECRET_LABEL_KEYS[field]));

  const expandProject = (projectName: string) => {
    setExpandedProjects((current) => {
      if (current.has(projectName)) return current;
      const next = new Set(current);
      next.add(projectName);
      return next;
    });
  };

  const toggleProjectExpanded = (projectName: string) => {
    setExpandedProjects((current) => {
      const next = new Set(current);
      if (next.has(projectName)) next.delete(projectName);
      else next.add(projectName);
      return next;
    });
  };

  const startNew = (projectName = activeProject, environmentName = activeEnvironment) => {
    openSeqRef.current += 1;
    const next = {
      ...emptyDraft(defaultNewEnvironment),
      projectName: projectName || DEFAULT_PROJECT_NAME,
      environmentName: environmentName || defaultNewEnvironment,
    };
    setActiveProject(next.projectName ?? DEFAULT_PROJECT_NAME);
    setActiveEnvironment(next.environmentName ?? defaultNewEnvironment);
    expandProject(next.projectName ?? DEFAULT_PROJECT_NAME);
    setDraft(next);
    setCreatingProject(!projectOptions.includes((next.projectName ?? "").trim()));
    setTestMsg(null);
    setNamespaceResultKey(null);
    setNamespaceOptions([]);
    setNamespaceError(null);
    setConfirmDel(null);
    setShowSSHConfig(false);
  };

  /**
   * 打开一条连接的编辑表单（轮142 C）。凭据迁到系统库后本地只剩指针，必须先把值读回内存草稿，
   * 否则点开一条迁过的连接看到的是空密码/空 AK-SK——和隧道档案同一个根因。
   * 读库失败不阻断编辑：那一条留空 + 提示重新填写，其余字段照常可改可存。
   */
  const openConnection = async (c: Connection, notice?: { ok: boolean; text: string } | null) => {
    const seq = (openSeqRef.current += 1);
    const [secrets, sshSecrets] = await Promise.all([
      loadConnectionSecretsForEdit(c),
      loadSSHSecretsForEdit(c.sshConfig, c.sshSecretRefs),
    ]);
    if (openSeqRef.current !== seq) return;
    expandProject(connectionProjectName(c));
    setActiveProject(connectionProjectName(c));
    setActiveEnvironment(connectionEnvironmentName(c));
    setDraft({
      ...c,
      ...connectionSecretPatch(secrets.values),
      sshConfig: c.sshConfig ? { ...c.sshConfig, ...sshSecretPatch(sshSecrets.values) } : c.sshConfig,
      secretBaseline: secrets.baseline,
      sshSecretBaseline: sshSecrets.baseline,
    });
    // 「能不能当新项目」要按保存之后的名册判：渲染期那份 projectOptions 是点保存时的闭包，
    // 刚存进去的项目还不在里面，照它判会把下拉换成输入框（轮145 A 组：保存后新增来源拿不到项目下拉）。
    setCreatingProject(!loadConnections().some((item) => connectionProjectName(item) === connectionProjectName(c)));
    setTestMsg(null);
    setNamespaceResultKey(null);
    setNamespaceOptions([]);
    setNamespaceError(null);
    setLocalValidation(
      c.localValidation
        ? {
            valid: c.localValidation.valid,
            path: c.localPath ?? "",
            code: c.localValidation.code ?? "",
            message: c.localValidation.message,
            configCount: c.localValidation.configCount,
            schemaVersion: c.localValidation.schemaVersion ?? 0,
            layout: c.localValidation.layout ?? "",
            legacy: c.localValidation.legacy ?? false,
            hasManifest: false,
            matchedMarkers: [],
            checkedAt: c.localValidation.checkedAt,
          }
        : null
    );
    setConfirmDel(null);
    setShowSSHConfig(!!c.sshConfig?.host || !!c.sshProfileId);
    const message = secretHydrationMessage([
      {
        fields: CONNECTION_SECRET_FIELDS,
        values: secrets.values,
        unavailable: secrets.unavailable,
        labelOf: connectionSecretLabel,
        inlineValueOf: (field) => (c as unknown as Record<string, string | undefined>)[field] ?? "",
      },
      {
        fields: SSH_SECRET_FIELDS,
        values: sshSecrets.values,
        unavailable: sshSecrets.unavailable,
        labelOf: sshSecretLabel,
        inlineValueOf: (field) => c.sshConfig?.[field as SSHSecretField] ?? "",
      },
    ]);
    // 保存后的「已保存」优先于「表单已就绪/凭据读回」那句：刚点的是保存，读的是保存的结果（r145 A4）。
    setTestMsg(notice ?? message ?? null);
  };

  const edit = (c: Connection) => {
    void openConnection(c);
  };

  const duplicateConnection = async (c: Connection) => {
    const sourceName = copyLabel(connectionSourceName(c), t("connection.sourceName"), t("connection.copySuffix"));
    const label = copyLabel(c.name, sourceName, t("connection.copySuffix"));
    const seq = (openSeqRef.current += 1);
    const [secrets, sshSecrets] = await Promise.all([
      loadConnectionSecretsForEdit(c),
      loadSSHSecretsForEdit(c.sshConfig, c.sshSecretRefs),
    ]);
    if (openSeqRef.current !== seq) return;
    setActiveProject(connectionProjectName(c));
    setActiveEnvironment(connectionEnvironmentName(c));
    setDraft({
      ...c,
      id: undefined,
      name: label,
      sourceName,
      isDefaultSource: false,
      ...connectionSecretPatch(secrets.values),
      sshConfig: c.sshConfig ? { ...c.sshConfig, ...sshSecretPatch(sshSecrets.values) } : c.sshConfig,
      /*
       * 复制件不带源记录的指针（轮142 C 的第三种形状）：指针的 ownerId 是源连接，
       * 新连接攥着它既读不到、normalize 也不报错，凭据等于凭空丢。
       * 明文铺进内联草稿＝迁移前的老形状，保存时由「迁移凭据」按新 id 重新入库。
       */
      secretRefs: undefined,
      sshSecretRefs: undefined,
      secretBaseline: {},
      sshSecretBaseline: {},
    });
    setCreatingProject(!projectOptions.includes(connectionProjectName(c)));
    setTestTrace(null);
    setTestResultKey(null);
    setTestingKey(null);
    setNamespaceResultKey(null);
    setNamespaceOptions([]);
    setNamespaceError(null);
    setLocalValidation(
      c.localValidation
        ? {
            valid: c.localValidation.valid,
            path: c.localPath ?? "",
            code: c.localValidation.code ?? "",
            message: c.localValidation.message,
            configCount: c.localValidation.configCount,
            schemaVersion: c.localValidation.schemaVersion ?? 0,
            layout: c.localValidation.layout ?? "",
            legacy: c.localValidation.legacy ?? false,
            hasManifest: false,
            matchedMarkers: [],
            checkedAt: c.localValidation.checkedAt,
          }
        : null
    );
    setConfirmDel(null);
    setShowSSHConfig(!!c.sshConfig?.host || !!c.sshProfileId);
    const message = secretHydrationMessage([
      {
        fields: CONNECTION_SECRET_FIELDS,
        values: secrets.values,
        unavailable: secrets.unavailable,
        labelOf: connectionSecretLabel,
        inlineValueOf: (field) => (c as unknown as Record<string, string | undefined>)[field] ?? "",
      },
      {
        fields: SSH_SECRET_FIELDS,
        values: sshSecrets.values,
        unavailable: sshSecrets.unavailable,
        labelOf: sshSecretLabel,
        inlineValueOf: (field) => c.sshConfig?.[field as SSHSecretField] ?? "",
      },
    ]);
    setTestMsg(message ?? { ok: true, text: t("connection.copyReady") });
  };

  const selectContext = (projectName: string, environmentName?: string) => {
    setActiveProject(projectName);
    setCreatingProject(false);
    if (environmentName) setActiveEnvironment(environmentName);
    if (!draft.id) {
      setDraft((d) => ({
        ...d,
        projectName,
        environmentName: environmentName ?? d.environmentName ?? DEFAULT_ENVIRONMENT_NAME,
      }));
    }
  };

  /** 点击项目文件夹整行：选中上下文，同时像文件夹一样展开 / 收起；搜索态下结果已强制展开，不再切换。 */
  const handleProjectTitleClick = (projectName: string) => {
    selectContext(projectName);
    if (connSearchTokens.length === 0) toggleProjectExpanded(projectName);
  };

  const commitProjectRename = () => {
    if (!renamingProject) return;
    const nextName = renamingProject.value.trim();
    if (!nextName) {
      setRenamingProject(null);
      return;
    }
    const next = renameProject(renamingProject.oldName, nextName);
    setList(next);
    onChange(next);
    if (activeProject === renamingProject.oldName) setActiveProject(nextName);
    // 重命名只是换了文件夹名：原本展开的继续保持展开（默认折叠后尤其不能把正在看的项目藏起来）。
    setExpandedProjects((current) => {
      if (!current.has(renamingProject.oldName)) return current;
      const updated = new Set(current);
      updated.delete(renamingProject.oldName);
      updated.add(nextName);
      return updated;
    });
    setDraft((d) => ({
      ...d,
      projectName: (d.projectName ?? DEFAULT_PROJECT_NAME) === renamingProject.oldName ? nextName : d.projectName,
    }));
    setRenamingProject(null);
  };

  // 端口非法的唯一判据（R24）：输入框下的行内错误、保存按钮的禁用与 title、save() 的拦截都读它，
  // 三处不会各说一套。留空不在这一步报错——失焦时会回弹默认端口，用户敲字中途看到红字只会碍事。
  const portBlock = sshPortIssues(draft.sshConfig, {
    port: t("connection.sshPort"),
    localPort: t("connection.localPortShort"),
  })[0];

  /**
   * 保存被拦下时的唯一送达口径（r145 B1）。
   *
   * 这条消息区的可见性受 `visibleTestMsg` 那道闸管：`testResultKey` 只要还停在旧草稿指纹上，
   * 新写的消息就一个字都不显示。端口非法那条早退一直按「先清闸再写消息」办，另外三条没做——
   * 于是「改了目录直接点保存」变成屏幕上毫无反应的静默失败（轮145 实测 D 组）。
   * 所有早退一律走这里，不许再各写一套。
   */
  const announceSaveBlock = (text: string) => {
    setTestTrace(null);
    setTestResultKey(null);
    setTestMsg({ ok: false, text });
  };

  /**
   * 把草稿里的凭据字段结算进系统库（轮142 C 的三路判定），就地改写 target，返回没能进库的字段说明。
   *
   * 拆出来的理由：这步要碰外部密钥库，可能整条抛错。留在 save 里时一次抛错让 upsertConnection
   * 根本执行不到——用户按了保存，屏幕上既没成功也没失败（轮145 实测的第二种静默失败）。
   * 调用方负责 try/catch 并保证「连接照存、只是这几条字段本次以明文留在本地」。
   */
  const settleSecretsInto = async (target: Draft): Promise<string | null> => {
    const ownerId = draft.id as string;
    const noticeParts: string[] = [];
    const collectNotices = (notices: SecretEditNotice[], labelOf: (field: string) => string) => {
      for (const kind of ["write", "delete"] as const) {
        const names = notices.filter((item) => item.kind === kind).map((item) => labelOf(item.field));
        if (names.length === 0) continue;
        noticeParts.push(
          t(kind === "write" ? "credentials.editWriteFailed" : "credentials.editDeleteFailed", {
            fields: joinFieldNames(names),
          })
        );
      }
    };

    const settledConnection = await settleConnectionSecrets({
      ownerId,
      draft: target,
      baseline: draft.secretBaseline ?? {},
      refs: target.secretRefs,
    });
    Object.assign(target, connectionSecretPatch(settledConnection.inline));
    target.secretRefs = settledConnection.pointers;
    collectNotices(settledConnection.notices, connectionSecretLabel);

    if (target.sshConfig) {
      const settledSSH = await settleSSHSecrets({
        namespace: "connection-ssh",
        ownerId,
        draft: target.sshConfig,
        baseline: draft.sshSecretBaseline ?? {},
        refs: target.sshSecretRefs,
      });
      target.sshConfig = { ...target.sshConfig, ...sshSecretPatch(settledSSH.inline) };
      target.sshSecretRefs = settledSSH.pointers;
      collectNotices(settledSSH.notices, sshSecretLabel);
    } else {
      // 改用档案、或 host 空到不存 SSH 配置：连接自己那份大凭据指针不再留着。
      target.sshSecretRefs = undefined;
    }
    return noticeParts.join("；") || null;
  };

  const persistDraft = async () => {
    // 按钮 disabled 拦不住「单行输入框回车＝保存」那条路径，这里再兜一道；
    // 清掉旧测试结果，否则这条理由会被当成上一次测试的残留而看不见。
    if (portBlock) {
      announceSaveBlock(portBlock);
      return;
    }
    if (!draft.sourceName?.trim() || (draft.provider !== "local" && !draft.baseUrl.trim())) {
      announceSaveBlock(t("connection.nameAndAddressRequired"));
      return;
    }
    if (draft.provider === "local") {
      if (!draft.localPath?.trim()) {
        announceSaveBlock(t("connection.localPathRequired"));
        return;
      }
      // 校验结果里的 path 来自 Go 侧，用户填的是另一套写法（尾部分隔符、盘符大小写、混用 /）。
      // 严格相等会把「页面明明显示目录有效」的草稿判成未校验，用户卡在改不动也存不了之间（轮145 C 组）。
      if (!draft.forceLocalSnapshot && (!localValidation?.valid || !isSameSnapshotPath(localValidation.path, draft.localPath))) {
        announceSaveBlock(t("connection.localValidationRequired"));
        return;
      }
    }
    if (draft.provider === "apollo") {
      if (!draft.apolloToken?.trim() || !draft.apolloAppId?.trim() || !draft.apolloCluster?.trim() || !draft.apolloNamespaceName?.trim()) {
        announceSaveBlock(t("connection.apolloRequired"));
        return;
      }
    }
    // SSH 配置：host 为空则不保存
    const toSave = { ...draft };
    if (toSave.sshProfileId) {
      toSave.sshConfig = undefined;
    }
    if (toSave.sshConfig && !toSave.sshConfig.host?.trim()) {
      toSave.sshConfig = undefined;
    } else if (toSave.sshConfig) {
      const { remoteHost: _remoteHost, remotePort: _remotePort, ...sshConfig } = toSave.sshConfig;
      toSave.sshConfig = sshConfig;
    }

    /*
     * 凭据结算（轮142 C）：编辑已有连接才走「没动/改过/清空」三路判定——表单里带着从系统库读回的
     * 明文，直接整份落盘就等于把刚迁走的凭据又拉回本地文件，静默退回一次迁移。
     * 新建连接此刻还没有 id、指针没有归属，沿用迁移前的老形状（明文内联，由设置页「迁移凭据」统一入库）。
     */
    let settleFailed: string | null = null;
    if (draft.id) {
      try {
        settleFailed = await settleSecretsInto(toSave);
      } catch (e) {
        // 密钥库那边炸了不能连带把保存一起吞掉：连接照存，改说「这些字段本次以明文留在本地」。
        settleFailed = t("credentials.settleError", { reason: errorText(e) });
      }
    } else {
      toSave.secretRefs = undefined;
      toSave.sshSecretRefs = undefined;
    }

    const sourceName = toSave.sourceName?.trim() || toSave.name.trim();
    const connectionName = toSave.name.trim() || sourceName;
    // 编辑前先留住旧的那份：地址（含本地快照目录）改了要按旧地址清缓存，拿新地址清不出任何东西。
    const previous = draft.id ? list.find((c) => c.id === draft.id) : undefined;
    const saved = upsertConnection({
      ...toSave,
      name: connectionName,
      projectName: toSave.projectName?.trim() || DEFAULT_PROJECT_NAME,
      environmentName: toSave.environmentName?.trim() || DEFAULT_ENVIRONMENT_NAME,
      envRole: toSave.envRole || undefined,
      // 只读来源（本地快照/只读/强制快照）写不进去，这条策略对它没有意义，存了只是在数据里留个假选项。
      writeConfirmPolicy: isReadOnlySource(toSave) ? undefined : toSave.writeConfirmPolicy || undefined,
      sourceName,
      sourceType: toSave.sourceType ?? "nacos",
      localPath: toSave.localPath?.trim() || "",
      forceLocalSnapshot: !!toSave.forceLocalSnapshot,
      localValidation: localValidation
        ? {
            valid: localValidation.valid,
            code: localValidation.code,
            message: localValidation.message,
            configCount: localValidation.configCount,
            schemaVersion: localValidation.schemaVersion,
            layout: localValidation.layout,
            legacy: localValidation.legacy,
            checkedAt: localValidation.checkedAt,
          }
        : undefined,
      baseUrl: toSave.sourceType === "local-snapshot" ? toSave.localPath?.trim() || "" : toSave.baseUrl.trim(),
      defaultNamespace: providerDefaultNamespace(toSave),
      defaultGroup: toSave.provider === "nacos" ? (toSave.defaultGroup ?? "").trim() : "",
      serviceBaseUrl: toSave.provider === "nacos" ? (toSave.serviceBaseUrl ?? "").trim() : "",
      mseInstanceId: toSave.distribution === "aliyun-mse" ? (toSave.mseInstanceId ?? "").trim() : "",
      mseRegion: toSave.distribution === "aliyun-mse" ? (toSave.mseRegion ?? "").trim() : "",
      apolloEnv: toSave.apolloEnv?.trim() || "",
      apolloAppId: toSave.apolloAppId?.trim() || "",
      apolloCluster: toSave.apolloCluster?.trim() || "",
      apolloNamespaceName: toSave.apolloNamespaceName?.trim() || "",
      apolloToken: toSave.apolloToken ?? "",
      consulToken: toSave.consulToken ?? "",
      consulDatacenter: toSave.consulDatacenter?.trim() || "",
      consulKeyPrefix: toSave.consulKeyPrefix?.trim() || "",
    });
    // token 与配置列表/版本缓存按新旧地址各清一次（r145 C1）：
    // 本地快照的 baseUrl 就是目录路径，改了目录只清新地址的话，旧目录那份缓存会一直跟着这条连接。
    clearToken(saved.id, saved.baseUrl);
    if (previous) {
      clearToken(saved.id, previous.baseUrl);
      clearToken(saved.id, sourceAddress(previous));
    }
    refresh();
    // 保存后停在「编辑这条连接」：草稿不丢、标题不翻回「新建连接」（轮145 A 组的 bug1）。
    // 项目/环境/表单要在这一同步段落定，不能等下面读库的异步返回：保存后马上点「新增来源」，
    // 那个按钮拿的是上一次提交的闭包，异步那段还没生效，项目下拉会被换成输入框（回归判据在此）。
    const savedProject = connectionProjectName(saved);
    const savedEnvironment = connectionEnvironmentName(saved);
    setActiveProject(savedProject);
    setActiveEnvironment(savedEnvironment);
    expandProject(savedProject);
    setCreatingProject(false); // 刚落盘的项目必然已经在名册里
    setDraft({
      ...saved,
      secretBaseline: draft.secretBaseline ?? {},
      sshSecretBaseline: draft.sshSecretBaseline ?? {},
    });
    setShowSSHConfig(!!saved.sshConfig?.host || !!saved.sshProfileId);
    // 表单再按 saved 重开一遍：凭据从系统库读回来，免得刚存的值留在草稿里被下一次编辑当明文。
    setTestTrace(null);
    setTestResultKey(null); // openConnection 不重设这道闸，不清掉「已保存」会被旧草稿指纹藏起来
    await openConnection(
      saved,
      settleFailed ? { ok: false, text: settleFailed } : { ok: true, text: t("connection.savedNotice", { name: sourceLabel(saved, t) }) }
    );
  };

  /**
   * 保存的唯一入口（r145 B4）。
   *
   * 回车提交这条路径绕得过按钮的 disabled，凭据结算又是异步的——连点两下或连按两次回车会拿同一份
   * 草稿落两次盘。这里用 ref 兜一道同步的闸（state 更新在同一轮事件里还看不见），按钮的 disabled 只当视觉反馈。
   */
  const save = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await persistDraft();
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  // 第一次点 × 进入确认态，再次点击才真正删除。
  const askOrRemove = (id: string) => {
    if (confirmDel !== id) {
      setConfirmDel(id);
      return;
    }
    const target = list.find((c) => c.id === id);
    deleteConnection(id);
    clearToken(id, target?.baseUrl);
    if (draft.id === id) setDraft(emptyDraft(defaultNewEnvironment));
    setConfirmDel(null);
    refresh();
  };

  const doTest = async () => {
    // 保存按钮禁用后用户仍能点「连接测试」，这一道拦截保证越界端口不会静默发给后端。
    // 顺手清掉 testResultKey，否则上一次测试的 key 还挂着，这条理由会被当成旧结果藏起来看不见。
    if (portBlock) {
      setTestTrace(null);
      setTestResultKey(null);
      setTestMsg({ ok: false, text: portBlock });
      return;
    }
    const startedAt = Date.now();
    const snapshot: Draft = {
      ...draft,
      defaultGroup: draft.provider === "nacos" ? (draft.defaultGroup ?? "").trim() : "",
      serviceBaseUrl: draft.provider === "nacos" ? (draft.serviceBaseUrl ?? "").trim() : "",
      mseInstanceId: draft.distribution === "aliyun-mse" ? (draft.mseInstanceId ?? "").trim() : "",
      mseRegion: draft.distribution === "aliyun-mse" ? (draft.mseRegion ?? "").trim() : "",
      defaultNamespace: providerDefaultNamespace(draft),
      tags: [...(draft.tags ?? [])],
      sshConfig: draft.sshConfig ? { ...draft.sshConfig } : undefined,
    };
    const snapshotKey = connectionTestKey(snapshot);
    setTestTrace(null);
    setTestMsg(null);
    setServiceProbe(null);
    setTestResultKey(snapshotKey);

    if (snapshot.sourceType === "local-snapshot") {
      await validateLocalSnapshotPath(snapshot.localPath?.trim() ?? "", true, startedAt, snapshotKey);
      return;
    }
    setTestingKey(snapshotKey);
    try {
      if (snapshot.provider === "apollo" || snapshot.provider === "consul" || snapshot.authType === "aliyun-aksk" || snapshot.username) {
        const r = await testConnection({ ...(snapshot as Connection), id: snapshot.id ?? "test" });
        if (currentTestKeyRef.current !== snapshotKey) return;
        const latency = latencyText(t, startedAt);
        setTestMsg({
          ok: true,
          text: r.globalAdmin ? t("connection.testConnectedAdmin", { latency }) : t("connection.testConnected", { latency }),
        });
        setTestTrace(
          buildConnectionTrace(
            snapshot,
            startedAt,
            true,
            r.globalAdmin ? t("connection.traceConnectedAdmin") : t("connection.traceConnected"),
            t
          )
        );
        void probeServiceLine({ ...(snapshot as Connection), id: snapshot.id ?? "test" }, snapshotKey);
      } else {
        // 无账号：尝试无鉴权访问命名空间接口验证可达性
        if (currentTestKeyRef.current !== snapshotKey) return;
        setTestMsg({
          ok: true,
          text: t("connection.testConnectedNoAuth", { latency: latencyText(t, startedAt) }),
        });
        setTestTrace(buildConnectionTrace(snapshot, startedAt, true, t("connection.traceConnectedNoAuth"), t));
        void probeServiceLine({ ...(snapshot as Connection), id: snapshot.id ?? "test" }, snapshotKey);
      }
    } catch (e) {
      if (currentTestKeyRef.current !== snapshotKey) return;
      const message = errorText(e);
      setTestMsg({ ok: false, text: t("connection.testFailedWithLatency", { message, latency: latencyText(t, startedAt) }) });
      setTestTrace(buildConnectionTrace(snapshot, startedAt, false, message, t));
    } finally {
      setTestingKey((current) => (current === snapshotKey ? null : current));
    }
  };

  // 服务发现链路单独探一次：只对 Nacos 有意义，失败也只影响这一行，不推翻配置链路的成功。
  const probeServiceLine = async (conn: Connection, snapshotKey: string) => {
    if ((conn.provider ?? "nacos") !== "nacos" || conn.sourceType === "local-snapshot") return;
    try {
      const probe = await probeServiceForConnection(conn);
      if (currentTestKeyRef.current !== snapshotKey) return;
      setServiceProbe({
        ok: probe.ok,
        text: probe.ok
          ? t("connection.serviceProbeOk", { count: probe.serviceCount, ms: probe.elapsedMs })
          : t("connection.serviceProbeFailed", { message: probe.message || t("connection.serviceProbeNoDetail") }),
      });
    } catch (e) {
      if (currentTestKeyRef.current !== snapshotKey) return;
      setServiceProbe({ ok: false, text: errorText(e) });
    }
  };

  const loadDefaultNamespaceOptions = async () => {
    if (draft.provider === "local") return;
    if (!draft.baseUrl.trim()) {
      setNamespaceResultKey(currentNamespaceKey);
      setNamespaceOptions([]);
      setNamespaceError(t("connection.addressRequired"));
      return;
    }

    const snapshot: Draft = {
      ...draft,
      tags: [...(draft.tags ?? [])],
      sshConfig: draft.sshConfig ? { ...draft.sshConfig } : undefined,
    };
    const snapshotKey = namespaceLoadKey(snapshot);
    currentNamespaceKeyRef.current = snapshotKey;
    setNamespaceLoadingKey(snapshotKey);
    setNamespaceResultKey(snapshotKey);
    setNamespaceOptions([]);
    setNamespaceError(null);

    try {
      const items = await listNamespaces({ ...(snapshot as Connection), id: snapshot.id ?? "namespace-preview" });
      if (currentNamespaceKeyRef.current !== snapshotKey) return;
      setNamespaceOptions(items);
      setNamespaceError(null);
    } catch (e) {
      if (currentNamespaceKeyRef.current !== snapshotKey) return;
      setNamespaceOptions([]);
      setNamespaceError(errorText(e));
    } finally {
      setNamespaceLoadingKey((current) => (current === snapshotKey ? null : current));
    }
  };

  const validateLocalSnapshotPath = async (
    path: string,
    showLatency = false,
    startedAt = Date.now(),
    resultKey = connectionTestKey(draft)
  ) => {
    setTestResultKey(resultKey);
    if (!path) {
      setTestMsg({ ok: false, text: t("connection.localPathRequired") });
      return null;
    }
    setValidatingLocal(true);
    setTestMsg(null);
    try {
      const result = await validateLocalSnapshotDirectory(path);
      if (currentTestKeyRef.current !== resultKey) return null;
      setLocalValidation(result);
      setTestMsg({
        ok: result.valid,
        text: localSnapshotValidationMessage(result, t) + (showLatency ? `（${latencyText(t, startedAt)}）` : ""),
      });
      return result;
    } catch (e) {
      if (currentTestKeyRef.current !== resultKey) return null;
      setTestMsg({ ok: false, text: errorText(e) });
      return null;
    } finally {
      setValidatingLocal(false);
    }
  };

  const doSelectLocalSnapshotDirectory = async () => {
    setSelectingLocalDir(true);
    setTestMsg(null);
    try {
      const path = await selectLocalSnapshotDirectory();
      if (path) {
        const nextDraft = { ...draft, localPath: path, baseUrl: path };
        const nextKey = connectionTestKey(nextDraft);
        currentTestKeyRef.current = nextKey;
        setDraft(nextDraft);
        setLocalValidation(null);
        await validateLocalSnapshotPath(path.trim(), false, Date.now(), nextKey);
      }
    } catch (e) {
      setTestMsg({ ok: false, text: errorText(e) });
    } finally {
      setSelectingLocalDir(false);
    }
  };

  const doValidateLocalSnapshot = async (showLatency = false, startedAt = Date.now()) => {
    await validateLocalSnapshotPath(draft.localPath?.trim() ?? "", showLatency, startedAt);
  };

  const fieldLabelProps = {
    onHelpShow: setHelpPopover,
    onHelpHide: () => setHelpPopover(null),
  };

  const content = (
    <>
      <div className={embedded ? "page-header" : "modal-header"}>
        <div>
          <h3 id={titleId}>{t("connection.title")}</h3>
          {embedded && <div className="page-subtitle">{t("connection.pageSubtitle")}</div>}
        </div>
        {!embedded && (
          <button className="modal-x" onClick={onClose} title={t("common.close")} aria-label={t("common.close")}>
            ×
          </button>
        )}
      </div>

      <div className={embedded ? "conn-mgr conn-mgr-page" : "modal-body conn-mgr"}>
        <div className="conn-list">
          <div className="conn-list-title">{t("connection.savedConnections")}</div>
          <button className="btn btn-primary btn-sm conn-create-btn" onClick={() => startNew()}>
            {t("connection.addSource")}
          </button>
          <button type="button" className="btn btn-ghost btn-sm conn-variables-btn" onClick={openVariables}>
            {t("connection.varsButton", { count: varsCount })}
          </button>
          {list.length > 0 && (
            <div className="conn-search-row">
              <input
                type="text"
                className="conn-search-input"
                value={connectionSearch}
                onChange={(e) => setConnectionSearch(e.target.value)}
                placeholder={t("connection.searchPlaceholder")}
                aria-label={t("connection.searchPlaceholder")}
              />
              {connectionSearch && (
                <button
                  type="button"
                  className="conn-search-clear"
                  title={t("connection.clearSearch")}
                  aria-label={t("connection.clearSearch")}
                  onClick={() => setConnectionSearch("")}
                >
                  ×
                </button>
              )}
            </div>
          )}
          {list.length === 0 && <div className="conn-empty">{t("connection.noConnections")}</div>}
          {list.length > 0 && groupedConnections.length === 0 && (
            <div className="conn-search-empty" role="status">
              <span>{t("connection.searchEmpty")}</span>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConnectionSearch("")}>
                {t("connection.resetSearch")}
              </button>
            </div>
          )}
          {groupedConnections.map((project) => (
            <div className="conn-group" key={project.project}>
              <div
                className={`conn-group-title${activeProject === project.project ? " active" : ""}`}
                onClick={() => handleProjectTitleClick(project.project)}
                {...clickableRowProps(() => handleProjectTitleClick(project.project), { role: "group", selected: activeProject === project.project })}
              >
                {connSearchTokens.length === 0 && renamingProject?.oldName !== project.project && (
                  <button
                    type="button"
                    className="conn-tree-btn conn-tree-toggle"
                    aria-expanded={!isProjectCollapsed(project.project)}
                    aria-label={t(isProjectCollapsed(project.project) ? "connection.expandProject" : "connection.collapseProject", {
                      name: project.project,
                    })}
                    title={t(isProjectCollapsed(project.project) ? "connection.expandProject" : "connection.collapseProject", {
                      name: project.project,
                    })}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleProjectExpanded(project.project);
                    }}
                    onKeyDown={(e) => e.stopPropagation()}
                  >
                    {isProjectCollapsed(project.project) ? "▸" : "▾"}
                  </button>
                )}
                {renamingProject?.oldName === project.project ? (
                  <input
                    type="text"
                    className="conn-inline-input"
                    aria-label={t("connection.renameProject")}
                    value={renamingProject.value}
                    autoFocus
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setRenamingProject({ ...renamingProject, value: e.target.value })}
                    onBlur={commitProjectRename}
                    onKeyDown={(e) => {
                      // 组合态的 Enter 属于输入法（上屏候选），不能提交重命名；
                      // Esc 已改由分层注册表接管（R61），这里的裸分支在捕获阶段就被吃掉，是死代码
                      if (isImeComposing(e)) return;
                      if (e.key === "Enter") commitProjectRename();
                    }}
                  />
                ) : (
                  <span className="conn-group-name" title={project.project}>
                    {project.project}
                  </span>
                )}
                {renamingProject?.oldName !== project.project && (
                  <span
                    className="conn-group-count"
                    title={t("connection.projectConnectionCount", {
                      count: project.environments.reduce((sum, env) => sum + env.connections.length, 0),
                    })}
                  >
                    {project.environments.reduce((sum, env) => sum + env.connections.length, 0)}
                  </span>
                )}
                <div className="conn-tree-actions">
                  <button
                    className="conn-tree-btn"
                    title={t("connection.addSourceToProject", { name: project.project })}
                    aria-label={t("connection.addSourceToProject", { name: project.project })}
                    onClick={(e) => {
                      e.stopPropagation();
                      startNew(project.project, project.environments[0]?.environment ?? DEFAULT_ENVIRONMENT_NAME);
                    }}
                  >
                    +
                  </button>
                  <button
                    className="conn-tree-btn"
                    title={t("connection.renameProject")}
                    aria-label={t("connection.renameProject")}
                    onClick={(e) => {
                      e.stopPropagation();
                      setRenamingProject({ oldName: project.project, value: project.project });
                    }}
                  >
                    ✎
                  </button>
                </div>
              </div>
              {!isProjectCollapsed(project.project) && project.environments.map((env) => (
                <div className="conn-env-group" key={`${project.project}/${env.environment}`}>
                  <div
                    className={`conn-env-title${
                      activeProject === project.project && activeEnvironment === env.environment ? " active" : ""
                    }`}
                    onClick={() => selectContext(project.project, env.environment)}
                    {...clickableRowProps(() => selectContext(project.project, env.environment), {
                      role: "group",
                      selected: activeProject === project.project && activeEnvironment === env.environment,
                    })}
                  >
                    <span className="conn-env-name" title={env.environment}>
                      {env.environment}
                    </span>
                    <div className="conn-tree-actions">
                      <button
                        className="conn-tree-btn"
                        title={t("connection.addSourceToEnv", { name: env.environment })}
                        aria-label={t("connection.addSourceToEnv", { name: env.environment })}
                        onClick={(e) => {
                          e.stopPropagation();
                          startNew(project.project, env.environment);
                        }}
                      >
                        +
                      </button>
                    </div>
                  </div>
                  {env.connections.map((c) => (
                    <div
                      key={c.id}
                      className={`conn-item${draft.id === c.id ? " active" : ""}`}
                      onClick={() => edit(c)}
                      {...clickableRowProps(() => edit(c), { role: "group", selected: draft.id === c.id })}
                    >
                      <div className="conn-item-main">
                        <div className="conn-item-name">
                          {sourceLabel(c, t)}
                          {c.isDefaultSource && <span className="conn-ssh-badge">{t("connection.defaultSource")}</span>}
                          <span
                            className={`env-badge env-${environmentTone(connectionEnvironmentName(c))}`}
                            title={localizeDefaultName(connectionEnvironmentName(c), t)}
                          >
                            {localizeDefaultName(connectionEnvironmentName(c), t)}
                          </span>
                          {c.provider === "nacos" && <span className="conn-provider-badge nacos">Nacos</span>}
                          {c.provider === "apollo" && <span className="conn-provider-badge apollo">Apollo</span>}
                          {c.provider === "consul" && <span className="conn-provider-badge consul">Consul</span>}
                          {c.provider === "local" && (
                            <span className="conn-provider-badge local">{t("connection.sourceTypeSnapshot")}</span>
                          )}
                          {isReadOnlySource(c) && (
                            <span className="conn-readonly-badge" title={t("connection.readonlyBadgeHelp")}>
                              {t("connection.readonlyBadge")}
                            </span>
                          )}
                          {(c.sshConfig || c.sshProfileId) && (
                            <span className="conn-ssh-badge" title={t("connection.sshConfig")}>
                              <SshLockIcon />
                              SSH
                            </span>
                          )}
                        </div>
                        <div className="conn-item-url">
                          <span>{sourceAddress(c)}</span>
                          {connectionLabelMeta(c) && (
                            <span>
                              {t("connection.connectionLabelShort")}: {connectionLabelMeta(c)}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="conn-item-actions">
                        <button
                          className="conn-item-action"
                          title={t("connection.copy")}
                          aria-label={t("connection.copy")}
                          onClick={(e) => {
                            e.stopPropagation();
                            void duplicateConnection(c);
                          }}
                        >
                          ⧉
                        </button>
                        {confirmDel === c.id ? (
                          <button
                            className="conn-item-del confirm"
                            title={t("connection.confirmDelete")}
                            onClick={(e) => {
                              e.stopPropagation();
                              askOrRemove(c.id);
                            }}
                          >
                            {t("connection.deleteConfirm", { name: sourceLabel(c, t) })}
                          </button>
                        ) : (
                          <button
                            className="conn-item-del"
                            title={t("common.delete")}
                            aria-label={t("common.delete")}
                            onClick={(e) => {
                              e.stopPropagation();
                              askOrRemove(c.id);
                            }}
                          >
                            ×
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ))}
        </div>

        <div
          className="conn-form"
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            // 组合态回车是把候选词上屏到当前字段，不是提交整个表单
            if (isImeComposing(e)) return;
            // 只有单行文本框回车才等价于「保存」。
            // 私钥输入框是 <textarea>（PEM 要整段粘贴、必须能换行），
            // 按钮 / 链接 / 下拉 / 复选框自带 Enter 语义，容器都不该替它们吃掉这次按键。
            if (!isSingleLineTextField(e.target)) return;
            e.preventDefault();
            void save();
          }}
        >
          <div className="conn-form-head">
            <div className="conn-form-title">{draft.id ? t("connection.edit") : t("connection.new")}</div>
            {/*
             * 轮146 D1：本地快照的表单比通用的短一截、字段也不一样，但只靠下面的区块改名，
             * 用户得滚下去数区块才知道自己开的是哪一种。标题这一行直接把来源种类交代掉。
             */}
            {isLocalSnapshotDraft && (
              <span className="conn-form-kind" title={t("connection.readonlyBadgeHelp")}>
                {t("connection.formKindSnapshot")}
              </span>
            )}
          </div>
          {helpPopover && (
            <div className="help-popover" style={{ top: helpPopover.top, left: helpPopover.left }}>
              {helpPopover.text}
            </div>
          )}
          <div className="conn-vars-hint">{t("connection.varsHint")}</div>

          <section className="conn-form-section">
            <div className="conn-section-title">{t("connection.sectionBasic")}</div>
            <div className="field-row">
              <label className="field">
                <FieldLabel id={projectCaptionId} {...fieldLabelProps} required tip={t("connection.projectHelp")}>
                  {t("connection.project")}
                </FieldLabel>
                {projectOptions.length > 0 && (
                  <select
                    className="search-input wide"
                    aria-labelledby={projectCaptionId}
                    value={selectedProjectOption}
                    onChange={(e) => {
                      if (e.target.value === "__new__") {
                        setCreatingProject(true);
                        set({ projectName: "" });
                        return;
                      }
                      setCreatingProject(false);
                      set({ projectName: e.target.value });
                    }}
                  >
                    {projectOptions.map((name) => (
                      <option value={name} key={name}>
                        {name}
                      </option>
                    ))}
                    <option value="__new__">{t("connection.projectNewOption")}</option>
                  </select>
                )}
                {showProjectInput && (
                  <input
                    type="text"
                    className="search-input wide"
                    aria-labelledby={projectCaptionId}
                    value={draft.projectName ?? ""}
                    placeholder={t("connection.projectPlaceholder")}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => set({ projectName: e.target.value })}
                  />
                )}
              </label>
              <label className="field">
                <FieldLabel {...fieldLabelProps} required tip={t("connection.environmentHelp")}>
                  {t("connection.environment")}
                </FieldLabel>
                <select
                  className="search-input wide"
                  value={draft.environmentName ?? ""}
                  onChange={(e) => set({ environmentName: e.target.value })}
                >
                  {environmentOptions.map((name) => (
                    <option value={name} key={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="field-row">
              <label className="field">
                <FieldLabel {...fieldLabelProps} tip={t("connection.envRoleHelp")}>
                  {t("connection.envRole")}
                </FieldLabel>
                <select
                  className="search-input wide"
                  value={draft.envRole ?? ""}
                  onChange={(e) => set({ envRole: (e.target.value || undefined) as Draft["envRole"] })}
                >
                  <option value="">{t("connection.envRoleUndeclared")}</option>
                  <option value="development">{t("connection.envRoleDevelopment")}</option>
                  <option value="testing">{t("connection.envRoleTesting")}</option>
                  <option value="staging">{t("connection.envRoleStaging")}</option>
                  <option value="production">{t("connection.envRoleProduction")}</option>
                </select>
              </label>
              {isReadOnlySource(draft) ? (
                <div className="readonly-source-note">
                  {t("connection.readonlySourceHint")}
                </div>
              ) : (
                <label className="field">
                  <FieldLabel {...fieldLabelProps} tip={t("connection.writeConfirmPolicyHelp")}>
                    {t("connection.writeConfirmPolicy")}
                  </FieldLabel>
                  <select
                    className="search-input wide"
                    value={draft.writeConfirmPolicy ?? ""}
                    onChange={(e) => set({ writeConfirmPolicy: (e.target.value || undefined) as Draft["writeConfirmPolicy"] })}
                  >
                    <option value="">{t("connection.writeConfirmPolicyUndeclared")}</option>
                    <option value="always">{t("connection.writeConfirmPolicyAlways")}</option>
                    <option value="protected-only">{t("connection.writeConfirmPolicyProtectedOnly")}</option>
                    <option value="never">{t("connection.writeConfirmPolicyNever")}</option>
                  </select>
                </label>
              )}
            </div>
            <div className="field-row conn-preset-row">
              <label className="field conn-preset-field">
                <FieldLabel {...fieldLabelProps}>{t("connection.defaultIgnorePreset")}</FieldLabel>
                <select
                  className="search-input wide"
                  aria-label={t("connection.defaultIgnorePreset")}
                  value={draftPresetId}
                  onChange={(e) => set({ defaultIgnorePresetId: e.target.value || undefined })}
                >
                  <option value="">{t("connection.defaultIgnorePresetGlobal", { name: globalPresetName })}</option>
                  {draftPresetMissing && <option value={draftPresetId}>{t("connection.defaultIgnorePresetMissing")}</option>}
                  {presetOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.name}
                      {opt.isGlobalDefault ? ` · ${t("connection.globalPresetTag")}` : ""}
                    </option>
                  ))}
                </select>
                <div className="field-hint">{t("connection.defaultIgnorePresetHelp")}</div>
              </label>
              <button type="button" className="btn btn-ghost btn-sm conn-preset-manage" onClick={() => openIgnorePresetSettings()}>
                {t("connection.managePresets")}
              </button>
            </div>
          </section>

          <section className="conn-form-section">
            <div className="conn-section-title">{isLocalSnapshotDraft ? t("connection.sectionSnapshotDir") : t("connection.sectionNetwork")}</div>
            <div className="field-row">
              <label className="field">
                <FieldLabel {...fieldLabelProps} required tip={t("connection.sourceNameHelp")}>
                  {t("connection.sourceName")}
                </FieldLabel>
                <input
                  type="text"
                  className="search-input wide"
                  value={draft.sourceName ?? ""}
                  placeholder={t("connection.sourceNamePlaceholder")}
                  autoFocus
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => set({ sourceName: e.target.value })}
                />
              </label>
              <label className="field check-field">
                <FieldLabel {...fieldLabelProps} tip={t("connection.defaultSourceHelp")}>
                  {t("connection.defaultSource")}
                </FieldLabel>
                <input type="checkbox" checked={!!draft.isDefaultSource} onChange={(e) => set({ isDefaultSource: e.target.checked })} />
              </label>
            </div>
            <div className="field-row">
              <label className="field">
                <FieldLabel {...fieldLabelProps} tip={t("connection.sourcePresetHelp")}>
                  {t("connection.sourcePreset")}
                </FieldLabel>
                <select
                  className="search-input wide"
                  value={selectedSourcePreset}
                  onChange={(e) => {
                    const preset = sourceNamePresets.find((item) => item.label === e.target.value);
                    if (!preset) return;
                    setDraft((d) => ({ ...d, sourceName: preset.label }));
                    setAccessMode(preset.mode);
                  }}
                >
                  <option value="">{t("connection.sourcePresetCustom")}</option>
                  {sourceNamePresets.map((item) => (
                    <option value={item.label} key={item.label}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <FieldLabel {...fieldLabelProps} required tip={t("connection.providerHelp")}>
                  {t("connection.provider")}
                </FieldLabel>
                <select
                  className="search-input wide"
                  value={draft.provider ?? "nacos"}
                  onChange={(e) => setProvider(e.target.value as Draft["provider"])}
                >
                  <option value="nacos">Nacos</option>
                  <option value="apollo">Apollo</option>
                  <option value="consul">Consul</option>
                  <option value="local">{t("connection.sourceTypeSnapshot")}</option>
                </select>
              </label>
            </div>
            {draft.provider === "local" && (
              <label className="field">
                <FieldLabel id={localPathCaptionId} {...fieldLabelProps} required tip={t("connection.localPathHelp")}>
                  {t("connection.localPath")}
                </FieldLabel>
                <div className="path-field">
                  <input
                    type="text"
                    className="search-input wide mono"
                    aria-labelledby={localPathCaptionId}
                    value={draft.localPath ?? ""}
                    placeholder={t("connection.localPathPlaceholder")}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => set({ localPath: e.target.value, baseUrl: e.target.value })}
                  />
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={doSelectLocalSnapshotDirectory}
                    disabled={selectingLocalDir}
                  >
                    {selectingLocalDir ? t("connection.selectingFolder") : t("connection.selectFolder")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => doValidateLocalSnapshot()}
                    disabled={validatingLocal}
                  >
                    {validatingLocal ? t("connection.validatingLocal") : t("connection.validateLocal")}
                  </button>
                </div>
                <div className="field-hint">{t("connection.localPathStructureHint")}</div>
                <label className="force-local-field">
                  <input
                    type="checkbox"
                    checked={!!draft.forceLocalSnapshot}
                    onChange={(e) => set({ forceLocalSnapshot: e.target.checked })}
                  />
                  <span>{t("connection.forceLocalSnapshot")}</span>
                </label>
                {draft.forceLocalSnapshot && (
                  <div className="field-warning" {...statusMessageProps("info")}>
                    {t("connection.forceLocalSnapshotHelp")}
                  </div>
                )}
                {localValidation && (
                  <div className={`local-validation ${localValidation.valid ? "ok" : "err"}`}>
                    {localValidation.valid
                      ? t("connection.localValidationOk").replace("{count}", String(localValidation.configCount))
                      : localSnapshotValidationMessage(localValidation, t)}
                    <span className="local-validation-path">{localValidation.path}</span>
                  </div>
                )}
                {snapshotPathNeedsValidation && (
                  <div className="field-warning" {...statusMessageProps("info")}>
                    {t("connection.localPathNeedsValidation")}
                  </div>
                )}
              </label>
            )}
            <label className="field">
              <FieldLabel {...fieldLabelProps} tip={t("connection.nameHelp")}>
                {t("connection.name")}
              </FieldLabel>
              <input
                type="text"
                className="search-input wide"
                value={draft.name}
                placeholder={t("connection.namePlaceholder")}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => set({ name: e.target.value })}
              />
            </label>
          </section>
          {draft.provider === "nacos" && (
            <section className="conn-form-section">
              <div className="conn-section-title">{t("connection.sectionAuth")}</div>
              <div className="field-row">
                <label className="field">
                  <FieldLabel {...fieldLabelProps} required tip={t("connection.distributionHelp")}>
                    {t("connection.distribution")}
                  </FieldLabel>
                  <select
                    className="search-input wide"
                    value={draft.distribution ?? "opensource"}
                    onChange={(e) => setDistribution(e.target.value as Draft["distribution"])}
                  >
                    <option value="opensource">{t("connection.opensourceNacos")}</option>
                    <option value="aliyun-mse">{t("connection.aliyunMseNacos")}</option>
                  </select>
                </label>
                <label className="field">
                  <FieldLabel {...fieldLabelProps} required tip={t("connection.accessModeHelp")}>
                    {t("connection.accessMode")}
                  </FieldLabel>
                  <select
                    className="search-input wide"
                    value={accessMode}
                    onChange={(e) => setAccessMode(e.target.value as "direct" | "ssh")}
                  >
                    <option value="direct">{t("connection.accessModeDirect")}</option>
                    <option value="ssh">{t("connection.accessModeSsh")}</option>
                  </select>
                </label>
              </div>
              <label className="field">
                <FieldLabel {...fieldLabelProps} required tip={t("connection.addressHelp")}>
                  {t("connection.address")}
                </FieldLabel>
                <input
                  type="text"
                  className="search-input wide mono"
                  value={draft.baseUrl}
                  placeholder="http://localhost:8848/nacos"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => set({ baseUrl: e.target.value })}
                />
              </label>
              <label className="field">
                <FieldLabel {...fieldLabelProps} required tip={t("connection.authTypeHelp")}>
                  {t("connection.authType")}
                </FieldLabel>
                <select
                  className="search-input wide"
                  value={draft.authType ?? "nacos-password"}
                  onChange={(e) => set({ authType: e.target.value as Draft["authType"] })}
                >
                  <option value="none">{t("connection.noAuth")}</option>
                  <option value="nacos-password">{t("connection.nacosPasswordAuth")}</option>
                  <option value="aliyun-aksk">{t("connection.aliyunAKSKAuth")}</option>
                </select>
              </label>
            </section>
          )}

          {draft.provider === "apollo" && (
            <section className="conn-form-section">
              <div className="conn-section-title">{t("connection.sectionAuth")}</div>
              {secretSourceNote(storedConnectionSecretLabels(["apolloToken"]))}
              <label className="field">
                <FieldLabel {...fieldLabelProps} required tip={t("connection.addressHelp")}>
                  {t("connection.address")}
                </FieldLabel>
                <input
                  type="text"
                  className="search-input wide mono"
                  value={draft.baseUrl}
                  placeholder="http://localhost:8070"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => set({ baseUrl: e.target.value })}
                />
              </label>
              <PasswordField
                label={<FieldLabel {...fieldLabelProps} required tip={t("connection.apolloTokenHelp")}>
                  {t("connection.apolloToken")}
                </FieldLabel>}
                value={draft.apolloToken ?? ""}
                name="connection-apollo-token"
                autoComplete="off"
                className="search-input wide mono"
                onChange={(v) => set({ apolloToken: v })}
              />
              <div className="field-row">
                <label className="field">
                  <FieldLabel {...fieldLabelProps} required tip={t("connection.apolloEnvHelp")}>
                    {t("connection.apolloEnv")}
                  </FieldLabel>
                  <input
                    type="text"
                    className="search-input mono"
                    value={draft.apolloEnv ?? ""}
                    placeholder="DEV"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => set({ apolloEnv: e.target.value })}
                  />
                </label>
                <label className="field">
                  <FieldLabel {...fieldLabelProps} required tip={t("connection.apolloClusterHelp")}>
                    {t("connection.apolloCluster")}
                  </FieldLabel>
                  <input
                    type="text"
                    className="search-input mono"
                    value={draft.apolloCluster ?? ""}
                    placeholder="default"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => set({ apolloCluster: e.target.value })}
                  />
                </label>
              </div>
              <label className="field">
                <FieldLabel {...fieldLabelProps} required tip={t("connection.apolloAppIdHelp")}>
                  {t("connection.apolloAppId")}
                </FieldLabel>
                <input
                  type="text"
                  className="search-input wide mono"
                  value={draft.apolloAppId ?? ""}
                  placeholder="order-service"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => set({ apolloAppId: e.target.value, defaultNamespace: e.target.value })}
                />
              </label>
              <label className="field">
                <FieldLabel {...fieldLabelProps} required tip={t("connection.apolloNamespaceNameHelp")}>
                  {t("connection.apolloNamespaceName")}
                </FieldLabel>
                <input
                  type="text"
                  className="search-input wide mono"
                  value={draft.apolloNamespaceName ?? ""}
                  placeholder="application"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => set({ apolloNamespaceName: e.target.value })}
                />
              </label>
            </section>
          )}

          {draft.provider === "consul" && (
            <section className="conn-form-section">
              <div className="conn-section-title">{t("connection.sectionAuth")}</div>
              {secretSourceNote(storedConnectionSecretLabels(["consulToken"]))}
              <label className="field">
                <FieldLabel {...fieldLabelProps} required tip={t("connection.addressHelp")}>
                  {t("connection.address")}
                </FieldLabel>
                <input
                  type="text"
                  className="search-input wide mono"
                  value={draft.baseUrl}
                  placeholder="http://localhost:8500"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => set({ baseUrl: e.target.value })}
                />
              </label>
              <PasswordField
                label={<FieldLabel {...fieldLabelProps} tip={t("connection.consulTokenHelp")}>
                  {t("connection.consulToken")}
                </FieldLabel>}
                value={draft.consulToken ?? ""}
                name="connection-consul-token"
                autoComplete="off"
                className="search-input wide mono"
                onChange={(v) => set({ consulToken: v })}
              />
              <div className="field-row">
                <label className="field">
                  <FieldLabel {...fieldLabelProps} tip={t("connection.consulDatacenterHelp")}>
                    {t("connection.consulDatacenter")}
                  </FieldLabel>
                  <input
                    type="text"
                    className="search-input mono"
                    value={draft.consulDatacenter ?? ""}
                    placeholder="dc1"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => set({ consulDatacenter: e.target.value, defaultNamespace: e.target.value })}
                  />
                </label>
                <label className="field">
                  <FieldLabel {...fieldLabelProps} tip={t("connection.consulKeyPrefixHelp")}>
                    {t("connection.consulKeyPrefix")}
                  </FieldLabel>
                  <input
                    type="text"
                    className="search-input mono"
                    value={draft.consulKeyPrefix ?? ""}
                    placeholder="apps/order/"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => set({ consulKeyPrefix: e.target.value })}
                  />
                </label>
              </div>
            </section>
          )}

          {!isLocalSnapshotDraft && (
            <section className="conn-form-section">
              <div className="conn-section-title">{t("connection.sectionSecurity")}</div>
              <label className="check-field">
                <FieldLabel {...fieldLabelProps} tip={t("connection.useProxyHelp")}>
                  {t("connection.useProxy")}
                </FieldLabel>
                <input type="checkbox" checked={!!draft.useProxy} onChange={(e) => set({ useProxy: e.target.checked })} />
              </label>
              {!draft.useProxy && <div className="field-hint">{t("connection.proxyOffHint")}</div>}
            </section>
          )}

          {draft.provider === "nacos" && (
            <section className="conn-form-section">
              <div className="conn-section-title">{t("connection.sectionAdvanced")}</div>
              {secretSourceNote(storedConnectionSecretLabels(["password", "accessKeyId", "accessKeySecret", "securityToken"]))}
              {draft.authType !== "aliyun-aksk" && (
                <div className="field-row">
                  <label className="field">
                    <FieldLabel {...fieldLabelProps} required={draft.authType === "nacos-password"} tip={t("connection.usernameHelp")}>
                      {t("connection.username")}
                    </FieldLabel>
                    <input
                      type="text"
                      className="search-input mono"
                      value={draft.username}
                      placeholder={t("connection.usernamePlaceholder")}
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      onChange={(e) => set({ username: e.target.value })}
                    />
                  </label>
                  <PasswordField
                    label={<FieldLabel {...fieldLabelProps} required={draft.authType === "nacos-password"} tip={t("connection.passwordHelp")}>
                      {t("connection.password")}
                    </FieldLabel>}
                    value={draft.password}
                    name="connection-nacos-password"
                    autoComplete="current-password"
                    className="search-input wide mono"
                    onChange={(v) => set({ password: v })}
                  />
                </div>
              )}
              {draft.authType === "aliyun-aksk" && (
                <>
                  <div className="field-row">
                    <label className="field">
                      <FieldLabel {...fieldLabelProps} required tip={t("connection.accessKeyHelp")}>
                        {t("connection.accessKeyId")}
                      </FieldLabel>
                      <input
                        type="text"
                        className="search-input mono"
                        value={draft.accessKeyId ?? ""}
                        placeholder={t("connection.accessKeyIdPlaceholder")}
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck={false}
                        onChange={(e) => set({ accessKeyId: e.target.value })}
                      />
                    </label>
                    <PasswordField
                      label={<FieldLabel {...fieldLabelProps} required tip={t("connection.accessKeyHelp")}>
                        {t("connection.accessKeySecret")}
                      </FieldLabel>}
                      value={draft.accessKeySecret ?? ""}
                      name="connection-access-key-secret"
                      autoComplete="off"
                      className="search-input wide mono"
                      onChange={(v) => set({ accessKeySecret: v })}
                    />
                  </div>
                  <label className="field">
                    <FieldLabel {...fieldLabelProps} tip={t("connection.securityTokenHelp")}>
                      {t("connection.securityToken")}
                    </FieldLabel>
                    <input
                      type="text"
                      className="search-input wide mono"
                      value={draft.securityToken ?? ""}
                      placeholder={t("connection.securityTokenPlaceholder")}
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      onChange={(e) => set({ securityToken: e.target.value })}
                    />
                  </label>
                </>
              )}
              <label className="field">
                <FieldLabel id={namespaceCaptionId} {...fieldLabelProps} tip={t("connection.defaultNamespaceHelp")}>
                  {t("connection.defaultNamespace")}
                </FieldLabel>
                <div className="namespace-field">
                  <input
                    type="text"
                    className="search-input wide mono"
                    aria-labelledby={namespaceCaptionId}
                    value={draft.defaultNamespace}
                    placeholder={t("connection.defaultNamespacePlaceholder")}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => set({ defaultNamespace: e.target.value })}
                  />
                  <button type="button" className="btn btn-ghost btn-sm" onClick={loadDefaultNamespaceOptions} disabled={loadingNamespaces}>
                    {loadingNamespaces ? t("connection.loadingNamespaces") : t("connection.loadNamespaces")}
                  </button>
                </div>
                {(visibleNamespaces.length > 0 || visibleNamespaceError) && (
                  <div className="namespace-select-wrap">
                    {visibleNamespaces.length > 0 && (
                      <select
                        className="search-input wide"
                        aria-labelledby={namespaceCaptionId}
                        value={draft.defaultNamespace}
                        onChange={(e) => set({ defaultNamespace: e.target.value })}
                      >
                        <option value="">{t("app.namespaceDefault")}</option>
                        {visibleNamespaces
                          .filter((item) => item.namespace)
                          .map((item) => (
                            <option value={item.namespace} key={item.namespace}>
                              {item.namespaceShowName || item.namespace} / {item.namespace} ({item.configCount})
                            </option>
                          ))}
                      </select>
                    )}
                    {visibleNamespaceError && (
                      <div className="field-error-box" {...statusMessageProps("error")}>
                        <span className="field-error">
                          {t("connection.loadNamespacesFailed")}: {visibleNamespaceError}
                        </span>
                        <div className="field-error-actions">
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={loadDefaultNamespaceOptions}
                            disabled={loadingNamespaces}
                          >
                            {t("common.retry")}
                          </button>
                          <CopyButton
                            text={`${t("connection.loadNamespacesFailed")}: ${visibleNamespaceError}`}
                            label={t("common.copyError")}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </label>
              {draft.provider === "nacos" && (
                <>
                <label className="field">
                  <FieldLabel {...fieldLabelProps} tip={t("connection.defaultGroupHelp")}>
                    {t("connection.defaultGroup")}
                  </FieldLabel>
                  <input
                    type="text"
                    className="search-input wide mono"
                    value={draft.defaultGroup ?? ""}
                    placeholder={t("connection.defaultGroupPlaceholder")}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => set({ defaultGroup: e.target.value })}
                  />
                </label>
                <label className="field">
                  <FieldLabel {...fieldLabelProps} tip={t("connection.serviceBaseHelp")}>
                    {t("connection.serviceBase")}
                  </FieldLabel>
                  <select
                    className="search-input wide"
                    value={serviceBaseMode}
                    onChange={(e) => {
                      const mode = e.target.value as "same" | "console" | "custom";
                      setServiceBaseModeChoice(mode);
                      if (mode === "console") set({ serviceBaseUrl: consoleBaseHint });
                      else if (mode === "same") set({ serviceBaseUrl: "" });
                      else set({ serviceBaseUrl: draft.serviceBaseUrl && draft.serviceBaseUrl !== consoleBaseHint ? draft.serviceBaseUrl : "" });
                    }}
                  >
                    <option value="same">{t("connection.serviceBaseSame")}</option>
                    <option value="console">{t("connection.serviceBaseConsole")}</option>
                    <option value="custom">{t("connection.serviceBaseCustom")}</option>
                  </select>
                  <div className="field-hint">{t("connection.serviceBaseHint")}</div>
                </label>
                {draft.distribution === "aliyun-mse" && (
                  <>
                    <label className="field">
                      <FieldLabel {...fieldLabelProps} tip={t("connection.mseInstanceHelp")}>
                        {t("connection.mseInstance")}
                      </FieldLabel>
                      <input
                        type="text"
                        className="search-input wide mono"
                        value={draft.mseInstanceId ?? ""}
                        placeholder="mse-cn-xxxxxx"
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck={false}
                        onChange={(e) => set({ mseInstanceId: e.target.value })}
                      />
                    </label>
                    <label className="field">
                      <FieldLabel {...fieldLabelProps} tip={t("connection.mseRegionHelp")}>
                        {t("connection.mseRegion")}
                      </FieldLabel>
                      <input
                        type="text"
                        className="search-input wide mono"
                        value={draft.mseRegion ?? ""}
                        placeholder="cn-hangzhou"
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck={false}
                        onChange={(e) => set({ mseRegion: e.target.value })}
                      />
                    </label>
                  </>
                )}
                {serviceBaseMode === "custom" && (
                  <label className="field">
                    <FieldLabel {...fieldLabelProps} tip={t("connection.serviceBaseCustomHelp")}>
                      {t("connection.serviceBaseCustomLabel")}
                    </FieldLabel>
                    <input
                      type="text"
                      className="search-input wide mono"
                      value={draft.serviceBaseUrl ?? ""}
                      placeholder="https://mse-xxx.aliyuncs.com/nacos"
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      onChange={(e) => {
                        setServiceBaseModeChoice("custom");
                        set({ serviceBaseUrl: e.target.value });
                      }}
                    />
                  </label>
                )}
                </>
              )}
            </section>
          )}

          {/* SSH 隧道配置 */}
          {draft.provider === "nacos" && accessMode === "ssh" && (
            <section className="conn-form-section">
              <div className="conn-section-title">SSH</div>
              <button type="button" className="ssh-toggle" onClick={() => setShowSSHConfig(!showSSHConfig)} aria-expanded={showSSHConfig}>
                {showSSHConfig ? "▼" : "▶"} {t("connection.sshConfig")}
                {(draft.sshConfig?.host || selectedSSHProfile) && <span className="ssh-badge">{t("connection.sshConfigured")}</span>}
              </button>

              {showSSHConfig && (
                <div className="ssh-config">
                  <label className="field">
                    <FieldLabel {...fieldLabelProps} tip={t("connection.sshProfileHelp")}>
                      {t("connection.sshProfile")}
                    </FieldLabel>
                    <select className="search-input wide" value={draft.sshProfileId ?? ""} onChange={(e) => setSSHProfile(e.target.value)}>
                      <option value="">{t("connection.sshProfileInline")}</option>
                      {sshProfiles.map((profile) => (
                        <option value={profile.id} key={profile.id}>
                          {sshProfileLabel(profile)}
                        </option>
                      ))}
                    </select>
                  </label>

                  {selectedSSHProfile && (
                    <div className="ssh-profile-summary">
                      <div className="ssh-profile-title">{sshProfileLabel(selectedSSHProfile)}</div>
                      <div className="ssh-profile-meta">
                        {selectedSSHProfile.config.authType === "key" ? t("connection.keyAuth") : t("connection.passwordAuth")}
                        {selectedSSHProfile.config.localPort ? ` / localhost:${selectedSSHProfile.config.localPort}` : ""}
                      </div>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copySSHProfileToInline()}>
                        {t("connection.sshProfileCopyInline")}
                      </button>
                    </div>
                  )}

                  {!selectedSSHProfile && (
                    <>
                      {secretSourceNote(storedSSHSecretLabels(SSH_SECRET_FIELDS))}
                      <label className="field">
                        <FieldLabel {...fieldLabelProps} required tip={t("connection.sshHostHelp")}>
                          {t("connection.sshHost")}
                        </FieldLabel>
                        <input
                          type="text"
                          className="search-input wide"
                          value={draft.sshConfig?.host || ""}
                          placeholder={t("connection.sshHostPlaceholder")}
                          onChange={(e) => setSSH({ host: e.target.value })}
                        />
                      </label>

                      <div className="field-row">
                        <label className="field">
                          <FieldLabel {...fieldLabelProps} required tip={t("connection.sshPortHelp")}>
                            {t("connection.sshPort")}
                          </FieldLabel>
                          <NumberField
                            value={draft.sshConfig?.port}
                            min={PORT_MIN}
                            max={PORT_MAX}
                            fallback={SSH_DEFAULT_PORT}
                            validate={(next) => portIssue(next, { label: t("connection.sshPort") })}
                            onChange={(port) => setSSH({ port })}
                          />
                        </label>
                        <label className="field">
                          <FieldLabel {...fieldLabelProps} required tip={t("connection.sshUsernameHelp")}>
                            {t("connection.sshUsername")}
                          </FieldLabel>
                          <input
                            type="text"
                            className="search-input mono"
                            spellCheck={false}
                            value={draft.sshConfig?.username || ""}
                            placeholder="root"
                            onChange={(e) => setSSH({ username: e.target.value })}
                          />
                        </label>
                      </div>

                      <label className="field">
                        <FieldLabel {...fieldLabelProps} required tip={t("connection.sshAuthHelp")}>
                          {t("connection.authType")}
                        </FieldLabel>
                        <select
                          className="search-input wide"
                          value={draft.sshConfig?.authType || "password"}
                          onChange={(e) => setSSH({ authType: e.target.value as "password" | "key" })}
                        >
                          <option value="password">{t("connection.passwordAuth")}</option>
                          <option value="key">{t("connection.keyAuth")}</option>
                        </select>
                      </label>

                      {(draft.sshConfig?.authType ?? "password") === "password" && (
                        <PasswordField
                          label={<FieldLabel {...fieldLabelProps} required tip={t("connection.sshPasswordHelp")}>
                            {t("connection.sshPassword")}
                          </FieldLabel>}
                          value={draft.sshConfig?.password || ""}
                          name="connection-ssh-password"
                          autoComplete="current-password"
                          className="search-input wide mono"
                          onChange={(v) => setSSH({ password: v })}
                        />
                      )}

                      {draft.sshConfig?.authType === "key" && (
                        <>
                          <label className="field">
                            <FieldLabel {...fieldLabelProps} required tip={t("connection.privateKeyHelp")}>
                              {t("connection.privateKey")}
                            </FieldLabel>
                            <textarea
                              className="search-input wide mono ssh-key"
                              spellCheck={false}
                              value={draft.sshConfig?.privateKey || ""}
                              placeholder="-----BEGIN RSA PRIVATE KEY-----"
                              onChange={(e) => setSSH({ privateKey: e.target.value })}
                            />
                          </label>
                          <PasswordField
                            label={<FieldLabel {...fieldLabelProps} tip={t("connection.privateKeyPasswordHelp")}>
                              {t("connection.privateKeyPassword")}
                            </FieldLabel>}
                            value={draft.sshConfig?.passphrase || ""}
                            name="connection-ssh-passphrase"
                            autoComplete="off"
                            className="search-input wide mono"
                            onChange={(v) => setSSH({ passphrase: v })}
                          />
                        </>
                      )}

                      <label className="field">
                        <FieldLabel {...fieldLabelProps} tip={t("connection.localPortHelp")}>
                          {t("connection.localPort")}
                        </FieldLabel>
                        <NumberField
                          value={draft.sshConfig?.localPort}
                          min={PORT_MIN}
                          max={PORT_MAX}
                          placeholder={t("connection.localPortPlaceholder")}
                          validate={(next) => portIssue(next, { label: t("connection.localPortShort"), optional: true })}
                          onChange={(localPort) => setSSH({ localPort })}
                        />
                      </label>

                      <span className="btn-guard" title={portBlock}>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={saveInlineSSHAsProfile}
                          disabled={!!portBlock}
                          aria-disabled={!!portBlock}
                        >
                          {t("connection.sshProfileSave")}
                        </button>
                      </span>

                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => {
                          setDraft((d) => ({ ...d, sshConfig: undefined, sshProfileId: "" }));
                          setShowSSHConfig(false);
                        }}
                      >
                        {t("connection.removeSSH")}
                      </button>
                    </>
                  )}
                </div>
              )}
            </section>
          )}

          {visibleTestTrace ? (
            <TestTraceView trace={visibleTestTrace} />
          ) : (
            visibleTestMsg && (
              <div
                className={`test-msg ${visibleTestMsg.ok ? "ok" : "err"}`}
                {...statusMessageProps(visibleTestMsg.ok ? "success" : "error")}
              >
                <span className="test-msg-text" title={visibleTestMsg.text}>
                  {displayTestMessage(visibleTestMsg.text)}
                </span>
                {!visibleTestMsg.ok && <CopyButton text={visibleTestMsg.text} label={t("common.copyError")} />}
              </div>
            )
          )}
          {visibleTestMsg && serviceProbe && (
            <div
              className={`test-msg ${serviceProbe.ok ? "ok" : "err"}`}
              {...statusMessageProps(serviceProbe.ok ? "success" : "error")}
            >
              <span className="test-msg-text" title={serviceProbe.text}>
                {serviceProbe.text}
              </span>
            </div>
          )}

          <div className="conn-form-actions">
            {/*
             * 轮146 D3：本地快照没有「连接」可测，底栏这颗 TestButton 走的就是目录校验，
             * 和路径框旁边那颗「校验目录」是同一件事（同样写 localValidation、同样带忙态）。
             * 两颗按钮做同一件事会让人怀疑它们其实不一样，这里只留贴着字段的那颗。
             */}
            {!isLocalSnapshotDraft && <TestButton onClick={doTest} running={testingCurrent} />}
            <div className="spacer" />
            {draft.id && (
              <button className="btn btn-ghost" onClick={() => startNew()}>
                {t("connection.new")}
              </button>
            )}
            <span className="btn-guard" title={portBlock}>
              <button
                className="btn btn-primary"
                onClick={() => void save()}
                disabled={!!portBlock || saving}
                aria-disabled={!!portBlock || saving}
              >
                <BusyLabel busy={saving} idle={t("common.save")} busyText={t("connection.saving")} />
              </button>
            </span>
          </div>
        </div>
      </div>
      <ConnectionVariablesDialog open={varsOpen} onClose={closeVariables} onChanged={handleVariablesChanged} />
    </>
  );

  if (embedded) {
    return <div className="page-surface connection-page">{content}</div>;
  }

  return (
    <div className="modal-overlay" {...overlayDismiss}>
      <div ref={modalRef} className="modal" role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={(e) => e.stopPropagation()}>
        {content}
      </div>
    </div>
  );
}
