import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_DATA_BACKUP_SCHEMA_VERSION,
  collectAppDataBackupPayload,
  collectPortableAppDataBackupPayload,
  collectPortableAppDataBackupPayloadWithWarnings,
  restoreAppDataBackupPayload,
  summarizeAppDataBackupPayload,
  validateAppDataBackupPayload,
} from "./appDataBackup";
import { migrateStoredCredentials, type LargeSecretPointer, type SecureStoreClient, type StoredSecretPointer } from "./credentialSecrets";
import { loadConnections } from "../store/connections";
import { loadSSHProfiles } from "../store/sshProfiles";
import { loadAppDataBackupState } from "../store/appDataBackup";
import { loadSnapshotWebDAVState } from "../store/snapshotWebDAV";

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

function seedCurrentAppData(): void {
  localStorage.setItem(
    "cs.connections",
    JSON.stringify([
      {
        id: "conn-1",
        name: "Dev",
        baseUrl: "http://127.0.0.1:8848/nacos",
        username: "nacos",
        password: "nacos-secret",
        defaultNamespace: "",
        accessKeySecret: "ak-secret",
      },
    ])
  );
  localStorage.setItem(
    "cs.sshProfiles",
    JSON.stringify([
      {
        id: "ssh-1",
        name: "Jump",
        config: { host: "jump.local", port: 22, username: "ops", authType: "key", privateKey: "PRIVATE", passphrase: "KEY-PASS" },
        createdAt: "2026-07-07T00:00:00.000Z",
        updatedAt: "2026-07-07T00:00:00.000Z",
      },
    ])
  );
  localStorage.setItem("cs.settings", JSON.stringify({ proxy: { httpProxy: "http://proxy", httpsProxy: "", noProxy: "localhost" } }));
  localStorage.setItem("cs.operationHistory", JSON.stringify([]));
  localStorage.setItem("cs.applyPlans", JSON.stringify([]));
  localStorage.setItem("cs.applyVerifications", JSON.stringify([]));
  localStorage.setItem("cs.ui", JSON.stringify({ connId: "conn-1", mode: "browse", sidebarCollapsed: false }));
  localStorage.setItem("locale", "en-US");
  localStorage.setItem(
    "cs.appDataBackup",
    JSON.stringify({ webdav: { enabled: true, url: "https://dav.example.com", username: "ops", password: "dav-secret", rootPath: "/confscope" } })
  );
  localStorage.setItem(
    "cs.snapshotWebDAV",
    JSON.stringify({
      webdav: { enabled: true, url: "https://dav.example.com", username: "ops", password: "snapshot-dav-secret", rootPath: "/confscope/snapshots" },
      activities: [],
    })
  );
}

function pointer(ref: string, namespace: StoredSecretPointer["namespace"], ownerId: string, field: string): StoredSecretPointer {
  return {
    ref,
    namespace,
    ownerId,
    field,
    migratedAt: "2026-07-08T00:00:00.000Z",
    status: "stored",
  };
}

function largePointer(
  ref: string,
  namespace: LargeSecretPointer["namespace"],
  ownerId: string,
  field: LargeSecretPointer["field"],
  status: LargeSecretPointer["status"] = "stored"
): LargeSecretPointer {
  return {
    ref,
    namespace,
    ownerId,
    field,
    migratedAt: "2026-07-08T00:00:00.000Z",
    status,
    storage: "app-vault",
  };
}

const META = { appVersion: "1.4.2", sourcePlatform: "windows", createdAt: "2026-07-07T08:00:00.000Z" };

