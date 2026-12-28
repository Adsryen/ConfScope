import {
  NacosDetectVersion,
  NacosLogin,
  CreateSSHTunnel,
  GetSSHTunnelLocalPort,
  StopSSHTunnel,
  DiagnoseServiceRegistry,
} from "../../wailsjs/go/app/App";
import { formatDateTime } from "../lib/formatDateTime";
import {
  getConfig as configCenterGetConfig,
  getHistoryDetail as configCenterGetHistoryDetail,
  deleteConfigFromApplyPlan as configCenterDeleteConfigFromApplyPlan,
  listConfigs as configCenterListConfigs,
  listHistory as configCenterListHistory,
  listNamespaces as configCenterListNamespaces,
  publishConfigFromApplyPlan as configCenterPublishConfigFromApplyPlan,
  testConnection as configCenterTestConnection,
  type ConfigDocument as ConfigCenterConfigDocument,
  type ConfigPage as ConfigCenterConfigPage,
  type ConfigRef,
  type ConnectionProfile,
  type HistoryDetail as ConfigCenterHistoryDetail,
  type HistoryPage as ConfigCenterHistoryPage,
  type Namespace as ConfigCenterNamespace,
  type ProviderType,
} from "./configCenter";
import { translate } from "../locales";
import {
  getService as serviceRegistryGetService,
  listServices as serviceRegistryListServices,
  serviceCapability as serviceRegistryCapability,
  type ServiceDetail,
  type ServicePage,
  probeService,
} from "./serviceRegistry";
import type { Connection } from "../store/connections";
import { connectionSSHConfig } from "../store/sshProfiles";
import { nacosAuthUsesAccessKey, nacosRequestSignRequested } from "../lib/nacosSigning";
import { hydrateConnectionSecrets, resolveConnectionSSHConfig } from "../lib/credentialSecrets";
import { resolveConnectionVariables } from "../lib/connectionVariables";
import { effectiveProvider } from "../lib/configCapabilities";
import { observeLoadedDocument } from "../lib/configRevisions";
import { errorText } from "../lib/errorText";

// ── SSH 隧道缓存：按连接 id 缓存隧道的本地 baseUrl ──
const tunnelUrlCache = new Map<string, string>();
const tunnelCreationCache = new Map<string, Promise<string>>();

