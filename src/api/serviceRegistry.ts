// 服务发现（只读）的前端入口。
//
// 三条约束写在这里，别在组件里重新发明：
//   1. 只读：不提供下线、改权重、改元数据。写注册中心是另一件事，且没有回退路径。
//   2. 能力优先：先问 ConfigCenterServiceCapability，false 就不显示「服务」页签，
//      绝不用空列表代替「这个来源不支持」。
//   3. 字段以接口为准：实例只有静态注册信息（ip/port/weight/healthy/enabled/
//      ephemeral/clusterName/metadata/instanceId）。心跳时间、心跳间隔、客户端版本
//      不在这里，界面也不许补。
import { errorText } from "../lib/errorText";
import {
  ConfigCenterProbeService,
  DiagnoseServiceRegistry,
  ConfigCenterGetService,
  ConfigCenterListServices,
  ConfigCenterServiceCapability,
} from "../../wailsjs/go/app/App";
import type { ConnectionProfile } from "./configCenter";

export interface ServiceRef {
  provider: string;
  connectionId: string;
  namespace: string;
  group: string;
  serviceName: string;
}

export interface ListServicesRequest {
  namespace: string;
  group: string;
  pageNo: number;
  pageSize: number;
}

export interface ServiceEntry {
  name: string;
  /** 分组；非 DEFAULT_GROUP 时列表要标出来，点进去也用这个分组查实例。 */
  group: string;
  /** 健康实例数；列表接口没给时（按组列的老接口）为 undefined，界面据此不显示摘要。 */
  healthyCount?: number;
  /** 实例总数（Nacos 的 ipCount / MSE 的 IpCount）；与 healthyCount 成对出现。 */
  instanceCount?: number;
}

export interface ServicePage {
  totalCount: number;
  names: string[];
  entries: ServiceEntry[];
  /** 服务端总数大于本次返回条数：界面要显示「已截断」，不能当完整列表。 */
  truncated: boolean;
}

export interface ServiceInstance {
  instanceId: string;
  ip: string;
  port: number;
  weight: number;
  healthy: boolean;
  enabled: boolean;
  ephemeral: boolean;
  clusterName: string;
  metadata: Record<string, string>;
  /** 心跳配置（毫秒）。真实 Nacos 2.x 的 instance/list 会带；1.x 可能为 0。 */
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
  ipDeleteTimeoutMs: number;
}

export interface ServiceDetail {
  name: string;
  groupName: string;
  namespace: string;
  protectThreshold: number;
  ephemeral: boolean;
  reachesProtectionThreshold: boolean;
  /** 服务快照刷新时间（不是实例心跳时间）。 */
  snapshotTime: number;
  instanceCount: number;
  healthyCount: number;
  instances: ServiceInstance[];
}

