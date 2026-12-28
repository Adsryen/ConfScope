// 配置变更后的自动本地加密备份：事件 -> 防抖 -> 单飞队列 -> 凭据库密码 -> Wails 后端。
// 该模块不依赖 React/面板挂载，App 启动后调用 startAppDataAutoBackupWatcher() 即全局生效。

import { getAppInfo, getCurrentPlatform } from "../api/app";
import {
  createAppDataAutoBackup,
  listAppDataSnapshotFiles,
  type AppDataAutoBackupResult,
  type AppDataBackupPackageMeta,
  type AppDataBackupPackageSummary,
} from "../api/appDataBackup";
import { translate } from "../locales";
import { loadAppDataBackupState, recordAppDataBackupActivity } from "../store/appDataBackup";
import { collectPortableAppDataBackupPayloadWithWarnings } from "./appDataBackup";
import { subscribeAppDataLocalWrites, type AppDataDocKey } from "./appDataDoc";
import { resolveAppDataBackupPassword } from "./credentialSecrets";
import { reportError } from "./errorCenter";
import { errorText } from "./errorText";
import { toast } from "./toast";

export const APP_DATA_AUTO_BACKUP_DEBOUNCE_MS = 1500;

/** 仅这些真实配置数据的本地写入才触发自动备份；备份状态/UI/AI 会话等不触发，避免自激循环。 */
export const APP_DATA_AUTO_BACKUP_CONFIG_KEYS: readonly AppDataDocKey[] = [
  "cs.connections",
  "cs.sshProfiles",
  "cs.settings",
  "cs.snapshotWebDAV",
  "cs.operationHistory",
  "cs.applyPlans",
  "cs.applyVerifications",
];

export type AppDataAutoBackupRunReason = "manual" | "enabled" | "debounced";
export type AppDataAutoBackupSkipReason = "disabled" | "password-missing" | "busy";

export interface AppDataAutoBackupRunSuccess {
  ok: true;
  result: AppDataAutoBackupResult;
  path: string;
  name: string;
  retention: number;
  summary: AppDataBackupPackageSummary;
  /** 便携备份中因系统凭据读不到而留空的项数；备份仍成功。 */
  warningCount: number;
}

export interface AppDataAutoBackupRunSkipped {
  ok: false;
  skipped: true;
  reason: AppDataAutoBackupSkipReason;
  error: string;
}

export interface AppDataAutoBackupRunFailed {
  ok: false;
  skipped?: false;
  reason: "failed";
  error: string;
}

export type AppDataAutoBackupRunResult = AppDataAutoBackupRunSuccess | AppDataAutoBackupRunSkipped | AppDataAutoBackupRunFailed;

const listeners = new Set<() => void>();
let started = false;
let unsubscribeDoc: (() => void) | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let suppressDepth = 0;
let runningPromise: Promise<AppDataAutoBackupRunResult> | null = null;
let pendingAfterRun = false;
let runGeneration = 0;

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // 单个订阅方异常不影响自动备份本身。
    }
  }
}