function normalizeNacosBaseUrl(baseUrl: string): string {
  const value = baseUrl.trim();
  if (!value) return value;
  if (/^https?:\/\//i.test(value)) return value;
  return `http://${value}`;
}

function tunnelUrlFor(originalBaseUrl: string, localPort: number): string {
  const url = new URL(originalBaseUrl);
  return `${url.protocol}//127.0.0.1:${localPort}${url.pathname}`;
}

async function cachedTunnelUrl(conn: Connection, originalBaseUrl: string): Promise<string | null> {
  const cached = tunnelUrlCache.get(conn.id);
  if (!cached) return null;
  try {
    const currentPort = await GetSSHTunnelLocalPort(conn.id);
    if (currentPort > 0) {
      const currentUrl = tunnelUrlFor(originalBaseUrl, currentPort);
      if (currentUrl !== cached) {
        tunnelUrlCache.set(conn.id, currentUrl);
      }
      return currentUrl;
    }
    return cached;
  } catch {
    tunnelUrlCache.delete(conn.id);
    return null;
  }
}

async function createTunnelUrl(conn: Connection, originalBaseUrl: string): Promise<string> {
  // SSH 的 password / privateKey / passphrase 迁移到系统凭据库后，主数据里只剩指针，
  // 明文只能在真正拨号的前一刻取回；connectionSSHConfig 看得到 host/username，
  // 但用它拨号会带着空凭据去连，报出来的是"认证失败"这种和原因无关的错。
  const sshConfig = await resolveConnectionSSHConfig(conn);
  if (!sshConfig) return originalBaseUrl;

  // 解析原始 baseUrl，提取 context-path 和协议
  const url = new URL(originalBaseUrl);
  const remotePort = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;

  // 创建 SSH 隧道
  const localPort = await CreateSSHTunnel(conn.id, {
    host: sshConfig.host,
    port: sshConfig.port,
    username: sshConfig.username,
    authType: sshConfig.authType,
    password: sshConfig.password || "",
    privateKey: sshConfig.privateKey || "",
    passphrase: sshConfig.passphrase || "",
    localPort: sshConfig.localPort || 0,
    remotePort,
    remoteHost: url.hostname,
  });

  // 用本地隧道端口替换原始 URL 的端口；固定使用 IPv4，避免 Windows localhost 解析到 ::1。
  const tunnelUrl = tunnelUrlFor(originalBaseUrl, localPort);
  tunnelUrlCache.set(conn.id, tunnelUrl);
  return tunnelUrl;
}

/** 解析连接的有效 baseUrl：如果有 SSH 隧道配置则通过隧道访问。 */
export async function resolveBaseUrl(conn: Connection): Promise<string> {
  const resolved = await resolveConnectionVariables(conn);
  if (resolved.sourceType === "local-snapshot") return resolved.localPath || resolved.baseUrl;
  const originalBaseUrl = normalizeNacosBaseUrl(resolved.baseUrl);
  const sshConfig = connectionSSHConfig(resolved);
  if (!sshConfig) return originalBaseUrl;

  const cached = await cachedTunnelUrl(resolved, originalBaseUrl);
  if (cached) return cached;

  const creating = tunnelCreationCache.get(resolved.id);
  if (creating) return creating;

  const next = createTunnelUrl(resolved, originalBaseUrl);
  tunnelCreationCache.set(resolved.id, next);
  try {
    return await next;
  } finally {
    if (tunnelCreationCache.get(resolved.id) === next) {
      tunnelCreationCache.delete(resolved.id);
    }
  }
}

/**
 * 关闭隧道并等 Go 侧真的把它从隧道表里摘掉。
 *
 * 为什么要有这个「等」的版本：StopSSHTunnel 是异步绑定，只发不等的话，
 * 升级交接的忙碌闸门紧接着重读隧道表还会看到它——用户点了「关闭这些隧道」，
 * 界面却说仍然忙碌，等于给了出口又堵住。缓存必须同批清掉，
 * 留着它们会把后续请求指向一个已经关掉的本地端口。
 */
export async function closeTunnelAndWait(connId: string): Promise<void> {
  tunnelUrlCache.delete(connId);
  tunnelCreationCache.delete(connId);
  await StopSSHTunnel(connId);
}

/** 清除某连接的 SSH 隧道（不等停机确认：删除/改配置等场景本来就要重建）。 */
export function closeTunnel(connId: string) {
  void closeTunnelAndWait(connId).catch(() => undefined);
}

function hasSSHConfig(conn: Connection): boolean {
  return !!connectionSSHConfig(conn);
}

function isLocalTunnelTransportError(error: unknown): boolean {
  const message = errorText(error).toLowerCase();
  const transportMarkers = [
    "wsarecv",
    "forcibly closed",
    "actively refused",
    "connection refused",
    "connectex",
    "dial tcp",
    "read tcp",
    "unexpected eof",
    "eof",
    "reset by peer",
    "broken pipe",
    "no connection could be made",
  ];
  const hasTransportMarker = transportMarkers.some((marker) => message.includes(marker));
  if (!hasTransportMarker) return false;

  const targetsLocalTunnel =
    message.includes("localhost") || message.includes("127.0.0.1") || message.includes("[::1]") || message.includes("::1");
  const lostLoginResponse = message.includes("读取登录响应失败") || message.includes("login response") || message.includes("登录请求失败");
  return targetsLocalTunnel || lostLoginResponse;
}

async function resetTunnelState(conn: Connection) {
  tokenCache.delete(conn.id);
  versionCache.delete(conn.baseUrl);
  tunnelUrlCache.delete(conn.id);
  tunnelCreationCache.delete(conn.id);
  try {
    await StopSSHTunnel(conn.id);
  } catch {
    // Ignore stop failures: the tunnel is already unhealthy; the retry should attempt a fresh tunnel.
  }
}

async function withTunnelReconnect<T>(conn: Connection, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!hasSSHConfig(conn) || !isLocalTunnelTransportError(error)) throw error;
    await resetTunnelState(conn);
    return operation();
  }
}

// ── 与 Go 端对应的返回类型 ──
export interface LoginResult {
  accessToken: string;
  tokenTtl: number;
  globalAdmin: boolean;
}

export interface Namespace {
  namespace: string;
  namespaceShowName: string;
  configCount: number;
  kind: number;
}

export interface ConfigItem {
  dataId: string;
  group: string;
  content: string;
  configType: string;
  updateTime?: string;
}

export interface ConfigPage {
  totalCount: number;
  pageNumber: number;
  pagesAvailable: number;
  pageItems: ConfigItem[];
}

export interface ConfigDocument {
  content: string;
  format: string;
  version: string;
  source: string;
  updateTime: string;
  /** 内容摘要（Nacos v1 列表接口 md5），供 apply plan 内容级指纹。 */
  md5?: string;
}