export interface ListInstancesRequest {
  clusters: string;
  healthyOnly: boolean;
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  // Nacos 的 weight 在不同版本里既有数字也有字符串（"2.0"），两种都要吃得下。
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asBool(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** 探测这个连接有没有服务发现能力。 */
export async function serviceCapability(profile: ConnectionProfile): Promise<boolean> {
  try {
    return await ConfigCenterServiceCapability(profile);
  } catch {
    // 能力探测失败按「没有」处理：宁可少一个页签，也不要进去撞一屏错误。
    return false;
  }
}

/** 读取命名空间下的服务名。 */
export async function listServices(
  profile: ConnectionProfile,
  request: ListServicesRequest
): Promise<ServicePage> {
  const raw = await ConfigCenterListServices(profile, request);
  const names = Array.isArray(raw?.names)
    ? raw.names.filter((name: unknown): name is string => typeof name === "string" && name !== "")
    : [];
  const totalCount = asNumber(raw?.totalCount, names.length);
  const rawEntries = Array.isArray(raw?.entries) ? (raw.entries as Record<string, unknown>[]) : [];
  const entries: ServiceEntry[] = rawEntries
    .map((item) => {
      const entry: ServiceEntry = {
        name: asString(item?.name),
        group: asString(item?.group) || "DEFAULT_GROUP",
      };
      // 计数只在接口同时给出两个数时才带：缺一个就不显示，免得把「没给」显示成 0/0。
      if (typeof item?.healthyCount === "number" && typeof item?.instanceCount === "number") {
        entry.healthyCount = item.healthyCount;
        entry.instanceCount = item.instanceCount;
      }
      return entry;
    })
    .filter((item) => item.name !== "");
  return {
    totalCount,
    names,
    // 带分组的条目：catalog 给得出，按组列的回退路径只给名字（分组取请求里那一个）。
    entries:
      entries.length > 0
        ? entries
        : names.map((name: string) => ({ name, group: request.group || "DEFAULT_GROUP" })),
    // 后端会给 truncated；老后端没这个字段时按 count 与条数自己判断。
    truncated: asBool(raw?.truncated, totalCount > names.length),
  };
}

/** 读取服务详情（实例 + 保护阈值），并做一次字段归一化。 */
export async function getService(
  profile: ConnectionProfile,
  ref: ServiceRef,
  request: ListInstancesRequest
): Promise<ServiceDetail> {
  const raw = await ConfigCenterGetService(profile, ref, request);
  const instances: ServiceInstance[] = Array.isArray(raw?.instances)
    ? raw.instances.map((item: Record<string, unknown>) => ({
        instanceId: asString(item?.instanceId),
        ip: asString(item?.ip),
        port: asNumber(item?.port),
        weight: asNumber(item?.weight, 1),
        healthy: asBool(item?.healthy),
        enabled: asBool(item?.enabled, true),
        ephemeral: asBool(item?.ephemeral, true),
        clusterName: asString(item?.clusterName),
        heartbeatIntervalMs: asNumber(item?.heartbeatIntervalMs),
        heartbeatTimeoutMs: asNumber(item?.heartbeatTimeoutMs),
        ipDeleteTimeoutMs: asNumber(item?.ipDeleteTimeoutMs),
        metadata:
          item?.metadata && typeof item.metadata === "object"
            ? Object.fromEntries(
                Object.entries(item.metadata as Record<string, unknown>).map(([key, value]) => [
                  key,
                  String(value),
                ])
              )
            : {},
      }))
    : [];
  const healthyCount = instances.filter((item) => item.healthy).length;
  return {
    name: asString(raw?.name, ref.serviceName),
    groupName: asString(raw?.groupName, ref.group),
    namespace: asString(raw?.namespace, ref.namespace),
    protectThreshold: asNumber(raw?.protectThreshold),
    ephemeral: asBool(raw?.ephemeral, true),
    reachesProtectionThreshold: asBool(raw?.reachesProtectionThreshold),
    snapshotTime: asNumber(raw?.snapshotTime),
    instanceCount: asNumber(raw?.instanceCount, instances.length),
    healthyCount: asNumber(raw?.healthyCount, healthyCount),
    instances,
  };
}

/** 实例 ID 缺失时按 Nacos 的拼接口径回退（不同版本都可能不给 instanceId）。 */
export function instanceIdentity(instance: ServiceInstance): string {
  if (instance.instanceId) return instance.instanceId;
  return `${instance.ip}#${instance.port}#${instance.clusterName}`;
}

/** 健康度摘要，供列表行右侧使用。 */
export function healthLabel(detail: Pick<ServiceDetail, "instanceCount" | "healthyCount">): string {
  return `${detail.healthyCount}/${detail.instanceCount}`;
}

/**
 * 单独探一次服务发现链路（测试连接的第二行）。
 * 配置链路的结果由 configCenter.testConnection 给，两者分开报——
 * 「配置通、服务不通」是真实故障形态，不能用一个成功掩盖另一个。
 */
export interface ServiceProbeResult {
  ok: boolean;
  serviceCount: number;
  message: string;
  elapsedMs: number;
}

export async function probeService(profile: ConnectionProfile): Promise<ServiceProbeResult> {
  try {
    const raw = (await ConfigCenterProbeService(profile as unknown as Record<string, unknown>)) as
      | Record<string, unknown>
      | undefined;
    return {
      ok: Boolean(raw?.ok),
      serviceCount: Number(raw?.serviceCount ?? 0),
      message: String(raw?.message ?? ""),
      elapsedMs: Number(raw?.elapsedMs ?? 0),
    };
  } catch (error) {
    return { ok: false, serviceCount: 0, message: errorText(error), elapsedMs: 0 };
  }
}

export interface ServiceDiagnostics {
  version: string;
  connection: Record<string, unknown>;
  attempts: { action: string; url: string; status: number; note: string }[];
  conclusion: string;
  clipboard: string;
}

/**
 * 服务注册诊断：一段**已脱敏**的纯文本，用户看一眼就能发出来。
 *
 * 生产环境的地址、AccessKey 不会出现在里面：主机只剩「首字母 + 域名后缀」，
 * 查询串只留键名。这是「不能直接发数据、又需要定位问题」时唯一安全的交换物。
 */
export async function diagnoseServiceRegistry(profile: ConnectionProfile, request: ListServicesRequest): Promise<ServiceDiagnostics> {
  return DiagnoseServiceRegistry(profile, request.namespace, request.group);
}
