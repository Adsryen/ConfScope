import { beforeEach, describe, expect, it, vi } from "vitest";

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
  clear() { this.values.clear(); }
}

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("localStorage", new MemoryStorage());
});

async function store() {
  return import("./settings");
}

describe("ignore-key presets store", () => {
  it("首次/旧空数据创建内置默认方案；旧 rules 迁移为「我的规则」并保底全局默认", async () => {
    const s = await store();
    const empty = s.loadSettings().ignoreKeyRules;
    expect(empty.presets).toHaveLength(1);
    expect(empty.presets[0]).toMatchObject({ id: "preset-default", name: "默认方案", builtIn: true, rules: [] });
    expect(empty).toMatchObject({ defaultPresetId: "preset-default", activePresetId: "", showIgnored: true });

    localStorage.setItem(
      "cs.settings",
      JSON.stringify({
        ignoreKeyRules: {
          rules: [{ id: "old-1", pattern: " *.password ", onlyDataId: "", reason: " creds ", enabled: false }],
          showIgnored: false,
        },
      })
    );
    const migrated = s.loadSettings().ignoreKeyRules;
    expect(migrated.presets).toHaveLength(1);
    expect(migrated.presets[0]).toMatchObject({ id: "preset-migrated", name: "我的规则" });
    expect(migrated.presets[0].rules[0]).toMatchObject({ pattern: "*.password", reason: "creds", enabled: false });
    expect(migrated.defaultPresetId).toBe("preset-migrated");
    expect(migrated.activePresetId).toBe("");
    expect(migrated.showIgnored).toBe(false);
  });

  it("多预设 CRUD：新建自动去重、重命名校验、复制、全局默认/active、自定义规则重复与重新启用", async () => {
    const s = await store();
    const builtin = s.loadSettings().ignoreKeyRules.presets[0];
    const prod = s.createIgnoreKeyPreset({ name: "生产通用", description: "生产账号" });
    const prod2 = s.createIgnoreKeyPreset({ name: "生产通用" });
    expect(prod2.name).toBe("生产通用 2");
    expect(s.renameIgnoreKeyPreset(prod.id, "预发宽松")).toBe(true);
    expect(s.renameIgnoreKeyPreset(prod.id, "生产通用 2")).toBe(false);
    expect(s.renameIgnoreKeyPreset(prod.id, "   ")).toBe(false);

    const copy = s.duplicateIgnoreKeyPreset(prod.id);
    expect(copy?.name).toBe("预发宽松 副本");
    expect(copy?.builtIn).toBeUndefined();

    expect(s.setGlobalDefaultIgnorePreset(prod.id)).toBe(true);
    expect(s.setActiveIgnorePreset(prod.id)).toBe(true);
    expect(s.setActiveIgnorePreset("missing")).toBe(false);
    expect(s.setActiveIgnorePreset("")).toBe(true);

    const added = s.addRuleToIgnorePreset(prod.id, { pattern: "*.password", reason: "账号密码" });
    expect(added.status).toBe("added");
    expect(s.addRuleToIgnorePreset(prod.id, { pattern: "*.password" }).status).toBe("duplicate");
    s.setIgnoreKeyPresetRules(prod.id, s.loadSettings().ignoreKeyRules.presets.find((p) => p.id === prod.id)!.rules.map((r) => ({ ...r, enabled: false })));
    const enabled = s.addRuleToIgnorePreset(prod.id, { pattern: "*.password", reason: "重新启用" });
    expect(enabled.status).toBe("enabled");
    expect(enabled.rule?.enabled).toBe(true);
    expect(s.addRuleToIgnorePreset(prod.id, { pattern: "*.password", onlyDataId: "app.yaml" }).status).toBe("added");

    expect(s.deleteIgnoreKeyPreset(builtin.id)).toEqual({ deleted: false, reason: "builtin" });
    s.setActiveIgnorePreset(prod.id);
    expect(s.deleteIgnoreKeyPreset(prod.id)).toEqual({ deleted: true });
    const after = s.loadSettings().ignoreKeyRules;
    expect(after.presets.some((p) => p.id === prod.id)).toBe(false);
    expect(after.defaultPresetId).toBe("preset-default");
    expect(after.activePresetId).toBe("");
  });

  it("normalize 清洗非法/重复规则与预设；失效 active 归一为自动", async () => {
    localStorage.setItem(
      "cs.settings",
      JSON.stringify({
        ignoreKeyRules: {
          presets: [
            { id: "p1", name: "A", rules: [{ pattern: "x" }, { pattern: " x " }, { pattern: " " }, { pattern: "y", onlyDataId: "d" }] },
            { id: "p1", name: "A", rules: [] },
          ],
          defaultPresetId: "missing",
          activePresetId: "missing",
          showIgnored: true,
        },
      })
    );
    const s = await store();
    const ig = s.loadSettings().ignoreKeyRules;
    expect(ig.presets.length).toBe(2);
    expect(ig.presets[0].rules.map((r) => r.pattern)).toEqual(["x", "y"]);
    expect(ig.presets[0].rules.every((r) => r.enabled)).toBe(true);
    expect(ig.defaultPresetId).toBe("p1");
    expect(ig.activePresetId).toBe("");
  });
});
