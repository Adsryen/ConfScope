/**
 * 通用 SSH 主机密钥信任确认协调器。
 *
 * 背景：除了 SSH 管理页的「测试连接」（先探测再弹自己的确认框），所有会建立 SSH 隧道的
 * Wails 调用（连接加载、配置浏览/对比/审计、服务发现、任务、凭证测试、隧道启动等）都会在
 * Go 侧遇到首次见到的跳板机密钥。以前这些路径只把「SSH 主机密钥未信任」原样抛给各自的
 * 错误处理，用户没有任何确认入口。
 *
 * 这里只做**纯前端协调**，不碰原生绑定：
 *   - 中央 call（wailsjs/go/app/App.ts）在捕获到 hostKeyUnknown 后调用
 *     requestSSHHostKeyTrust(challenge)，拿到用户是否确认的 Promise<boolean>；
 *   - 全局 Dialog Host 通过 useSyncExternalStore 订阅快照并渲染共享的 ConfirmModal；
 *   - 同一时刻只暴露一个待确认挑战，不同主机的请求排队，同一把钥匙的并发请求共享一次确认。
 *
 * 该模块不 import wailsjs，避免与中央 call 形成循环依赖。
 */
import { translate } from "../locales";
import { PORT_MAX, PORT_MIN } from "./ports";

/** Go 侧 HostKeyVerdict 的 JSON 取值（与 internal/ssh 的裁决口径一致，另保留字符串兜底）。 */
export type SSHHostKeyVerdict = "trusted" | "hostKeyUnknown" | "hostKeyChanged" | "hostKeyMismatch" | (string & {});

/** 后端 SSHGetLastHostKeyChallenge 返回的结构化挑战（字段名跟随 Go 侧 JSON tag）。 */
export interface SSHHostKeyChallenge {
  verdict: SSHHostKeyVerdict;
  host: string;
  port: number;
  recordId: string;
  hostname?: string;
  keyType: string;
  fingerprint: string;
  /** 供 TrustSSHHostKey 写入 known_hosts 的密钥原文；只允许留在内存里，禁止写日志。 */
  keyBase64: string;
  recordFingerprint?: string;
  knownHostsPath: string;
}

/** 当前待确认的挑战快照（useSyncExternalStore 要求空仓/换挑战时引用保持稳定）。 */
export interface PendingSSHHostKeyTrust {
  id: number;
  challenge: SSHHostKeyChallenge;
}

interface PendingEntry {
  key: string;
  snapshot: PendingSSHHostKeyTrust;
  waiters: Array<(approved: boolean) => void>;
}

const listeners = new Set<() => void>();
let active: PendingEntry | null = null;
const queue: PendingEntry[] = [];
let nextId = 1;

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/**
 * 从任意 rejection 里尽力取出一段可判定的文本。
 * Wails 绑定通常 reject 一个字符串或 Error，有的包装层再塞进 `{ message, error }`。
 * 只看错误文本，不读业务返回值。
 */
export function sshHostKeyErrorText(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Error) {
    const parts = [value.message];
    const cause = (value as Error & { cause?: unknown }).cause;
    if (cause !== undefined && depth < 2) parts.push(sshHostKeyErrorText(cause, depth + 1));
    return parts.filter(Boolean).join(" ");
  }
  if (typeof value === "object" && depth < 2) {
    const record = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ["message", "error", "detail", "reason", "cause"]) {
      if (record[key] !== undefined) parts.push(sshHostKeyErrorText(record[key], depth + 1));
    }
    return parts.filter(Boolean).join(" ");
  }
  return "";
}

/** 变更/身份不符的硬阻断信号：即使文本里混进了「未信任」之类的字样也绝不当作首次连接。 */
const HOST_KEY_HARD_BLOCK = /主机密钥已变更|身份不符|主机密钥已撤销|hostKeyChanged|hostKeyMismatch|hostKeyRevoked/i;
/** 首次未知主机的错误标志（中文短语或裁决枚举名）。 */
const HOST_KEY_UNKNOWN = /主机密钥未信任|hostKeyUnknown/i;

/**
 * 判断一个 Wails rejection 是否可能是「首次未知主机」。
 * 只认明确的主机密钥未信任文案/枚举；普通网络错误（超时、拒绝连接、认证失败等）返回 false。
 * 最终是否真的弹窗还要由后端结构化 challenge.verdict === "hostKeyUnknown" 复核。
 */
export function isSSHHostKeyUnknownError(error: unknown): boolean {
  const text = sshHostKeyErrorText(error);
  if (!text) return false;
  if (HOST_KEY_HARD_BLOCK.test(text)) return false;
  return HOST_KEY_UNKNOWN.test(text);
}

/**
 * 从后端未信任错误文案里提取 known_hosts 记录标识（recordId）。
 * Go 侧文案形如「SSH 主机密钥未信任：<recordId> 出示了 <keyType> 钥匙…」；
 * 非 22 端口时 recordId 是 `[host]:port`，IPv6 也可能含冒号，所以取标记之后到「出示了」之前的整段非空白文本。
 * 提取不到时返回 null（调用方退回 SSHGetLastHostKeyChallenge）。
 */
export function extractSSHHostKeyRecordId(error: unknown): string | null {
  const text = sshHostKeyErrorText(error);
  const match = /(?:主机密钥未信任|hostKeyUnknown)\s*[：:]\s*(\S+?)\s*(?:出示了|presented|showed)/i.exec(text);
  const recordId = match?.[1]?.trim();
  return recordId ? recordId : null;
}

/**
 * 校验并规范化后端 challenge：只有 verdict 为 hostKeyUnknown 且 host / port / keyType / keyBase64
 * 齐全时才可进入信任确认。changed / mismatch 或字段不全一律返回 null（调用方回退原错误，绝不信任）。
 */
