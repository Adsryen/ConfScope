/**
 * @vitest-environment jsdom
 */
import { fireEvent, render, screen, waitFor, within } from "../test/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { I18nProvider } from "../i18n";
import AppDataBackupPanel from "./AppDataBackupPanel";
import { formatBytes } from "../lib/formatBytes";
import { formatDateTime } from "../lib/formatDateTime";
import { loadAppDataBackupState, type AppDataBackupActivity } from "../store/appDataBackup";
import { resetAppDataAutoBackupForTests } from "../lib/appDataAutoBackup";

const appDataBackupApi = vi.hoisted(() => ({
  selectAppDataBackupSaveFile: vi.fn(),
  selectAppDataBackupOpenFile: vi.fn(),
  writeAppDataBackupFile: vi.fn(),
  readAppDataBackupFile: vi.fn(),
  createAppDataRecoveryPoint: vi.fn(),
  createAppDataAutoBackup: vi.fn(),
  listAppDataAutoBackups: vi.fn(),
  listAppDataSnapshotFiles: vi.fn(),
  restoreAppDataSnapshotFiles: vi.fn(),
  testAppDataWebDAV: vi.fn(),
  listAppDataWebDAVBackups: vi.fn(),
  uploadAppDataWebDAVBackup: vi.fn(),
  downloadAppDataWebDAVBackup: vi.fn(),
}));

const appApi = vi.hoisted(() => ({
  getAppInfo: vi.fn(),
  getCurrentPlatform: vi.fn(),
}));

const credentialSecrets = vi.hoisted(() => ({
  deleteStoredSecret: vi.fn(),
  resolveAppDataBackupPassword: vi.fn(),
  saveAppDataBackupPassword: vi.fn(),
}));

vi.mock("../api/appDataBackup", () => appDataBackupApi);
vi.mock("../api/app", () => appApi);
vi.mock("../lib/credentialSecrets", async () => {
  const actual = await vi.importActual<typeof import("../lib/credentialSecrets")>("../lib/credentialSecrets");
  return { ...actual, ...credentialSecrets };
});
vi.mock("../lib/toast", () => ({ toast: vi.fn() }));

/** 记录「谁把自己滚进了可视区」：只收提示块本身，别把子节点算成命中。 */
function captureScrollIntoView(): HTMLElement[] {
  const scrolled: HTMLElement[] = [];
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
    scrolled.push(this as HTMLElement);
    return undefined;
  });
  return scrolled;
}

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

  setItem(key: string, value: string) {
    this.values.set(key, value);
  }

  removeItem(key: string) {
    this.values.delete(key);
  }

  clear() {
    this.values.clear();
  }
}

function backupPayload(connectionId = "restored-conn") {
  return {
    schemaVersion: 1,
    createdAt: "2026-07-07T08:00:00.000Z",
    appVersion: "1.4.2",
    sourcePlatform: "windows",
    data: {
      connections: [{ id: connectionId, name: "Restored", baseUrl: "http://nacos", password: "secret" }],
      sshProfiles: [],
      settings: { proxy: {}, compare: {}, update: {}, startup: {} },
      operationHistory: [],
      applyPlans: [],
      applyVerifications: [],
      snapshots: [] as Array<{ path: string; contentBase64: string; mode?: number }>,
      ui: { mode: "settings" },
      locale: "en-US",
      appDataBackup: { webdav: { enabled: false, url: "", username: "", password: "", rootPath: "/confscope" }, activities: [] },
      snapshotWebDAV: { webdav: { enabled: false, url: "", username: "", password: "", rootPath: "/confscope/snapshots" }, activities: [] },
    },
  };
}

const storedBackupPointer = {
  ref: "app-data-backup.default.encryption-password",
  namespace: "app-data-backup" as const,
  ownerId: "default",
  field: "encryption-password",
  migratedAt: "2026-08-11T00:00:00.000Z",
  status: "stored" as const,
};

function renderPanel(props: Partial<Parameters<typeof AppDataBackupPanel>[0]> = {}, seedStorage?: () => void) {
  vi.stubGlobal("localStorage", new MemoryStorage());
  localStorage.setItem("locale", "en-US");
  localStorage.setItem(
    "cs.connections",
    JSON.stringify([{ id: "current-conn", name: "Current", baseUrl: "http://current", password: "local-secret" }])
  );
  seedStorage?.();
  appApi.getAppInfo.mockResolvedValue({ name: "ConfScope", version: "1.4.2", updateSources: [] });
  appApi.getCurrentPlatform.mockResolvedValue("windows");
  appDataBackupApi.listAppDataSnapshotFiles.mockResolvedValue([]);
  appDataBackupApi.restoreAppDataSnapshotFiles.mockResolvedValue(undefined);
  return render(
    <I18nProvider>
      <AppDataBackupPanel {...props} />
    </I18nProvider>
  );
}

function openBackupTab(label: "Local backup" | "Cloud backup"): void {
  fireEvent.click(screen.getByRole("tab", { name: label }));
}