describe("appDataBackup lib", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", new MemoryStorage());
  });

  it("collects all app data sections including recoverable secrets", () => {
    seedCurrentAppData();

    const payload = collectAppDataBackupPayload({
      appVersion: "1.4.2",
      sourcePlatform: "windows",
      createdAt: "2026-07-07T08:00:00.000Z",
    });

    expect(payload.schemaVersion).toBe(APP_DATA_BACKUP_SCHEMA_VERSION);
    expect(payload.data.connections[0]).toEqual(expect.objectContaining({ password: "nacos-secret", accessKeySecret: "ak-secret" }));
    expect(payload.data.sshProfiles[0]).toEqual(
      expect.objectContaining({ config: expect.objectContaining({ privateKey: "PRIVATE", passphrase: "KEY-PASS" }) })
    );
    expect(payload.data.ui).toEqual({ connId: "conn-1", mode: "browse", sidebarCollapsed: false });
    expect(payload.data.locale).toBe("en-US");
    expect(payload.data.appDataBackup).toEqual(expect.objectContaining({ webdav: expect.objectContaining({ password: "dav-secret" }) }));
    expect(payload.data.snapshotWebDAV).toEqual(expect.objectContaining({ webdav: expect.objectContaining({ password: "snapshot-dav-secret" }) }));
  });

  it("collects a portable payload by resolving secretRefs back to plaintext and removing source-machine pointers", async () => {
    seedCurrentAppData();
    localStorage.setItem(
      "cs.connections",
      JSON.stringify([
        {
          id: "conn-1",
          name: "Dev",
          baseUrl: "http://127.0.0.1:8848/nacos",
          username: "nacos",
          password: "",
          apolloToken: "",
          defaultNamespace: "",
          secretRefs: {
            password: pointer("connection.conn-1.password", "connection", "conn-1", "password"),
            apolloToken: pointer("connection.conn-1.apolloToken", "connection", "conn-1", "apolloToken"),
          },
        },
      ])
    );
    localStorage.setItem(
      "cs.appDataBackup",
      JSON.stringify({
        webdav: {
          enabled: true,
          url: "https://dav.example.com",
          username: "ops",
          password: "",
          rootPath: "/confscope",
          passwordSecretRef: pointer("app-data-webdav.default.password", "app-data-webdav", "default", "password"),
        },
        backupPasswordSecretRef: pointer("app-data-backup.default.encryption-password", "app-data-backup", "default", "encryption-password"),
        activities: [],
      })
    );
    localStorage.setItem(
      "cs.snapshotWebDAV",
      JSON.stringify({
        webdav: {
          enabled: true,
          url: "https://dav.example.com",
          username: "ops",
          password: "",
          rootPath: "/confscope/snapshots",
          passwordSecretRef: pointer("snapshot-webdav.default.password", "snapshot-webdav", "default", "password"),
        },
        activities: [],
      })
    );

    const payload = await collectPortableAppDataBackupPayload(
      { appVersion: "1.4.2", sourcePlatform: "windows", createdAt: "2026-07-07T08:00:00.000Z" },
      {
        resolveSecret: async (secret) => `resolved:${secret.ref}`,
        listSnapshotFiles: async () => [{ path: "snap_1/metadata.json", contentBase64: "eyJpZCI6InNuYXBfMSJ9" }],
      }
    );

    expect(payload.data.connections[0]).toEqual(
      expect.objectContaining({
        password: "resolved:connection.conn-1.password",
        apolloToken: "resolved:connection.conn-1.apolloToken",
      })
    );
    expect(JSON.stringify(payload.data.connections[0])).not.toContain("secretRefs");
    expect(payload.data.appDataBackup).toEqual(
      expect.objectContaining({
        webdav: expect.objectContaining({ password: "resolved:app-data-webdav.default.password" }),
      })
    );
    expect(JSON.stringify(payload.data.appDataBackup)).not.toContain("passwordSecretRef");
    expect(JSON.stringify(payload.data.appDataBackup)).not.toContain("backupPasswordSecretRef");
    expect(payload.data.snapshotWebDAV).toEqual(
      expect.objectContaining({
        webdav: expect.objectContaining({ password: "resolved:snapshot-webdav.default.password" }),
      })
    );
    expect(JSON.stringify(payload.data.snapshotWebDAV)).not.toContain("passwordSecretRef");
    expect(payload.data.snapshots).toEqual([{ path: "snap_1/metadata.json", contentBase64: "eyJpZCI6InNuYXBfMSJ9" }]);
    expect(localStorage.getItem("cs.connections")).toContain("secretRefs");
  });

  it("keeps explicit plaintext secrets over stale secretRefs when collecting a portable payload", async () => {
    seedCurrentAppData();
    localStorage.setItem(
      "cs.connections",
      JSON.stringify([
        {
          id: "conn-1",
          name: "Dev",
          baseUrl: "http://127.0.0.1:8848/nacos",
          username: "nacos",
          password: "fresh-nacos-secret",
          apolloToken: "fresh-apollo-token",
          defaultNamespace: "",
          secretRefs: {
            password: pointer("connection.conn-1.password", "connection", "conn-1", "password"),
            apolloToken: pointer("connection.conn-1.apolloToken", "connection", "conn-1", "apolloToken"),
          },
        },
      ])
    );
    localStorage.setItem(
      "cs.appDataBackup",
      JSON.stringify({
        webdav: {
          enabled: true,
          url: "https://dav.example.com",
          username: "ops",
          password: "fresh-app-webdav-secret",
          rootPath: "/confscope",
          passwordSecretRef: pointer("app-data-webdav.default.password", "app-data-webdav", "default", "password"),
        },
        activities: [],
      })
    );
    localStorage.setItem(
      "cs.snapshotWebDAV",
      JSON.stringify({
        webdav: {
          enabled: true,
          url: "https://dav.example.com",
          username: "ops",
          password: "fresh-snapshot-webdav-secret",
          rootPath: "/confscope/snapshots",
          passwordSecretRef: pointer("snapshot-webdav.default.password", "snapshot-webdav", "default", "password"),
        },
        activities: [],
      })
    );
    const resolveSecret = vi.fn(async (secret: StoredSecretPointer) => `stale:${secret.ref}`);

    const payload = await collectPortableAppDataBackupPayload(
      { appVersion: "1.4.2", sourcePlatform: "windows", createdAt: "2026-07-07T08:00:00.000Z" },
      { resolveSecret }
    );

    expect(resolveSecret).not.toHaveBeenCalled();
    expect(payload.data.connections[0]).toEqual(
      expect.objectContaining({
        password: "fresh-nacos-secret",
        apolloToken: "fresh-apollo-token",
      })
    );
    expect(JSON.stringify(payload.data.connections[0])).not.toContain("secretRefs");
    expect(payload.data.appDataBackup).toEqual(
      expect.objectContaining({
        webdav: expect.objectContaining({ password: "fresh-app-webdav-secret" }),
      })
    );
    expect(JSON.stringify(payload.data.appDataBackup)).not.toContain("passwordSecretRef");
    expect(payload.data.snapshotWebDAV).toEqual(
      expect.objectContaining({
        webdav: expect.objectContaining({ password: "fresh-snapshot-webdav-secret" }),
      })
    );
    expect(JSON.stringify(payload.data.snapshotWebDAV)).not.toContain("passwordSecretRef");
  });

  it("still exports when a migrated secret cannot be resolved, leaving only that field blank with a warning", async () => {
    seedCurrentAppData();
    localStorage.setItem(
      "cs.connections",
      JSON.stringify([
        {
          id: "conn-1",
          name: "Dev",
          baseUrl: "http://127.0.0.1:8848/nacos",
          username: "nacos",
          password: "",
          defaultNamespace: "",
          secretRefs: {
            password: pointer("connection.conn-1.password", "connection", "conn-1", "password"),
          },
        },
        {
          id: "conn-2",
          name: "Prod",
          baseUrl: "http://127.0.0.1:8848/nacos",
          username: "nacos",
          password: "other-inline-secret",
          defaultNamespace: "prod",
        },
      ])
    );
    const sourceBefore = localStorage.getItem("cs.connections");
    const warnings: Array<{ ref: string; kind: string; field?: string; message: string }> = [];

    const payload = await collectPortableAppDataBackupPayload(META, {
      resolveSecret: async () => Promise.reject(new Error("missing secret value=nacos-secret")),
      onUnresolvedSecret: (warning) => warnings.push(warning),
    });

    const connections = payload.data.connections as Array<Record<string, unknown>>;
    expect(connections[0]).toEqual(
      expect.objectContaining({
        id: "conn-1",
        name: "Dev",
        baseUrl: "http://127.0.0.1:8848/nacos",
        username: "nacos",
        password: "",
        defaultNamespace: "",
      })
    );
    expect(connections[0]).not.toHaveProperty("secretRefs");
    expect(connections[1]).toEqual(expect.objectContaining({ id: "conn-2", password: "other-inline-secret" }));
    expect((payload.data.sshProfiles as Array<Record<string, unknown>>)[0]).toEqual(
      expect.objectContaining({ id: "ssh-1", config: expect.objectContaining({ privateKey: "PRIVATE" }) })
    );
    expect(payload.data.settings).toEqual(expect.objectContaining({ proxy: expect.objectContaining({ httpProxy: "http://proxy" }) }));
    expect(payload.data.appDataBackup).toEqual(
      expect.objectContaining({ webdav: expect.objectContaining({ password: "dav-secret" }) })
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toEqual(
      expect.objectContaining({ ref: "connection.conn-1.password", kind: "connection", field: "password" })
    );
    expect(warnings[0]!.message).toContain("connection.conn-1.password");
    const serializedWarnings = JSON.stringify(warnings);
    for (const secret of ["nacos-secret", "ak-secret", "dav-secret", "other-inline-secret", "missing secret value"]) {
      expect(serializedWarnings).not.toContain(secret);
    }
    // 校验/摘要合同仍成立。
    expect(validateAppDataBackupPayload(payload).schemaVersion).toBe(APP_DATA_BACKUP_SCHEMA_VERSION);
    expect(summarizeAppDataBackupPayload(payload).sections).toMatchObject({ connections: 2, sshProfiles: 1 });
    // 源数据里的指针/凭据保持原样，仅备份产物里留空。
    expect(localStorage.getItem("cs.connections")).toBe(sourceBefore);
    expect(localStorage.getItem("cs.connections")).toContain("connection.conn-1.password");
  });

  it("resolves every connection small secret into plaintext and removes the whole secretRefs object", async () => {
    localStorage.setItem(
      "cs.connections",
      JSON.stringify([
        {
          id: "conn-all",
          name: "AllFields",
          baseUrl: "http://127.0.0.1:8848/nacos",
          username: "nacos",
          defaultNamespace: "",
          password: "",
          accessKeyId: "",
          accessKeySecret: "",
          securityToken: "",
          apolloToken: "",
          consulToken: "",
          secretRefs: Object.fromEntries(
            ["password", "accessKeyId", "accessKeySecret", "securityToken", "apolloToken", "consulToken"].map((field) => [
              field,
              pointer(`connection.conn-all.${field}`, "connection", "conn-all", field),
            ])
          ),
        },
      ])
    );
    const sourceBefore = localStorage.getItem("cs.connections");
    const resolveSecret = vi.fn(async (secret: StoredSecretPointer) => `plain:${secret.ref}`);
    const warnings: unknown[] = [];

    const payload = await collectPortableAppDataBackupPayload(META, {
      resolveSecret,
      onUnresolvedSecret: (warning) => warnings.push(warning),
    });

    const conn = payload.data.connections[0] as Record<string, unknown>;
    for (const field of ["password", "accessKeyId", "accessKeySecret", "securityToken", "apolloToken", "consulToken"]) {
      expect(conn[field]).toBe(`plain:connection.conn-all.${field}`);
    }
    expect(conn).not.toHaveProperty("secretRefs");
    expect(conn).toEqual(expect.objectContaining({ id: "conn-all", name: "AllFields", defaultNamespace: "" }));
    expect(resolveSecret).toHaveBeenCalledTimes(6);
    expect(warnings).toEqual([]);
    expect(localStorage.getItem("cs.connections")).toBe(sourceBefore);
  });

  it("prefers inline SSH/profile plaintext over stale large-secret pointers and removes pointers without warnings", async () => {
    seedCurrentAppData();
    localStorage.setItem(
      "cs.connections",
      JSON.stringify([
        {
          id: "conn-ssh-inline",
          name: "InlineSSH",
          baseUrl: "http://127.0.0.1:8848/nacos",
          username: "nacos",
          password: "nacos-inline",
          defaultNamespace: "",
          sshConfig: {
            host: "jump.local",
            port: 22,
            username: "ops",
            authType: "key",
            password: "fresh-ssh-password",
            privateKey: "fresh-ssh-private-key",
            passphrase: "fresh-ssh-passphrase",
          },
          sshSecretRefs: {
            password: largePointer("connection-ssh.conn-ssh-inline.password", "connection-ssh", "conn-ssh-inline", "password"),
            privateKey: largePointer("connection-ssh.conn-ssh-inline.privateKey", "connection-ssh", "conn-ssh-inline", "privateKey"),
            passphrase: largePointer("connection-ssh.conn-ssh-inline.passphrase", "connection-ssh", "conn-ssh-inline", "passphrase"),
          },
        },
      ])
    );
    localStorage.setItem(
      "cs.sshProfiles",
      JSON.stringify([
        {
          id: "ssh-inline-profile",
          name: "ProfileInline",
          config: {
            host: "profile.local",
            port: 2222,
            username: "ops",
            authType: "key",
            password: "profile-inline-password",
            privateKey: "profile-inline-key",
            passphrase: "profile-inline-passphrase",
          },
          sshSecretRefs: {
            password: largePointer("ssh-profile.ssh-inline-profile.password", "ssh-profile", "ssh-inline-profile", "password"),
            privateKey: largePointer("ssh-profile.ssh-inline-profile.privateKey", "ssh-profile", "ssh-inline-profile", "privateKey"),
            passphrase: largePointer("ssh-profile.ssh-inline-profile.passphrase", "ssh-profile", "ssh-inline-profile", "passphrase"),
          },
          createdAt: "2026-07-07T00:00:00.000Z",
          updatedAt: "2026-07-07T00:00:00.000Z",
        },
      ])
    );
    const resolveLargeSecret = vi.fn(async () => {
      throw new Error("stale resolver should not be called");
    });
    const warnings: unknown[] = [];

    const payload = await collectPortableAppDataBackupPayload(META, {
      resolveLargeSecret,
      onUnresolvedSecret: (warning) => warnings.push(warning),
    });

    expect(resolveLargeSecret).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
    const conn = payload.data.connections[0] as Record<string, unknown>;
    expect(conn.sshConfig).toEqual({
      host: "jump.local",
      port: 22,
      username: "ops",
      authType: "key",
      password: "fresh-ssh-password",
      privateKey: "fresh-ssh-private-key",
      passphrase: "fresh-ssh-passphrase",
    });
    expect(conn).not.toHaveProperty("sshSecretRefs");
    const profile = payload.data.sshProfiles[0] as Record<string, unknown>;
    expect(profile.config).toEqual(
      expect.objectContaining({
        password: "profile-inline-password",
        privateKey: "profile-inline-key",
        passphrase: "profile-inline-passphrase",
        host: "profile.local",
        port: 2222,
      })
    );
    expect(profile).not.toHaveProperty("sshSecretRefs");
  });

  it("resolves inline connection SSH large secrets into sshConfig, tolerates per-field failures, and keeps source pointers", async () => {
    const sourceConn = {
      id: "conn-ssh",
      name: "SSHConn",
      baseUrl: "http://127.0.0.1:8848/nacos",
      username: "nacos",
      password: "nacos-inline",
      defaultNamespace: "",
      sshConfig: { host: "jump.local", port: 2222, username: "ops", authType: "key", password: "", privateKey: "", passphrase: "" },
      sshSecretRefs: {
        password: largePointer("connection-ssh.conn-ssh.password", "connection-ssh", "conn-ssh", "password"),
        privateKey: largePointer("connection-ssh.conn-ssh.privateKey", "connection-ssh", "conn-ssh", "privateKey"),
        passphrase: largePointer("connection-ssh.conn-ssh.passphrase", "connection-ssh", "conn-ssh", "passphrase"),
      },
    };
    localStorage.setItem("cs.connections", JSON.stringify([sourceConn]));
    const sourceBefore = localStorage.getItem("cs.connections");
    const resolveLargeSecret = vi.fn(async (secret: LargeSecretPointer) => {
      if (secret.field === "privateKey") throw new Error("vault locked for PRIVATE-KEY-MATERIAL");
      return `large:${secret.field}`;
    });
    const warnings: Array<{ ref: string; kind: string; field?: string; message: string }> = [];

    const payload = await collectPortableAppDataBackupPayload(META, {
      resolveLargeSecret,
      onUnresolvedSecret: (warning) => warnings.push(warning),
    });

    const conn = payload.data.connections[0] as Record<string, unknown>;
    expect(conn.sshConfig).toEqual({
      host: "jump.local",
      port: 2222,
      username: "ops",
      authType: "key",
      password: "large:password",
      privateKey: "",
      passphrase: "large:passphrase",
    });
    expect(conn).not.toHaveProperty("sshSecretRefs");
    expect(resolveLargeSecret).toHaveBeenCalledTimes(3);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toEqual(
      expect.objectContaining({
        ref: "connection-ssh.conn-ssh.privateKey",
        kind: "ssh-inline",
        field: "privateKey",
      })
    );
    expect(JSON.stringify(warnings)).not.toContain("PRIVATE-KEY-MATERIAL");
    expect(localStorage.getItem("cs.connections")).toBe(sourceBefore);
  });

  it("resolves SSH profile large secrets, tolerates unreadable profile fields, and never leaks another profile's secret", async () => {
    const sourceProfiles = [
      {
        id: "ssh-a",
        name: "ProfileA",
        config: { host: "a.local", port: 2201, username: "ops", authType: "password", password: "", privateKey: "", passphrase: "" },
        sshSecretRefs: {
          password: largePointer("ssh-profile.ssh-a.password", "ssh-profile", "ssh-a", "password"),
          privateKey: largePointer("ssh-profile.ssh-a.privateKey", "ssh-profile", "ssh-a", "privateKey"),
          passphrase: largePointer("ssh-profile.ssh-a.passphrase", "ssh-profile", "ssh-a", "passphrase", "missing"),
        },
        createdAt: "2026-07-07T00:00:00.000Z",
        updatedAt: "2026-07-07T01:00:00.000Z",
      },
      {
        id: "ssh-b",
        name: "ProfileB",
        config: { host: "b.local", port: 2202, username: "ops", authType: "password", password: "inline-b-pass", privateKey: "", passphrase: "" },
        sshSecretRefs: {
          password: largePointer("ssh-profile.ssh-b.password", "ssh-profile", "ssh-b", "password"),
        },
        createdAt: "2026-07-07T02:00:00.000Z",
        updatedAt: "2026-07-07T03:00:00.000Z",
      },
    ];
    localStorage.setItem("cs.sshProfiles", JSON.stringify(sourceProfiles));
    const sourceBefore = localStorage.getItem("cs.sshProfiles");
    const resolveLargeSecret = vi.fn(async (secret: LargeSecretPointer) => {
      if (secret.ownerId === "ssh-b") throw new Error("inline profile should not be resolved");
      if (secret.field === "privateKey") throw new Error("vault unavailable for PROFILE-KEY-MATERIAL");
      if (secret.field === "password") return "SSH-A-PASSWORD";
      return "unexpected";
    });
    const warnings: Array<{ ref: string; kind: string; field?: string; message: string }> = [];

    const payload = await collectPortableAppDataBackupPayload(META, {
      resolveLargeSecret,
      onUnresolvedSecret: (warning) => warnings.push(warning),
    });

    const profiles = payload.data.sshProfiles as Array<Record<string, unknown>>;
    expect(profiles[0]).toEqual(
      expect.objectContaining({
        id: "ssh-a",
        name: "ProfileA",
        createdAt: "2026-07-07T00:00:00.000Z",
        updatedAt: "2026-07-07T01:00:00.000Z",
      })
    );
    expect(profiles[0]!.config).toEqual({
      host: "a.local",
      port: 2201,
      username: "ops",
      authType: "password",
      password: "SSH-A-PASSWORD",
      privateKey: "",
      passphrase: "",
    });
    expect(profiles[0]).not.toHaveProperty("sshSecretRefs");
    expect(profiles[1]!.config).toEqual(
      expect.objectContaining({ host: "b.local", port: 2202, password: "inline-b-pass" })
    );
    expect(profiles[1]).not.toHaveProperty("sshSecretRefs");
    expect(JSON.stringify(profiles[0])).not.toContain("inline-b-pass");
    expect(resolveLargeSecret).toHaveBeenCalledTimes(2);
    expect(warnings).toHaveLength(2);
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ref: "ssh-profile.ssh-a.privateKey", kind: "ssh-profile", field: "privateKey" }),
        expect.objectContaining({ ref: "ssh-profile.ssh-a.passphrase", kind: "ssh-profile", field: "passphrase" }),
      ])
    );
    expect(JSON.stringify(warnings)).not.toContain("PROFILE-KEY-MATERIAL");
    expect(JSON.stringify(warnings)).not.toContain("inline-b-pass");
    expect(localStorage.getItem("cs.sshProfiles")).toBe(sourceBefore);
  });

  it("resolves both WebDAV passwords, strips pointers, disables auto backup and keeps activities/other settings", async () => {
    seedCurrentAppData();
    const appBackupRaw = JSON.stringify({
      webdav: {
        enabled: true,
        url: "https://dav.example.com/root",
        username: "ops",
        password: "",
        rootPath: "/custom",
        passwordSecretRef: pointer("app-data-webdav.default.password", "app-data-webdav", "default", "password"),
      },
      backupPasswordSecretRef: pointer("app-data-backup.default.encryption-password", "app-data-backup", "default", "encryption-password"),
      autoBackupEnabled: true,
      activities: [
        { id: "act-1", type: "local_export", status: "success", target: "x", message: "ok", createdAt: "2026-07-07T00:00:00.000Z" },
      ],
    });
    const snapshotRaw = JSON.stringify({
      webdav: {
        enabled: true,
        url: "https://snap.example.com",
        username: "snap-user",
        password: "",
        rootPath: "/snapshots",
        passwordSecretRef: pointer("snapshot-webdav.default.password", "snapshot-webdav", "default", "password"),
      },
      activities: [
        { id: "sact-1", type: "upload", status: "success", target: "y", message: "ok2", createdAt: "2026-07-07T00:00:00.000Z" },
      ],
    });
    localStorage.setItem("cs.appDataBackup", appBackupRaw);
    localStorage.setItem("cs.snapshotWebDAV", snapshotRaw);
    const resolveSecret = vi.fn(async (secret: StoredSecretPointer) => `dav-resolved:${secret.ref}`);
    const warnings: unknown[] = [];

    const payload = await collectPortableAppDataBackupPayload(META, {
      resolveSecret,
      onUnresolvedSecret: (warning) => warnings.push(warning),
    });

    expect(warnings).toEqual([]);
    const appState = payload.data.appDataBackup as {
      webdav: Record<string, unknown>;
      autoBackupEnabled: unknown;
      activities: unknown[];
    };
    expect(appState.webdav).toEqual({
      enabled: true,
      url: "https://dav.example.com/root",
      username: "ops",
      password: "dav-resolved:app-data-webdav.default.password",
      rootPath: "/custom",
    });
    expect(appState.autoBackupEnabled).toBe(false);
    expect(appState.activities).toHaveLength(1);
    expect(JSON.stringify(appState)).not.toContain("SecretRef");
    const snapState = payload.data.snapshotWebDAV as { webdav: Record<string, unknown>; activities: unknown[] };
    expect(snapState.webdav).toEqual({
      enabled: true,
      url: "https://snap.example.com",
      username: "snap-user",
      password: "dav-resolved:snapshot-webdav.default.password",
      rootPath: "/snapshots",
    });
    expect(snapState.activities).toHaveLength(1);
    expect(JSON.stringify(snapState)).not.toContain("passwordSecretRef");
    expect(resolveSecret).toHaveBeenCalledTimes(2);
    expect(() => validateAppDataBackupPayload(payload)).not.toThrow();
    // 源数据里的指针/开启态原样保留，仅备份产物变化。
    expect(localStorage.getItem("cs.appDataBackup")).toBe(appBackupRaw);
    expect(localStorage.getItem("cs.snapshotWebDAV")).toBe(snapshotRaw);
  });

  it("tolerates WebDAV credential failures with readable warnings while preserving URL/username/rootPath and activities", async () => {
    seedCurrentAppData();
    localStorage.setItem(
      "cs.appDataBackup",
      JSON.stringify({
        webdav: {
          enabled: true,
          url: "https://dav.example.com/root",
          username: "ops",
          password: "",
          rootPath: "/custom",
          passwordSecretRef: pointer("app-data-webdav.default.password", "app-data-webdav", "default", "password"),
        },
        autoBackupEnabled: false,
        activities: [{ id: "act-1", type: "local_export", status: "success", target: "x", message: "ok", createdAt: "2026-07-07T00:00:00.000Z" }],
      })
    );
    localStorage.setItem(
      "cs.snapshotWebDAV",
      JSON.stringify({
        webdav: {
          enabled: true,
          url: "https://snap.example.com",
          username: "snap-user",
          password: "",
          rootPath: "/snapshots",
          passwordSecretRef: {
            ...pointer("snapshot-webdav.default.password", "snapshot-webdav", "default", "password"),
            status: "missing",
          },
        },
        activities: [{ id: "sact-1", type: "upload", status: "success", target: "y", message: "ok2", createdAt: "2026-07-07T00:00:00.000Z" }],
      })
    );
    const resolveSecret = vi.fn(async (secret: StoredSecretPointer) => {
      if (secret.namespace === "app-data-webdav") throw new Error("vault locked with dav-secret");
      return "should-not-resolve";
    });
    const warnings: Array<{ ref: string; kind: string; field?: string; message: string }> = [];

    const payload = await collectPortableAppDataBackupPayload(META, {
      resolveSecret,
      onUnresolvedSecret: (warning) => warnings.push(warning),
    });

    const appState = payload.data.appDataBackup as { webdav: Record<string, unknown>; activities: unknown[]; autoBackupEnabled: unknown };
    expect(appState.webdav).toEqual({
      enabled: true,
      url: "https://dav.example.com/root",
      username: "ops",
      password: "",
      rootPath: "/custom",
    });
    expect(appState.activities).toHaveLength(1);
    expect(appState.autoBackupEnabled).toBe(false);
    const snapState = payload.data.snapshotWebDAV as { webdav: Record<string, unknown>; activities: unknown[] };
    expect(snapState.webdav).toEqual({
      enabled: true,
      url: "https://snap.example.com",
      username: "snap-user",
      password: "",
      rootPath: "/snapshots",
    });
    expect(snapState.activities).toHaveLength(1);
    expect(resolveSecret).toHaveBeenCalledTimes(1);
    expect(warnings).toHaveLength(2);
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ref: "app-data-webdav.default.password", kind: "webdav", field: "password" }),
        expect.objectContaining({ ref: "snapshot-webdav.default.password", kind: "snapshot-webdav", field: "password" }),
      ])
    );
    for (const secret of ["dav-secret", "snap-secret", "should-not-resolve"]) {
      expect(JSON.stringify(warnings)).not.toContain(secret);
    }
    expect(() => validateAppDataBackupPayload(payload)).not.toThrow();
    expect(summarizeAppDataBackupPayload(payload).includesSensitiveData).toBe(true);
  });

  it("collectPortableAppDataBackupPayloadWithWarnings returns warnings and forwards them to onUnresolvedSecret", async () => {
    seedCurrentAppData();
    localStorage.setItem(
      "cs.connections",
      JSON.stringify([
        {
          id: "conn-1",
          name: "Dev",
          baseUrl: "http://127.0.0.1:8848/nacos",
          username: "nacos",
          password: "",
          defaultNamespace: "",
          secretRefs: { password: pointer("connection.conn-1.password", "connection", "conn-1", "password") },
        },
      ])
    );
    const seen: unknown[] = [];

    const collected = await collectPortableAppDataBackupPayloadWithWarnings(META, {
      resolveSecret: async () => Promise.reject(new Error("missing")),
      onUnresolvedSecret: (warning) => seen.push(warning),
    });

    expect(collected.warnings).toHaveLength(1);
    expect(seen).toEqual(collected.warnings);
    expect((collected.payload.data.connections[0] as Record<string, unknown>).password).toBe("");
  });

  it("summarizes section counts for restore preview", () => {
    seedCurrentAppData();
    const payload = collectAppDataBackupPayload({
      appVersion: "1.4.2",
      sourcePlatform: "windows",
      createdAt: "2026-07-07T08:00:00.000Z",
    });

    expect(summarizeAppDataBackupPayload(payload)).toEqual({
      schemaVersion: 1,
      appVersion: "1.4.2",
      createdAt: "2026-07-07T08:00:00.000Z",
      sourcePlatform: "windows",
      sections: {
        connections: 1,
        sshProfiles: 1,
        operationHistory: 0,
        applyPlans: 0,
        applyVerifications: 0,
        snapshots: 0,
      },
      hasSettings: true,
      hasUi: true,
      locale: "en-US",
      includesSensitiveData: true,
    });
  });

  it("rejects invalid payloads before restore", () => {
    // 断言用的是英文原文，先把语言钉住：locale 是全局状态，前面的用例可能已经切成 zh-CN。
    localStorage.setItem("locale", "en-US");
    expect(() => validateAppDataBackupPayload({ schemaVersion: 99 })).toThrow("Unsupported app data backup schema version.");
    expect(() =>
      validateAppDataBackupPayload({
        schemaVersion: 1,
        createdAt: "2026-07-07T08:00:00.000Z",
        appVersion: "1.4.2",
        sourcePlatform: "windows",
        data: { connections: "not-array" },
      })
    ).toThrow("App data backup is missing a valid section: connections");

    const legacyPayload = {
      ...collectAppDataBackupPayload({
        appVersion: "1.4.2",
        sourcePlatform: "windows",
        createdAt: "2026-07-07T08:00:00.000Z",
      }),
      data: {
        ...collectAppDataBackupPayload({
          appVersion: "1.4.2",
          sourcePlatform: "windows",
          createdAt: "2026-07-07T08:00:00.000Z",
        }).data,
      } as Record<string, unknown>,
    };
    delete legacyPayload.data.snapshots;
    expect(validateAppDataBackupPayload(legacyPayload).data.snapshots).toEqual([]);
  });

  it("localizes backup validation errors instead of hardcoding one language（波24 R43）", () => {
    localStorage.setItem("locale", "zh-CN");
    expect(() => validateAppDataBackupPayload({ schemaVersion: 99 })).toThrow("不支持的应用数据备份版本");
    expect(() =>
      validateAppDataBackupPayload({
        schemaVersion: 1,
        createdAt: "2026-07-07T08:00:00.000Z",
        appVersion: "1.4.2",
        sourcePlatform: "windows",
        data: { connections: "not-array" },
      })
    ).toThrow("应用数据备份缺少有效分区: connections");

    localStorage.setItem("locale", "en-US");
    expect(() => validateAppDataBackupPayload({ schemaVersion: 99 })).toThrow("Unsupported app data backup schema version.");
    expect(() => validateAppDataBackupPayload("not-an-object")).toThrow("The app data backup payload is invalid.");
  });

  it("restores by fully replacing known localStorage keys", () => {
    seedCurrentAppData();
    const payload = collectAppDataBackupPayload({
      appVersion: "1.4.2",
      sourcePlatform: "windows",
      createdAt: "2026-07-07T08:00:00.000Z",
    });
    localStorage.setItem("cs.connections", JSON.stringify([{ id: "old", name: "Old" }]));
    localStorage.setItem("cs.applyPlans", JSON.stringify([{ id: "stale" }]));
    localStorage.setItem("cs.unrelated", "keep");

    restoreAppDataBackupPayload(payload);

    expect(JSON.parse(localStorage.getItem("cs.connections") || "[]")[0]).toEqual(expect.objectContaining({ id: "conn-1" }));
    expect(localStorage.getItem("cs.applyPlans")).toBe("[]");
    expect(JSON.parse(localStorage.getItem("cs.ui") || "{}")).toEqual({ connId: "conn-1", mode: "browse", sidebarCollapsed: false });
    expect(localStorage.getItem("locale")).toBe("en-US");
    expect(JSON.parse(localStorage.getItem("cs.snapshotWebDAV") || "{}")).toEqual(
      expect.objectContaining({ webdav: expect.objectContaining({ password: "snapshot-dav-secret" }) })
    );
    expect(localStorage.getItem("cs.unrelated")).toBe("keep");
  });

  it("restores a portable payload with inline plaintext credentials and no system credential pointers", async () => {
    seedCurrentAppData();
    localStorage.setItem(
      "cs.connections",
      JSON.stringify([
        {
          id: "conn-1",
          name: "Dev",
          baseUrl: "http://127.0.0.1:8848/nacos",
          username: "nacos",
          password: "",
          defaultNamespace: "",
          sshConfig: { host: "jump.local", port: 22, username: "ops", authType: "key", password: "", privateKey: "", passphrase: "" },
          secretRefs: { password: pointer("connection.conn-1.password", "connection", "conn-1", "password") },
          sshSecretRefs: {
            privateKey: largePointer("connection-ssh.conn-1.privateKey", "connection-ssh", "conn-1", "privateKey"),
          },
        },
      ])
    );
    localStorage.setItem(
      "cs.sshProfiles",
      JSON.stringify([
        {
          id: "ssh-1",
          name: "Jump",
          config: { host: "jump.local", port: 2222, username: "ops", authType: "key", password: "", privateKey: "", passphrase: "" },
          sshSecretRefs: {
            privateKey: largePointer("ssh-profile.ssh-1.privateKey", "ssh-profile", "ssh-1", "privateKey"),
          },
          createdAt: "2026-07-07T00:00:00.000Z",
          updatedAt: "2026-07-07T00:00:00.000Z",
        },
      ])
    );
    localStorage.setItem(
      "cs.appDataBackup",
      JSON.stringify({
        webdav: {
          enabled: true,
          url: "https://dav.example.com/root",
          username: "ops",
          password: "",
          rootPath: "/custom",
          passwordSecretRef: pointer("app-data-webdav.default.password", "app-data-webdav", "default", "password"),
        },
        backupPasswordSecretRef: pointer("app-data-backup.default.encryption-password", "app-data-backup", "default", "encryption-password"),
        autoBackupEnabled: true,
        activities: [],
      })
    );
    localStorage.setItem(
      "cs.snapshotWebDAV",
      JSON.stringify({
        webdav: {
          enabled: true,
          url: "https://snap.example.com",
          username: "snap-user",
          password: "",
          rootPath: "/snapshots",
          passwordSecretRef: pointer("snapshot-webdav.default.password", "snapshot-webdav", "default", "password"),
        },
        activities: [],
      })
    );
    const portable = await collectPortableAppDataBackupPayload(META, {
      resolveSecret: async (secret) => `small:${secret.ref}`,
      resolveLargeSecret: async (secret) => `large:${secret.ref}`,
    });
    // 模拟目标机器：本机凭据库为空且没有任何源数据。
    vi.stubGlobal("localStorage", new MemoryStorage());

    const restored = restoreAppDataBackupPayload(portable);

    expect(restored).toEqual(portable);
    expect(loadConnections()[0]).toMatchObject({
      id: "conn-1",
      password: "small:connection.conn-1.password",
      sshConfig: expect.objectContaining({ privateKey: "large:connection-ssh.conn-1.privateKey", host: "jump.local" }),
    });
    expect(loadSSHProfiles()[0]).toMatchObject({
      id: "ssh-1",
      config: expect.objectContaining({ privateKey: "large:ssh-profile.ssh-1.privateKey", port: 2222 }),
    });
    const appState = loadAppDataBackupState();
    expect(appState.webdav).toMatchObject({
      enabled: true,
      url: "https://dav.example.com/root",
      username: "ops",
      password: "small:app-data-webdav.default.password",
      rootPath: "/custom",
    });
    expect(appState.backupPasswordSecretRef).toBeUndefined();
    expect(appState.autoBackupEnabled).toBe(false);
    expect(loadSnapshotWebDAVState().webdav).toMatchObject({
      enabled: true,
      url: "https://snap.example.com",
      username: "snap-user",
      password: "small:snapshot-webdav.default.password",
      rootPath: "/snapshots",
    });
    for (const key of ["cs.connections", "cs.sshProfiles", "cs.appDataBackup", "cs.snapshotWebDAV"]) {
      const raw = localStorage.getItem(key) ?? "";
      expect(raw).not.toContain("secretRefs");
      expect(raw).not.toContain("sshSecretRefs");
      expect(raw).not.toContain("passwordSecretRef");
      expect(raw).not.toContain("backupPasswordSecretRef");
    }
  });

  it("can save restored inline plaintext into the app vault afterwards", async () => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    const legacy = {
      schemaVersion: 1,
      createdAt: "2026-07-07T08:00:00.000Z",
      appVersion: "1.4.2",
      sourcePlatform: "windows",
      data: {
        connections: [
          {
            id: "restored-conn",
            name: "Restored",
            baseUrl: "http://restored",
            username: "nacos",
            defaultNamespace: "",
            password: "restored-password",
            sshConfig: {
              host: "jump.local",
              port: 22,
              username: "ops",
              authType: "key",
              password: "restored-ssh-password",
              privateKey: "restored-private-key",
              passphrase: "",
            },
          },
        ],
        sshProfiles: [],
        settings: { proxy: {}, compare: {}, update: {}, startup: {} },
        operationHistory: [],
        applyPlans: [],
        applyVerifications: [],
        snapshots: [],
        ui: { mode: "settings" },
        locale: "en-US",
        appDataBackup: {
          webdav: { enabled: false, url: "", username: "", password: "", rootPath: "/confscope" },
          activities: [],
        },
        snapshotWebDAV: {
          webdav: { enabled: false, url: "", username: "", password: "", rootPath: "/confscope/snapshots" },
          activities: [],
        },
      },
    };
    restoreAppDataBackupPayload(legacy);
    const client: SecureStoreClient = {
      write: vi.fn(async (ref, value) => ({
        ref,
        targetName: `ConfScope/${ref.namespace}/${ref.ownerId}/${ref.field}`,
        valueSize: value.length,
        verified: true,
      })),
      read: vi.fn(async () => "unused"),
      delete: vi.fn(async () => undefined),
      writeLarge: vi.fn(async (ref, value) => ({ ref, storage: "app-vault", valueSize: value.length, verified: true })),
      readLarge: vi.fn(async () => "unused"),
      deleteLarge: vi.fn(async () => undefined),
    };

    const summary = await migrateStoredCredentials({ client, now: () => "2026-12-28T00:00:00.000Z" });

    expect(summary).toMatchObject({ migrated: 3, unsupported: 0, failed: 0 });
    const [conn] = loadConnections();
    expect(conn.password).toBe("");
    expect(conn.sshConfig).toMatchObject({ password: "", privateKey: "" });
    expect(conn.secretRefs?.password).toMatchObject({ ref: "connection.restored-conn.password", status: "stored" });
    expect(conn.sshSecretRefs?.privateKey).toMatchObject({
      ref: "connection-ssh.restored-conn.privateKey",
      status: "stored",
      storage: "app-vault",
    });
    expect(client.writeLarge).toHaveBeenCalledWith(
      { namespace: "connection-ssh", ownerId: "restored-conn", field: "privateKey" },
      "restored-private-key"
    );
  });

  it("strips legacy credential pointers on restore, keeps inline plaintext, blanks missing values, disables auto backup, and preserves other data", () => {
    const legacy = {
      schemaVersion: 1,
      createdAt: "2026-07-07T08:00:00.000Z",
      appVersion: "1.4.2",
      sourcePlatform: "windows",
      data: {
        connections: [
          {
            id: "legacy-conn",
            name: "Legacy",
            baseUrl: "http://legacy",
            username: "legacy-user",
            defaultNamespace: "legacy-ns",
            password: "inline-password-keep",
            accessKeySecret: "",
            sshConfig: {
              host: "jump.local",
              port: 2222,
              username: "ops",
              authType: "key",
              password: "inline-ssh-password",
              privateKey: "",
              passphrase: "",
            },
            secretRefs: {
              password: pointer("connection.legacy-conn.password", "connection", "legacy-conn", "password"),
              accessKeySecret: pointer("connection.legacy-conn.accessKeySecret", "connection", "legacy-conn", "accessKeySecret"),
            },
            sshSecretRefs: {
              password: largePointer("connection-ssh.legacy-conn.password", "connection-ssh", "legacy-conn", "password"),
              privateKey: largePointer("connection-ssh.legacy-conn.privateKey", "connection-ssh", "legacy-conn", "privateKey"),
            },
          },
        ],
        sshProfiles: [
          {
            id: "legacy-ssh",
            name: "Legacy Jump",
            config: {
              host: "profile.local",
              port: 2200,
              username: "root",
              authType: "key",
              password: "",
              privateKey: "inline-profile-key-keep",
              passphrase: "",
            },
            sshSecretRefs: {
              password: largePointer("ssh-profile.legacy-ssh.password", "ssh-profile", "legacy-ssh", "password"),
              privateKey: largePointer("ssh-profile.legacy-ssh.privateKey", "ssh-profile", "legacy-ssh", "privateKey"),
              passphrase: largePointer("ssh-profile.legacy-ssh.passphrase", "ssh-profile", "legacy-ssh", "passphrase"),
            },
            createdAt: "2026-07-07T00:00:00.000Z",
            updatedAt: "2026-07-07T01:00:00.000Z",
          },
        ],
        settings: { proxy: { httpProxy: "http://legacy-proxy", httpsProxy: "", noProxy: "localhost" } },
        operationHistory: [{ id: "history-1", type: "publish" }],
        applyPlans: [],
        applyVerifications: [{ id: "verify-1" }],
        snapshots: [],
        ui: { connId: "legacy-conn", mode: "browse" },
        locale: "en-US",
        appDataBackup: {
          webdav: {
            enabled: true,
            url: "https://legacy.dav",
            username: "legacy-dav-user",
            password: "inline-dav-password-keep",
            rootPath: "/legacy",
            passwordSecretRef: pointer("app-data-webdav.default.password", "app-data-webdav", "default", "password"),
          },
          backupPasswordSecretRef: pointer(
            "app-data-backup.default.encryption-password",
            "app-data-backup",
            "default",
            "encryption-password"
          ),
          autoBackupEnabled: true,
          activities: [
            { id: "act-1", type: "local_export", status: "success", target: "x", message: "exported", createdAt: "2026-07-07T00:00:00.000Z" },
          ],
        },
        snapshotWebDAV: {
          webdav: {
            enabled: true,
            url: "https://legacy-snap.dav",
            username: "legacy-snap-user",
            password: "",
            rootPath: "/legacy-snapshots",
            passwordSecretRef: pointer("snapshot-webdav.default.password", "snapshot-webdav", "default", "password"),
          },
          activities: [
            { id: "sact-1", type: "upload", status: "success", target: "y", message: "uploaded", createdAt: "2026-07-07T00:00:00.000Z" },
          ],
        },
      },
    };
    const originalInput = JSON.stringify(legacy);

    const restored = restoreAppDataBackupPayload(legacy);

    // 调用方传入的旧 payload 不被就地改写。
    expect(JSON.stringify(legacy)).toBe(originalInput);
    const connections = restored.data.connections as Array<Record<string, unknown>>;
    expect(connections[0]).toEqual(
      expect.objectContaining({
        id: "legacy-conn",
        name: "Legacy",
        baseUrl: "http://legacy",
        defaultNamespace: "legacy-ns",
        password: "inline-password-keep",
        accessKeySecret: "",
      })
    );
    expect(connections[0]).not.toHaveProperty("secretRefs");
    expect(connections[0]).not.toHaveProperty("sshSecretRefs");
    expect(connections[0]!.sshConfig).toEqual({
      host: "jump.local",
      port: 2222,
      username: "ops",
      authType: "key",
      password: "inline-ssh-password",
      privateKey: "",
      passphrase: "",
    });
    const profiles = restored.data.sshProfiles as Array<Record<string, unknown>>;
    expect(profiles[0]).toEqual(
      expect.objectContaining({ id: "legacy-ssh", name: "Legacy Jump", createdAt: "2026-07-07T00:00:00.000Z" })
    );
    expect(profiles[0]).not.toHaveProperty("sshSecretRefs");
    expect(profiles[0]!.config).toEqual({
      host: "profile.local",
      port: 2200,
      username: "root",
      authType: "key",
      password: "",
      privateKey: "inline-profile-key-keep",
      passphrase: "",
    });
    const appState = restored.data.appDataBackup as Record<string, unknown>;
    expect(appState).not.toHaveProperty("backupPasswordSecretRef");
    expect(appState.autoBackupEnabled).toBe(false);
    expect(appState.webdav).toEqual({
      enabled: true,
      url: "https://legacy.dav",
      username: "legacy-dav-user",
      password: "inline-dav-password-keep",
      rootPath: "/legacy",
    });
    expect(appState.activities).toEqual(legacy.data.appDataBackup.activities);
    const snapState = restored.data.snapshotWebDAV as Record<string, unknown>;
    expect(snapState.webdav).toEqual({
      enabled: true,
      url: "https://legacy-snap.dav",
      username: "legacy-snap-user",
      password: "",
      rootPath: "/legacy-snapshots",
    });
    expect(snapState.activities).toEqual(legacy.data.snapshotWebDAV.activities);
    expect(restored.data.settings).toEqual(legacy.data.settings);
    expect(restored.data.operationHistory).toEqual(legacy.data.operationHistory);
    expect(restored.data.applyVerifications).toEqual(legacy.data.applyVerifications);
    expect(restored.data.ui).toEqual(legacy.data.ui);
    expect(restored.data.locale).toBe("en-US");
    expect(restored.schemaVersion).toBe(1);
    expect(JSON.stringify(restored)).not.toContain("SecretRef");
    // 返回的清洗后 payload 与写入 localStorage 的内容一致。
    expect(JSON.parse(localStorage.getItem("cs.connections") ?? "null")).toEqual(restored.data.connections);
    expect(JSON.parse(localStorage.getItem("cs.sshProfiles") ?? "null")).toEqual(restored.data.sshProfiles);
    expect(JSON.parse(localStorage.getItem("cs.appDataBackup") ?? "null")).toEqual(restored.data.appDataBackup);
    expect(JSON.parse(localStorage.getItem("cs.snapshotWebDAV") ?? "null")).toEqual(restored.data.snapshotWebDAV);
    expect(loadConnections()[0]).toMatchObject({ password: "inline-password-keep" });
    expect(loadSSHProfiles()[0]!.config.privateKey).toBe("inline-profile-key-keep");
    const loadedBackup = loadAppDataBackupState();
    expect(loadedBackup.webdav.password).toBe("inline-dav-password-keep");
    expect(loadedBackup.backupPasswordSecretRef).toBeUndefined();
    expect(loadedBackup.autoBackupEnabled).toBe(false);
    expect(loadSnapshotWebDAVState().webdav.password).toBe("");
    expect(() => validateAppDataBackupPayload(restored)).not.toThrow();
    expect(summarizeAppDataBackupPayload(restored)).toMatchObject({
      sections: { connections: 1, sshProfiles: 1, applyVerifications: 1 },
      includesSensitiveData: true,
    });

    // 重复恢复幂等。
    const firstRaw = {
      connections: localStorage.getItem("cs.connections"),
      sshProfiles: localStorage.getItem("cs.sshProfiles"),
      appDataBackup: localStorage.getItem("cs.appDataBackup"),
      snapshotWebDAV: localStorage.getItem("cs.snapshotWebDAV"),
    };
    const second = restoreAppDataBackupPayload(restored);
    expect(second).toEqual(restored);
    expect(localStorage.getItem("cs.connections")).toBe(firstRaw.connections);
    expect(localStorage.getItem("cs.sshProfiles")).toBe(firstRaw.sshProfiles);
    expect(localStorage.getItem("cs.appDataBackup")).toBe(firstRaw.appDataBackup);
    expect(localStorage.getItem("cs.snapshotWebDAV")).toBe(firstRaw.snapshotWebDAV);
  });
});