export function parseTrustableSSHHostKeyChallenge(value: unknown): SSHHostKeyChallenge | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.verdict !== "hostKeyUnknown") return null;
  const host = typeof record.host === "string" ? record.host.trim() : "";
  const port = typeof record.port === "number" ? record.port : NaN;
  const keyType = typeof record.keyType === "string" ? record.keyType.trim() : "";
  const keyBase64 = typeof record.keyBase64 === "string" ? record.keyBase64.trim() : "";
  if (!host || !Number.isInteger(port) || port < PORT_MIN || port > PORT_MAX) return null;
  if (!keyType || !keyBase64) return null;
  const text = (field: unknown): string => (typeof field === "string" ? field : "");
  const optional = (field: unknown): string | undefined => (typeof field === "string" && field.trim() ? field.trim() : undefined);
  return {
    verdict: "hostKeyUnknown",
    host,
    port,
    recordId: text(record.recordId) || (port === 22 ? host : `[${host}]:${port}`),
    hostname: optional(record.hostname),
    keyType,
    fingerprint: text(record.fingerprint),
    keyBase64,
    recordFingerprint: optional(record.recordFingerprint),
    knownHostsPath: text(record.knownHostsPath),
  };
}

/** 同一次确认共享的判据：同一主机记录 + 同一把钥匙。 */
function challengeKey(challenge: SSHHostKeyChallenge): string {
  return [challenge.recordId, challenge.host, String(challenge.port), challenge.keyType, challenge.keyBase64].join("\u0000");
}

function activate(entry: PendingEntry): void {
  active = entry;
  notify();
}

/**
 * 请求用户确认某个未知主机密钥。
 *  - 非 hostKeyUnknown / 字段不全：立即 resolve(false)，不显示任何弹窗（硬阻断由原错误承担）；
 *  - 已有同一把钥匙的待确认请求（无论正在展示还是排队）：共享同一次确认结果；
 *  - 不同主机：按请求顺序排队，前一个确认结束才展示下一个，避免多个 modal 叠加。
 * 返回的 Promise 只会 resolve 布尔值，不 reject。
 */
export function requestSSHHostKeyTrust(rawChallenge: SSHHostKeyChallenge | unknown): Promise<boolean> {
  const challenge = parseTrustableSSHHostKeyChallenge(rawChallenge);
  if (!challenge) return Promise.resolve(false);
  const key = challengeKey(challenge);
  if (active && active.key === key) {
    return new Promise<boolean>((resolve) => {
      active?.waiters.push(resolve);
    });
  }
  const queued = queue.find((entry) => entry.key === key);
  if (queued) {
    return new Promise<boolean>((resolve) => {
      queued.waiters.push(resolve);
    });
  }
  const entry: PendingEntry = {
    key,
    snapshot: { id: nextId++, challenge },
    waiters: [],
  };
  const promise = new Promise<boolean>((resolve) => {
    entry.waiters.push(resolve);
  });
  if (active) queue.push(entry);
  else activate(entry);
  return promise;
}

/** 当前待确认的快照；没有时返回 null。引用只在切换挑战时变化，可直接给 useSyncExternalStore。 */
export function getSSHHostKeyTrustSnapshot(): PendingSSHHostKeyTrust | null {
  return active ? active.snapshot : null;
}

/** 订阅待确认快照变化；返回取消订阅函数。 */
export function subscribeSSHHostKeyTrust(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 结束当前正在展示的确认：approved=true 表示用户确认并连接，false 表示取消/关闭/不信任。
 * 同一把钥匙的多个等待者一起收到结果；随后自动展示队列里的下一个挑战。
 */
export function resolveSSHHostKeyTrust(approved: boolean): void {
  const entry = active;
  if (!entry) return;
  active = queue.length > 0 ? (queue.shift() as PendingEntry) : null;
  notify();
  for (const resolve of entry.waiters) resolve(approved);
}

/** 用户点了「确认并连接」。 */
export function confirmSSHHostKeyTrust(): void {
  resolveSSHHostKeyTrust(true);
}

/** 用户取消 / 关闭 / 按 Esc / 点遮罩：不信任、不重试。 */
export function cancelSSHHostKeyTrust(): void {
  resolveSSHHostKeyTrust(false);
}

/**
 * 仅测试用：丢弃全部待确认挑战，并让所有等待中的 Promise resolve(false)。
 * 已挂载的订阅者保留，只是会收到一次「没有待确认挑战」的快照通知。
 */
export function resetSSHHostKeyTrust(): void {
  const entries: PendingEntry[] = [];
  if (active) entries.push(active);
  entries.push(...queue.splice(0, queue.length));
  active = null;
  nextId = 1;
  notify();
  for (const entry of entries) {
    for (const resolve of entry.waiters) resolve(false);
  }
}

/**
 * 写 known_hosts 失败时的最终错误：保留信任失败原因，并附上原始连接错误便于回看。
 * 不把 keyBase64 放进任何错误文案。
 */
export function buildSSHHostKeyTrustFailureError(trustError: unknown, originalError: unknown): Error {
  const trustMessage = sshHostKeyErrorText(trustError).trim() || translate("ssh.hostKeyTrustUnknownError");
  const originalMessage = sshHostKeyErrorText(originalError).trim();
  const message = originalMessage
    ? translate("ssh.hostKeyTrustSaveFailedWithOriginal", { error: trustMessage, original: originalMessage })
    : translate("ssh.hostKeyTrustSaveFailed", { error: trustMessage });
  const error = new Error(message);
  (error as Error & { cause?: unknown }).cause = trustError;
  return error;
}
