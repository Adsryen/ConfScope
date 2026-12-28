// 应用数据备份 payload 合同：统一收集、校验、摘要和恢复本地应用数据。
import { loadAppDataBackupState } from "../store/appDataBackup";
import { loadApplyPlans, replaceApplyPlans } from "../store/applyPlans";
import { loadApplyVerifications } from "../store/applyVerifications";
import { loadConnections } from "../store/connections";
import { loadOperationHistory } from "../store/operationHistory";
import { loadSettings } from "../store/settings";
import { loadSSHProfiles } from "../store/sshProfiles";
import { loadSnapshotWebDAVState } from "../store/snapshotWebDAV";
import {
  CONNECTION_SECRET_FIELDS,
  SSH_SECRET_FIELDS,
  normalizeStoredSecretPointer,
  resolveLargeSecret as resolveLargeSecretFromStore,
  resolveSecret,
  type LargeSecretPointer,
  type StoredSecretPointer,
} from "./credentialSecrets";
import { translate } from "../locales";

export const APP_DATA_BACKUP_SCHEMA_VERSION = 1;

export interface CollectAppDataBackupInput {
  appVersion: string;
  sourcePlatform: string;
  createdAt: string;
}

export interface AppDataBackupData {
  connections: unknown[];
  sshProfiles: unknown[];
  settings: unknown;
  operationHistory: unknown[];
  applyPlans: unknown[];
  applyVerifications: unknown[];
  snapshots: AppDataBackupSnapshotFile[];
  ui: unknown;
  locale: string;
  appDataBackup: unknown;
  snapshotWebDAV: unknown;
}

export interface AppDataBackupPayload {
  schemaVersion: typeof APP_DATA_BACKUP_SCHEMA_VERSION;
  createdAt: string;
  appVersion: string;
  sourcePlatform: string;
  data: AppDataBackupData;
}

export interface AppDataBackupSummary {
  schemaVersion: number;
  appVersion: string;
  createdAt: string;
  sourcePlatform: string;
  sections: {
      connections: number;
      sshProfiles: number;
      operationHistory: number;
      applyPlans: number;
      applyVerifications: number;
      snapshots: number;
    };
  hasSettings: boolean;
  hasUi: boolean;
  locale: string;
  includesSensitiveData: boolean;
}

export type UnresolvedSecretWarningKind = "connection" | "ssh-profile" | "ssh-inline" | "webdav" | "snapshot-webdav";

export interface UnresolvedSecretWarning {
  ref: string;
  kind: UnresolvedSecretWarningKind;
  field?: string;
  message: string;
}

export interface CollectPortableAppDataBackupDeps {
  resolveSecret?: (pointer: StoredSecretPointer) => Promise<string>;
  resolveLargeSecret?: (pointer: LargeSecretPointer) => Promise<string>;
  listSnapshotFiles?: () => Promise<AppDataBackupSnapshotFile[]>;
  onUnresolvedSecret?: (warning: UnresolvedSecretWarning) => void;
}

export interface PortableAppDataBackupCollection {
  payload: AppDataBackupPayload;
  warnings: UnresolvedSecretWarning[];
}

export interface AppDataBackupSnapshotFile {
  path: string;
  contentBase64: string;
  mode?: number;
}

const UI_KEY = "cs.ui";
const LOCALE_KEY = "locale";
const SENSITIVE_KEYS = new Set(["password", "accessKeySecret", "securityToken", "privateKey", "passphrase"]);

