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
  normalizeStoredSecretPointer,
  resolveSecret,
  type StoredSecretPointer,
} from "./credentialSecrets";
import { translate } from "../locales";
import { errorText } from "./errorText";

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

export interface CollectPortableAppDataBackupDeps {
  resolveSecret?: (pointer: StoredSecretPointer) => Promise<string>;
  listSnapshotFiles?: () => Promise<AppDataBackupSnapshotFile[]>;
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

async function resolvePortablePointer(pointer: StoredSecretPointer, deps?: CollectPortableAppDataBackupDeps): Promise<string> {
  try {
    return deps?.resolveSecret ? await deps.resolveSecret(pointer) : await resolveSecret(pointer);
  } catch (e) {
    throw new Error(translate("appDataBackup.resolveSecretFailed", { ref: pointer.ref, detail: errorText(e) }));
  }
}

async function portableConnectionRecord(value: unknown, deps?: CollectPortableAppDataBackupDeps): Promise<unknown> {
  const conn = cloneRecord(value);
  if (!conn) return value;
  const refs = cloneRecord(conn.secretRefs);
  if (!refs) return conn;

  for (const field of CONNECTION_SECRET_FIELDS) {
    const pointer = normalizeStoredSecretPointer(refs[field]);
    if (pointer?.status === "stored" && !hasPortablePlaintextSecret(conn, field)) {
      conn[field] = await resolvePortablePointer(pointer, deps);
    }
  }
  removeKey(conn, "secretRefs");
  return conn;
}

async function portableWebDAVState(value: unknown, deps: CollectPortableAppDataBackupDeps | undefined): Promise<unknown> {
  const state = cloneRecord(value);
  if (!state) return value;
  const webdav = cloneRecord(state.webdav);
  if (!webdav) return state;
  const pointer = normalizeStoredSecretPointer(webdav.passwordSecretRef);
  if (pointer?.status === "stored" && !hasPortablePlaintextSecret(webdav, "password")) {
    webdav.password = await resolvePortablePointer(pointer, deps);
  }
  removeKey(webdav, "passwordSecretRef");
  state.webdav = webdav;
  return state;
}

function portableAppDataBackupState(value: unknown): unknown {
  const state = cloneRecord(value);
  if (!state) return value;
  removeKey(state, "backupPasswordSecretRef");
  return state;
}

function restoredAppDataBackupState(value: unknown): unknown {
  const state = cloneRecord(value);
  if (!state) return value;
  removeKey(state, "backupPasswordSecretRef");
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
  payload.data.connections = await Promise.all(payload.data.connections.map((item) => portableConnectionRecord(item, deps)));
  payload.data.appDataBackup = portableAppDataBackupState(await portableWebDAVState(payload.data.appDataBackup, deps));
  payload.data.snapshotWebDAV = await portableWebDAVState(payload.data.snapshotWebDAV, deps);
  payload.data.snapshots = deps?.listSnapshotFiles ? await deps.listSnapshotFiles() : [];
  return payload;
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
  const payload = validateAppDataBackupPayload(value);
  localStorage.setItem("cs.connections", JSON.stringify(payload.data.connections));
  localStorage.setItem("cs.sshProfiles", JSON.stringify(payload.data.sshProfiles));
  localStorage.setItem("cs.settings", JSON.stringify(payload.data.settings));
  localStorage.setItem("cs.operationHistory", JSON.stringify(payload.data.operationHistory));
  // 全量计划回到内存镜像，localStorage 只写体积预算内的镜像（payload 可能超过 5MB 配额）
  replaceApplyPlans(payload.data.applyPlans);
  localStorage.setItem("cs.applyVerifications", JSON.stringify(payload.data.applyVerifications));
  localStorage.setItem(UI_KEY, JSON.stringify(payload.data.ui));
  localStorage.setItem(LOCALE_KEY, payload.data.locale);
  localStorage.setItem("cs.appDataBackup", JSON.stringify(restoredAppDataBackupState(payload.data.appDataBackup)));
  localStorage.setItem("cs.snapshotWebDAV", JSON.stringify(payload.data.snapshotWebDAV));
  return payload;
}
