// Nacos 连接的本地持久化。桌面端单机工具，连接信息（含密码）存 localStorage。

import { DeleteLargeSecret } from "../../wailsjs/go/app/App";
import type { ConnectionSecretField, LargeSecretPointer, SSHSecretField, StoredSecretPointer } from "../lib/credentialSecrets";
import { auditOperation } from "../lib/operationAudit";

export interface SSHConfig {
  /** SSH 服务器地址 */
  host: string;
  /** SSH 端口，默认 22 */
  port: number;
  /** SSH 用户名 */
  username: string;
  /** 认证方式：password 或 key */
  authType: "password" | "key";
  /** SSH 密码（password 认证时使用） */
  password?: string;
  /** SSH 私钥内容（key 认证时使用） */
  privateKey?: string;
  /** 私钥密码（如果有） */
  passphrase?: string;
  /** 本地端口（可选，默认自动分配） */
  localPort?: number;
  /** @deprecated 从连接 baseUrl 自动推导，仅保留用于兼容旧本地数据。 */
  remotePort?: number;
  /** @deprecated 从连接 baseUrl 自动推导，仅保留用于兼容旧本地数据。 */
  remoteHost?: string;
}

export type ProviderType = "nacos" | "apollo" | "consul" | "local";
export type NacosDistribution = "opensource" | "aliyun-mse";
export type ConnectionAuthType = "none" | "nacos-password" | "aliyun-aksk";
export type ConfigSourceType = "nacos" | "local-snapshot";

/**
 * 连接的显式环境角色（r114）。
 * 留空 = 未声明：受保护判定回退到按名称/环境名/来源名推断（行为与未引入该字段前一致）。
 * 显式声明后判定以声明为准：production ⇒ 受保护；development / testing / staging ⇒ 不受保护。
 */
export type ConnectionEnvRole = "development" | "testing" | "staging" | "production";

/**
 * 写入确认策略（r114）：变更计划第 5 步要不要手敲确认文本。
 * 留空 = 未声明，行为同 protected-only。
 * always ⇒ 每次写入都要手敲；protected-only ⇒ 仅受保护目标要手敲；never ⇒ 不需要手敲。
 */
export type ConnectionWriteConfirmPolicy = "always" | "protected-only" | "never";

export const DEFAULT_PROJECT_NAME = "默认项目";
export const DEFAULT_ENVIRONMENT_NAME = "未分组";
export const DEFAULT_SOURCE_NAME = "默认来源";

export interface Connection {
  id: string;
  name: string;
  projectId?: string;
  projectName?: string;
  environmentId?: string;
  environmentName?: string;
  /** 显式环境角色。留空 = 未声明（判定回退到名称推断）。 */
  envRole?: ConnectionEnvRole;
  /** 写入确认策略。留空 = 未声明（同 protected-only）。 */
  writeConfirmPolicy?: ConnectionWriteConfirmPolicy;
  /** 默认忽略键预设 id；空/未设置 = 跟随全局默认。连接只存 id 引用，不复制规则。 */
  defaultIgnorePresetId?: string;
  sourceName?: string;
  sourceType?: ConfigSourceType;
  localPath?: string;
  forceLocalSnapshot?: boolean;
  localValidation?: {
    valid: boolean;
    code?: string;
    message: string;
    configCount: number;
    schemaVersion?: number;
    layout?: string;
    legacy?: boolean;
    checkedAt: string;
  };
  readonly?: boolean;
  isDefaultSource?: boolean;
  tags?: string[];
  provider?: ProviderType;
  distribution?: NacosDistribution;
  authType?: ConnectionAuthType;
  /** 形如 http://localhost:8848/nacos（含 context-path）。 */
  baseUrl: string;
  username: string;
  password: string;
  accessKeyId?: string;
  accessKeySecret?: string;
  securityToken?: string;
  /** 默认命名空间 id（tenant），空表示 public。 */
  defaultNamespace: string;
  /** 默认 group。空或 DEFAULT_GROUP 表示默认组；设置后浏览/对比/新建/审计默认使用它。 */
  defaultGroup?: string;
  /**
   * 服务发现的基址（控制台地址）。留空 = 复用服务地址。
   * 自建 Nacos 3 的 console 在 8080、API 在 8848/nacos；MSE 也可能给控制台单独域名。
   */
  serviceBaseUrl?: string;
  /** 阿里云 MSE：OpenAPI 的实例 ID 与地域（读注册中心服务要靠它们定位集群）。 */
  mseInstanceId?: string;
  mseRegion?: string;
  /** SSH 隧道配置（可选） */
  sshConfig?: SSHConfig;
  /** 全局 SSH 隧道配置档案引用；优先于 sshConfig。 */
  sshProfileId?: string;
  /** 是否通过系统代理连接 Nacos（默认关闭）。 */
  useProxy?: boolean;
  /** Apollo OpenAPI 环境，例如 DEV/FAT/UAT/PRO。 */
  apolloEnv?: string;
  /** Apollo App ID，同时作为现有浏览/Diff/Audit 第一维 namespace 的默认值。 */
  apolloAppId?: string;
  /** Apollo 集群名称，默认 default。 */
  apolloCluster?: string;
  /** Apollo Namespace 名称，例如 application。 */
  apolloNamespaceName?: string;
  /** Apollo OpenAPI token。 */
  apolloToken?: string;
  /** Consul HTTP API token，可为空。 */
  consulToken?: string;
  /** Consul datacenter，例如 dc1。 */
  consulDatacenter?: string;
  /** Consul KV key prefix，用于限定浏览范围。 */
  consulKeyPrefix?: string;
  /** 已迁移到系统凭据库的小凭据指针。 */
  secretRefs?: Partial<Record<ConnectionSecretField, StoredSecretPointer>>;
  /** 内联 SSH 凭据迁移到大凭据库后的指针（profile 凭据在 SSHProfile.sshSecretRefs）。 */
  sshSecretRefs?: Partial<Record<SSHSecretField, LargeSecretPointer>>;
}