export interface HistoryItem {
  id: string;
  dataId: string;
  group: string;
  opType: string;
  lastModifiedTime: string;
  /** 发布来源 IP / 用户（服务端没给则空串；映射层恒填，旧测试夹具可缺省）。 */
  srcIp?: string;
  srcUser?: string;
  /** 该版本发布时的格式（extInfo.type），取不到为空串，UI 回退当前配置格式。 */
  format?: string;
}

export interface HistoryPage {
  totalCount: number;
  pageNumber: number;
  pagesAvailable: number;
  pageItems: HistoryItem[];
}

export interface HistoryDetail {
  id: string;
  dataId: string;
  group: string;
  content: string;
  opType: string;
  createdTime: string;
  lastModifiedTime: string;
  srcIp?: string;
  srcUser?: string;
  md5?: string;
  format?: string;
}

export type ApiVersion = "v1" | "v3";

// ── API 版本探测缓存：每个连接（按 baseUrl）探测一次 ──
const versionCache = new Map<string, ApiVersion>();

/** 探测并缓存连接的 Nacos API 版本（v1=1.x/2.x，v3=3.x）。 */
export async function getVersion(conn: Connection): Promise<ApiVersion> {
  if (conn.sourceType === "local-snapshot") return "v1";
  // 走 AccessKey 的连接（含只填了 AK/SK 没配对下拉的真机形态）没有开源 v3 console 接口。
  if (nacosAuthUsesAccessKey(conn)) return "v1";
  const hit = versionCache.get(conn.baseUrl);
  if (hit) return hit;
  const baseUrl = await resolveBaseUrl(conn);
  const v = (await NacosDetectVersion(baseUrl)) as ApiVersion;
  const ver: ApiVersion = v === "v3" ? "v3" : "v1";
  versionCache.set(conn.baseUrl, ver);
  return ver;
}

// ── accessToken 缓存：按连接 id 缓存，带过期时间 ──
interface CachedToken {
  token: string;
  expireAt: number;
}
const tokenCache = new Map<string, CachedToken>();

/** 拿到一个可用的 accessToken：缓存命中且未过期直接返回，否则登录刷新。
 *  未填账号（未开启鉴权）的连接返回空串。 */
export async function getToken(conn: Connection, force = false): Promise<string> {
  conn = await resolveConnectionVariables(conn);
  if (conn.sourceType === "local-snapshot") return "";
  if (!conn.username) return "";
  const cached = tokenCache.get(conn.id);
  if (!force && cached && Date.now() < cached.expireAt) return cached.token;

  const apiVersion = await getVersion(conn);
  const baseUrl = await resolveBaseUrl(conn);
  const credentialConn = await hydrateConnectionSecrets(conn);
  const res = await NacosLogin(baseUrl, credentialConn.username, credentialConn.password, apiVersion);
  const ttl = res.tokenTtl > 0 ? res.tokenTtl : 18000;
  tokenCache.set(conn.id, {
    token: res.accessToken,
    expireAt: Date.now() + (ttl - 30) * 1000,
  });
  return res.accessToken;
}

/** 清掉某连接的 token、版本与隧道缓存（凭据/地址改动或删除时调用）。 */
export function clearToken(connId: string, baseUrl?: string) {
  tokenCache.delete(connId);
  if (baseUrl) versionCache.delete(baseUrl);
  closeTunnel(connId);
}

async function withProfile<T>(conn: Connection, call: (profile: ConnectionProfile) => Promise<T>): Promise<T> {
  return withTunnelReconnect(conn, async () => {
    const resolvedConn = await resolveConnectionVariables(conn);
    const credentialConn = await hydrateConnectionSecrets(resolvedConn);
    if (conn.sourceType === "local-snapshot") {
      const baseUrl = await resolveBaseUrl(conn);
      return call(toConnectionProfile(credentialConn, baseUrl, "", "v1"));
    }
    if ((conn.provider ?? "nacos") === "apollo") {
      const baseUrl = await resolveBaseUrl(conn);
      return call(toConnectionProfile(credentialConn, baseUrl, credentialConn.apolloToken ?? "", ""));
    }
    if ((conn.provider ?? "nacos") === "consul") {
      const baseUrl = await resolveBaseUrl(conn);
      return call(toConnectionProfile(credentialConn, baseUrl, credentialConn.consulToken ?? "", ""));
    }
    const apiVersion = await getVersion(conn);
    const accessToken = await getToken(conn);
    const baseUrl = await resolveBaseUrl(conn);
    try {
      return await call(toConnectionProfile(credentialConn, baseUrl, accessToken, apiVersion));
    } catch (e) {
      const msg = errorText(e);
      if (conn.username && (msg.includes("403") || msg.includes("token") || msg.includes("code=403"))) {
        const fresh = await getToken(conn, true);
        return await call(toConnectionProfile(credentialConn, baseUrl, fresh, apiVersion));
      }
      throw e;
    }
  });
}

