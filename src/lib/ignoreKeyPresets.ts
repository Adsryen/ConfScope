import type { AppSettings, IgnoreKeyPreset, IgnoreKeyRule } from "../store/settings";
import type { Connection } from "../store/connections";
import { effectiveIgnoreKeyRules } from "./ignoreKeyRules";

export type IgnorePresetSource =
  | "manual"
  | "matrix-common"
  | "target-connection"
  | "source-connection"
  | "global-default"
  | "fallback";

export type PresetConnectionRef = Pick<Connection, "id" | "defaultIgnorePresetId"> &
  Partial<Pick<Connection, "name" | "environmentName" | "projectName">>;

export interface IgnorePresetResolveContext {
  /** 配置对比：目标（右）连接。 */
  rightConnection?: PresetConnectionRef | null;
  /** 配置对比：来源（左）连接。 */
  leftConnection?: PresetConnectionRef | null;
  /** 配置矩阵：参与本次审计的全部环境连接。 */
  connections?: PresetConnectionRef[];
}

export interface IgnorePresetResolution {
  preset: IgnoreKeyPreset;
  /** 仅含启用且 pattern 非空的规则，供 Diff / 矩阵统计与标注使用。 */
  rules: IgnoreKeyRule[];
  /** 当前生效规则数（规则卡片 / 触发器角标）。 */
  activeRuleCount: number;
  source: IgnorePresetSource;
  /** 自动解析时命中的连接（若有），用于界面展示「来自目标连接 …」。 */
  sourceConnection?: PresetConnectionRef;
  /** 当前是否自动跟随连接默认（settings.activePresetId === ""）。 */
  auto: boolean;
}

/**
 * 解析当前生效的忽略键预设（纯函数、不读写存储）。
 *
 * 优先级：
 * 1. 手动选择的 activePresetId（有效）——跨 Diff / Audit 共用；
 * 2. 自动模式：
 *    - 矩阵：所有环境连接的有效默认预设全部一致才采用；不一致/全空则跳过；
 *    - 对比：目标（右）连接默认 → 来源（左）连接默认；
 * 3. 全局默认 defaultPresetId；
 * 4. 内置 / 首个预设保底。
 */
export function resolveIgnorePreset(
  settings: Pick<AppSettings, "ignoreKeyRules">,
  context: IgnorePresetResolveContext = {}
): IgnorePresetResolution {
  const ignore = settings.ignoreKeyRules;
  const presets = ignore.presets;
  const byId = new Map(presets.map((preset) => [preset.id, preset]));
  const done = (
    preset: IgnoreKeyPreset,
    source: IgnorePresetSource,
    sourceConnection?: PresetConnectionRef
  ): IgnorePresetResolution => {
    const rules = effectiveIgnoreKeyRules(preset.rules);
    return {
      preset,
      rules,
      activeRuleCount: rules.length,
      source,
      ...(sourceConnection ? { sourceConnection } : {}),
      auto: ignore.activePresetId === "",
    };
  };

  const manual = ignore.activePresetId ? byId.get(ignore.activePresetId) : undefined;
  if (manual) return done(manual, "manual");

  if (Array.isArray(context.connections)) {
    const defaults = context.connections.filter((conn) => conn.defaultIgnorePresetId && byId.has(conn.defaultIgnorePresetId));
    const distinct = Array.from(new Set(defaults.map((conn) => conn.defaultIgnorePresetId!)));
    if (distinct.length === 1) {
      const preset = byId.get(distinct[0])!;
      return done(preset, "matrix-common");
    }
  } else {
    const rightPreset = context.rightConnection?.defaultIgnorePresetId
      ? byId.get(context.rightConnection.defaultIgnorePresetId)
      : undefined;
    if (rightPreset) return done(rightPreset, "target-connection", context.rightConnection ?? undefined);

    const leftPreset = context.leftConnection?.defaultIgnorePresetId
      ? byId.get(context.leftConnection.defaultIgnorePresetId)
      : undefined;
    if (leftPreset) return done(leftPreset, "source-connection", context.leftConnection ?? undefined);
  }

  const globalDefault = byId.get(ignore.defaultPresetId);
  if (globalDefault) return done(globalDefault, "global-default");
  const builtin = presets.find((preset) => preset.builtIn) ?? presets[0];
  if (builtin) return done(builtin, "fallback");
  // normalize 保证至少存在一个预设；这里只作类型/异常数据兜底，不落盘。
  const emergency: IgnoreKeyPreset = { id: "preset-default", name: "默认方案", rules: [], builtIn: true };
  return done(emergency, "fallback");
}

/** 用于连接默认预设下拉的选项（预设 id / 名称 / 生效规则数 / 全局默认标记）。 */
export function ignorePresetOptions(settings: Pick<AppSettings, "ignoreKeyRules">) {
  return settings.ignoreKeyRules.presets.map((preset) => ({
    id: preset.id,
    name: preset.name,
    ruleCount: effectiveIgnoreKeyRules(preset.rules).length,
    isGlobalDefault: preset.id === settings.ignoreKeyRules.defaultPresetId,
    builtIn: preset.builtIn === true,
  }));
}