describe("AppDataBackupPanel", () => {
  beforeEach(() => {
    Object.values(appDataBackupApi).forEach((fn) => fn.mockReset());
    Object.values(appApi).forEach((fn) => fn.mockReset());
    Object.values(credentialSecrets).forEach((fn) => fn.mockReset());
    resetAppDataAutoBackupForTests();
    appDataBackupApi.listAppDataAutoBackups.mockResolvedValue([]);
  });

  it("separates local, cloud, restore, and activity work areas", async () => {
    const restored = backupPayload("layout-preview");
    appDataBackupApi.selectAppDataBackupOpenFile.mockResolvedValue("C:\\tmp\\restore.csbackup");
    appDataBackupApi.readAppDataBackupFile.mockResolvedValue({
      plaintextJson: JSON.stringify(restored),
      summary: {
        format: "confscope.app-data-backup",
        schemaVersion: 1,
        appVersion: "1.4.2",
        sourcePlatform: "windows",
        createdAt: restored.createdAt,
        size: 120,
      },
    });
    renderPanel();

    expect(screen.getByRole("region", { name: "Local backups" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Cloud backups" })).toBeNull();
    expect(screen.getByRole("region", { name: "Recent app backup activity" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Automatic backup" })).toBeInTheDocument();

    openBackupTab("Cloud backup");
    expect(screen.queryByRole("region", { name: "Local backups" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Automatic backup" })).toBeNull();
    expect(screen.getByRole("region", { name: "Cloud backups" })).toBeInTheDocument();
    // 活动区是共享的，切换 tab 后仍显示
    expect(screen.getByRole("region", { name: "Recent app backup activity" })).toBeInTheDocument();
    openBackupTab("Local backup");
    expect(screen.getByRole("region", { name: "Local backups" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Choose local backup" }));
    await waitFor(() => expect(screen.getByText("C:\\tmp\\restore.csbackup")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Restore password"), { target: { value: "restore-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview local backup" }));

    expect(await screen.findByRole("region", { name: "Restore confirmation" })).toBeInTheDocument();
  });

  it("exports current app data to an encrypted local backup file", async () => {
    appDataBackupApi.selectAppDataBackupSaveFile.mockResolvedValue("C:\\tmp\\confscope.csbackup");
    appDataBackupApi.writeAppDataBackupFile.mockResolvedValue({
      format: "confscope.app-data-backup",
      schemaVersion: 1,
      appVersion: "1.4.2",
      sourcePlatform: "windows",
      createdAt: "2026-07-07T08:00:00.000Z",
      size: 120,
    });
    renderPanel();

    fireEvent.change(screen.getByLabelText("Local backup password"), { target: { value: "backup-pass" } });
    fireEvent.change(screen.getByLabelText("Confirm local backup password"), { target: { value: "backup-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Export encrypted file" }));

    await waitFor(() => expect(appDataBackupApi.writeAppDataBackupFile).toHaveBeenCalled());
    const [, plaintextJson, password, meta] = appDataBackupApi.writeAppDataBackupFile.mock.calls[0];
    const payload = JSON.parse(String(plaintextJson));
    expect(appDataBackupApi.selectAppDataBackupSaveFile).toHaveBeenCalledWith(expect.stringMatching(/^confscope-app-data-/));
    expect(appDataBackupApi.listAppDataSnapshotFiles).toHaveBeenCalled();
    expect(password).toBe("backup-pass");
    expect(meta).toMatchObject({ appVersion: "1.4.2", sourcePlatform: "windows" });
    expect(payload.data.connections[0]).toMatchObject({ id: "current-conn", password: "local-secret" });
    expect(payload.data.snapshots).toEqual([]);
    expect(localStorage.getItem("cs.appDataBackup")).not.toContain("backup-pass");
    expect(within(document.querySelector(".test-msg") as HTMLElement).getByText("Local backup exported")).toBeInTheDocument();
  });

  it("exports a local backup successfully with a warning when an app vault credential cannot be read", async () => {
    appDataBackupApi.selectAppDataBackupSaveFile.mockResolvedValue("C:\\tmp\\warn.csbackup");
    appDataBackupApi.writeAppDataBackupFile.mockResolvedValue({
      format: "confscope.app-data-backup",
      schemaVersion: 1,
      appVersion: "1.4.2",
      sourcePlatform: "windows",
      createdAt: "2026-12-28T12:00:00.000Z",
      size: 120,
    });
    renderPanel({}, () => {
      localStorage.setItem(
        "cs.connections",
        JSON.stringify([
          {
            id: "warn-conn",
            name: "Warn",
            baseUrl: "http://warn",
            username: "nacos",
            password: "",
            defaultNamespace: "",
            secretRefs: {
              password: {
                ref: "connection.warn-conn.password",
                namespace: "connection",
                ownerId: "warn-conn",
                field: "password",
                migratedAt: "2026-08-11T00:00:00.000Z",
                status: "missing",
              },
            },
          },
        ])
      );
    });

    fireEvent.change(screen.getByLabelText("Local backup password"), { target: { value: "backup-pass" } });
    fireEvent.change(screen.getByLabelText("Confirm local backup password"), { target: { value: "backup-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Export encrypted file" }));

    await waitFor(() => expect(appDataBackupApi.writeAppDataBackupFile).toHaveBeenCalled());
    const payload = JSON.parse(String(appDataBackupApi.writeAppDataBackupFile.mock.calls[0][1]));
    expect(payload.data.connections[0]).toMatchObject({ id: "warn-conn", password: "" });
    expect(payload.data.connections[0]).not.toHaveProperty("secretRefs");
    await waitFor(() => expect(document.querySelector(".test-msg.ok")).not.toBeNull());
    const status = document.querySelector(".test-msg.ok") as HTMLElement;
    expect(status.textContent).toContain("Local backup exported");
    expect(status.textContent).toContain(
      "Backup created, but 1 credential(s) in the app vault could not be read and were left blank; re-enter them after restoring."
    );
    const activity = loadAppDataBackupState().activities[0]!;
    expect(activity).toMatchObject({ type: "local_export", status: "success" });
    expect(activity.message).toContain("Backup created, but 1 credential(s) in the app vault could not be read");
    // 源数据里的指针保持原样，后续仍可重试读取。
    expect(localStorage.getItem("cs.connections")).toContain("secretRefs");
  });

  it("uploads a WebDAV backup successfully with a warning when a stored WebDAV password cannot be read", async () => {
    appDataBackupApi.uploadAppDataWebDAVBackup.mockResolvedValue({
      name: "remote-warn.csbackup",
      path: "/confscope/remote-warn.csbackup",
      size: 120,
      modifiedAt: "2026-12-28T12:00:00.000Z",
    });
    renderPanel({}, () => {
      localStorage.setItem(
        "cs.appDataBackup",
        JSON.stringify({
          webdav: {
            enabled: true,
            url: "https://dav.example.com",
            username: "ops",
            password: "",
            rootPath: "/confscope",
            passwordSecretRef: {
              ref: "app-data-webdav.default.password",
              namespace: "app-data-webdav",
              ownerId: "default",
              field: "password",
              migratedAt: "2026-08-11T00:00:00.000Z",
              status: "missing",
            },
          },
          activities: [],
        })
      );
    });
    openBackupTab("Cloud backup");
    expect((screen.getByLabelText("WebDAV URL") as HTMLInputElement).value).toBe("https://dav.example.com");
    fireEvent.change(screen.getByLabelText("WebDAV backup password"), { target: { value: "remote-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Upload current data" }));

    await waitFor(() => expect(appDataBackupApi.uploadAppDataWebDAVBackup).toHaveBeenCalled());
    const payload = JSON.parse(String(appDataBackupApi.uploadAppDataWebDAVBackup.mock.calls[0][1]));
    expect(payload.data.appDataBackup.webdav).toMatchObject({
      enabled: true,
      url: "https://dav.example.com",
      username: "ops",
      password: "",
      rootPath: "/confscope",
    });
    expect(payload.data.appDataBackup.webdav).not.toHaveProperty("passwordSecretRef");
    await waitFor(() => expect(document.querySelector(".test-msg.ok")).not.toBeNull());
    const status = document.querySelector(".test-msg.ok") as HTMLElement;
    expect(status.textContent).toContain("WebDAV backup uploaded");
    expect(status.textContent).toContain(
      "Backup created, but 1 credential(s) in the app vault could not be read and were left blank; re-enter them after restoring."
    );
    expect(loadAppDataBackupState().activities[0]).toMatchObject({ type: "webdav_upload", status: "success" });
    expect(localStorage.getItem("cs.appDataBackup")).toContain("passwordSecretRef");
  });

  it("shows the credential warning count after a manual auto backup still succeeds", async () => {
    credentialSecrets.resolveAppDataBackupPassword.mockResolvedValue("saved-vault-pass");
    appDataBackupApi.createAppDataAutoBackup.mockResolvedValue({
      summary: {
        format: "confscope.app-data-backup",
        schemaVersion: 1,
        appVersion: "1.4.2",
        sourcePlatform: "windows",
        createdAt: "2026-12-28T12:00:00.000Z",
        size: 2048,
      },
      path: "C:\\recovery\\auto-backups\\auto-warn.csbackup",
      name: "auto-warn.csbackup",
      retention: 10,
    });
    renderPanel({}, () => {
      localStorage.setItem(
        "cs.connections",
        JSON.stringify([
          {
            id: "auto-warn-conn",
            name: "AutoWarn",
            baseUrl: "http://warn",
            username: "nacos",
            password: "",
            defaultNamespace: "",
            secretRefs: {
              password: {
                ref: "connection.auto-warn-conn.password",
                namespace: "connection",
                ownerId: "auto-warn-conn",
                field: "password",
                migratedAt: "2026-08-11T00:00:00.000Z",
                status: "missing",
              },
            },
          },
        ])
      );
      localStorage.setItem(
        "cs.appDataBackup",
        JSON.stringify({
          webdav: {},
          backupPasswordSecretRef: storedBackupPointer,
          autoBackupEnabled: true,
          activities: [],
        })
      );
    });
    const autoSwitch = () =>
      screen.getByRole("switch", { name: "Back up automatically after configuration changes" }) as HTMLInputElement;
    await waitFor(() => expect(autoSwitch().checked).toBe(true));

    fireEvent.click(screen.getByRole("button", { name: "Back up now" }));

    await waitFor(() => expect(appDataBackupApi.createAppDataAutoBackup).toHaveBeenCalled());
    await waitFor(() => expect(document.querySelector(".test-msg.ok")).not.toBeNull());
    const status = document.querySelector(".test-msg.ok") as HTMLElement;
    expect(status.textContent).toContain("Automatic backup created.");
    expect(status.textContent).toContain(
      "Backup created, but 1 credential(s) in the app vault could not be read and were left blank; re-enter them after restoring."
    );
    const activity = loadAppDataBackupState().activities[0]!;
    expect(activity).toMatchObject({ type: "auto_backup", status: "success" });
    expect(activity.message).toContain("Backup created, but 1 credential(s) in the app vault could not be read");
  });

  it("uses a securely saved backup password for local export without operation input", async () => {
    const pointer = {
      ref: "app-data-backup.default.encryption-password",
      namespace: "app-data-backup" as const,
      ownerId: "default",
      field: "encryption-password",
      migratedAt: "2026-08-11T00:00:00.000Z",
      status: "stored" as const,
    };
    credentialSecrets.saveAppDataBackupPassword.mockResolvedValue(pointer);
    credentialSecrets.resolveAppDataBackupPassword.mockResolvedValue("saved-backup-pass");
    appDataBackupApi.selectAppDataBackupSaveFile.mockResolvedValue("C:\\tmp\\confscope.csbackup");
    appDataBackupApi.writeAppDataBackupFile.mockResolvedValue({
      format: "confscope.app-data-backup",
      schemaVersion: 1,
      appVersion: "1.4.2",
      sourcePlatform: "windows",
      createdAt: "2026-08-11T00:00:00.000Z",
      size: 120,
    });
    renderPanel();

    const savedPasswordInputs = document.querySelectorAll(".app-data-backup-password-settings input");
    fireEvent.change(savedPasswordInputs[0], { target: { value: "saved-backup-pass" } });
    fireEvent.change(savedPasswordInputs[1], { target: { value: "saved-backup-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Save password" }));
    await waitFor(() => expect(credentialSecrets.saveAppDataBackupPassword).toHaveBeenCalledWith("saved-backup-pass"));

    fireEvent.click(screen.getByRole("button", { name: "Export encrypted file" }));
    await waitFor(() => expect(appDataBackupApi.writeAppDataBackupFile).toHaveBeenCalled());
    expect(appDataBackupApi.writeAppDataBackupFile.mock.calls[0][2]).toBe("saved-backup-pass");
    expect(localStorage.getItem("cs.appDataBackup")).not.toContain("saved-backup-pass");
  });

  it("clears the saved backup password reference after deleting the app vault credential", async () => {
    const pointer = {
      ref: "app-data-backup.default.encryption-password",
      namespace: "app-data-backup",
      ownerId: "default",
      field: "encryption-password",
      migratedAt: "2026-08-11T00:00:00.000Z",
      status: "stored",
    };
    credentialSecrets.deleteStoredSecret.mockResolvedValue(undefined);
    renderPanel({}, () => {
      localStorage.setItem("cs.appDataBackup", JSON.stringify({ webdav: {}, backupPasswordSecretRef: pointer, activities: [] }));
    });

    fireEvent.click(screen.getByRole("button", { name: "Clear saved password" }));
    await waitFor(() => expect(credentialSecrets.deleteStoredSecret).toHaveBeenCalledWith(pointer));
    expect(JSON.parse(localStorage.getItem("cs.appDataBackup") || "{}").backupPasswordSecretRef).toBeUndefined();
  });

  it("blocks local export when backup passwords do not match", async () => {
    renderPanel();

    fireEvent.change(screen.getByLabelText("Local backup password"), { target: { value: "one-pass" } });
    fireEvent.change(screen.getByLabelText("Confirm local backup password"), { target: { value: "two-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Export encrypted file" }));

    expect(appDataBackupApi.writeAppDataBackupFile).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Backup passwords do not match");
    expect(screen.getByRole("button", { name: "Copy Error" })).toBeInTheDocument();
  });

  it("previews a local backup and restores only after creating a recovery point", async () => {
    const restored = backupPayload("restored-conn");
    restored.data.snapshots = [{ path: "snap_1/metadata.json", contentBase64: "e30=" }];
    const onRestored = vi.fn();
    appDataBackupApi.selectAppDataBackupOpenFile.mockResolvedValue("C:\\tmp\\restore.csbackup");
    appDataBackupApi.readAppDataBackupFile.mockResolvedValue({
      plaintextJson: JSON.stringify(restored),
      summary: {
        format: "confscope.app-data-backup",
        schemaVersion: 1,
        appVersion: "1.4.2",
        sourcePlatform: "windows",
        createdAt: restored.createdAt,
        size: 120,
      },
    });
    appDataBackupApi.createAppDataRecoveryPoint.mockResolvedValue({ schemaVersion: 1, appVersion: "1.4.2" });
    renderPanel({ onRestored });

    fireEvent.click(screen.getByRole("button", { name: "Choose local backup" }));
    await waitFor(() => expect(screen.getByText("C:\\tmp\\restore.csbackup")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Restore password"), { target: { value: "restore-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview local backup" }));
    await screen.findByText("Connections: 1");
    fireEvent.click(screen.getByRole("button", { name: "Restore this backup" }));

    await waitFor(() => expect(appDataBackupApi.createAppDataRecoveryPoint).toHaveBeenCalled());
    expect(JSON.parse(localStorage.getItem("cs.connections") || "[]")[0]).toMatchObject({ id: "restored-conn" });
    expect(appDataBackupApi.createAppDataRecoveryPoint.mock.calls[0][1]).toBe("restore-pass");
    expect(appDataBackupApi.restoreAppDataSnapshotFiles).toHaveBeenCalledWith([{ path: "snap_1/metadata.json", contentBase64: "e30=" }]);
    expect(onRestored).toHaveBeenCalled();
  });

  it("does not overwrite app data when recovery point creation fails", async () => {
    const restored = backupPayload("should-not-write");
    appDataBackupApi.selectAppDataBackupOpenFile.mockResolvedValue("C:\\tmp\\restore.csbackup");
    appDataBackupApi.readAppDataBackupFile.mockResolvedValue({
      plaintextJson: JSON.stringify(restored),
      summary: {
        format: "confscope.app-data-backup",
        schemaVersion: 1,
        appVersion: "1.4.2",
        sourcePlatform: "windows",
        createdAt: restored.createdAt,
        size: 120,
      },
    });
    appDataBackupApi.createAppDataRecoveryPoint.mockRejectedValue(new Error("disk full"));
    renderPanel({ onRestored: vi.fn() });

    fireEvent.click(screen.getByRole("button", { name: "Choose local backup" }));
    await waitFor(() => expect(screen.getByText("C:\\tmp\\restore.csbackup")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Restore password"), { target: { value: "restore-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview local backup" }));
    await screen.findByText("Connections: 1");
    fireEvent.click(screen.getByRole("button", { name: "Restore this backup" }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("disk full"));
    expect(JSON.parse(localStorage.getItem("cs.connections") || "[]")[0]).toMatchObject({ id: "current-conn" });
  });

  it("saves and tests the single WebDAV backup target", async () => {
    appDataBackupApi.testAppDataWebDAV.mockResolvedValue(undefined);
    renderPanel();
    openBackupTab("Cloud backup");

    fireEvent.change(screen.getByLabelText("WebDAV URL"), { target: { value: "https://dav.example.com" } });
    fireEvent.change(screen.getByLabelText("WebDAV username"), { target: { value: "ops" } });
    fireEvent.change(screen.getByLabelText("WebDAV password"), { target: { value: "dav-secret" } });
    fireEvent.change(screen.getByLabelText("Remote folder"), { target: { value: "confscope-backups" } });
    fireEvent.click(screen.getByRole("button", { name: "Save WebDAV target" }));
    fireEvent.click(screen.getByRole("button", { name: "Test WebDAV" }));

    await waitFor(() => expect(appDataBackupApi.testAppDataWebDAV).toHaveBeenCalled());
    expect(appDataBackupApi.testAppDataWebDAV).toHaveBeenCalledWith({
      enabled: true,
      url: "https://dav.example.com",
      username: "ops",
      password: "dav-secret",
      rootPath: "/confscope-backups",
    });
    expect(JSON.parse(localStorage.getItem("cs.appDataBackup") || "{}").webdav).toMatchObject({ rootPath: "/confscope-backups" });
  });

  it("uses migrated WebDAV password secret refs when the password field is blank", async () => {
    const passwordSecretRef = {
      namespace: "app-data-webdav",
      ownerId: "default",
      field: "password",
      ref: "app-data-webdav.default.password",
      migratedAt: "2026-07-08T00:00:00.000Z",
      status: "stored",
    };
    appDataBackupApi.testAppDataWebDAV.mockResolvedValue(undefined);
    renderPanel({}, () => {
      localStorage.setItem(
        "cs.appDataBackup",
        JSON.stringify({
          webdav: {
            enabled: true,
            url: " https://dav.example.com ",
            username: "ops",
            password: "",
            rootPath: "confscope-backups",
            passwordSecretRef,
          },
          activities: [],
        })
      );
    });
    openBackupTab("Cloud backup");

    fireEvent.click(screen.getByRole("button", { name: "Test WebDAV" }));

    await waitFor(() => expect(appDataBackupApi.testAppDataWebDAV).toHaveBeenCalled());
    expect(appDataBackupApi.testAppDataWebDAV).toHaveBeenCalledWith({
      enabled: true,
      url: "https://dav.example.com",
      username: "ops",
      password: "",
      rootPath: "/confscope-backups",
      passwordSecretRef,
    });
  });

  it("clears migrated WebDAV password secret refs when a replacement password is saved", async () => {
    renderPanel({}, () => {
      localStorage.setItem(
        "cs.appDataBackup",
        JSON.stringify({
          webdav: {
            enabled: true,
            url: "https://dav.example.com",
            username: "ops",
            password: "",
            rootPath: "/confscope",
            passwordSecretRef: {
              namespace: "app-data-webdav",
              ownerId: "default",
              field: "password",
              ref: "app-data-webdav.default.password",
              migratedAt: "2026-07-08T00:00:00.000Z",
              status: "stored",
            },
          },
          activities: [],
        })
      );
    });
    openBackupTab("Cloud backup");

    fireEvent.change(screen.getByLabelText("WebDAV password"), { target: { value: "replacement-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Save WebDAV target" }));

    const stored = JSON.parse(localStorage.getItem("cs.appDataBackup") || "{}");
    expect(stored.webdav.password).toBe("replacement-secret");
    expect(stored.webdav.passwordSecretRef).toBeUndefined();
  });

  it("uploads current data, lists remote backups, downloads a remote backup, and restores it", async () => {
    const remotePayload = backupPayload("remote-restored");
    const onRestored = vi.fn();
    appDataBackupApi.uploadAppDataWebDAVBackup.mockResolvedValue({
      name: "remote.csbackup",
      path: "/confscope/remote.csbackup",
      size: 120,
      modifiedAt: "2026-07-07T08:00:00.000Z",
    });
    appDataBackupApi.listAppDataWebDAVBackups.mockResolvedValue([
      { name: "remote.csbackup", path: "/confscope/remote.csbackup", size: 120, modifiedAt: "2026-07-07T08:00:00.000Z" },
    ]);
    appDataBackupApi.downloadAppDataWebDAVBackup.mockResolvedValue({
      plaintextJson: JSON.stringify(remotePayload),
      summary: {
        format: "confscope.app-data-backup",
        schemaVersion: 1,
        appVersion: "1.4.2",
        sourcePlatform: "windows",
        createdAt: remotePayload.createdAt,
        size: 120,
      },
    });
    appDataBackupApi.createAppDataRecoveryPoint.mockResolvedValue({ schemaVersion: 1, appVersion: "1.4.2" });
    renderPanel({ onRestored });
    openBackupTab("Cloud backup");

    fireEvent.change(screen.getByLabelText("WebDAV URL"), { target: { value: "https://dav.example.com" } });
    fireEvent.change(screen.getByLabelText("WebDAV username"), { target: { value: "ops" } });
    fireEvent.change(screen.getByLabelText("WebDAV password"), { target: { value: "dav-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Save WebDAV target" }));
    fireEvent.change(screen.getByLabelText("WebDAV backup password"), { target: { value: "remote-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Upload current data" }));
    fireEvent.click(await screen.findByRole("button", { name: "Refresh remote list" }));
    fireEvent.change(screen.getByLabelText("Remote restore password"), { target: { value: "remote-pass" } });
    fireEvent.click(await screen.findByRole("button", { name: "Preview remote.csbackup" }));
    await screen.findByText("Connections: 1");
    fireEvent.click(screen.getByRole("button", { name: "Restore this backup" }));

    await waitFor(() => expect(appDataBackupApi.uploadAppDataWebDAVBackup).toHaveBeenCalled());
    expect(appDataBackupApi.downloadAppDataWebDAVBackup).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://dav.example.com" }),
      "/confscope/remote.csbackup",
      "remote-pass"
    );
    expect(JSON.parse(localStorage.getItem("cs.connections") || "[]")[0]).toMatchObject({ id: "remote-restored" });
    expect(onRestored).toHaveBeenCalled();
  });

  // 轮47 R47-03：面板是备份活动的写侧，设置页的「最后备份」靠这条上报更新。
  // 少了它，读方就只能在自己的渲染体里读盘——那显示的是渲染时序，不是数据。
  it("写完一次备份就把活动列表上报给宿主", async () => {
    const onActivitiesChange = vi.fn();
    appDataBackupApi.selectAppDataBackupSaveFile.mockResolvedValue("C:\\tmp\\confscope.csbackup");
    appDataBackupApi.writeAppDataBackupFile.mockResolvedValue({
      format: "confscope.app-data-backup",
      schemaVersion: 1,
      appVersion: "1.4.2",
      sourcePlatform: "windows",
      createdAt: "2026-10-20T08:00:00.000Z",
      size: 120,
    });
    renderPanel({ onActivitiesChange });

    fireEvent.change(screen.getByLabelText("Local backup password"), { target: { value: "backup-pass" } });
    fireEvent.change(screen.getByLabelText("Confirm local backup password"), { target: { value: "backup-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Export encrypted file" }));

    await waitFor(() => expect(onActivitiesChange).toHaveBeenCalled());
    const lastCall = onActivitiesChange.mock.calls[onActivitiesChange.mock.calls.length - 1];
    const reported = lastCall?.[0] as AppDataBackupActivity[];
    expect(reported[0]).toMatchObject({ type: "local_export", status: "success" });
  });

  // 轮67 R67-WP1：面板内容 2762px、可视只有 698px，提示固定挂在最顶部。
  // 真机在底部点「上传当前数据」失败后量到提示 top=-221（整块在框外），
  // 用户只会认为按钮没反应。这两条钉「提示出现就把自己滚进可视区」的接线还在。
  it("失败提示出现时把它自己滚进可视区", async () => {
    const scrolled = captureScrollIntoView();
    renderPanel();

    fireEvent.change(screen.getByLabelText("Local backup password"), { target: { value: "one-pass" } });
    fireEvent.change(screen.getByLabelText("Confirm local backup password"), { target: { value: "two-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Export encrypted file" }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Backup passwords do not match"));
    // 引用必须落在提示块根节点上：挂到包裹层等于没挂（我们特意不许多套一层 div）
    expect(scrolled).toContain(screen.getByRole("alert"));
  });

  it("成功提示同样滚进可视区，且没有提示时一次都不滚", async () => {
    const scrolled = captureScrollIntoView();
    appDataBackupApi.selectAppDataBackupSaveFile.mockResolvedValue("C:\\tmp\\confscope.csbackup");
    appDataBackupApi.writeAppDataBackupFile.mockResolvedValue({
      format: "confscope.app-data-backup",
      schemaVersion: 1,
      appVersion: "1.4.2",
      sourcePlatform: "windows",
      createdAt: "2026-10-20T08:00:00.000Z",
      size: 120,
    });
    renderPanel();
    expect(scrolled).toHaveLength(0);

    fireEvent.change(screen.getByLabelText("Local backup password"), { target: { value: "backup-pass" } });
    fireEvent.change(screen.getByLabelText("Confirm local backup password"), { target: { value: "backup-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Export encrypted file" }));

    await waitFor(() => expect(document.querySelector(".test-msg.ok")).not.toBeNull());
    expect(document.querySelector(".test-msg.ok")).toHaveTextContent("Local backup exported");
    expect(scrolled).toContain(document.querySelector(".test-msg.ok"));
  });

  // ── 轮67 R67-WP4：时间与体积统一走事实源（真机量到直出 UTC ISO 与 "2097152 bytes"）──

  it("备份活动行显示本机时间，UTC ISO 原文只留在 datetime 属性里", () => {
    const iso = "2026-10-23T01:23:45.678Z";
    renderPanel({}, () => {
      localStorage.setItem(
        "cs.appDataBackup",
        JSON.stringify({
          webdav: { enabled: false, url: "", username: "", password: "", rootPath: "/confscope" },
          activities: [
            { id: "act-1", type: "local_export", status: "success", target: "C:\\tmp\\a.csbackup", message: "exported", createdAt: iso },
          ],
        })
      );
    });

    const time = screen.getByText(formatDateTime(iso, { seconds: false }));
    expect(time.tagName.toLowerCase()).toBe("time");
    expect(time.getAttribute("datetime"), "机器可读的那份得留着，别把格式化过的串塞进 datetime").toBe(iso);
    expect(time.textContent, "页面上不许再出现带 Z 带毫秒的原文").not.toContain(".678Z");
  });

  it("远端备份行按量级显示体积、按本机时间显示服务器时间", async () => {
    // WebDAV 的 Last-Modified 是 RFC1123（英文月份缩写 + GMT），原先整串直出到页面上
    const rfc1123 = "Thu, 22 Oct 2026 09:42:16 GMT";
    appDataBackupApi.listAppDataWebDAVBackups.mockResolvedValue([
      {
        name: "confscope-20261022-094216.csbackup",
        path: "/confscope/confscope-20261022-094216.csbackup",
        size: 2097152,
        modifiedAt: rfc1123,
      },
    ]);
    renderPanel();
    openBackupTab("Cloud backup");

    fireEvent.change(screen.getByLabelText("WebDAV URL"), { target: { value: "https://dav.example.com" } });
    fireEvent.change(screen.getByLabelText("WebDAV username"), { target: { value: "ops" } });
    fireEvent.change(screen.getByLabelText("WebDAV password"), { target: { value: "dav-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Save WebDAV target" }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh remote list" }));

    const meta = await screen.findByText(`${formatBytes(2097152)} · ${formatDateTime(rfc1123)}`);
    expect(meta.textContent).toBe("2.00 MB · 2026-10-22 17:42:16");
    expect(meta.textContent).not.toMatch(/2097152|GMT/);
  });

  it("备份包摘要里的创建时间同样走时间事实源", async () => {
    const restored = backupPayload("summary-time");
    appDataBackupApi.selectAppDataBackupOpenFile.mockResolvedValue("C:\\tmp\\restore.csbackup");
    appDataBackupApi.readAppDataBackupFile.mockResolvedValue({
      plaintextJson: JSON.stringify(restored),
      summary: {
        format: "confscope.app-data-backup",
        schemaVersion: 1,
        appVersion: "1.4.2",
        sourcePlatform: "windows",
        createdAt: restored.createdAt,
        size: 120,
      },
    });
    renderPanel();

    fireEvent.click(screen.getByRole("button", { name: "Choose local backup" }));
    await waitFor(() => expect(screen.getByText("C:\\tmp\\restore.csbackup")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Restore password"), { target: { value: "restore-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview local backup" }));

    expect(await screen.findByText(`Created: ${formatDateTime("2026-07-07T08:00:00.000Z")}`)).toBeInTheDocument();
  });

  it("marks required backup inputs with accessible red asterisks and aria-required; optional WebDAV fields stay unmarked; required hint shown", async () => {
    renderPanel();
    expect(screen.getByText(/Fields marked \* are required/)).toBeInTheDocument();
    const labelRootFor = (input: HTMLElement): HTMLElement => {
      const labelledBy = input.getAttribute("aria-labelledby");
      const root = labelledBy ? document.getElementById(labelledBy) : input.closest("label");
      expect(root, "input 缺少 label 关联").toBeTruthy();
      const markRoot = (root as HTMLElement).closest(".pwd-label") ?? (root as HTMLElement).closest("label") ?? root;
      return markRoot as HTMLElement;
    };
    const localRequiredFields: Array<[string, string | null]> = [
      ["Backup encryption password", "app-data-saved-backup-password"],
      ["Confirm backup encryption password", "app-data-saved-backup-password-confirm"],
      ["Local backup password", "app-data-local-backup-password"],
      ["Confirm local backup password", "app-data-local-backup-password-confirm"],
      ["Restore password", "app-data-restore-password"],
    ];
    const assertRequired = (fields: Array<[string, string | null]>) => {
      for (const [label, name] of fields) {
        const input = (
          name ? document.querySelector<HTMLInputElement>(`input[name="${name}"]`) : screen.getByLabelText(label)
        ) as HTMLInputElement;
        expect(input, `${label} 输入框不存在`).toBeTruthy();
        expect(input.getAttribute("aria-required"), `${label} 缺 aria-required`).toBe("true");
        expect(input.hasAttribute("aria-invalid")).toBe(false);
        const mark = labelRootFor(input).querySelector<HTMLElement>(".field-required-mark");
        expect(mark, `${label} 缺红色 *`).toBeTruthy();
        expect(mark!.textContent).toBe("*");
        expect(mark!.getAttribute("aria-hidden")).toBe("true");
        expect(mark!.classList.contains("required-mark")).toBe(true);
      }
    };
    assertRequired(localRequiredFields);
    const fileLabel = document.querySelector<HTMLElement>(".app-data-backup-required-label");
    expect(fileLabel).toBeTruthy();
    expect(fileLabel!.textContent).toContain("Backup file");
    expect(fileLabel!.querySelector(".field-required-mark")!.textContent).toBe("*");
    // 本地 tab：主密码×2 + 本地导出×2 + 恢复密码 + 备份文件
    expect(document.querySelectorAll(".field-required-mark")).toHaveLength(6);

    // 空值提交仍显示原 validator 错误，不启用原生校验弹窗
    fireEvent.click(screen.getByRole("button", { name: "Save password" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Backup password is required");
    expect(document.querySelectorAll(".field-required-mark")).toHaveLength(6);

    openBackupTab("Cloud backup");
    assertRequired([
      ["WebDAV URL", null],
      ["WebDAV backup password", "app-data-webdav-backup-password"],
      ["Remote restore password", "app-data-remote-restore-password"],
    ]);
    for (const label of ["WebDAV username", "WebDAV password", "Remote folder"]) {
      const input = screen.getByLabelText(label) as HTMLInputElement;
      expect(input.hasAttribute("aria-required"), `${label} 是可选字段，不应 aria-required`).toBe(false);
      expect(labelRootFor(input).querySelector(".field-required-mark"), `${label} 是可选字段，不应有 *`).toBeNull();
    }
    // 云端 tab：共享主密码×2 + WebDAV 地址 + 备份密码 + 远端恢复密码
    expect(document.querySelectorAll(".field-required-mark")).toHaveLength(5);
  });

  it("auto backup switch stays disabled until a password is saved; enabling runs an immediate backup, shows activity/list, and disabling keeps backups", async () => {
    let autoEntries: Array<{ name: string; path: string; size: number; createdAt: string }> = [];
    appDataBackupApi.listAppDataAutoBackups.mockImplementation(async () => autoEntries);
    credentialSecrets.saveAppDataBackupPassword.mockResolvedValue(storedBackupPointer);
    credentialSecrets.resolveAppDataBackupPassword.mockResolvedValue("saved-vault-pass");
    appDataBackupApi.createAppDataAutoBackup.mockResolvedValue({
      summary: {
        format: "confscope.app-data-backup",
        schemaVersion: 1,
        appVersion: "1.4.2",
        sourcePlatform: "windows",
        createdAt: "2026-12-28T12:00:00.000Z",
        size: 2048,
      },
      path: "C:\\recovery\\auto-backups\\auto-one.csbackup",
      name: "auto-one.csbackup",
      retention: 10,
    });
    const onActivitiesChange = vi.fn();
    renderPanel({ onActivitiesChange });
    const autoSwitch = () => screen.getByRole("switch", { name: "Back up automatically after configuration changes" }) as HTMLInputElement;
    await waitFor(() => expect(document.querySelector(".app-data-backup-auto-recent")!.getAttribute("aria-busy")).toBe("false"));
    expect(autoSwitch().disabled).toBe(true);
    expect(autoSwitch().checked).toBe(false);
    expect(screen.getByText("Save a backup encryption password before enabling automatic backup.")).toBeInTheDocument();
    expect(screen.getByText("No automatic backups yet")).toBeInTheDocument();
    expect((screen.getByRole("button", { name: "Back up now" }) as HTMLButtonElement).disabled).toBe(true);

    const savedInputs = document.querySelectorAll<HTMLInputElement>(".app-data-backup-password-settings input");
    fireEvent.change(savedInputs[0]!, { target: { value: "saved-vault-pass" } });
    fireEvent.change(savedInputs[1]!, { target: { value: "saved-vault-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Save password" }));
    await waitFor(() => expect(credentialSecrets.saveAppDataBackupPassword).toHaveBeenCalledWith("saved-vault-pass"));
    await waitFor(() => expect(autoSwitch().disabled).toBe(false));
    expect(autoSwitch().checked).toBe(false);
    expect(loadAppDataBackupState().autoBackupEnabled).toBe(false);

    autoEntries = [
      {
        name: "auto-one.csbackup",
        path: "C:\\recovery\\auto-backups\\auto-one.csbackup",
        size: 2048,
        createdAt: "2026-12-28T12:00:00.000Z",
      },
    ];
    fireEvent.click(autoSwitch());
    await waitFor(() => expect(appDataBackupApi.createAppDataAutoBackup).toHaveBeenCalledTimes(1));
    const [plaintextJson, password, meta] = appDataBackupApi.createAppDataAutoBackup.mock.calls[0] as [
      string,
      string,
      { appVersion: string; sourcePlatform: string },
    ];
    expect(password).toBe("saved-vault-pass");
    expect(JSON.parse(plaintextJson).schemaVersion).toBe(1);
    expect(meta).toMatchObject({ appVersion: "1.4.2", sourcePlatform: "windows" });
    await waitFor(() => expect(autoSwitch().checked).toBe(true));
    await waitFor(() => expect(document.querySelectorAll(".app-data-backup-auto-item")).toHaveLength(1));
    expect(screen.getByText("auto-one.csbackup")).toBeInTheDocument();
    expect(screen.getByText("1 total")).toBeInTheDocument();
    expect(document.querySelector(".app-data-backup-auto-item strong")!.getAttribute("title")).toBe(
      "C:\\recovery\\auto-backups\\auto-one.csbackup"
    );
    const state = loadAppDataBackupState();
    expect(state.autoBackupEnabled).toBe(true);
    expect(state.activities[0]).toMatchObject({
      type: "auto_backup",
      status: "success",
      target: "C:\\recovery\\auto-backups\\auto-one.csbackup",
    });
    expect(state.activities[0]!.message).toContain("auto-one.csbackup");
    expect(onActivitiesChange).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ type: "auto_backup", status: "success" })])
    );
    expect(screen.getByText("Automatic backup enabled and a backup was created.")).toBeInTheDocument();
    expect(within(document.querySelector(".app-data-backup-activities") as HTMLElement).getByText("Automatic backup")).toBeInTheDocument();
    expect(localStorage.getItem("cs.appDataBackup")).not.toContain("saved-vault-pass");

    fireEvent.click(autoSwitch());
    await waitFor(() => expect(autoSwitch().checked).toBe(false));
    expect(loadAppDataBackupState().autoBackupEnabled).toBe(false);
    expect(screen.getByText("Automatic backup disabled. Existing automatic backups are kept.")).toBeInTheDocument();
    expect(document.querySelectorAll(".app-data-backup-auto-item")).toHaveLength(1);
    expect(appDataBackupApi.createAppDataAutoBackup).toHaveBeenCalledTimes(1);
  });

  it("clearing the saved backup password automatically disables auto backup and explains it", async () => {
    credentialSecrets.deleteStoredSecret.mockResolvedValue(undefined);
    renderPanel({}, () => {
      localStorage.setItem(
        "cs.appDataBackup",
        JSON.stringify({
          webdav: {},
          backupPasswordSecretRef: storedBackupPointer,
          autoBackupEnabled: true,
          activities: [],
        })
      );
    });
    const autoSwitch = () => screen.getByRole("switch", { name: "Back up automatically after configuration changes" }) as HTMLInputElement;
    await waitFor(() => expect(autoSwitch().checked).toBe(true));
    expect(autoSwitch().disabled).toBe(false);
    expect(screen.getByText("Enabled. Configuration changes will be backed up automatically (latest 10 kept).")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear saved password" }));
    await waitFor(() => expect(credentialSecrets.deleteStoredSecret).toHaveBeenCalledWith(storedBackupPointer));
    await waitFor(() => expect(autoSwitch().disabled).toBe(true));
    expect(autoSwitch().checked).toBe(false);
    const state = loadAppDataBackupState();
    expect(state.backupPasswordSecretRef).toBeUndefined();
    expect(state.autoBackupEnabled).toBe(false);
    expect(screen.getByText("Saved backup encryption password cleared; automatic backup disabled.")).toBeInTheDocument();
    expect(screen.getByText("Save a backup encryption password before enabling automatic backup.")).toBeInTheDocument();
  });

  it("lists recent automatic backups with count, time, size and path title; read failures stay low-key and do not block the form", async () => {
    const entries = Array.from({ length: 4 }, (_, index) => ({
      name: `auto-${index + 1}.csbackup`,
      path: `C:\\recovery\\auto-backups\\auto-${index + 1}.csbackup`,
      size: 1536 + index,
      createdAt: `2026-12-28T12:0${4 - index}:00.000Z`,
    }));
    appDataBackupApi.listAppDataAutoBackups.mockResolvedValue(entries);
    const first = renderPanel();
    await waitFor(() => expect(document.querySelectorAll(".app-data-backup-auto-item")).toHaveLength(3));
    expect(screen.getByText("4 total")).toBeInTheDocument();
    const list = screen.getByRole("list", { name: "Recent automatic backups list" });
    expect(list).toBeInTheDocument();
    const items = Array.from(document.querySelectorAll<HTMLElement>(".app-data-backup-auto-item"));
    expect(items[0]!.textContent).toContain("auto-1.csbackup");
    expect(items[0]!.textContent).toContain(formatBytes(1536));
    expect(items[0]!.querySelector("time")!.getAttribute("datetime")).toBe("2026-12-28T12:04:00.000Z");
    expect(items[0]!.querySelector("strong")!.getAttribute("title")).toBe("C:\\recovery\\auto-backups\\auto-1.csbackup");
    first.unmount();

    appDataBackupApi.listAppDataAutoBackups.mockReset();
    appDataBackupApi.listAppDataAutoBackups.mockRejectedValueOnce(new Error("list failed"));
    renderPanel();
    expect(await screen.findByText("Unable to read automatic backups: list failed")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Save password" })).toBeInTheDocument();
  });

  it("saved backup password makes operation passwords optional (no red star / aria-required), shows reuse placeholders, and blank local export/upload/preview reuse it", async () => {
    credentialSecrets.resolveAppDataBackupPassword.mockResolvedValue("reuse-saved-pass");
    appDataBackupApi.selectAppDataBackupSaveFile.mockResolvedValue("C:\\tmp\\reuse.csbackup");
    appDataBackupApi.writeAppDataBackupFile.mockResolvedValue({
      format: "confscope.app-data-backup",
      schemaVersion: 1,
      appVersion: "1.4.2",
      sourcePlatform: "windows",
      createdAt: "2026-12-28T12:00:00.000Z",
      size: 120,
    });
    appDataBackupApi.uploadAppDataWebDAVBackup.mockResolvedValue({
      name: "remote.csbackup",
      path: "/confscope/remote.csbackup",
      size: 120,
      modifiedAt: "2026-12-28T12:00:00.000Z",
    });
    const restored = backupPayload("reuse-restored");
    appDataBackupApi.selectAppDataBackupOpenFile.mockResolvedValue("C:\\tmp\\restore.csbackup");
    appDataBackupApi.readAppDataBackupFile.mockResolvedValue({
      plaintextJson: JSON.stringify(restored),
      summary: {
        format: "confscope.app-data-backup",
        schemaVersion: 1,
        appVersion: "1.4.2",
        sourcePlatform: "windows",
        createdAt: restored.createdAt,
        size: 120,
      },
    });
    renderPanel({}, () => {
      localStorage.setItem(
        "cs.appDataBackup",
        JSON.stringify({
          webdav: {},
          backupPasswordSecretRef: storedBackupPointer,
          autoBackupEnabled: false,
          activities: [],
        })
      );
    });
    await waitFor(() => expect(document.querySelector(".app-data-backup-auto-recent")!.getAttribute("aria-busy")).toBe("false"));

    // 设置/更新主密码本身仍需输入并确认：保持必填
    for (const name of ["app-data-saved-backup-password", "app-data-saved-backup-password-confirm"]) {
      const input = document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
      expect(input.getAttribute("aria-required")).toBe("true");
      expect(input.closest(".field")!.querySelector(".field-required-mark")).toBeTruthy();
    }
    for (const [name, label] of [
      ["app-data-local-backup-password", "Local backup password"],
      ["app-data-local-backup-password-confirm", "Confirm local backup password"],
      ["app-data-restore-password", "Restore password"],
    ] as const) {
      const input = document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
      expect(input.hasAttribute("aria-required"), `${label} 已保存密码时应可选`).toBe(false);
      const caption = document.getElementById(input.getAttribute("aria-labelledby")!)!;
      expect(caption.textContent).toBe(label);
      expect(input.closest(".field")!.querySelector(".field-required-mark")).toBeNull();
      expect(input.placeholder).toBe("Leave blank to use the saved password");
    }
    // 本地 tab：主密码×2 + 备份文件；本地操作密码均无星号
    expect(document.querySelectorAll(".field-required-mark")).toHaveLength(3);

    fireEvent.click(screen.getByRole("button", { name: "Export encrypted file" }));
    await waitFor(() => expect(appDataBackupApi.writeAppDataBackupFile).toHaveBeenCalled());
    expect(appDataBackupApi.writeAppDataBackupFile.mock.calls[0]![2]).toBe("reuse-saved-pass");

    openBackupTab("Cloud backup");
    for (const [name, label] of [
      ["app-data-webdav-backup-password", "WebDAV backup password"],
      ["app-data-remote-restore-password", "Remote restore password"],
    ] as const) {
      const input = document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
      expect(input.hasAttribute("aria-required"), `${label} 已保存密码时应可选`).toBe(false);
      const caption = document.getElementById(input.getAttribute("aria-labelledby")!)!;
      expect(caption.textContent).toBe(label);
      expect(input.closest(".field")!.querySelector(".field-required-mark")).toBeNull();
      expect(input.placeholder).toBe("Leave blank to use the saved password");
    }
    const webdavUrl = screen.getByLabelText("WebDAV URL") as HTMLInputElement;
    expect(webdavUrl.getAttribute("aria-required")).toBe("true");
    expect(webdavUrl.closest("label")!.querySelector(".field-required-mark")).toBeTruthy();
    // 云端 tab：共享主密码×2 + WebDAV URL；云端操作密码均无星号
    expect(document.querySelectorAll(".field-required-mark")).toHaveLength(3);
    fireEvent.change(webdavUrl, { target: { value: "https://dav.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Upload current data" }));
    await waitFor(() => expect(appDataBackupApi.uploadAppDataWebDAVBackup).toHaveBeenCalled());
    expect(appDataBackupApi.uploadAppDataWebDAVBackup.mock.calls[0]![2]).toBe("reuse-saved-pass");

    openBackupTab("Local backup");
    fireEvent.click(screen.getByRole("button", { name: "Choose local backup" }));
    await waitFor(() => expect(screen.getByText("C:\\tmp\\restore.csbackup")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Preview local backup" }));
    await waitFor(() => expect(appDataBackupApi.readAppDataBackupFile).toHaveBeenCalled());
    expect(appDataBackupApi.readAppDataBackupFile.mock.calls[0]![1]).toBe("reuse-saved-pass");
  });

  it("manual auto backup failure shows an error and failure activity but keeps auto backup enabled for later changes", async () => {
    credentialSecrets.resolveAppDataBackupPassword.mockResolvedValue("saved-vault-pass");
    appDataBackupApi.createAppDataAutoBackup.mockRejectedValueOnce(new Error("disk full"));
    renderPanel({}, () => {
      localStorage.setItem(
        "cs.appDataBackup",
        JSON.stringify({
          webdav: {},
          backupPasswordSecretRef: storedBackupPointer,
          autoBackupEnabled: true,
          activities: [],
        })
      );
    });
    const autoSwitch = () => screen.getByRole("switch", { name: "Back up automatically after configuration changes" }) as HTMLInputElement;
    await waitFor(() => expect(autoSwitch().checked).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("disk full");
    await waitFor(() => expect(document.querySelector(".app-data-backup-auto-now")!.hasAttribute("disabled")).toBe(false));
    expect(autoSwitch().checked).toBe(true);
    expect(loadAppDataBackupState().autoBackupEnabled).toBe(true);
    expect(loadAppDataBackupState().activities[0]).toMatchObject({ type: "auto_backup", status: "failure", target: "auto-backups" });
    expect(loadAppDataBackupState().activities[0]!.message).toContain("disk full");
    expect(localStorage.getItem("cs.appDataBackup")).not.toContain("vault-saved-password");
  });

  it("defaults to the Local backup tab with complete tab/tabpanel aria wiring and mutually exclusive panels; shared card and activities stay visible", () => {
    renderPanel();
    expect(screen.getByRole("tablist", { name: "Backup type" })).toBeInTheDocument();
    const localTab = screen.getByRole("tab", { name: "Local backup" });
    const cloudTab = screen.getByRole("tab", { name: "Cloud backup" });
    expect(localTab).toHaveAttribute("type", "button");
    expect(localTab).toHaveAttribute("id", "app-data-backup-tab-local");
    expect(localTab).toHaveAttribute("aria-selected", "true");
    expect(localTab).toHaveAttribute("aria-controls", "app-data-backup-tabpanel-local");
    expect(localTab).toHaveAttribute("tabindex", "0");
    expect(cloudTab).toHaveAttribute("type", "button");
    expect(cloudTab).toHaveAttribute("id", "app-data-backup-tab-cloud");
    expect(cloudTab).toHaveAttribute("aria-selected", "false");
    expect(cloudTab).toHaveAttribute("aria-controls", "app-data-backup-tabpanel-cloud");
    expect(cloudTab).toHaveAttribute("tabindex", "-1");

    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    const localPanel = screen.getByRole("tabpanel");
    expect(localPanel).toHaveAttribute("id", "app-data-backup-tabpanel-local");
    expect(localPanel).toHaveAttribute("aria-labelledby", "app-data-backup-tab-local");
    expect(localPanel).toHaveAttribute("tabindex", "0");
    expect(localPanel.className).toContain("is-enter-forward");
    expect(within(localPanel).getByRole("region", { name: "Local backups" })).toBeInTheDocument();
    expect(within(localPanel).getByRole("region", { name: "Automatic backup" })).toBeInTheDocument();
    expect(screen.queryByLabelText("WebDAV URL")).toBeNull();
    const passwordCard = document.querySelector<HTMLElement>(".app-data-backup-password-settings");
    expect(passwordCard).toBeTruthy();
    expect(localPanel.contains(passwordCard)).toBe(false);
    expect(screen.getByRole("region", { name: "Recent app backup activity" })).toBeInTheDocument();

    openBackupTab("Cloud backup");
    expect(localTab).toHaveAttribute("aria-selected", "false");
    expect(localTab).toHaveAttribute("tabindex", "-1");
    expect(cloudTab).toHaveAttribute("aria-selected", "true");
    expect(cloudTab).toHaveAttribute("tabindex", "0");
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    const cloudPanel = screen.getByRole("tabpanel");
    expect(cloudPanel).toHaveAttribute("id", "app-data-backup-tabpanel-cloud");
    expect(cloudPanel).toHaveAttribute("aria-labelledby", "app-data-backup-tab-cloud");
    expect(cloudPanel).toHaveAttribute("tabindex", "0");
    expect(cloudPanel.className).toContain("is-enter-forward");
    expect(within(cloudPanel).getByRole("region", { name: "Cloud backups" })).toBeInTheDocument();
    expect(within(cloudPanel).getByLabelText("WebDAV URL")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Local backups" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Automatic backup" })).toBeNull();
    expect(screen.queryByLabelText("Local backup password")).toBeNull();
    expect(document.querySelector<HTMLElement>(".app-data-backup-password-settings")).toBeTruthy();
    expect(cloudPanel.contains(document.querySelector<HTMLElement>(".app-data-backup-password-settings"))).toBe(false);
    expect(screen.getByRole("region", { name: "Recent app backup activity" })).toBeInTheDocument();

    openBackupTab("Local backup");
    const backPanel = screen.getByRole("tabpanel");
    expect(backPanel).toHaveAttribute("id", "app-data-backup-tabpanel-local");
    expect(backPanel.className).toContain("is-enter-backward");
    expect(localTab).toHaveAttribute("aria-selected", "true");
    expect(cloudTab).toHaveAttribute("aria-selected", "false");
    expect(within(backPanel).getByRole("region", { name: "Local backups" })).toBeInTheDocument();
    expect(screen.queryByLabelText("WebDAV URL")).toBeNull();
  });

  it("supports roving focus and keyboard ArrowLeft/ArrowRight cycling, Home/End on tabs without triggering backups or network calls", () => {
    renderPanel();
    const localTab = screen.getByRole("tab", { name: "Local backup" });
    const cloudTab = screen.getByRole("tab", { name: "Cloud backup" });
    localTab.focus();
    expect(document.activeElement).toBe(localTab);

    fireEvent.keyDown(localTab, { key: "ArrowRight" });
    expect(cloudTab).toHaveAttribute("aria-selected", "true");
    expect(cloudTab).toHaveAttribute("tabindex", "0");
    expect(localTab).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toBe(cloudTab);
    expect(screen.getByRole("tabpanel")).toHaveAttribute("id", "app-data-backup-tabpanel-cloud");

    fireEvent.keyDown(cloudTab, { key: "ArrowRight" });
    expect(localTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(localTab);

    fireEvent.keyDown(localTab, { key: "ArrowLeft" });
    expect(cloudTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(cloudTab);

    fireEvent.keyDown(cloudTab, { key: "Home" });
    expect(localTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(localTab);

    fireEvent.keyDown(localTab, { key: "End" });
    expect(cloudTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(cloudTab);
    expect(screen.getByRole("tabpanel")).toHaveAttribute("id", "app-data-backup-tabpanel-cloud");

    expect(appDataBackupApi.createAppDataAutoBackup).not.toHaveBeenCalled();
    expect(appDataBackupApi.writeAppDataBackupFile).not.toHaveBeenCalled();
    expect(appDataBackupApi.selectAppDataBackupSaveFile).not.toHaveBeenCalled();
    expect(appDataBackupApi.listAppDataWebDAVBackups).not.toHaveBeenCalled();
    expect(appDataBackupApi.uploadAppDataWebDAVBackup).not.toHaveBeenCalled();
  });

  it("keeps local/cloud drafts, auto state and remote list across tab switches without triggering saves/backups/network", async () => {
    appDataBackupApi.listAppDataAutoBackups.mockResolvedValue([
      {
        name: "auto-existing.csbackup",
        path: "C:\\auto\\auto-existing.csbackup",
        size: 1024,
        createdAt: "2026-12-28T12:00:00.000Z",
      },
    ]);
    appDataBackupApi.listAppDataWebDAVBackups.mockResolvedValue([
      { name: "remote.csbackup", path: "/confscope/remote.csbackup", size: 120, modifiedAt: "2026-12-28T12:00:00.000Z" },
    ]);
    appDataBackupApi.selectAppDataBackupOpenFile.mockResolvedValue("C:\\tmp\\draft-restore.csbackup");
    renderPanel({}, () => {
      localStorage.setItem(
        "cs.appDataBackup",
        JSON.stringify({
          webdav: {},
          backupPasswordSecretRef: storedBackupPointer,
          autoBackupEnabled: true,
          activities: [],
        })
      );
    });
    await waitFor(() => expect(document.querySelectorAll(".app-data-backup-auto-item")).toHaveLength(1));
    const autoSwitch = screen.getByRole("switch", { name: "Back up automatically after configuration changes" }) as HTMLInputElement;
    expect(autoSwitch.checked).toBe(true);

    fireEvent.change(screen.getByLabelText("Local backup password"), { target: { value: "draft-local-pass" } });
    fireEvent.change(screen.getByLabelText("Confirm local backup password"), { target: { value: "draft-local-confirm" } });
    fireEvent.change(screen.getByLabelText("Restore password"), { target: { value: "draft-restore-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose local backup" }));
    await waitFor(() => expect(screen.getByText("C:\\tmp\\draft-restore.csbackup")).toBeInTheDocument());

    openBackupTab("Cloud backup");
    expect(screen.queryByRole("switch", { name: "Back up automatically after configuration changes" })).toBeNull();
    fireEvent.change(screen.getByLabelText("WebDAV URL"), { target: { value: "https://draft.example.com" } });
    fireEvent.change(screen.getByLabelText("WebDAV username"), { target: { value: "draft-user" } });
    fireEvent.change(screen.getByLabelText("WebDAV password"), { target: { value: "dav-draft-pass" } });
    fireEvent.change(screen.getByLabelText("Remote folder"), { target: { value: "draft-root" } });
    fireEvent.change(screen.getByLabelText("WebDAV backup password"), { target: { value: "draft-webdav-backup-pass" } });
    fireEvent.change(screen.getByLabelText("Remote restore password"), { target: { value: "draft-remote-restore-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh remote list" }));
    await screen.findByText("remote.csbackup");

    const callsBeforeSwitching = {
      createAuto: appDataBackupApi.createAppDataAutoBackup.mock.calls.length,
      write: appDataBackupApi.writeAppDataBackupFile.mock.calls.length,
      selectSave: appDataBackupApi.selectAppDataBackupSaveFile.mock.calls.length,
      upload: appDataBackupApi.uploadAppDataWebDAVBackup.mock.calls.length,
      test: appDataBackupApi.testAppDataWebDAV.mock.calls.length,
      listRemote: appDataBackupApi.listAppDataWebDAVBackups.mock.calls.length,
      listAuto: appDataBackupApi.listAppDataAutoBackups.mock.calls.length,
    };

    openBackupTab("Local backup");
    expect(document.querySelector<HTMLInputElement>('input[name="app-data-local-backup-password"]')!.value).toBe("draft-local-pass");
    expect(document.querySelector<HTMLInputElement>('input[name="app-data-local-backup-password-confirm"]')!.value).toBe(
      "draft-local-confirm"
    );
    expect(document.querySelector<HTMLInputElement>('input[name="app-data-restore-password"]')!.value).toBe("draft-restore-pass");
    expect(screen.getByText("C:\\tmp\\draft-restore.csbackup")).toBeInTheDocument();
    expect((screen.getByRole("switch", { name: "Back up automatically after configuration changes" }) as HTMLInputElement).checked).toBe(
      true
    );
    expect(document.querySelectorAll(".app-data-backup-auto-item")).toHaveLength(1);
    expect(screen.queryByLabelText("WebDAV URL")).toBeNull();

    openBackupTab("Cloud backup");
    expect((screen.getByLabelText("WebDAV URL") as HTMLInputElement).value).toBe("https://draft.example.com");
    expect((screen.getByLabelText("WebDAV username") as HTMLInputElement).value).toBe("draft-user");
    expect(document.querySelector<HTMLInputElement>('input[name="app-data-webdav-login-password"]')!.value).toBe("dav-draft-pass");
    expect((screen.getByLabelText("Remote folder") as HTMLInputElement).value).toBe("draft-root");
    expect(document.querySelector<HTMLInputElement>('input[name="app-data-webdav-backup-password"]')!.value).toBe(
      "draft-webdav-backup-pass"
    );
    expect(document.querySelector<HTMLInputElement>('input[name="app-data-remote-restore-password"]')!.value).toBe(
      "draft-remote-restore-pass"
    );
    expect(screen.getByText("remote.csbackup")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Automatic backup" })).toBeNull();

    expect({
      createAuto: appDataBackupApi.createAppDataAutoBackup.mock.calls.length,
      write: appDataBackupApi.writeAppDataBackupFile.mock.calls.length,
      selectSave: appDataBackupApi.selectAppDataBackupSaveFile.mock.calls.length,
      upload: appDataBackupApi.uploadAppDataWebDAVBackup.mock.calls.length,
      test: appDataBackupApi.testAppDataWebDAV.mock.calls.length,
      listRemote: appDataBackupApi.listAppDataWebDAVBackups.mock.calls.length,
      listAuto: appDataBackupApi.listAppDataAutoBackups.mock.calls.length,
    }).toEqual(callsBeforeSwitching);
  });

  it("keeps a local restore preview confirmation in the Local tab only, preserving it across tab switches", async () => {
    const restored = backupPayload("tab-local-preview");
    appDataBackupApi.selectAppDataBackupOpenFile.mockResolvedValue("C:\\tmp\\local-preview.csbackup");
    appDataBackupApi.readAppDataBackupFile.mockResolvedValue({
      plaintextJson: JSON.stringify(restored),
      summary: {
        format: "confscope.app-data-backup",
        schemaVersion: 1,
        appVersion: "1.4.2",
        sourcePlatform: "windows",
        createdAt: restored.createdAt,
        size: 120,
      },
    });
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Choose local backup" }));
    await waitFor(() => expect(screen.getByText("C:\\tmp\\local-preview.csbackup")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Restore password"), { target: { value: "local-preview-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview local backup" }));
    const confirm = await screen.findByRole("region", { name: "Restore confirmation" });
    expect(screen.getByRole("tabpanel").contains(confirm)).toBe(true);
    expect(within(confirm).getByRole("button", { name: "Restore this backup" })).toBeInTheDocument();

    openBackupTab("Cloud backup");
    expect(screen.queryByRole("region", { name: "Restore confirmation" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Restore this backup" })).toBeNull();
    expect(screen.queryByText("Connections: 1")).toBeNull();

    openBackupTab("Local backup");
    const restoredConfirm = screen.getByRole("region", { name: "Restore confirmation" });
    expect(screen.getByRole("tabpanel").contains(restoredConfirm)).toBe(true);
    expect(within(restoredConfirm).getByRole("button", { name: "Restore this backup" })).toBeInTheDocument();
    expect(within(restoredConfirm).getByText("Connections: 1")).toBeInTheDocument();
  });

  it("keeps a cloud restore preview confirmation in the Cloud tab only, preserving it across tab switches", async () => {
    const remotePayload = backupPayload("tab-cloud-preview");
    appDataBackupApi.listAppDataWebDAVBackups.mockResolvedValue([
      { name: "remote.csbackup", path: "/confscope/remote.csbackup", size: 120, modifiedAt: "2026-12-28T12:00:00.000Z" },
    ]);
    appDataBackupApi.downloadAppDataWebDAVBackup.mockResolvedValue({
      plaintextJson: JSON.stringify(remotePayload),
      summary: {
        format: "confscope.app-data-backup",
        schemaVersion: 1,
        appVersion: "1.4.2",
        sourcePlatform: "windows",
        createdAt: remotePayload.createdAt,
        size: 120,
      },
    });
    renderPanel();
    openBackupTab("Cloud backup");
    fireEvent.change(screen.getByLabelText("WebDAV URL"), { target: { value: "https://dav.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh remote list" }));
    await screen.findByText("remote.csbackup");
    fireEvent.change(screen.getByLabelText("Remote restore password"), { target: { value: "cloud-preview-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview remote.csbackup" }));
    const confirm = await screen.findByRole("region", { name: "Restore confirmation" });
    expect(screen.getByRole("tabpanel").contains(confirm)).toBe(true);
    expect(within(confirm).getByRole("button", { name: "Restore this backup" })).toBeInTheDocument();

    openBackupTab("Local backup");
    expect(screen.queryByRole("region", { name: "Restore confirmation" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Restore this backup" })).toBeNull();

    openBackupTab("Cloud backup");
    const restoredConfirm = screen.getByRole("region", { name: "Restore confirmation" });
    expect(screen.getByRole("tabpanel").contains(restoredConfirm)).toBe(true);
    expect(within(restoredConfirm).getByRole("button", { name: "Restore this backup" })).toBeInTheDocument();
    expect(within(restoredConfirm).getByText("Connections: 1")).toBeInTheDocument();
  });

  it("allows switching tabs while a local export is busy without interrupting it; completion still reports status", async () => {
    appDataBackupApi.writeAppDataBackupFile.mockResolvedValue({
      format: "confscope.app-data-backup",
      schemaVersion: 1,
      appVersion: "1.4.2",
      sourcePlatform: "windows",
      createdAt: "2026-12-28T12:00:00.000Z",
      size: 120,
    });
    let resolveSave!: (path: string) => void;
    appDataBackupApi.selectAppDataBackupSaveFile.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveSave = resolve;
        })
    );
    renderPanel();
    fireEvent.change(screen.getByLabelText("Local backup password"), { target: { value: "busy-pass" } });
    fireEvent.change(screen.getByLabelText("Confirm local backup password"), { target: { value: "busy-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Export encrypted file" }));
    await waitFor(() => expect(resolveSave).toBeTruthy());
    expect(appDataBackupApi.selectAppDataBackupSaveFile).toHaveBeenCalledTimes(1);

    openBackupTab("Cloud backup");
    expect(screen.getByRole("tab", { name: "Cloud backup" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel")).toHaveAttribute("id", "app-data-backup-tabpanel-cloud");
    expect(screen.queryByRole("button", { name: /Exporting/ })).toBeNull();

    resolveSave("C:\\tmp\\busy-export.csbackup");
    await waitFor(() => expect(appDataBackupApi.writeAppDataBackupFile).toHaveBeenCalledTimes(1));
    expect(appDataBackupApi.writeAppDataBackupFile.mock.calls[0]![0]).toBe("C:\\tmp\\busy-export.csbackup");
    await waitFor(() => expect(document.querySelector(".test-msg.ok")).toHaveTextContent("Local backup exported"));
    expect(screen.getByRole("tabpanel")).toHaveAttribute("id", "app-data-backup-tabpanel-cloud");

    openBackupTab("Local backup");
    expect(screen.getByRole("button", { name: "Export encrypted file" })).toBeEnabled();
  });

  it("shared password card works from the Cloud tab and saving there unlocks the auto backup switch in the Local tab", async () => {
    credentialSecrets.saveAppDataBackupPassword.mockResolvedValue(storedBackupPointer);
    renderPanel();
    openBackupTab("Cloud backup");
    const passwordCard = document.querySelector<HTMLElement>(".app-data-backup-password-settings")!;
    const savedInputs = passwordCard.querySelectorAll<HTMLInputElement>("input");
    fireEvent.change(savedInputs[0]!, { target: { value: "cloud-saved-pass" } });
    fireEvent.change(savedInputs[1]!, { target: { value: "cloud-saved-pass" } });
    fireEvent.click(within(passwordCard).getByRole("button", { name: "Save password" }));
    await waitFor(() => expect(credentialSecrets.saveAppDataBackupPassword).toHaveBeenCalledWith("cloud-saved-pass"));
    expect(loadAppDataBackupState().backupPasswordSecretRef).toEqual(storedBackupPointer);
    expect(screen.getByRole("tab", { name: "Cloud backup" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("switch", { name: "Back up automatically after configuration changes" })).toBeNull();

    openBackupTab("Local backup");
    const autoSwitch = screen.getByRole("switch", { name: "Back up automatically after configuration changes" }) as HTMLInputElement;
    expect(autoSwitch.disabled).toBe(false);
    expect(autoSwitch.checked).toBe(false);
    openBackupTab("Cloud backup");
    expect(document.querySelector<HTMLElement>(".app-data-backup-password-settings")).toBeTruthy();
    expect(
      within(document.querySelector<HTMLElement>(".app-data-backup-password-settings")!).getByRole("button", {
        name: "Clear saved password",
      })
    ).toBeInTheDocument();
  });

  it("ships tab enter animations and explicit reduced-motion disabling for tab/panel animation, transform and transition", () => {
    const css = readFileSync(join(process.cwd(), "src/styles.css"), "utf8");
    expect(css).toContain("@keyframes backup-tab-enter-forward");
    expect(css).toContain("@keyframes backup-tab-enter-backward");
    expect(css).toContain(".app-data-backup-tabpanel.is-enter-forward");
    expect(css).toContain(".app-data-backup-tabpanel.is-enter-backward");
    expect(css).toContain("animation: backup-tab-enter-forward 190ms ease-out both;");
    expect(css).toContain("animation: backup-tab-enter-backward 190ms ease-out both;");
    const mediaAt = css.indexOf("@media (prefers-reduced-motion: reduce)");
    expect(mediaAt).toBeGreaterThan(-1);
    const reduced = css.slice(mediaAt);
    expect(reduced).toContain(".app-data-backup-tab,");
    expect(reduced).toContain(".app-data-backup-tabpanel.is-enter-forward");
    expect(reduced).toContain(".app-data-backup-tabpanel.is-enter-backward");
    expect(reduced).toContain("animation: none !important;");
    expect(reduced).toContain("transform: none !important;");
    expect(reduced).toContain("transition: none !important;");
  });
});