function providerForConnection(conn: Connection): ProviderType {
  // 能力口径单一事实源在 lib/configCapabilities（轮55 R55-E2 收口时对齐）。
  return effectiveProvider(conn);
}

function toConnectionProfile(conn: Connection, baseUrl: string, accessToken: string, apiVersion: string): ConnectionProfile {
  const optional = conn as Connection & { environment?: string; safetyLevel?: string };
  const provider = providerForConnection(conn);
  const isApollo = provider === "apollo";
  const isConsul = provider === "consul";
  return {
    id: conn.id,
    name: conn.name,
    provider,
    distribution: conn.distribution ?? "opensource",
    authType:
      conn.sourceType === "local-snapshot" || provider === "apollo" || provider === "consul"
        ? "none"
        : (conn.authType ?? (conn.username ? "nacos-password" : "none")),
    baseUrl,
    accessToken,
    apiVersion,
    accessKeyId: conn.accessKeyId ?? "",
    accessKeySecret: conn.accessKeySecret ?? "",
    securityToken: conn.securityToken ?? "",
    environment: optional.environment ?? "",
    safetyLevel: optional.safetyLevel ?? "",
    useProxy: !!conn.useProxy,
    serviceBaseUrl: (conn.serviceBaseUrl ?? "").trim(),
    mseInstanceId: (conn.mseInstanceId ?? "").trim(),
    mseRegion: (conn.mseRegion ?? "").trim(),
    apolloEnv: isApollo ? (conn.apolloEnv ?? "") : "",
    apolloAppId: isApollo ? (conn.apolloAppId ?? conn.defaultNamespace ?? "") : "",
    apolloCluster: isApollo ? (conn.apolloCluster ?? "") : "",
    apolloNamespaceName: isApollo ? (conn.apolloNamespaceName ?? "") : "",
    consulDatacenter: isConsul ? (conn.consulDatacenter ?? conn.defaultNamespace ?? "") : "",
    consulKeyPrefix: isConsul ? (conn.consulKeyPrefix ?? "") : "",
  };
}

function toConfigRef(conn: Connection, namespace: string, dataId: string, group: string, key = ""): ConfigRef {
  return {
    provider: providerForConnection(conn),
    connectionId: conn.id,
    namespace,
    group: providerGroupForConnection(conn, group),
    dataId,
    key,
  };
}

function providerGroupForConnection(conn: Connection, group: string): string {
  const provider = providerForConnection(conn);
  if (provider === "apollo") return apolloGroupForConnection(conn, group);
  if (provider === "consul") return consulGroupForConnection(conn, group);
  return group;
}

function apolloGroupForConnection(conn: Connection, group: string): string {
  if (providerForConnection(conn) !== "apollo") return group;
  const value = group.trim();
  if (value && value !== "DEFAULT_GROUP") return value;
  return conn.apolloCluster?.trim() || "default";
}

function consulGroupForConnection(conn: Connection, group: string): string {
  if (providerForConnection(conn) !== "consul") return group;
  const value = group.trim();
  if (value && value !== "DEFAULT_GROUP") return value;
  return conn.consulKeyPrefix?.trim() || "";
}

function fromConfigCenterNamespace(item: ConfigCenterNamespace): Namespace {
  return {
    namespace: item.id,
    namespaceShowName: item.name,
    configCount: item.configCount,
    kind: item.kind,
  };
}

function fromConfigCenterConfigPage(page: ConfigCenterConfigPage): ConfigPage {
  return {
    totalCount: page.totalCount,
    pageNumber: page.pageNumber,
    pagesAvailable: page.pagesAvailable,
    pageItems: page.pageItems.map((item) => ({
      dataId: item.ref.dataId,
      group: item.ref.group,
      content: item.content,
      configType: item.format,
      updateTime: item.updateTime ?? "",
    })),
  };
}

function fromConfigCenterDocument(document: ConfigCenterConfigDocument): ConfigDocument {
  return {
    content: document.content,
    format: document.format,
    version: document.version ?? "",
    source: document.source ?? "",
    updateTime: document.updateTime ?? "",
    ...(document.md5 ? { md5: document.md5 } : {}),
  };
}