const CONNECTION_SSH_SECRET_FIELDS: SSHSecretField[] = ["password", "privateKey", "passphrase"];
const KEY = "cs.connections";
let idSeq = 0;
const CONNECTION_SECRET_FIELDS: ConnectionSecretField[] = [
  "password",
  "accessKeyId",
  "accessKeySecret",
  "securityToken",
  "apolloToken",
  "consulToken",
];

function genId(): string {
  idSeq = (idSeq + 1) % 1000000;
  return `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}_${idSeq.toString(36)}`;
}

export function loadConnections(): Connection[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map(normalizeStoredConnection).filter((conn): conn is Connection => conn !== null) : [];
  } catch {
    return [];
  }
}

function saveAll(list: Connection[]) {
  localStorage.setItem(KEY, JSON.stringify(list));
}

export function upsertConnection(conn: Omit<Connection, "id"> & { id?: string }): Connection {
  const list = loadConnections();
  if (conn.id) {
    const idx = list.findIndex((c) => c.id === conn.id);
    if (idx >= 0) {
      const updated = normalizeConnection({ ...list[idx], ...conn, id: conn.id });
      list[idx] = updated;
      saveAll(list);
      auditOperation("connection_update", `更新连接「${updated.name}」`, {
        connectionId: updated.id,
        project: connectionProjectName(updated),
        environment: connectionEnvironmentName(updated),
        provider: updated.provider ?? "",
        changedFields: Object.keys(conn).filter((key) => key !== "id"),
      });
      return updated;
    }
  }
  const created = normalizeConnection({ ...conn, id: genId() });
  list.push(created);
  saveAll(list);
  auditOperation("connection_create", `创建连接「${created.name}」`, {
    connectionId: created.id,
    project: connectionProjectName(created),
    environment: connectionEnvironmentName(created),
    provider: created.provider ?? "",
    sourceType: created.sourceType ?? "",
  });
  return created;
}

export interface UpdateConnectionOptions {
  /**
   * 清除 SSH 档案引用时把空的 sshProfileId 从落盘记录里摘下。
   * 旧调用仍保持原形态（空串），避免改动其它页面的既有行为。
   */
  omitEmptySSHProfileId?: boolean;
}

export function updateConnection(
  id: string,
  patch: Partial<Omit<Connection, "id">>,
  options?: UpdateConnectionOptions
): Connection[] {
  const list = loadConnections();
  const idx = list.findIndex((c) => c.id === id);
  if (idx < 0) return list;
  const before = list[idx];
  const next = normalizeConnection({ ...list[idx], ...patch, id });
  if (options?.omitEmptySSHProfileId && !next.sshProfileId) {
    delete next.sshProfileId;
  }
  list[idx] = next;
  saveAll(list);
  const changedFields = Object.keys(patch).filter((key) => JSON.stringify((before as unknown as Record<string, unknown>)[key]) !== JSON.stringify((list[idx] as unknown as Record<string, unknown>)[key]));
  if (changedFields.length > 0) {
    auditOperation("connection_update", `更新连接「${list[idx].name}」`, { connectionId: id, changedFields });
  }
  return list;
}

