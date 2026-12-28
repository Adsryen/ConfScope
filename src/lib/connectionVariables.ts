import { deleteStoredSecret, resolveSecret, writeAndVerifySecret, type StoredSecretPointer } from "./credentialSecrets";
import {
  deleteConnectionVariableMeta,
  loadSettings,
  upsertConnectionVariableMeta,
  type ConnectionVariable,
} from "../store/settings";
import type { Connection } from "../store/connections";
import { translate } from "../locales";
import { errorText } from "./errorText";

export type { ConnectionVariable };

const VARIABLE_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_-]*)\}/g;
const RESERVED_KEYS = new Set(["true", "false", "null", "undefined"]);

export function validateConnectionVariableKey(key: string): "empty" | "invalid" | "reserved" | "" {
  const value = key.trim();
  if (!value) return "empty";
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(value)) return "invalid";
  if (RESERVED_KEYS.has(value.toLowerCase())) return "reserved";
  return "";
}

export function loadConnectionVariables(): ConnectionVariable[] {
  return loadSettings().connectionVariables;
}

export function referencedVariableKeys(text: string): string[] {
  const keys: string[] = [];
  for (const match of text.matchAll(VARIABLE_PATTERN)) {
    if (!keys.includes(match[1])) keys.push(match[1]);
  }
  return keys;
}

/** 读取当前值表：普通变量取设置值，敏感变量只在调用前一刻从系统凭据库读取。 */
export async function loadConnectionVariableValues(): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const variable of loadConnectionVariables()) {
    if (!variable.secret) {
      values[variable.key] = variable.value;
      continue;
    }
    if (!variable.secretRef) {
      values[variable.key] = "";
      continue;
    }
    try {
      values[variable.key] = await resolveSecret(variable.secretRef);
    } catch (error) {
      throw new Error(translate("connection.varsReadFailed", { key: variable.key, error: errorText(error) }));
    }
  }
  return values;
}

function interpolateValue(value: string, values: Record<string, string>): string {
  return value.replace(VARIABLE_PATTERN, (placeholder, key: string) => (key in values ? values[key] : placeholder));
}

function mapStrings(value: unknown, values: Record<string, string>, parentKey = ""): unknown {
  if (typeof value === "string") return interpolateValue(value, values);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, values));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === "id" || key.endsWith("Refs") || parentKey.endsWith("Refs")) {
      out[key] = item;
    } else {
      out[key] = mapStrings(item, values, key);
    }
  }
  return out;
}

/** 纯函数版本：把连接对象中的 `${KEY}` 按给定值表替换；未定义变量保留原样，便于发现缺变量。 */
export function interpolateConnectionVariables<T>(connection: T, values: Record<string, string>): T {
  return mapStrings(connection, values) as T;
}

/**
 * 运行时解析连接里的全局变量；不修改持久化连接。
 * 返回的是浅克隆后的新连接，原引用（以及凭据指针）保持不动。
 */
export async function resolveConnectionVariables(conn: Connection): Promise<Connection> {
  if (loadSettings().connectionVariables.length === 0) return conn;
  const values = await loadConnectionVariableValues();
  return interpolateConnectionVariables(conn, values);
}

export interface SaveConnectionVariableInput {
  id?: string;
  key: string;
  value: string;
  secret: boolean;
  description?: string;
}

export async function saveConnectionVariable(input: SaveConnectionVariableInput): Promise<ConnectionVariable> {
  const key = input.key.trim();
  const keyProblem = validateConnectionVariableKey(key);
  if (keyProblem === "empty") throw new Error(translate("connection.varsKeyEmpty"));
  if (keyProblem === "invalid") throw new Error(translate("connection.varsKeyInvalid"));
  if (keyProblem === "reserved") throw new Error(translate("connection.varsKeyReserved"));
  const current = loadConnectionVariables();
  if (current.some((item) => item.id !== input.id && item.key === key)) {
    throw new Error(translate("connection.varsKeyDuplicate", { key }));
  }
  const existing = input.id ? current.find((item) => item.id === input.id) : undefined;
  const id = existing?.id ?? `var_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const description = input.description?.trim() ?? "";
  let next: ConnectionVariable;
  if (input.secret) {
    const value = input.value ?? "";
    let secretRef: StoredSecretPointer | undefined = existing?.secretRef;
    if (value !== "") {
      secretRef = await writeAndVerifySecret({ namespace: "connection-variable", ownerId: id, field: "value", value });
    }
    next = {
      id,
      key,
      value: "",
      secret: true,
      ...(secretRef ? { secretRef } : {}),
      ...(description ? { description } : {}),
    };
  } else {
    if (existing?.secretRef) {
      try {
        await deleteStoredSecret(existing.secretRef);
      } catch {
        // 尽力清理旧凭据；元数据切换为普通变量后不再引用它
      }
    }
    next = { id, key, value: input.value ?? "", secret: false, ...(description ? { description } : {}) };
  }
  upsertConnectionVariableMeta(next);
  return next;
}

export async function deleteConnectionVariable(id: string): Promise<void> {
  const existing = loadConnectionVariables().find((item) => item.id === id);
  if (existing?.secretRef) {
    try {
      await deleteStoredSecret(existing.secretRef);
    } catch {
      // 元数据仍要删除，避免界面残留永久占位
    }
  }
  deleteConnectionVariableMeta(id);
}