function fromConfigCenterHistoryPage(page: ConfigCenterHistoryPage): HistoryPage {
  // 兼容真实 Wails runtime：Go 结构体 JSON 序列化会省略零值字符串字段
  // （provider.ConfigRef 的 dataId 在历史列表行可能缺 key → undefined），
  // 且 nacos 原生历史行用平铺 dataId/group（无 ref）。这里统一取
  // 「ref.dataId 优先，其次平铺 dataId」，避免「中心历史」整列 dataId 空。
  const toItem = (raw: unknown): HistoryItem | null => {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    const ref = (r.ref ?? null) as Record<string, unknown> | null;
    const dataId = String((ref?.dataId as string | undefined) ?? r.dataId ?? "");
    const group = String((ref?.group as string | undefined) ?? r.group ?? "");
    return {
      id: String(r.id ?? ""),
      dataId,
      group,
      // 服务端 opType 是定长 CHAR（真机实测 "U         "）。Go 解析层已 TrimSpace，
      // 这里再兜一次：不经 Go 的 mock/旧桥接数据同样会把徽标文案打回裸字母。
      opType: String(r.opType ?? "").trim(),
      lastModifiedTime: String(r.lastModifiedTime ?? ""),
      srcIp: String(r.srcIp ?? "").trim(),
      srcUser: String(r.srcUser ?? "").trim(),
      format: String(r.format ?? "").trim(),
    };
  };
  const items: HistoryItem[] = [];
  const rawItems = Array.isArray(page.pageItems) ? page.pageItems : [];
  for (const raw of rawItems) {
    const item = toItem(raw);
    if (item) items.push(item);
  }
  return {
    totalCount: page.totalCount,
    pageNumber: page.pageNumber,
    pagesAvailable: page.pagesAvailable,
    pageItems: items,
  };
}

function fromConfigCenterHistoryDetail(detail: ConfigCenterHistoryDetail): HistoryDetail {
  return {
    id: detail.id,
    dataId: detail.ref.dataId,
    group: detail.ref.group,
    content: detail.content,
    opType: String(detail.opType ?? "").trim(),
    createdTime: detail.createdTime,
    lastModifiedTime: detail.lastModifiedTime,
    srcIp: String(detail.srcIp ?? "").trim(),
    srcUser: String(detail.srcUser ?? "").trim(),
    md5: String(detail.md5 ?? "").trim(),
    format: String(detail.format ?? "").trim(),
  };
}

// ── 业务接口封装 ──
export async function testConnection(conn: Connection): Promise<LoginResult> {
  return withTunnelReconnect(conn, async () => {
    const resolvedConn = await resolveConnectionVariables(conn);
    const credentialConn = await hydrateConnectionSecrets(resolvedConn);
    if (conn.sourceType === "local-snapshot") {
      const baseUrl = await resolveBaseUrl(conn);
      await configCenterTestConnection(toConnectionProfile(credentialConn, baseUrl, "", "v1"));
      return { accessToken: "", tokenTtl: 0, globalAdmin: false };
    }
    if ((conn.provider ?? "nacos") === "apollo") {
      const baseUrl = await resolveBaseUrl(conn);
      await configCenterTestConnection(toConnectionProfile(credentialConn, baseUrl, credentialConn.apolloToken ?? "", ""));
      return { accessToken: "", tokenTtl: 0, globalAdmin: false };
    }
    if ((conn.provider ?? "nacos") === "consul") {
      const baseUrl = await resolveBaseUrl(conn);
      await configCenterTestConnection(toConnectionProfile(credentialConn, baseUrl, credentialConn.consulToken ?? "", ""));
      return { accessToken: "", tokenTtl: 0, globalAdmin: false };
    }
    if (nacosAuthUsesAccessKey(conn)) {
      const apiVersion = await getVersion(conn);
      const baseUrl = await resolveBaseUrl(conn);
      await configCenterTestConnection(toConnectionProfile(credentialConn, baseUrl, "", apiVersion));
      return { accessToken: "", tokenTtl: 0, globalAdmin: false };
    }
    const apiVersion = await getVersion(conn);
    const baseUrl = await resolveBaseUrl(conn);
    return NacosLogin(baseUrl, credentialConn.username, credentialConn.password, apiVersion);
  });
}

export async function listNamespaces(conn: Connection): Promise<Namespace[]> {
  return withProfile(conn, async (profile) => {
    const items = await configCenterListNamespaces(profile);
    return items.map(fromConfigCenterNamespace);
  });
}