/** 删除预设后清理所有引用它的连接默认值；返回被清理的连接 id。 */
export function clearIgnorePresetReferences(presetId: string): string[] {
  if (!presetId) return [];
  const list = loadConnections();
  const affected: string[] = [];
  for (const conn of list) {
    if (conn.defaultIgnorePresetId === presetId) {
      delete conn.defaultIgnorePresetId;
      affected.push(conn.id);
    }
  }
  if (affected.length > 0) {
    saveAll(list);
    auditOperation("connection_preset_reference_clear", "清理连接上的预设默认引用", { presetId, affectedConnections: affected.length });
  }
  return affected;
}

export function deleteConnection(id: string) {
  const list = loadConnections();
  const target = list.find((c) => c.id === id);
  saveAll(list.filter((c) => c.id !== id));
  auditOperation("connection_delete", `删除连接「${target?.name ?? id}」`, {
    connectionId: id,
    project: target ? connectionProjectName(target) : "",
    environment: target ? connectionEnvironmentName(target) : "",
    provider: target?.provider ?? "",
  });
  purgeSSHSecretPointers(target?.sshSecretRefs);
}

function purgeSSHSecretPointers(refs: Partial<Record<SSHSecretField, LargeSecretPointer>> | undefined): void {
  if (!refs) return;
  void (async () => {
    for (const pointer of Object.values(refs)) {
      try {
        await DeleteLargeSecret({ namespace: pointer.namespace, ownerId: pointer.ownerId, field: pointer.field });
      } catch {
        // 尽力清理：系统凭据库条目删除失败不阻塞连接删除流程
      }
    }
  })();
}

export function renameProject(oldName: string, newName: string): Connection[] {
  const from = oldName.trim() || DEFAULT_PROJECT_NAME;
  const to = newName.trim();
  const list = loadConnections();
  if (!to || from === to) return list;

  const next = list.map((conn) => (connectionProjectName(conn) === from ? normalizeConnection({ ...conn, projectName: to }) : conn));
  saveAll(next);
  auditOperation("project_rename", `重命名项目「${from}」→「${to}」`, { oldName: from, newName: to, affectedConnections: next.filter((conn) => connectionProjectName(conn) === to).length });
  return next;
}

export function renameEnvironment(projectName: string, oldName: string, newName: string): Connection[] {
  const project = projectName.trim() || DEFAULT_PROJECT_NAME;
  const from = oldName.trim() || DEFAULT_ENVIRONMENT_NAME;
  const to = newName.trim();
  const list = loadConnections();
  if (!to || from === to) return list;

  const next = list.map((conn) =>
    connectionProjectName(conn) === project && connectionEnvironmentName(conn) === from
      ? normalizeConnection({ ...conn, environmentName: to })
      : conn
  );
  saveAll(next);
  auditOperation("environment_rename", `重命名环境「${from}」→「${to}」`, { project, oldName: from, newName: to, affectedConnections: next.filter((conn) => connectionProjectName(conn) === project && connectionEnvironmentName(conn) === to).length });
  return next;
}

export function connectionProjectName(conn: Pick<Connection, "projectName">): string {
  return conn.projectName?.trim() || DEFAULT_PROJECT_NAME;
}

export function connectionEnvironmentName(conn: Pick<Connection, "environmentName">): string {
  return conn.environmentName?.trim() || DEFAULT_ENVIRONMENT_NAME;
}

export function connectionSourceName(conn: Pick<Connection, "sourceName" | "name">): string {
  return conn.sourceName?.trim() || conn.name?.trim() || DEFAULT_SOURCE_NAME;
}