export function subscribeAppDataAutoBackup(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getAppDataAutoBackupRunning(): boolean {
  return runningPromise !== null;
}

function clearDebounceTimer(): void {
  if (debounceTimer != null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

function scheduleAutoBackup(): void {
  if (!started || suppressDepth > 0) return;
  clearDebounceTimer();
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    if (suppressDepth > 0) return;
    triggerAutoBackup("debounced");
  }, APP_DATA_AUTO_BACKUP_DEBOUNCE_MS);
}

function triggerAutoBackup(reason: AppDataAutoBackupRunReason): void {
  if (runningPromise) {
    // 备份中又有新变更：完成后补一次，绝不并发多个自动备份。
    pendingAfterRun = true;
    return;
  }
  void executeAutoBackup(reason);
}

function executeAutoBackup(reason: AppDataAutoBackupRunReason): Promise<AppDataAutoBackupRunResult> {
  const generation = runGeneration;
  const promise = performAutoBackup(generation).finally(() => {
    if (generation !== runGeneration) return;
    runningPromise = null;
    notifyListeners();
    if (pendingAfterRun) {
      pendingAfterRun = false;
      void executeAutoBackup("debounced");
    }
  });
  runningPromise = promise;
  notifyListeners();
  // 调用方可以是 fire-and-forget 的防抖触发；performAutoBackup 自己捕获全部失败，不会 reject。
  void promise;
  void reason;
  return promise;
}

async function buildAutoBackupMeta(): Promise<AppDataBackupPackageMeta> {
  const createdAt = new Date().toISOString();
  let appVersion = "dev";
  let sourcePlatform = "unknown";
  try {
    const info = await getAppInfo();
    if (info && typeof info.version === "string" && info.version) appVersion = info.version;
  } catch {
    // 元信息读取失败不阻断备份，用默认值继续。
  }
  try {
    const platform = await getCurrentPlatform();
    if (typeof platform === "string" && platform) sourcePlatform = platform;
  } catch {
    // 同上。
  }
  return { appVersion, sourcePlatform, createdAt };
}

async function performAutoBackup(generation: number): Promise<AppDataAutoBackupRunResult> {
  try {
    // 每次真正执行前重新读取：用户可能已停用/清空密码，或配置刚被改完。
    const state = loadAppDataBackupState();
    if (!state.autoBackupEnabled) {
      return { ok: false, skipped: true, reason: "disabled", error: "" };
    }
    const pointer = state.backupPasswordSecretRef;
    if (!pointer || pointer.status !== "stored") {
      return { ok: false, skipped: true, reason: "password-missing", error: translate("appDataBackup.autoBackupPasswordMissing") };
    }
    // 只从系统凭据库读取已保存密码；不提示、不读写 localStorage、不写日志。
    const password = await resolveAppDataBackupPassword(pointer);
    if (generation !== runGeneration) {
      return { ok: false, skipped: true, reason: "busy", error: "" };
    }
    if (!password || !password.trim()) {
      throw new Error(translate("appDataBackup.passwordRequired"));
    }
    const meta = await buildAutoBackupMeta();
    const { payload, warnings } = await collectPortableAppDataBackupPayloadWithWarnings(meta, {
      listSnapshotFiles: listAppDataSnapshotFiles,
    });
    const result = await createAppDataAutoBackup(JSON.stringify(payload), password, meta);
    if (generation !== runGeneration) {
      return { ok: false, skipped: true, reason: "busy", error: "" };
    }
    const target = result.path || "auto-backups";
    const name = result.name || result.path || "auto-backups";
    const warningCount = warnings.length;
    const successMessage = translate("appDataBackup.autoBackupSuccess", { name });
    const activityMessage =
      warningCount > 0
        ? `${successMessage} ${translate("appDataBackup.unresolvedSecretsWarning", { count: warningCount })}`
        : successMessage;
    try {
      recordAppDataBackupActivity({
        type: "auto_backup",
        status: "success",
        target,
        message: activityMessage,
      });
    } catch {
      // 活动记录失败不影响已经成功的备份结果。
    }
    notifyListeners();
    return {
      ok: true,
      result,
      path: result.path,
      name: result.name,
      retention: result.retention,
      summary: result.summary,
      warningCount,
    };
  } catch (e) {
    if (generation !== runGeneration) {
      return { ok: false, skipped: true, reason: "busy", error: "" };
    }
    const message = errorText(e);
    const failureMessage = translate("appDataBackup.autoBackupFailed", { message });
    try {
      recordAppDataBackupActivity({
        type: "auto_backup",
        status: "failure",
        target: "auto-backups",
        message: failureMessage,
      });
    } catch {
      // 活动记录失败仍要通过 toast/error center 给用户可见反馈。
    }
    try {
      toast(failureMessage, "error");
    } catch {
      // toast 不可用时继续尝试错误中心。
    }
    try {
      reportError({
        title: translate("appDataBackup.autoBackupFailedTitle"),
        message,
        detail: message,
      });
    } catch {
      // 错误中心不可用时不吞掉 result.error（面板仍可展示）。
    }
    notifyListeners();
    return { ok: false, reason: "failed", error: message };
  }
}

/** 手动/开关启用时立即执行一次；进行中再次调用会排队，并在当前完成后补跑一次。 */
export async function runAutoBackupNow(reason: AppDataAutoBackupRunReason = "manual"): Promise<AppDataAutoBackupRunResult> {
  if (runningPromise) {
    pendingAfterRun = true;
    return { ok: false, skipped: true, reason: "busy", error: "" };
  }
  return executeAutoBackup(reason);
}

/** 取消已排队的防抖任务（停用/清空密码/恢复前调用）；不影响已经开始的备份。 */
export function cancelScheduledAppDataAutoBackup(): void {
  clearDebounceTimer();
}

/** 启动全局 watcher；幂等，可重复调用（App 挂载/测试启动）。 */
export function startAppDataAutoBackupWatcher(): void {
  if (started) return;
  started = true;
  unsubscribeDoc = subscribeAppDataLocalWrites((key) => {
    if (!APP_DATA_AUTO_BACKUP_CONFIG_KEYS.includes(key)) return;
    if (suppressDepth > 0) return;
    scheduleAutoBackup();
  });
}

/**
 * 恢复/水合期间临时抑制配置变更事件；防抖中的旧任务一并取消，避免把恢复当作配置变更再自动备份。
 * 支持同步 action；恢复写入在调用方同步完成。
 */
export function runWithAppDataAutoBackupSuppressed<T>(action: () => T): T {
  suppressDepth += 1;
  clearDebounceTimer();
  try {
    return action();
  } finally {
    suppressDepth = Math.max(0, suppressDepth - 1);
  }
}

/** 测试专用：取消定时器/订阅/在途结果回写，并清空监听者。 */
export function resetAppDataAutoBackupForTests(): void {
  runGeneration += 1;
  clearDebounceTimer();
  if (unsubscribeDoc) {
    try {
      unsubscribeDoc();
    } catch {
      // ignore
    }
    unsubscribeDoc = null;
  }
  started = false;
  suppressDepth = 0;
  runningPromise = null;
  pendingAfterRun = false;
  listeners.clear();
}