export async function listConfigs(
  conn: Connection,
  namespace: string,
  dataId: string,
  group: string,
  pageNo: number,
  pageSize: number
): Promise<ConfigPage> {
  return withProfile(conn, async (profile) => {
    const normalizedGroup =
      providerForConnection(conn) === "apollo" || providerForConnection(conn) === "consul"
        ? providerGroupForConnection(conn, group)
        : !group && nacosRequestSignRequested(profile)
          ? "DEFAULT_GROUP"
          : group;
    const page = await configCenterListConfigs(profile, { namespace, dataId, group: normalizedGroup, pageNo, pageSize });
    const items = fromConfigCenterConfigPage(page).pageItems;
    // Nacos v1 的 group 过滤存在大小写不精确的问题（过滤后结果可能混入
    // 大小写不同/前缀相近的其他 group），前端必须按请求的 group 再做一次
    // 精确过滤兜底（空 group = 不过滤）。
    if (group) {
      const expected = group.toLowerCase();
      const kept = items.filter((item) => item.group.toLowerCase() === expected);
      return { ...page, pageItems: kept, totalCount: kept.length };
    }
    return { ...page, pageItems: items };
  });
}

/**
 * 列表聚合结果。
 *
 * `failedPages` 非空或 `truncated` 为 true 都表示结果不完整，调用方必须显式提示用户，
 * 否则「缺失配置」「全部一致」这类结论就是错的（见 .trellis/tasks/10-17-uiux-scan-remediation R1）。
 */
export interface ConfigListAllResult {
  items: ConfigItem[];
  /** 服务端给出的页数口径（唯一可信来源）。 */
  pagesAvailable: number;
  /** 实际成功拉取的页数。 */
  loadedPages: number;
  /** 拉取失败的页码（fail fast，失败页之后的页不再尝试）。 */
  failedPages: number[];
  /** 是否因安全上限（safeCap）被截断。 */
  truncated: boolean;
}

/** 请求已失效（用户切走了数据源/命名空间），用于中断在途聚合并让调用方丢弃结果。 */
export class StaleRequestError extends Error {
  constructor(message = "config list request is stale") {
    super(message);
    this.name = "StaleRequestError";
  }
}

/** 聚合翻页的默认单页大小与安全上限。 */
export const CONFIG_LIST_ALL_PAGE_SIZE = 500;
export const CONFIG_LIST_ALL_SAFE_CAP = 5000;

/**
 * 把「取全某个命名空间/分组下的配置列表」收敛成一个助手，替代各处单页 `listConfigs(..., 1, 500)`。
 *
 * 语义要点（与 `ConfigBrowser.tsx` 既有聚合范式一致）：
 *
 * 1. 页数只认 `pagesAvailable`：`listConfigs` 内部会按 group 再做一次精确兜底过滤，
 *    并把 `totalCount` 改写为过滤后的长度，所以 `totalCount` 不能用来判页数。
 * 2. 第 1 页失败直接抛（调用方走既有错误展示）；第 2 页及以后失败记入 `failedPages`
 *    并停止翻页，返回已取到的部分。
 * 3. 超过 `safeCap` 的部分不拉，置 `truncated`，由调用方提示「仅扫描前 N 条」。
 * 4. 串行翻页，不并发打爆服务端。
 */
export async function listAllConfigs(
  conn: Connection,
  namespace: string,
  dataId: string,
  group: string,
  opts: {
    pageSize?: number;
    safeCap?: number;
    /** 请求序号守卫回调：返回 true 表示本次聚合已作废。 */
    isStale?: () => boolean;
    /** 每成功聚合一页回调已加载条数，供界面显示进度。 */
    onProgress?: (loaded: number) => void;
  } = {}
): Promise<ConfigListAllResult> {
  const pageSize = Math.max(1, Math.floor(opts.pageSize ?? CONFIG_LIST_ALL_PAGE_SIZE));
  const safeCap = Math.max(pageSize, Math.floor(opts.safeCap ?? CONFIG_LIST_ALL_SAFE_CAP));
  const throwIfStale = () => {
    if (opts.isStale?.()) throw new StaleRequestError();
  };

  const first = await listConfigs(conn, namespace, dataId, group, 1, pageSize);
  throwIfStale();
  const items = [...first.pageItems];
  const pagesAvailable = Math.max(first.pagesAvailable || 1, 1);
  const capPages = Math.ceil(safeCap / pageSize);
  const truncated = pagesAvailable > capPages;
  const targetPages = Math.min(pagesAvailable, capPages);
  const failedPages: number[] = [];
  opts.onProgress?.(items.length);

  for (let page = 2; page <= targetPages; page += 1) {
    try {
      const next = await listConfigs(conn, namespace, dataId, group, page, pageSize);
      throwIfStale();
      items.push(...next.pageItems);
      opts.onProgress?.(items.length);
    } catch (error) {
      if (error instanceof StaleRequestError) throw error;
      failedPages.push(page);
      break;
    }
  }

  const loadedPages = failedPages.length ? failedPages[0] - 1 : targetPages;
  return { items, pagesAvailable, loadedPages, failedPages, truncated };
}

