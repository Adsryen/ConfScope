export interface DiffViewSourcePreference {
  connId: string;
  tenant: string;
  dataId: string;
  group: string;
  usesDefaultNamespace: boolean;
}

export type DiffViewModePreference = "text" | "key" | "lines";
export type IgnoreCommentPreference = "off" | "pure" | "all";

export interface DiffViewPreferences {
  selectedProject: string;
  left: DiffViewSourcePreference;
  right: DiffViewSourcePreference;
  mode: DiffViewModePreference;
  /** 配置对比注释处理偏好；默认 off，不随预设/忽略键规则删除而改变。 */
  ignoreComments: IgnoreCommentPreference;
}

const STORAGE_KEY = "cs.diffViewPreferences";

const defaults: DiffViewPreferences = {
  selectedProject: "",
  left: {
    connId: "",
    tenant: "",
    dataId: "",
    group: "DEFAULT_GROUP",
    usesDefaultNamespace: true,
  },
  right: {
    connId: "",
    tenant: "",
    dataId: "",
    group: "DEFAULT_GROUP",
    usesDefaultNamespace: true,
  },
  mode: "text",
  ignoreComments: "off",
};

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function boolValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function normalizeSource(value: unknown, fallback: DiffViewSourcePreference): DiffViewSourcePreference {
  if (!value || typeof value !== "object") return { ...fallback };
  const raw = value as Partial<DiffViewSourcePreference>;
  return {
    connId: stringValue(raw.connId),
    tenant: stringValue(raw.tenant),
    dataId: stringValue(raw.dataId),
    group: stringValue(raw.group) || "DEFAULT_GROUP",
    usesDefaultNamespace: boolValue(raw.usesDefaultNamespace, true),
  };
}

function normalizeMode(value: unknown): DiffViewModePreference {
  return value === "text" || value === "key" || value === "lines" ? value : "text";
}

function normalizeIgnoreComments(value: unknown): IgnoreCommentPreference {
  return value === "pure" || value === "all" ? value : "off";
}

function normalizePreferences(value: unknown): DiffViewPreferences {
  if (!value || typeof value !== "object") return structuredClone(defaults);
  const raw = value as Partial<DiffViewPreferences>;
  return {
    selectedProject: stringValue(raw.selectedProject),
    left: normalizeSource(raw.left, defaults.left),
    right: normalizeSource(raw.right, defaults.right),
    mode: normalizeMode(raw.mode),
    ignoreComments: normalizeIgnoreComments(raw.ignoreComments),
  };
}

export function loadDiffViewPreferences(): DiffViewPreferences {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return structuredClone(defaults);
    return normalizePreferences(JSON.parse(raw));
  } catch {
    return structuredClone(defaults);
  }
}

export function saveDiffViewPreferences(preferences: DiffViewPreferences) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(normalizePreferences(preferences)));
}