function readJsonStorage(key: string, fallback: unknown): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function localeValue(value: unknown): string {
  return value === "en-US" || value === "zh-CN" ? value : "zh-CN";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function arraySection(data: Record<string, unknown>, key: keyof AppDataBackupData): unknown[] {
  const value = data[key];
  if (!Array.isArray(value)) {
    throw new Error(translate("appDataBackup.missingSection", { section: String(key) }));
  }
  return value;
}

function objectSection(data: Record<string, unknown>, key: keyof AppDataBackupData): unknown {
  const value = data[key];
  if (!isObject(value)) {
    throw new Error(translate("appDataBackup.missingSection", { section: String(key) }));
  }
  return value;
}

function sectionLocale(data: Record<string, unknown>): string {
  const value = data.locale;
  if (typeof value !== "string") {
    throw new Error(translate("appDataBackup.missingSection", { section: "locale" }));
  }
  return localeValue(value);
}

function snapshotFileSection(value: unknown): AppDataBackupSnapshotFile {
  if (!isObject(value) || typeof value.path !== "string" || typeof value.contentBase64 !== "string") {
    throw new Error(translate("appDataBackup.missingSection", { section: "snapshots" }));
  }
  return {
    path: value.path,
    contentBase64: value.contentBase64,
    mode: typeof value.mode === "number" ? value.mode : undefined,
  };
}

function containsSensitiveData(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(containsSensitiveData);
  }
  if (!isObject(value)) {
    return false;
  }
  return Object.entries(value).some(([key, item]) => (SENSITIVE_KEYS.has(key) && typeof item === "string" && item.length > 0) || containsSensitiveData(item));
}

function cloneJsonObject<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function cloneRecord(value: unknown): Record<string, unknown> | null {
  return isObject(value) ? { ...value } : null;
}

function removeKey(record: Record<string, unknown>, key: string): void {
  delete record[key];
}

function hasPortablePlaintextSecret(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  return typeof value === "string" && value.length > 0;
}

function warnUnresolvedSecret(
  deps: CollectPortableAppDataBackupDeps | undefined,
  warning: { ref: string; kind: UnresolvedSecretWarningKind; field?: string }
): void {
  // 警告里只放指针标识/字段/可读文案，不放任何凭据值或底层异常详情（异常可能带敏感信息）。
  const full: UnresolvedSecretWarning = {
    ...warning,
    message: translate("appDataBackup.unresolvedSecretWarning", { ref: warning.ref }),
  };
  try {
    deps?.onUnresolvedSecret?.(full);
  } catch {
    // 警告回调自身异常不能阻塞备份。
  }
}

function pointerRefOrFallback(value: unknown, fallback: string): string {
  if (isObject(value) && typeof value.ref === "string" && value.ref.trim()) return value.ref;
  return fallback;
}

function normalizeLargePointer(value: unknown): LargeSecretPointer | null {
  if (!isObject(value)) return null;
  if (value.namespace !== "connection-ssh" && value.namespace !== "ssh-profile") return null;
  if (value.field !== "password" && value.field !== "privateKey" && value.field !== "passphrase") return null;
  if (value.status !== "stored" && value.status !== "missing" && value.status !== "unsupported") return null;
  if (typeof value.ref !== "string" || !value.ref) return null;
  if (typeof value.ownerId !== "string" || !value.ownerId) return null;
  if (typeof value.migratedAt !== "string" || !value.migratedAt) return null;
  return {
    ref: value.ref,
    namespace: value.namespace,
    ownerId: value.ownerId,
    field: value.field,
    migratedAt: value.migratedAt,
    status: value.status,
    storage: typeof value.storage === "string" ? value.storage : "",
  };
}

