/**
 * @vitest-environment jsdom
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  createAppDataAutoBackup: vi.fn(),
  listAppDataSnapshotFiles: vi.fn(),
}));
vi.mock("../api/appDataBackup", () => apiMock);

const appMock = vi.hoisted(() => ({
  getAppInfo: vi.fn(),
  getCurrentPlatform: vi.fn(),
}));
vi.mock("../api/app", () => appMock);

const collectMock = vi.hoisted(() => ({
  collectPortableAppDataBackupPayload: vi.fn(),
  collectPortableAppDataBackupPayloadWithWarnings: vi.fn(),
}));
vi.mock("./appDataBackup", () => collectMock);

const credentialMock = vi.hoisted(() => ({ resolveAppDataBackupPassword: vi.fn() }));
vi.mock("./credentialSecrets", () => credentialMock);

const translateMock = vi.hoisted(() => vi.fn());
vi.mock("../locales", () => ({ translate: translateMock }));

const toastMock = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("./toast", () => toastMock);

const reportErrorMock = vi.hoisted(() => ({ reportError: vi.fn() }));
vi.mock("./errorCenter", () => reportErrorMock);

import {
  APP_DATA_AUTO_BACKUP_CONFIG_KEYS,
  APP_DATA_AUTO_BACKUP_DEBOUNCE_MS,
  cancelScheduledAppDataAutoBackup,
  getAppDataAutoBackupRunning,
  resetAppDataAutoBackupForTests,
  runAutoBackupNow,
  runWithAppDataAutoBackupSuppressed,
  startAppDataAutoBackupWatcher,
  subscribeAppDataAutoBackup,
} from "./appDataAutoBackup";
import { hydrateStorageFromDocument, recordLocalWrite, _resetAppDataDocStateForTests, type AppDataDocument } from "./appDataDoc";
import { loadAppDataBackupState } from "../store/appDataBackup";

class MemoryStorage {
  private values = new Map<string, string>();
  get length(): number {
    return this.values.size;
  }
  key(index: number): string | null {
    return Array.from(this.values.keys())[index] ?? null;
  }
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
  clear(): void {
    this.values.clear();
  }
}

const POINTER = {
  ref: "app-data-backup.default.encryption-password",
  namespace: "app-data-backup" as const,
  ownerId: "default",
  field: "encryption-password",
  migratedAt: "2026-08-11T00:00:00.000Z",
  status: "stored" as const,
};

function seedBackupState(options: { enabled?: boolean; pointer?: typeof POINTER | { [key: string]: unknown } | null } = {}): void {
  const enabled = options.enabled ?? true;
  const pointer = options.pointer === undefined ? POINTER : options.pointer;
  localStorage.setItem(
    "cs.appDataBackup",
    JSON.stringify({
      webdav: { enabled: false, url: "", username: "", password: "", rootPath: "/confscope" },
      ...(pointer ? { backupPasswordSecretRef: pointer } : {}),
      autoBackupEnabled: enabled,
      activities: [],
    })
  );
}

function result(name: string, path = `/data/recovery-points/auto-backups/${name}`) {
  return {
    summary: {
      format: "confscope.app-data-backup",
      schemaVersion: 1,
      appVersion: "1.15.0-local.26",
      sourcePlatform: "windows",
      createdAt: "2026-12-28T12:00:00.000Z",
      size: 120,
    },
    path,
    name,
    retention: 10,
  };
}

function payloadWithLatestConnections(meta: { createdAt: string; appVersion: string; sourcePlatform: string }) {
  return {
    schemaVersion: 1,
    createdAt: meta.createdAt,
    appVersion: meta.appVersion,
    sourcePlatform: meta.sourcePlatform,
    data: {
      connections: JSON.parse(localStorage.getItem("cs.connections") || "[]"),
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-28T12:00:00.000Z"));
  vi.stubGlobal("localStorage", new MemoryStorage());
  apiMock.createAppDataAutoBackup.mockReset();
  apiMock.listAppDataSnapshotFiles.mockReset();
  apiMock.listAppDataSnapshotFiles.mockResolvedValue([]);
  appMock.getAppInfo.mockReset();
  appMock.getAppInfo.mockResolvedValue({ name: "ConfScope", version: "1.15.0-local.26", updateSources: [] });
  appMock.getCurrentPlatform.mockReset();
  appMock.getCurrentPlatform.mockResolvedValue("windows");
  collectMock.collectPortableAppDataBackupPayload.mockReset();
  collectMock.collectPortableAppDataBackupPayload.mockImplementation(
    async (meta: { createdAt: string; appVersion: string; sourcePlatform: string }) => payloadWithLatestConnections(meta)
  );
  collectMock.collectPortableAppDataBackupPayloadWithWarnings.mockReset();
  collectMock.collectPortableAppDataBackupPayloadWithWarnings.mockImplementation(
    async (meta: { createdAt: string; appVersion: string; sourcePlatform: string }) => ({
      payload: payloadWithLatestConnections(meta),
      warnings: [],
    })
  );
  credentialMock.resolveAppDataBackupPassword.mockReset();
  credentialMock.resolveAppDataBackupPassword.mockResolvedValue("vault-saved-password");
  translateMock.mockReset();
  translateMock.mockImplementation((key: string, params?: Record<string, string | number>) =>
    params ? `${key}:${JSON.stringify(params)}` : key
  );
  toastMock.toast.mockReset();
  reportErrorMock.reportError.mockReset();
  _resetAppDataDocStateForTests();
  resetAppDataAutoBackupForTests();
  localStorage.setItem("locale", "zh-CN");
});

afterEach(() => {
  resetAppDataAutoBackupForTests();
  _resetAppDataDocStateForTests();
  vi.useRealTimers();
});

describe("appDataAutoBackup", () => {
  it("debounces real config-key writes into one auto backup using the saved vault password, latest payload and snapshot list", async () => {
    seedBackupState();
    localStorage.setItem("cs.connections", JSON.stringify([{ id: "latest-conn" }]));
    apiMock.createAppDataAutoBackup.mockResolvedValue(result("auto-one.csbackup"));
    const changed = vi.fn();
    const unsubscribe = subscribeAppDataAutoBackup(changed);
    startAppDataAutoBackupWatcher();
    startAppDataAutoBackupWatcher(); // 幂等，不能重复订阅

    recordLocalWrite("cs.connections");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS - 1);
    expect(apiMock.createAppDataAutoBackup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);

    expect(apiMock.createAppDataAutoBackup).toHaveBeenCalledTimes(1);
    const [plaintextJson, password, meta] = apiMock.createAppDataAutoBackup.mock.calls[0] as [
      string,
      string,
      { createdAt: string; appVersion: string; sourcePlatform: string },
    ];
    expect(password).toBe("vault-saved-password");
    expect(credentialMock.resolveAppDataBackupPassword).toHaveBeenCalledWith(POINTER);
    expect(meta).toEqual({ appVersion: "1.15.0-local.26", sourcePlatform: "windows", createdAt: new Date(Date.now()).toISOString() });
    expect(JSON.parse(plaintextJson).data.connections).toEqual([{ id: "latest-conn" }]);
    expect(collectMock.collectPortableAppDataBackupPayloadWithWarnings).toHaveBeenCalledWith(
      expect.objectContaining({ appVersion: "1.15.0-local.26", sourcePlatform: "windows", createdAt: new Date(Date.now()).toISOString() }),
      { listSnapshotFiles: apiMock.listAppDataSnapshotFiles }
    );
    const state = loadAppDataBackupState();
    expect(state.activities[0]).toMatchObject({
      type: "auto_backup",
      status: "success",
      target: "/data/recovery-points/auto-backups/auto-one.csbackup",
    });
    expect(state.activities[0]!.message).toContain("auto-one.csbackup");
    expect(state.activities[0]!.message).not.toContain("appDataBackup.unresolvedSecretsWarning");
    expect(JSON.stringify(state)).not.toContain("vault-saved-password");
    expect(toastMock.toast).not.toHaveBeenCalled();
    expect(reportErrorMock.reportError).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalled();
    expect(getAppDataAutoBackupRunning()).toBe(false);
    unsubscribe();
  });

  it("still writes the encrypted auto backup and records success with warning count when credentials cannot be resolved", async () => {
    seedBackupState();
    localStorage.setItem("cs.connections", JSON.stringify([{ id: "latest-conn" }]));
    apiMock.createAppDataAutoBackup.mockResolvedValue(result("auto-warning.csbackup"));
    collectMock.collectPortableAppDataBackupPayloadWithWarnings.mockResolvedValueOnce({
      payload: payloadWithLatestConnections({ appVersion: "1.15.0-local.26", sourcePlatform: "windows", createdAt: new Date(Date.now()).toISOString() }),
      warnings: [
        { ref: "connection.conn-1.password", kind: "connection", field: "password", message: "plain-warning-1" },
        { ref: "app-data-webdav.default.password", kind: "webdav", field: "password", message: "plain-warning-2" },
      ],
    });

    const outcome = await runAutoBackupNow("manual");

    expect(outcome).toMatchObject({ ok: true, name: "auto-warning.csbackup", warningCount: 2 });
    expect(apiMock.createAppDataAutoBackup).toHaveBeenCalledTimes(1);
    const [plaintextJson] = apiMock.createAppDataAutoBackup.mock.calls[0] as [string, string, unknown];
    expect(JSON.parse(plaintextJson).data.connections).toEqual([{ id: "latest-conn" }]);
    expect(outcome.ok && outcome.warningCount).toBe(2);
    const state = loadAppDataBackupState();
    expect(state.activities[0]).toMatchObject({
      type: "auto_backup",
      status: "success",
      target: "/data/recovery-points/auto-backups/auto-warning.csbackup",
    });
    expect(state.activities[0]!.message).toContain("auto-warning.csbackup");
    expect(state.activities[0]!.message).toContain('appDataBackup.unresolvedSecretsWarning:{"count":2}');
    expect(JSON.stringify(state)).not.toContain("plain-warning");
    expect(JSON.stringify(state)).not.toContain("vault-saved-password");
    expect(toastMock.toast).not.toHaveBeenCalled();
    expect(reportErrorMock.reportError).not.toHaveBeenCalled();
  });

  it("only listens to the documented config keys and never self-triggers on backup/chat/ui/locale writes", async () => {
    expect(APP_DATA_AUTO_BACKUP_CONFIG_KEYS).toEqual([
      "cs.connections",
      "cs.sshProfiles",
      "cs.settings",
      "cs.snapshotWebDAV",
      "cs.operationHistory",
      "cs.applyPlans",
      "cs.applyVerifications",
    ]);
    seedBackupState();
    apiMock.createAppDataAutoBackup.mockResolvedValue(result("auto.csbackup"));
    startAppDataAutoBackupWatcher();

    for (const key of ["cs.appDataBackup", "cs.aiConversations", "cs.ui", "locale", "cs.diffViewPreferences"] as const) {
      recordLocalWrite(key);
    }
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS + 100);
    expect(apiMock.createAppDataAutoBackup).not.toHaveBeenCalled();
    expect(loadAppDataBackupState().activities).toHaveLength(0);

    // 成功记录活动后会写 cs.appDataBackup；手动模拟该 key 事件也不应形成循环
    recordLocalWrite("cs.connections");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS + 10);
    expect(apiMock.createAppDataAutoBackup).toHaveBeenCalledTimes(1);
    recordLocalWrite("cs.appDataBackup");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS * 3);
    expect(apiMock.createAppDataAutoBackup).toHaveBeenCalledTimes(1);
  });

  it("does not trigger when disabled or when the saved password pointer is absent/not stored", async () => {
    startAppDataAutoBackupWatcher();
    seedBackupState({ enabled: false });
    recordLocalWrite("cs.connections");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS + 10);
    expect(apiMock.createAppDataAutoBackup).not.toHaveBeenCalled();
    expect(credentialMock.resolveAppDataBackupPassword).not.toHaveBeenCalled();
    expect(loadAppDataBackupState().activities).toHaveLength(0);

    seedBackupState({ enabled: true, pointer: null });
    recordLocalWrite("cs.settings");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS + 10);
    expect(apiMock.createAppDataAutoBackup).not.toHaveBeenCalled();
    expect(loadAppDataBackupState().autoBackupEnabled).toBe(false);

    seedBackupState({ enabled: true, pointer: { ...POINTER, status: "missing" } });
    recordLocalWrite("cs.sshProfiles");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS + 10);
    expect(apiMock.createAppDataAutoBackup).not.toHaveBeenCalled();
    expect(loadAppDataBackupState().autoBackupEnabled).toBe(false);
  });

  it("merges rapid consecutive config changes into a single backup", async () => {
    seedBackupState();
    apiMock.createAppDataAutoBackup.mockResolvedValue(result("merged.csbackup"));
    startAppDataAutoBackupWatcher();
    recordLocalWrite("cs.connections");
    await vi.advanceTimersByTimeAsync(500);
    recordLocalWrite("cs.settings");
    await vi.advanceTimersByTimeAsync(500);
    recordLocalWrite("cs.applyPlans");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS - 1);
    expect(apiMock.createAppDataAutoBackup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(apiMock.createAppDataAutoBackup).toHaveBeenCalledTimes(1);
    expect(loadAppDataBackupState().activities.filter((item) => item.type === "auto_backup" && item.status === "success")).toHaveLength(1);
  });

  it("queues exactly one follow-up when config changes while a backup is in flight, never running concurrently", async () => {
    seedBackupState();
    let active = 0;
    let maxActive = 0;
    const resolvers: Array<(value: ReturnType<typeof result>) => void> = [];
    apiMock.createAppDataAutoBackup.mockImplementation(
      () =>
        new Promise((resolve) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          resolvers.push((value) => {
            active -= 1;
            resolve(value);
          });
        })
    );
    startAppDataAutoBackupWatcher();
    recordLocalWrite("cs.connections");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS + 10);
    expect(resolvers).toHaveLength(1);
    expect(getAppDataAutoBackupRunning()).toBe(true);

    // 进行中连续多次变更 → 仅置一个 pending 标记
    recordLocalWrite("cs.settings");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS + 10);
    recordLocalWrite("cs.sshProfiles");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS + 10);
    expect(resolvers).toHaveLength(1);
    expect(apiMock.createAppDataAutoBackup).toHaveBeenCalledTimes(1);

    resolvers[0]!(result("first.csbackup"));
    await vi.advanceTimersByTimeAsync(0);
    expect(resolvers).toHaveLength(2);
    expect(maxActive).toBe(1);
    resolvers[1]!(result("second.csbackup"));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS * 2);

    expect(apiMock.createAppDataAutoBackup).toHaveBeenCalledTimes(2);
    expect(maxActive).toBe(1);
    expect(loadAppDataBackupState().activities.filter((item) => item.type === "auto_backup" && item.status === "success")).toHaveLength(2);
    expect(getAppDataAutoBackupRunning()).toBe(false);
  });

  it("records failure activity and shows visible feedback when password resolution or backup creation fails, then recovers", async () => {
    seedBackupState();
    startAppDataAutoBackupWatcher();

    credentialMock.resolveAppDataBackupPassword.mockRejectedValueOnce(new Error("vault locked"));
    recordLocalWrite("cs.connections");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS + 10);
    expect(apiMock.createAppDataAutoBackup).not.toHaveBeenCalled();
    let activities = loadAppDataBackupState().activities;
    expect(activities[0]).toMatchObject({ type: "auto_backup", status: "failure", target: "auto-backups" });
    expect(activities[0]!.message).toContain("vault locked");
    expect(toastMock.toast).toHaveBeenCalledWith(expect.stringContaining("vault locked"), "error");
    expect(reportErrorMock.reportError).toHaveBeenCalledWith(expect.objectContaining({ message: "vault locked" }));
    expect(loadAppDataBackupState().autoBackupEnabled).toBe(true);

    apiMock.createAppDataAutoBackup.mockRejectedValueOnce(new Error("disk full"));
    recordLocalWrite("cs.settings");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS + 10);
    activities = loadAppDataBackupState().activities;
    expect(activities[0]!.message).toContain("disk full");
    expect(loadAppDataBackupState().autoBackupEnabled).toBe(true);

    // 队列可恢复：下一次变更继续执行并成功
    apiMock.createAppDataAutoBackup.mockResolvedValueOnce(result("recovered.csbackup"));
    recordLocalWrite("cs.settings");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS + 10);
    activities = loadAppDataBackupState().activities;
    expect(activities[0]).toMatchObject({
      type: "auto_backup",
      status: "success",
      target: "/data/recovery-points/auto-backups/recovered.csbackup",
    });
    expect(getAppDataAutoBackupRunning()).toBe(false);
  });

  it("supports manual runAutoBackupNow and returns structured skipped/success results", async () => {
    seedBackupState({ enabled: false });
    const skipped = await runAutoBackupNow();
    expect(skipped).toMatchObject({ ok: false, skipped: true, reason: "disabled" });
    expect(apiMock.createAppDataAutoBackup).not.toHaveBeenCalled();

    seedBackupState();
    apiMock.createAppDataAutoBackup.mockResolvedValueOnce(result("manual.csbackup"));
    const success = await runAutoBackupNow();
    expect(success).toMatchObject({
      ok: true,
      path: "/data/recovery-points/auto-backups/manual.csbackup",
      name: "manual.csbackup",
      retention: 10,
    });
    expect(loadAppDataBackupState().activities[0]).toMatchObject({ type: "auto_backup", status: "success" });
  });

  it("does not trigger on appDataDoc hydration and can suppress restore-like writes; reset stops/idempotently restarts watcher", async () => {
    seedBackupState();
    apiMock.createAppDataAutoBackup.mockResolvedValue(result("auto.csbackup"));
    startAppDataAutoBackupWatcher();
    const backupStateDoc = JSON.parse(localStorage.getItem("cs.appDataBackup") || "{}");

    const document: AppDataDocument = {
      schemaVersion: 2,
      savedAt: "2026-12-28T11:00:00.000Z",
      appVersion: "1.15.0-local.26",
      data: {
        connections: [{ id: "hydrated-conn" }],
        sshProfiles: [],
        settings: {},
        operationHistory: [],
        applyPlans: [],
        applyVerifications: [],
        aiConversations: undefined,
        diffViewPreferences: {},
        ui: {},
        locale: "zh-CN",
        appDataBackup: backupStateDoc,
        snapshotWebDAV: {},
      },
    };
    hydrateStorageFromDocument(document);
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS * 2);
    expect(apiMock.createAppDataAutoBackup).not.toHaveBeenCalled();

    runWithAppDataAutoBackupSuppressed(() => {
      recordLocalWrite("cs.connections");
    });
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS * 2);
    expect(apiMock.createAppDataAutoBackup).not.toHaveBeenCalled();

    // 抑制结束后的正常配置变更仍可触发
    recordLocalWrite("cs.connections");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS + 10);
    expect(apiMock.createAppDataAutoBackup).toHaveBeenCalledTimes(1);

    // 取消排队任务
    apiMock.createAppDataAutoBackup.mockResolvedValue(result("after-cancel.csbackup"));
    recordLocalWrite("cs.settings");
    cancelScheduledAppDataAutoBackup();
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS * 2);
    expect(apiMock.createAppDataAutoBackup).toHaveBeenCalledTimes(1);

    // reset 后旧订阅失效；重新 start 只订阅一次
    resetAppDataAutoBackupForTests();
    recordLocalWrite("cs.settings");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS * 2);
    expect(apiMock.createAppDataAutoBackup).toHaveBeenCalledTimes(1);

    startAppDataAutoBackupWatcher();
    startAppDataAutoBackupWatcher();
    recordLocalWrite("cs.settings");
    await vi.advanceTimersByTimeAsync(APP_DATA_AUTO_BACKUP_DEBOUNCE_MS + 10);
    expect(apiMock.createAppDataAutoBackup).toHaveBeenCalledTimes(2);
  });
});
