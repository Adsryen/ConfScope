import { describe, expect, it } from "vitest";
import type { AppSettings, IgnoreKeyPreset } from "../store/settings";
import { resolveIgnorePreset, type PresetConnectionRef } from "./ignoreKeyPresets";

const rule = (pattern: string, enabled = true) => ({ id: `r-${pattern}`, pattern, onlyDataId: "", reason: "", enabled });
const presets: IgnoreKeyPreset[] = [
  { id: "preset-default", name: "默认方案", rules: [], builtIn: true },
  { id: "preset-prod", name: "生产通用", rules: [rule("*.password"), rule("*.secret", false)] },
  { id: "preset-pre", name: "预发宽松", rules: [rule("*.password")] },
];
function settings(activePresetId = "", defaultPresetId = "preset-default"): Pick<AppSettings, "ignoreKeyRules"> {
  return { ignoreKeyRules: { presets, activePresetId, defaultPresetId, showIgnored: true } };
}
const conn = (id: string, defaultIgnorePresetId?: string): PresetConnectionRef => ({
  id,
  name: id,
  environmentName: id,
  ...(defaultIgnorePresetId ? { defaultIgnorePresetId } : {}),
});

describe("resolveIgnorePreset", () => {
  it("手动选择优先级最高（即使连接有默认），rules 仅保留 enabled", () => {
    const res = resolveIgnorePreset(settings("preset-pre", "preset-default"), {
      rightConnection: conn("prod", "preset-prod"),
      leftConnection: conn("dev", "preset-pre"),
    });
    expect(res.preset.id).toBe("preset-pre");
    expect(res.source).toBe("manual");
    expect(res.auto).toBe(false);
    expect(res.activeRuleCount).toBe(1);
  });

  it("自动模式：目标连接默认 > 来源连接默认 > 全局默认 > 保底；规则数只算生效", () => {
    const target = resolveIgnorePreset(settings("", "preset-pre"), {
      rightConnection: conn("prod", "preset-prod"),
      leftConnection: conn("dev", "preset-pre"),
    });
    expect(target).toMatchObject({ source: "target-connection", auto: true, activeRuleCount: 1 });
    expect(target.preset.id).toBe("preset-prod");
    expect(target.sourceConnection?.id).toBe("prod");
    expect(target.rules.map((r) => r.pattern)).toEqual(["*.password"]);

    const source = resolveIgnorePreset(settings("", "preset-pre"), { rightConnection: conn("prod"), leftConnection: conn("dev", "preset-prod") });
    expect(source).toMatchObject({ source: "source-connection", activeRuleCount: 1 });
    expect(source.preset.id).toBe("preset-prod");

    const global = resolveIgnorePreset(settings("", "preset-pre"), { rightConnection: conn("prod", "missing"), leftConnection: conn("dev") });
    expect(global.source).toBe("global-default");
    expect(global.preset.id).toBe("preset-pre");

    const fallback = resolveIgnorePreset(settings("", "missing"), {});
    expect(fallback.source).toBe("fallback");
    expect(fallback.preset.id).toBe("preset-default");
  });

  it("矩阵：环境默认预设全部一致才采用；不一致或全空回退全局默认", () => {
    const same = resolveIgnorePreset(settings("", "preset-default"), {
      connections: [conn("dev"), conn("uat", "preset-prod"), conn("prod", "preset-prod")],
    });
    expect(same.source).toBe("matrix-common");
    expect(same.preset.id).toBe("preset-prod");

    const mixed = resolveIgnorePreset(settings("", "preset-pre"), {
      connections: [conn("uat", "preset-prod"), conn("prod", "preset-pre")],
    });
    expect(mixed.source).toBe("global-default");
    expect(mixed.preset.id).toBe("preset-pre");

    const none = resolveIgnorePreset(settings("", "preset-pre"), { connections: [conn("uat"), conn("prod", "missing")] });
    expect(none.source).toBe("global-default");
    expect(none.preset.id).toBe("preset-pre");

    // 手动选择仍压过矩阵自动结果
    const manual = resolveIgnorePreset(settings("preset-default"), { connections: [conn("uat", "preset-prod")] });
    expect(manual.source).toBe("manual");
    expect(manual.preset.id).toBe("preset-default");
  });
});
