import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAppDataBackupActivities,
  loadAppDataBackupState,
  recordAppDataBackupActivity,
  saveAppDataBackupState,
  updateAppDataAutoBackupEnabled,
  updateAppDataBackupPasswordSecretRef,
  updateAppDataWebDAVSettings,
} from "./appDataBackup";

class MemoryStorage {
  private values = new Map<string, string>();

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

describe("appDataBackup store", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-07T08:00:00.000Z"));
    vi.spyOn(Math, "random").mockReturnValue(0.123456);
    vi.stubGlobal("localStorage", new MemoryStorage());
  });

  it("returns safe defaults when storage is empty or malformed", () => {
    expect(loadAppDataBackupState()).toEqual({
      webdav: {
        enabled: false,
        url: "",
        username: "",
        password: "",
        rootPath: "/confscope",
      },
      autoBackupEnabled: false,
      activities: [],
    });

    localStorage.setItem("cs.appDataBackup", "{bad json");

    expect(loadAppDataBackupState()).toEqual({
      webdav: {
        enabled: false,
        url: "",
        username: "",
        password: "",
        rootPath: "/confscope",
      },
      autoBackupEnabled: false,
      activities: [],
    });
  });

  it("persists the single WebDAV backup target", () => {
    const next = updateAppDataWebDAVSettings({
      enabled: true,
      url: " https://dav.example.com/remote.php/dav/files/me ",
      username: "ops",
      password: "dav-secret",
      rootPath: " backups/confscope ",
    });

    expect(next.webdav).toEqual({
      enabled: true,
      url: "https://dav.example.com/remote.php/dav/files/me",
      username: "ops",
      password: "dav-secret",
      rootPath: "/backups/confscope",
    });
    expect(loadAppDataBackupState().webdav).toEqual(next.webdav);
  });

  it("preserves migrated WebDAV password secret refs", () => {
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
            migratedAt: "2026-07-08T00:00:00.000Z",
            status: "stored",
          },
        },
        activities: [],
      })
    );

    expect(loadAppDataBackupState().webdav.passwordSecretRef).toEqual({
      ref: "app-data-webdav.default.password",
      namespace: "app-data-webdav",
      ownerId: "default",
      field: "password",
      migratedAt: "2026-07-08T00:00:00.000Z",
      status: "stored",
    });
  });

  it("drops WebDAV password secret refs with an invalid namespace", () => {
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
            namespace: "connection",
            ownerId: "default",
            field: "password",
            migratedAt: "2026-07-08T00:00:00.000Z",
            status: "stored",
          },
        },
        activities: [],
      })
    );

    expect(loadAppDataBackupState().webdav.passwordSecretRef).toBeUndefined();
  });

  it("persists only the dedicated app-data backup password pointer", () => {
    const pointer = {
      ref: "app-data-backup.default.encryption-password",
      namespace: "app-data-backup" as const,
      ownerId: "default",
      field: "encryption-password",
      migratedAt: "2026-08-11T00:00:00.000Z",
      status: "stored" as const,
    };

    expect(updateAppDataBackupPasswordSecretRef(pointer).backupPasswordSecretRef).toEqual(pointer);
    expect(loadAppDataBackupState().backupPasswordSecretRef).toEqual(pointer);
    expect(updateAppDataBackupPasswordSecretRef().backupPasswordSecretRef).toBeUndefined();
  });

  it("drops app-data backup password pointers from another credential namespace", () => {
    localStorage.setItem(
      "cs.appDataBackup",
      JSON.stringify({
        webdav: {},
        backupPasswordSecretRef: {
          ref: "connection.conn-1.password",
          namespace: "connection",
          ownerId: "conn-1",
          field: "password",
          migratedAt: "2026-08-11T00:00:00.000Z",
          status: "stored",
        },
        activities: [],
      })
    );

    expect(loadAppDataBackupState().backupPasswordSecretRef).toBeUndefined();
  });

  it("records activities newest first and clears them without deleting WebDAV settings", () => {
    saveAppDataBackupState({
      webdav: {
        enabled: true,
        url: "https://dav.example.com",
        username: "ops",
        password: "secret",
        rootPath: "/confscope",
      },
      autoBackupEnabled: false,
      activities: [],
    });

    const first = recordAppDataBackupActivity({
      type: "local_export",
      status: "success",
      target: "C:\\backups\\one.csbackup",
      message: "created",
    });
    vi.setSystemTime(new Date("2026-07-07T09:00:00.000Z"));
    vi.mocked(Math.random).mockReturnValueOnce(0.654321);
    const second = recordAppDataBackupActivity({
      type: "webdav_restore",
      status: "failure",
      target: "/confscope/two.csbackup",
      message: "bad password",
    });

    expect(loadAppDataBackupState().activities).toEqual([second, first]);

    clearAppDataBackupActivities();

    expect(loadAppDataBackupState()).toEqual({
      webdav: {
        enabled: true,
        url: "https://dav.example.com",
        username: "ops",
        password: "secret",
        rootPath: "/confscope",
      },
      autoBackupEnabled: false,
      activities: [],
    });
  });

  it("persists autoBackupEnabled only when a stored backup password pointer exists", () => {
    const storedPointer = {
      ref: "app-data-backup.default.encryption-password",
      namespace: "app-data-backup" as const,
      ownerId: "default",
      field: "encryption-password",
      migratedAt: "2026-08-11T00:00:00.000Z",
      status: "stored" as const,
    };
    const missingPointer = { ...storedPointer, status: "missing" as const };
    const webdav = { enabled: false, url: "", username: "", password: "", rootPath: "/confscope" };

    // 未保存密码：即使旧缓存写着 true 也强制关闭
    localStorage.setItem("cs.appDataBackup", JSON.stringify({ webdav, autoBackupEnabled: true, activities: [] }));
    expect(loadAppDataBackupState().autoBackupEnabled).toBe(false);

    // pointer 非 stored 也强制关闭
    localStorage.setItem(
      "cs.appDataBackup",
      JSON.stringify({ webdav, backupPasswordSecretRef: missingPointer, autoBackupEnabled: true, activities: [] })
    );
    expect(loadAppDataBackupState().autoBackupEnabled).toBe(false);

    // 有 stored pointer 且显式 true 才保留
    localStorage.setItem(
      "cs.appDataBackup",
      JSON.stringify({ webdav, backupPasswordSecretRef: storedPointer, autoBackupEnabled: true, activities: [] })
    );
    expect(loadAppDataBackupState().autoBackupEnabled).toBe(true);

    // save 规整时保留合法 true；null/undefined 按 false 处理
    expect(
      saveAppDataBackupState({ webdav, backupPasswordSecretRef: storedPointer, autoBackupEnabled: true, activities: [] }).autoBackupEnabled
    ).toBe(true);
    expect(
      saveAppDataBackupState({
        webdav,
        backupPasswordSecretRef: storedPointer,
        autoBackupEnabled: null as unknown as boolean,
        activities: [],
      }).autoBackupEnabled
    ).toBe(false);
  });

  it("updates autoBackupEnabled only with a stored pointer and disables it when the password pointer is cleared", () => {
    const webdav = { enabled: false, url: "", username: "", password: "", rootPath: "/confscope" };
    const pointer = {
      ref: "app-data-backup.default.encryption-password",
      namespace: "app-data-backup" as const,
      ownerId: "default",
      field: "encryption-password",
      migratedAt: "2026-08-11T00:00:00.000Z",
      status: "stored" as const,
    };

    // 没有已保存密码，开启请求被拒绝为 false
    expect(updateAppDataAutoBackupEnabled(true).autoBackupEnabled).toBe(false);

    saveAppDataBackupState({ webdav, backupPasswordSecretRef: pointer, autoBackupEnabled: false, activities: [] });
    expect(updateAppDataAutoBackupEnabled(true).autoBackupEnabled).toBe(true);
    expect(loadAppDataBackupState().autoBackupEnabled).toBe(true);

    // 关闭不删除 WebDAV/密码指针/活动
    expect(updateAppDataAutoBackupEnabled(false).autoBackupEnabled).toBe(false);
    expect(loadAppDataBackupState().backupPasswordSecretRef).toEqual(pointer);

    // 清空 pointer 时 normalize 强制关闭
    updateAppDataAutoBackupEnabled(true);
    const cleared = updateAppDataBackupPasswordSecretRef();
    expect(cleared.autoBackupEnabled).toBe(false);
    expect(loadAppDataBackupState().autoBackupEnabled).toBe(false);
  });

  it("normalizes and records auto_backup activities", () => {
    localStorage.setItem(
      "cs.appDataBackup",
      JSON.stringify({
        webdav: {},
        activities: [
          {
            id: "a1",
            type: "auto_backup",
            status: "success",
            target: "auto-backups/first.csbackup",
            message: "auto ok",
            createdAt: "2026-07-07T08:00:00.000Z",
          },
          {
            id: "a2",
            type: "auto_backup",
            status: "failure",
            target: "auto-backups",
            message: "auto failed",
            createdAt: "2026-07-07T09:00:00.000Z",
          },
          { id: "a3", type: "unknown_type", status: "success", target: "", message: "drop", createdAt: "2026-07-07T10:00:00.000Z" },
        ],
      })
    );
    const loaded = loadAppDataBackupState();
    expect(loaded.activities.map((item) => [item.id, item.type, item.status])).toEqual([
      ["a2", "auto_backup", "failure"],
      ["a1", "auto_backup", "success"],
    ]);
    vi.setSystemTime(new Date("2026-07-07T11:00:00.000Z"));
    const recorded = recordAppDataBackupActivity({
      type: "auto_backup",
      status: "success",
      target: "auto-backups/second.csbackup",
      message: "auto ok",
    });
    expect(recorded.type).toBe("auto_backup");
    expect(loadAppDataBackupState().activities[0]).toMatchObject({
      type: "auto_backup",
      status: "success",
      target: "auto-backups/second.csbackup",
    });
  });
});