async function tryResolveSmallSecret(
  pointer: StoredSecretPointer,
  deps?: CollectPortableAppDataBackupDeps
): Promise<string | null> {
  try {
    const value = deps?.resolveSecret ? await deps.resolveSecret(pointer) : await resolveSecret(pointer);
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

async function tryResolveLargeSecret(
  pointer: LargeSecretPointer,
  deps?: CollectPortableAppDataBackupDeps
): Promise<string | null> {
  try {
    const value = deps?.resolveLargeSecret ? await deps.resolveLargeSecret(pointer) : await resolveLargeSecretFromStore(pointer);
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

function leavePortableFieldBlank(record: Record<string, unknown>, field: string): void {
  if (!hasPortablePlaintextSecret(record, field)) record[field] = "";
}

async function portableConnectionRecord(value: unknown, deps?: CollectPortableAppDataBackupDeps): Promise<unknown> {
  const conn = cloneRecord(value);
  if (!conn) return value;
  const ownerId = typeof conn.id === "string" ? conn.id : "";

  const refs = cloneRecord(conn.secretRefs);
  removeKey(conn, "secretRefs");
  if (refs) {
    for (const field of CONNECTION_SECRET_FIELDS) {
      const raw = refs[field];
      if (raw === undefined || hasPortablePlaintextSecret(conn, field)) continue;
      const pointer = normalizeStoredSecretPointer(raw);
      const ref = pointer?.ref ?? pointerRefOrFallback(raw, `connection.${ownerId || "unknown"}.${field}`);
      const usable =
        pointer !== null &&
        pointer.status === "stored" &&
        pointer.namespace === "connection" &&
        (!ownerId || pointer.ownerId === ownerId);
      if (!usable) {
        leavePortableFieldBlank(conn, field);
        warnUnresolvedSecret(deps, { ref, kind: "connection", field });
        continue;
      }
      const resolved = await tryResolveSmallSecret(pointer, deps);
      if (resolved === null) {
        leavePortableFieldBlank(conn, field);
        warnUnresolvedSecret(deps, { ref, kind: "connection", field });
        continue;
      }
      conn[field] = resolved;
    }
  }

  const sshRefs = cloneRecord(conn.sshSecretRefs);
  removeKey(conn, "sshSecretRefs");
  if (sshRefs) {
    const config = cloneRecord(conn.sshConfig);
    for (const field of SSH_SECRET_FIELDS) {
      const raw = sshRefs[field];
      if (raw === undefined) continue;
      if (config && hasPortablePlaintextSecret(config, field)) continue;
      const pointer = normalizeLargePointer(raw);
      const ref = pointer?.ref ?? pointerRefOrFallback(raw, `connection-ssh.${ownerId || "unknown"}.${field}`);
      if (!config) {
        // 没有 sshConfig 可承载明文：指针仍要剥离，并提示该凭据已留空。
        warnUnresolvedSecret(deps, { ref, kind: "ssh-inline", field });
        continue;
      }
      const usable =
        pointer !== null &&
        pointer.status === "stored" &&
        pointer.namespace === "connection-ssh" &&
        (!ownerId || pointer.ownerId === ownerId);
      if (!usable) {
        leavePortableFieldBlank(config, field);
        warnUnresolvedSecret(deps, { ref, kind: "ssh-inline", field });
        continue;
      }
      const resolved = await tryResolveLargeSecret(pointer, deps);
      if (resolved === null) {
        leavePortableFieldBlank(config, field);
        warnUnresolvedSecret(deps, { ref, kind: "ssh-inline", field });
        continue;
      }
      config[field] = resolved;
    }
    if (config) conn.sshConfig = config;
  }

  return conn;
}

async function portableSSHProfileRecord(value: unknown, deps?: CollectPortableAppDataBackupDeps): Promise<unknown> {
  const profile = cloneRecord(value);
  if (!profile) return value;
  const ownerId = typeof profile.id === "string" ? profile.id : "";
  const refs = cloneRecord(profile.sshSecretRefs);
  removeKey(profile, "sshSecretRefs");
  if (!refs) return profile;

  const config = cloneRecord(profile.config);
  for (const field of SSH_SECRET_FIELDS) {
    const raw = refs[field];
    if (raw === undefined) continue;
    if (config && hasPortablePlaintextSecret(config, field)) continue;
    const pointer = normalizeLargePointer(raw);
    const ref = pointer?.ref ?? pointerRefOrFallback(raw, `ssh-profile.${ownerId || "unknown"}.${field}`);
    if (!config) {
      warnUnresolvedSecret(deps, { ref, kind: "ssh-profile", field });
      continue;
    }
    const usable =
      pointer !== null &&
      pointer.status === "stored" &&
      pointer.namespace === "ssh-profile" &&
      (!ownerId || pointer.ownerId === ownerId);
    if (!usable) {
      leavePortableFieldBlank(config, field);
      warnUnresolvedSecret(deps, { ref, kind: "ssh-profile", field });
      continue;
    }
    const resolved = await tryResolveLargeSecret(pointer, deps);
    if (resolved === null) {
      leavePortableFieldBlank(config, field);
      warnUnresolvedSecret(deps, { ref, kind: "ssh-profile", field });
      continue;
    }
    config[field] = resolved;
  }
  if (config) profile.config = config;
  return profile;
}

async function portableWebDAVState(
  value: unknown,
  deps: CollectPortableAppDataBackupDeps | undefined,
  kind: "webdav" | "snapshot-webdav"
): Promise<unknown> {
  const state = cloneRecord(value);
  if (!state) return value;
  const webdav = cloneRecord(state.webdav);
  if (!webdav) return state;
  const namespace = kind === "webdav" ? "app-data-webdav" : "snapshot-webdav";
  const hasPointer = "passwordSecretRef" in webdav;
  const raw = webdav.passwordSecretRef;
  removeKey(webdav, "passwordSecretRef");
  if (hasPointer && !hasPortablePlaintextSecret(webdav, "password")) {
    const pointer = normalizeStoredSecretPointer(raw);
    const ref = pointer?.ref ?? pointerRefOrFallback(raw, `${namespace}.default.password`);
    const usable = pointer !== null && pointer.status === "stored" && pointer.namespace === namespace;
    if (!usable) {
      leavePortableFieldBlank(webdav, "password");
      warnUnresolvedSecret(deps, { ref, kind, field: "password" });
    } else {
      const resolved = await tryResolveSmallSecret(pointer, deps);
      if (resolved === null) {
        leavePortableFieldBlank(webdav, "password");
        warnUnresolvedSecret(deps, { ref, kind, field: "password" });
      } else {
        webdav.password = resolved;
      }
    }
  }
  state.webdav = webdav;
  return state;
}

function portableAppDataBackupState(value: unknown): unknown {
  const state = cloneRecord(value);
  if (!state) return value;
  removeKey(state, "backupPasswordSecretRef");
  // 便携产物里不保存备份加密密码指针，也不能把「自动备份开启」带进没有该密码的目标环境。
  state.autoBackupEnabled = false;
  return state;
}

function stripRestoredSSHConfig(
  configValue: unknown,
  refs: Record<string, unknown> | null
): Record<string, unknown> | null {
  const config = cloneRecord(configValue);
  if (config && refs) {
    for (const field of SSH_SECRET_FIELDS) {
      if (refs[field] !== undefined && !hasPortablePlaintextSecret(config, field)) config[field] = "";
    }
  }
  return config;
}

function stripRestoredConnectionRecord(value: unknown): unknown {
  const conn = cloneRecord(value);
  if (!conn) return value;
  const secretRefs = cloneRecord(conn.secretRefs);
  if (secretRefs) {
    for (const field of CONNECTION_SECRET_FIELDS) {
      if (secretRefs[field] !== undefined && !hasPortablePlaintextSecret(conn, field)) conn[field] = "";
    }
  }
  removeKey(conn, "secretRefs");
  const sshSecretRefs = cloneRecord(conn.sshSecretRefs);
  const config = stripRestoredSSHConfig(conn.sshConfig, sshSecretRefs);
  if (config) conn.sshConfig = config;
  removeKey(conn, "sshSecretRefs");
  return conn;
}

function stripRestoredSSHProfileRecord(value: unknown): unknown {
  const profile = cloneRecord(value);
  if (!profile) return value;
  const sshSecretRefs = cloneRecord(profile.sshSecretRefs);
  const config = stripRestoredSSHConfig(profile.config, sshSecretRefs);
  if (config) profile.config = config;
  removeKey(profile, "sshSecretRefs");
  return profile;
}

function stripRestoredWebDAVRecord(value: unknown): Record<string, unknown> | null {
  const webdav = cloneRecord(value);
  if (!webdav) return null;
  if ("passwordSecretRef" in webdav && !hasPortablePlaintextSecret(webdav, "password")) webdav.password = "";
  removeKey(webdav, "passwordSecretRef");
  return webdav;
}

function stripRestoredWebDAVState(value: unknown): unknown {
  const state = cloneRecord(value);
  if (!state) return value;
  const webdav = stripRestoredWebDAVRecord(state.webdav);
  if (webdav) state.webdav = webdav;
  return state;
}

function restoredAppDataBackupState(value: unknown): unknown {
  const state = stripRestoredWebDAVState(value) as Record<string, unknown>;
  if (!state || !isObject(state)) return value;
  removeKey(state, "backupPasswordSecretRef");
  // 恢复出来的环境没有源机器保存的备份加密密码：强制关闭自动备份，等用户重新保存密码后再开启。
  state.autoBackupEnabled = false;
  return state;
}

export function collectAppDataBackupPayload(input: CollectAppDataBackupInput): AppDataBackupPayload {
  return {
    schemaVersion: APP_DATA_BACKUP_SCHEMA_VERSION,
    createdAt: input.createdAt,
    appVersion: input.appVersion,
    sourcePlatform: input.sourcePlatform,
    data: {
      connections: loadConnections(),
      sshProfiles: loadSSHProfiles(),
      settings: loadSettings(),
      operationHistory: loadOperationHistory(),
      applyPlans: loadApplyPlans(),
      applyVerifications: loadApplyVerifications(),
      snapshots: [],
      ui: readJsonStorage(UI_KEY, {}),
      locale: localeValue(localStorage.getItem(LOCALE_KEY)),
      appDataBackup: loadAppDataBackupState(),
      snapshotWebDAV: loadSnapshotWebDAVState(),
    },
  };
}

export async function collectPortableAppDataBackupPayload(
  input: CollectAppDataBackupInput,
  deps?: CollectPortableAppDataBackupDeps
): Promise<AppDataBackupPayload> {
  const payload = cloneJsonObject(collectAppDataBackupPayload(input));
  const connections: unknown[] = [];
  for (const item of payload.data.connections) {
    connections.push(await portableConnectionRecord(item, deps));
  }
  payload.data.connections = connections;
  const sshProfiles: unknown[] = [];
  for (const item of payload.data.sshProfiles) {
    sshProfiles.push(await portableSSHProfileRecord(item, deps));
  }
  payload.data.sshProfiles = sshProfiles;
  payload.data.appDataBackup = portableAppDataBackupState(
    await portableWebDAVState(payload.data.appDataBackup, deps, "webdav")
  );
  payload.data.snapshotWebDAV = await portableWebDAVState(payload.data.snapshotWebDAV, deps, "snapshot-webdav");
  payload.data.snapshots = deps?.listSnapshotFiles ? await deps.listSnapshotFiles() : [];
  return payload;
}

/** 便携备份 + 未解析凭据警告。备份本身永远成功产出；调用方用 warnings 给用户可读提示。 */
export async function collectPortableAppDataBackupPayloadWithWarnings(
  input: CollectAppDataBackupInput,
  deps?: CollectPortableAppDataBackupDeps
): Promise<PortableAppDataBackupCollection> {
  const warnings: UnresolvedSecretWarning[] = [];
  const payload = await collectPortableAppDataBackupPayload(input, {
    ...deps,
    onUnresolvedSecret: (warning) => {
      warnings.push(warning);
      deps?.onUnresolvedSecret?.(warning);
    },
  });
  return { payload, warnings };
}

export function validateAppDataBackupPayload(value: unknown): AppDataBackupPayload {
  if (!isObject(value)) {
    throw new Error(translate("appDataBackup.invalidPayload"));
  }
  if (value.schemaVersion !== APP_DATA_BACKUP_SCHEMA_VERSION) {
    throw new Error(translate("appDataBackup.unsupportedSchemaVersion"));
  }
  if (typeof value.createdAt !== "string" || typeof value.appVersion !== "string" || typeof value.sourcePlatform !== "string") {
    throw new Error(translate("appDataBackup.missingMetadata"));
  }
  if (!isObject(value.data)) {
    throw new Error(translate("appDataBackup.missingDataSection"));
  }
  const data = value.data;
  return {
    schemaVersion: APP_DATA_BACKUP_SCHEMA_VERSION,
    createdAt: value.createdAt,
    appVersion: value.appVersion,
    sourcePlatform: value.sourcePlatform,
    data: {
      connections: arraySection(data, "connections"),
      sshProfiles: arraySection(data, "sshProfiles"),
      settings: objectSection(data, "settings"),
      operationHistory: arraySection(data, "operationHistory"),
      applyPlans: arraySection(data, "applyPlans"),
      applyVerifications: arraySection(data, "applyVerifications"),
      snapshots: Array.isArray(data.snapshots) ? data.snapshots.map(snapshotFileSection) : [],
      ui: objectSection(data, "ui"),
      locale: sectionLocale(data),
      appDataBackup: objectSection(data, "appDataBackup"),
      snapshotWebDAV: isObject(data.snapshotWebDAV) ? data.snapshotWebDAV : { webdav: {} },
    },
  };
}

export function summarizeAppDataBackupPayload(value: unknown): AppDataBackupSummary {
  const payload = validateAppDataBackupPayload(value);
  return {
    schemaVersion: payload.schemaVersion,
    appVersion: payload.appVersion,
    createdAt: payload.createdAt,
    sourcePlatform: payload.sourcePlatform,
    sections: {
      connections: payload.data.connections.length,
      sshProfiles: payload.data.sshProfiles.length,
        operationHistory: payload.data.operationHistory.length,
        applyPlans: payload.data.applyPlans.length,
        applyVerifications: payload.data.applyVerifications.length,
        snapshots: payload.data.snapshots.length,
      },
    hasSettings: isObject(payload.data.settings),
    hasUi: isObject(payload.data.ui),
    locale: payload.data.locale,
    includesSensitiveData: payload.data.snapshots.length > 0 || containsSensitiveData(payload.data),
  };
}

export function restoreAppDataBackupPayload(value: unknown): AppDataBackupPayload {
  // 深拷贝后再清洗：validate 只是挑选分区，数组元素仍引用调用方对象；不能就地改调用方数据。
  const payload = cloneJsonObject(validateAppDataBackupPayload(value));
  // 旧备份/异常备份可能带源机器凭据指针：写入前剥离，保留已有 inline 明文，无值字段留空。
  payload.data.connections = payload.data.connections.map(stripRestoredConnectionRecord);
  payload.data.sshProfiles = payload.data.sshProfiles.map(stripRestoredSSHProfileRecord);
  payload.data.appDataBackup = restoredAppDataBackupState(payload.data.appDataBackup);
  payload.data.snapshotWebDAV = stripRestoredWebDAVState(payload.data.snapshotWebDAV);
  localStorage.setItem("cs.connections", JSON.stringify(payload.data.connections));
  localStorage.setItem("cs.sshProfiles", JSON.stringify(payload.data.sshProfiles));
  localStorage.setItem("cs.settings", JSON.stringify(payload.data.settings));
  localStorage.setItem("cs.operationHistory", JSON.stringify(payload.data.operationHistory));
  // 全量计划回到内存镜像，localStorage 只写体积预算内的镜像（payload 可能超过 5MB 配额）
  replaceApplyPlans(payload.data.applyPlans);
  localStorage.setItem("cs.applyVerifications", JSON.stringify(payload.data.applyVerifications));
  localStorage.setItem(UI_KEY, JSON.stringify(payload.data.ui));
  localStorage.setItem(LOCALE_KEY, payload.data.locale);
  localStorage.setItem("cs.appDataBackup", JSON.stringify(payload.data.appDataBackup));
  localStorage.setItem("cs.snapshotWebDAV", JSON.stringify(payload.data.snapshotWebDAV));
  return payload;
}