export async function getConfig(conn: Connection, namespace: string, dataId: string, group: string): Promise<string> {
  const document = await getConfigDocument(conn, namespace, dataId, group);
  return document.content;
}

export async function getConfigDocument(conn: Connection, namespace: string, dataId: string, group: string): Promise<ConfigDocument> {
  return withProfile(conn, async (profile) => {
    const document = await configCenterGetConfig(profile, toConfigRef(conn, namespace, dataId, group));
    const loaded = fromConfigCenterDocument(document);
    // R57 本机版本历史：读到正文就是「本机见过这一版」。这是全站唯一的读取出口，
    // 配置浏览 / 计划生成 / 写后回读 / 操作历史详情都从这儿过，所以写入点只需这一处。
    // observeLoadedDocument 内部吞掉所有异常，记不上历史绝不会影响这次读取。
    observeLoadedDocument(conn, { namespace, group, dataId }, loaded);
    return loaded;
  });
}

export async function listHistory(
  conn: Connection,
  namespace: string,
  dataId: string,
  group: string,
  pageNo: number,
  pageSize: number
): Promise<HistoryPage> {
  return withProfile(conn, async (profile) => {
    const page = await configCenterListHistory(profile, toConfigRef(conn, namespace, dataId, group), { pageNo, pageSize });
    return fromConfigCenterHistoryPage(page);
  });
}

export async function publishConfig(
  _conn: Connection,
  _namespace: string,
  _dataId: string,
  _group: string,
  _content: string,
  _configType: string
): Promise<void> {
  throw new Error(translate("api.directWriteRequiresApplyPlan"));
}

export async function publishConfigFromApplyPlan(
  conn: Connection,
  namespace: string,
  dataId: string,
  group: string,
  content: string,
  configType: string
): Promise<void> {
  if (conn.sourceType === "local-snapshot") {
    throw new Error(translate("api.localSnapshotPublishReadonly"));
  }
  // 轮60：所有 provider 的写入都走 withProfile + ConfigCenter 绑定。
  // 以前 nacos 特判走 NacosPublishConfigFromApplyPlan(baseUrl, accessToken, ...) 这条遗留绑定，
  // 签名里没有 AK/SK 的位置，MSE 连接只能发出匿名写请求，被服务端挡成
  // 403 accessKeyId can't be null，而读链路（带 profile、会签名）一切正常——
  // 读写两套 profile 组装就是这个 bug 的根因类别。
  return withProfile(conn, (profile) =>
    configCenterPublishConfigFromApplyPlan(profile, {
      ref: toConfigRef(conn, namespace, dataId, group),
      content,
      format: configType,
    })
  );
}

export async function publishConfigRefFromApplyPlan(conn: Connection, ref: ConfigRef, content: string, configType: string): Promise<void> {
  if (conn.sourceType === "local-snapshot") {
    throw new Error(translate("api.localSnapshotPublishReadonly"));
  }
  if ((conn.provider ?? "nacos") !== "nacos") {
    return withProfile(conn, (profile) =>
      configCenterPublishConfigFromApplyPlan(profile, {
        ref: {
          ...ref,
          provider: providerForConnection(conn),
          connectionId: conn.id,
          group: providerGroupForConnection(conn, ref.group),
        },
        content,
        format: configType,
      })
    );
  }
  return publishConfigFromApplyPlan(conn, ref.namespace, ref.dataId, ref.group, content, configType);
}

export async function deleteConfig(_conn: Connection, _namespace: string, _dataId: string, _group: string): Promise<void> {
  throw new Error(translate("api.directWriteRequiresApplyPlan"));
}

export async function deleteConfigFromApplyPlan(conn: Connection, namespace: string, dataId: string, group: string): Promise<void> {
  if (conn.sourceType === "local-snapshot") {
    throw new Error(translate("api.localSnapshotDeleteReadonly"));
  }
  return withProfile(conn, (profile) => configCenterDeleteConfigFromApplyPlan(profile, toConfigRef(conn, namespace, dataId, group)));
}