export function connectionDisplayLabel(conn: Connection): string {
  return `${connectionProjectName(conn)} / ${connectionEnvironmentName(conn)} / ${connectionSourceName(conn)}`;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function normalizeStoredConnection(value: unknown): Connection | null {
  if (!isObjectRecord(value)) return null;
  const conn = normalizeConnection(value);
  // 落盘记录里没有 sshProfileId 时保持「没有这个字段」；上面 normalizeConnection 为空串兜底，
  // 若原样回写，前面刚摘干净的引用又会被后续批量更新重新种回来。
  // 旧记录显式存了空串的仍保留空串，兼容只按字段判断的既有调用方。
  if (!Object.prototype.hasOwnProperty.call(value, "sshProfileId")) {
    delete conn.sshProfileId;
  }
  // 安全存储迁移会重写 cs.connections（只回写 secretRefs + 已解引用字段）。
  // 历史版本的回写清单漏了 defaultGroup，导致持久化连接丢失默认 group、
  // group 筛选/下拉回退成"全部分组"。这里按字段白名单合并原始记录，
  // 确保新增字段不会被迁移流程静默丢弃。
  // 注意：secretRefs / sshSecretRefs 是对象字段，分别由 normalizeConnectionSecretRefs /
  // normalizeConnectionSSHSecretRefs 规范化（空对象→undefined），不能参与标量回填，
  // 否则会把规范化后的 undefined 覆盖回原始空对象，破坏"无效引用应丢弃"的既有语义。
  const knownFields = [
    "id",
    "name",
    "projectId",
    "projectName",
    "environmentId",
    "environmentName",
    "sourceName",
    "sourceType",
    "localPath",
    "forceLocalSnapshot",
    "envRole",
    "writeConfirmPolicy",
    "defaultIgnorePresetId",
    "localValidation",
    "readonly",
    "isDefaultSource",
    "tags",
    "provider",
    "distribution",
    "authType",
    "baseUrl",
    "username",
    "password",
    "accessKeyId",
    "accessKeySecret",
    "securityToken",
    "defaultNamespace",
    "defaultGroup",
    "serviceBaseUrl",
    "mseInstanceId",
    "mseRegion",
    "sshConfig",
    "sshProfileId",
    "useProxy",
    "apolloEnv",
    "apolloAppId",
    "apolloCluster",
    "apolloNamespaceName",
    "apolloToken",
    "consulToken",
    "consulDatacenter",
    "consulKeyPrefix",
  ] as const;
  const target = conn as unknown as Record<string, unknown>;
  for (const field of knownFields) {
    const rawValue = value[field];
    if (rawValue !== undefined && target[field] === undefined) {
      target[field] = rawValue;
    }
  }
  // 清理回填产生的 undefined 槽位，保持序列化形态与 normalizeConnection 一致
  for (const key of Object.keys(target)) {
    if (target[key] === undefined) delete target[key];
  }
  return conn;
}

function normalizeSecretPointer(value: unknown): StoredSecretPointer | undefined {
  if (!isObjectRecord(value)) return undefined;
  const status = value.status;
  if (status !== "stored" && status !== "missing" && status !== "unsupported") return undefined;
  const ref = stringValue(value.ref);
  const namespace = stringValue(value.namespace);
  const ownerId = stringValue(value.ownerId);
  const field = stringValue(value.field);
  const migratedAt = stringValue(value.migratedAt);
  if (!ref || !namespace || !ownerId || !field || !migratedAt) return undefined;
  if (namespace !== "connection") return undefined;
  return {
    ref,
    namespace: namespace as StoredSecretPointer["namespace"],
    ownerId,
    field,
    migratedAt,
    status,
  };
}

function normalizeConnectionSecretRefs(value: unknown): Partial<Record<ConnectionSecretField, StoredSecretPointer>> | undefined {
  if (!isObjectRecord(value)) return undefined;
  const refs: Partial<Record<ConnectionSecretField, StoredSecretPointer>> = {};
  for (const field of CONNECTION_SECRET_FIELDS) {
    const pointer = normalizeSecretPointer(value[field]);
    if (pointer) refs[field] = pointer;
  }
  return Object.keys(refs).length > 0 ? refs : undefined;
}

function normalizeSSHSecretPointer(value: unknown): LargeSecretPointer | undefined {
  if (!isObjectRecord(value)) return undefined;
  const status = value.status;
  if (status !== "stored" && status !== "missing" && status !== "unsupported") return undefined;
  const ref = stringValue(value.ref);
  const ownerId = stringValue(value.ownerId);
  const field = stringValue(value.field);
  const migratedAt = stringValue(value.migratedAt);
  const storage = stringValue(value.storage);
  if (!ref || !ownerId || !field || !migratedAt || !storage) return undefined;
  if (value.namespace !== "connection-ssh") return undefined;
  if (!(field === "password" || field === "privateKey" || field === "passphrase")) return undefined;
  return {
    ref,
    namespace: "connection-ssh",
    ownerId,
    field,
    migratedAt,
    status: status as LargeSecretPointer["status"],
    storage,
  };
}

function normalizeConnectionSSHSecretRefs(value: unknown): Partial<Record<SSHSecretField, LargeSecretPointer>> | undefined {
  if (!isObjectRecord(value)) return undefined;
  const refs: Partial<Record<SSHSecretField, LargeSecretPointer>> = {};
  for (const field of CONNECTION_SSH_SECRET_FIELDS) {
    const pointer = normalizeSSHSecretPointer(value[field]);
    if (pointer) refs[field] = pointer;
  }
  return Object.keys(refs).length > 0 ? refs : undefined;
}

const CONNECTION_ENV_ROLES: readonly ConnectionEnvRole[] = ["development", "testing", "staging", "production"];
const CONNECTION_WRITE_CONFIRM_POLICIES: readonly ConnectionWriteConfirmPolicy[] = ["always", "protected-only", "never"];

/** 非法值一律收敛成 undefined（= 未声明），不报错：老数据与手改数据都按未声明对待。 */
function normalizeConnectionEnvRole(value: unknown): ConnectionEnvRole | undefined {
  return typeof value === "string" && CONNECTION_ENV_ROLES.includes(value as ConnectionEnvRole) ? (value as ConnectionEnvRole) : undefined;
}

function normalizeConnectionWriteConfirmPolicy(value: unknown): ConnectionWriteConfirmPolicy | undefined {
  return typeof value === "string" && CONNECTION_WRITE_CONFIRM_POLICIES.includes(value as ConnectionWriteConfirmPolicy)
    ? (value as ConnectionWriteConfirmPolicy)
    : undefined;
}

function normalizeConnection(raw: Partial<Connection> & { id?: string }): Connection {
  const provider = raw.provider ?? "nacos";
  const distribution = raw.distribution ?? "opensource";
  let authType = raw.authType;
  if (!authType) {
    authType = raw.username ? "nacos-password" : "none";
  }
  return {
    id: raw.id ?? genId(),
    name: raw.name ?? "",
    projectId: raw.projectId ?? "",
    projectName: raw.projectName?.trim() || DEFAULT_PROJECT_NAME,
    environmentId: raw.environmentId ?? "",
    environmentName: raw.environmentName?.trim() || DEFAULT_ENVIRONMENT_NAME,
    envRole: normalizeConnectionEnvRole(raw.envRole),
    writeConfirmPolicy: normalizeConnectionWriteConfirmPolicy(raw.writeConfirmPolicy),
    defaultIgnorePresetId: raw.defaultIgnorePresetId?.trim() || undefined,
    sourceName: raw.sourceName?.trim() || raw.name || "",
    sourceType: raw.sourceType ?? "nacos",
    localPath: raw.localPath?.trim() || "",
    forceLocalSnapshot: raw.forceLocalSnapshot ?? false,
    localValidation: raw.localValidation,
    readonly: raw.readonly ?? false,
    isDefaultSource: raw.isDefaultSource ?? false,
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    provider,
    distribution,
    authType,
    baseUrl: raw.baseUrl ?? "",
    username: raw.username ?? "",
    password: raw.password ?? "",
    accessKeyId: raw.accessKeyId,
    accessKeySecret: raw.accessKeySecret,
    securityToken: raw.securityToken,
    defaultNamespace: raw.defaultNamespace ?? "",
    defaultGroup: raw.defaultGroup,
    serviceBaseUrl: raw.serviceBaseUrl ?? "",
    mseInstanceId: raw.mseInstanceId ?? "",
    mseRegion: raw.mseRegion ?? "",
    sshConfig: raw.sshConfig,
    sshProfileId: raw.sshProfileId ?? "",
    useProxy: raw.useProxy ?? false,
    apolloEnv: raw.apolloEnv?.trim() || "",
    apolloAppId: raw.apolloAppId?.trim() || "",
    apolloCluster: raw.apolloCluster?.trim() || "",
    apolloNamespaceName: raw.apolloNamespaceName?.trim() || "",
    apolloToken: raw.apolloToken ?? "",
    consulToken: raw.consulToken ?? "",
    consulDatacenter: raw.consulDatacenter?.trim() || "",
    consulKeyPrefix: raw.consulKeyPrefix?.trim() || "",
    secretRefs: normalizeConnectionSecretRefs(raw.secretRefs),
    sshSecretRefs: normalizeConnectionSSHSecretRefs(raw.sshSecretRefs),
  };
}
