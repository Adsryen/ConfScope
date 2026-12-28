// AI 写操作确认卡的紧凑摘要：只从已脱敏的 displayArgs 中提炼安全字段，绝不回显完整 JSON 或敏感值。

export type AIToolSummaryTranslator = (key: string, params?: Record<string, string | number>) => string;

const MAX_SCALAR = 48;
const MAX_FIELDS = 6;
const MAX_SUMMARY = 180;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function safeScalar(value: unknown, maxLength = MAX_SCALAR): string {
  if (typeof value === "string") {
    const normalized = value
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!normalized) return "";
    return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function quoted(value: unknown, maxLength = MAX_SCALAR): string {
  const text = safeScalar(value, maxLength).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${text}"`;
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function objectKeys(value: unknown): string[] {
  return isRecord(value) ? Object.keys(value) : [];
}

function uniqueFields(values: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const field = safeScalar(value, 32);
    if (!field || seen.has(field)) continue;
    seen.add(field);
    out.push(field);
  }
  return out;
}

function fieldPhrase(t: AIToolSummaryTranslator, fields: string[]): string {
  if (fields.length === 0) return "";
  const shown = fields.slice(0, MAX_FIELDS).join(", ");
  const suffix = fields.length > MAX_FIELDS ? "…" : "";
  return t("ai.tools.confirmSummaryFields", { fields: `${shown}${suffix}` });
}

/** 摘要只展示协议+主机（不含 userinfo/path/query），避免把带凭据的 URL 带进确认条。 */
function safeTargetHost(value: unknown): string {
  const raw = safeScalar(value, 256);
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if ((url.protocol === "http:" || url.protocol === "https:") && url.hostname) {
      return `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ""}`;
    }
    return "";
  } catch {
    return "";
  }
}

function joinParts(parts: string[]): string {
  const summary = parts.filter(Boolean).join(" · ");
  return summary.length > MAX_SUMMARY ? `${summary.slice(0, MAX_SUMMARY - 1)}…` : summary;
}

function unknownSummary(args: Record<string, unknown>, t: AIToolSummaryTranslator): string {
  const keys = Object.keys(args);
  if (keys.length === 0) return t("ai.tools.confirmSummaryNoArgs");
  let chars = 0;
  try {
    chars = JSON.stringify(args).length;
  } catch {
    chars = 0;
  }
  const shown = keys
    .slice(0, 5)
    .map((key) => safeScalar(key, 24))
    .join(", ");
  const suffix = keys.length > 5 ? "…" : "";
  return t("ai.tools.confirmSummaryUnknown", { keys: `${shown}${suffix}`, chars });
}

export function summarizeAIToolArgs(name: string, displayArgs: Record<string, unknown>, t: AIToolSummaryTranslator): string {
  const args = isRecord(displayArgs) ? displayArgs : {};
  const parts: string[] = [];

  switch (name) {
    case "bind_variable_to_connections": {
      if ("variableKey" in args) parts.push(`variableKey=${quoted(args.variableKey)}`);
      const bindings = arrayOf(args.bindings);
      parts.push(t("ai.tools.confirmSummaryConnections", { count: bindings.length }));
      const fields = uniqueFields(bindings.flatMap((binding) => (isRecord(binding) ? arrayOf(binding.fields) : [])));
      parts.push(fieldPhrase(t, fields));
      return joinParts(parts);
    }
    case "bind_ssh_profile_to_connection": {
      if ("connectionId" in args) parts.push(`connectionId=${quoted(args.connectionId)}`);
      const profile = safeScalar(args.sshProfileId);
      parts.push(profile ? `sshProfileId=${quoted(args.sshProfileId)}` : t("ai.tools.confirmSummaryUnbind"));
      return joinParts(parts);
    }
    case "create_connection": {
      if ("name" in args) parts.push(t("ai.tools.confirmSummaryName", { name: safeScalar(args.name) }));
      if ("provider" in args) parts.push(t("ai.tools.confirmSummaryProvider", { provider: safeScalar(args.provider) }));
      const host = safeTargetHost(args.baseUrl);
      if (host) parts.push(t("ai.tools.confirmSummaryTarget", { target: host }));
      return joinParts(parts) || unknownSummary(args, t);
    }
    case "update_connection": {
      if ("id" in args) parts.push(`id=${quoted(args.id)}`);
      const patchFields = uniqueFields(objectKeys(args.patch));
      const fallbackFields = uniqueFields(Object.keys(args).filter((key) => key !== "id"));
      parts.push(fieldPhrase(t, patchFields.length > 0 ? patchFields : fallbackFields));
      return joinParts(parts) || unknownSummary(args, t);
    }
    case "delete_connection": {
      if ("id" in args) parts.push(`id=${quoted(args.id)}`);
      if ("confirmName" in args) parts.push(t("ai.tools.confirmSummaryName", { name: safeScalar(args.confirmName) }));
      return joinParts(parts) || unknownSummary(args, t);
    }
    case "create_ssh_profile": {
      if ("name" in args) parts.push(t("ai.tools.confirmSummaryName", { name: safeScalar(args.name) }));
      const host = safeScalar(args.host);
      if (host) {
        const port = typeof args.port === "number" || typeof args.port === "string" ? safeScalar(args.port, 8) : "";
        parts.push(t("ai.tools.confirmSummaryHost", { host: port ? `${host}:${port}` : host }));
      }
      return joinParts(parts) || unknownSummary(args, t);
    }
    case "update_ssh_profile": {
      if ("id" in args) parts.push(`id=${quoted(args.id)}`);
      const patchFields = uniqueFields(objectKeys(args.patch));
      const fallbackFields = uniqueFields(Object.keys(args).filter((key) => key !== "id"));
      parts.push(fieldPhrase(t, patchFields.length > 0 ? patchFields : fallbackFields));
      return joinParts(parts) || unknownSummary(args, t);
    }
    case "delete_ssh_profile": {
      if ("id" in args) parts.push(`id=${quoted(args.id)}`);
      return joinParts(parts) || unknownSummary(args, t);
    }
    case "upsert_connection_variable": {
      if ("key" in args) parts.push(`key=${quoted(args.key)}`);
      parts.push(t(args.secret === true ? "ai.tools.confirmSummarySecretValue" : "ai.tools.confirmSummaryPlainValue"));
      return joinParts(parts);
    }
    case "delete_connection_variable": {
      if ("id" in args) parts.push(`id=${quoted(args.id)}`);
      return joinParts(parts) || unknownSummary(args, t);
    }
    case "batch_update_connections": {
      const updates = arrayOf(args.updates);
      parts.push(t("ai.tools.confirmSummaryUpdates", { count: updates.length }));
      const fields = uniqueFields(updates.flatMap((update) => (isRecord(update) ? objectKeys(update.patch) : [])));
      parts.push(fieldPhrase(t, fields));
      return joinParts(parts);
    }
    case "update_app_settings": {
      const fields = uniqueFields(objectKeys(args.patch));
      return fieldPhrase(t, fields) || unknownSummary(args, t);
    }
    default:
      return unknownSummary(args, t);
  }
}