export async function deleteConfigRefFromApplyPlan(conn: Connection, ref: ConfigRef): Promise<void> {
  if (conn.sourceType === "local-snapshot") {
    throw new Error(translate("api.localSnapshotDeleteReadonly"));
  }
  if ((conn.provider ?? "nacos") !== "nacos") {
    return withProfile(conn, (profile) =>
      configCenterDeleteConfigFromApplyPlan(profile, {
        ...ref,
        provider: providerForConnection(conn),
        connectionId: conn.id,
        group: providerGroupForConnection(conn, ref.group),
      })
    );
  }
  return deleteConfigFromApplyPlan(conn, ref.namespace, ref.dataId, ref.group);
}

export async function getHistoryDetail(
  conn: Connection,
  namespace: string,
  dataId: string,
  group: string,
  nid: string
): Promise<HistoryDetail> {
  return withProfile(conn, async (profile) => {
    const detail = await configCenterGetHistoryDetail(profile, toConfigRef(conn, namespace, dataId, group), nid);
    return fromConfigCenterHistoryDetail(detail);
  });
}

/** 统一格式化 Nacos 时间：v3 是 epoch 毫秒、v1 是字符串，纯数字串按时间戳认；显示口径在 lib/formatDateTime（轮11 R41）。 */
export function formatTime(raw: string): string {
  if (!raw) return "—";
  return formatDateTime(raw);
}

// ── 服务发现（只读）────────────────────────────────────────────────
//
// 这一层只做「把连接变成可用凭据」这件事：token 缓存、隧道重连、版本探测都在
// withProfile 里，服务发现不需要另写一套。真正的数据整形在 api/serviceRegistry.ts，
// 那里是纯函数，便于单测。
//
// 只暴露读操作：注册中心是别人在跑的生产组件，这个客户端不下线、不改权重。

/** 这个连接有没有服务发现能力（Apollo / Consul / 本地快照都没有）。 */
export async function serviceCapabilityForConnection(conn: Connection): Promise<boolean> {
  if (conn.sourceType === "local-snapshot") return false;
  if ((conn.provider ?? "nacos") !== "nacos") return false;
  return withProfile(conn, (profile) => serviceRegistryCapability(profile));
}

/** 读取命名空间下的服务名列表。 */
export async function listServicesForConnection(
  conn: Connection,
  namespace: string,
  group: string
): Promise<ServicePage> {
  return withProfile(conn, (profile) =>
    serviceRegistryListServices(profile, { namespace, group, pageNo: 1, pageSize: 500 })
  );
}

/** 读取服务详情：实例列表 + 保护阈值。 */
export async function getServiceForConnection(
  conn: Connection,
  namespace: string,
  group: string,
  serviceName: string,
  options: { clusters?: string; healthyOnly?: boolean } = {}
): Promise<ServiceDetail> {
  return withProfile(conn, (profile) =>
    serviceRegistryGetService(
      profile,
      { provider: profile.provider, connectionId: profile.id, namespace, group, serviceName },
      { clusters: options.clusters ?? "", healthyOnly: options.healthyOnly ?? false }
    )
  );
}

/**
 * 测试连接的第二行：单独探一次服务发现链路。
 * 与配置链路分开调用，是为了让「配置通、服务不通」在测试连接里就暴露出来。
 */
export async function probeServiceForConnection(
  conn: Connection
): Promise<{ ok: boolean; serviceCount: number; message: string; elapsedMs: number }> {
  if (conn.sourceType === "local-snapshot" || (conn.provider ?? "nacos") !== "nacos") {
    return { ok: false, serviceCount: 0, message: "", elapsedMs: 0 };
  }
  return withProfile(conn, (profile) => probeService(profile));
}

/**
 * 诊断用的 profile：解析出最终地址，但不带任何凭据。
 * 诊断包只要「连的是哪里、配没配凭据」，不需要真的能登录。
 */
export async function profileForDiagnostics(conn: Connection): Promise<ConnectionProfile> {
  const resolvedConn = await resolveConnectionVariables(conn);
  const baseUrl = await resolveBaseUrl(resolvedConn);
  return toConnectionProfile(resolvedConn, baseUrl, "", "v1");
}

/** 服务注册诊断：返回一段已脱敏的纯文本，用户看一眼就能发出来。 */
export async function diagnoseServiceRegistry(
  conn: Connection,
  namespace: string,
  group: string
): Promise<{ conclusion: string; clipboard: string }> {
  const profile = await profileForDiagnostics(conn);
  return DiagnoseServiceRegistry(profile, namespace, group);
}
