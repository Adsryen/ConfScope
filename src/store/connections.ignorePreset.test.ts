import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearIgnorePresetReferences, loadConnections, updateConnection, upsertConnection, type Connection } from "./connections";

class MemoryStorage {
  private values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    this.values.set(key, value);
  }

  removeItem(key: string) {
    this.values.delete(key);
  }

  clear() {
    this.values.clear();
  }
}

function seedConnection(overrides: Partial<Omit<Connection, "id">> = {}) {
  return upsertConnection({
    name: "svc-gateway",
    sourceName: "云端来源",
    baseUrl: "http://svc.example.com/nacos",
    username: "nacos",
    password: "secret",
    defaultNamespace: "",
    ...overrides,
  });
}

describe("connection store · defaultIgnorePresetId", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    localStorage.clear();
  });

  it("upsert 保存引用，loadConnections 读取时保留（trim 规范化）", () => {
    const created = seedConnection({ defaultIgnorePresetId: "  preset-prod  " });

    expect(created.defaultIgnorePresetId).toBe("preset-prod");
    expect(loadConnections()[0].defaultIgnorePresetId).toBe("preset-prod");
    expect(JSON.parse(localStorage.getItem("cs.connections") || "[]")[0].defaultIgnorePresetId).toBe("preset-prod");
  });

  it("旧数据缺少该字段时保持 undefined，不伪造引用", () => {
    localStorage.setItem(
      "cs.connections",
      JSON.stringify([{ id: "legacy-1", name: "legacy", baseUrl: "http://legacy.example.com/nacos" }])
    );

    const loaded = loadConnections();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].defaultIgnorePresetId).toBeUndefined();

    const trimmed: Connection = JSON.parse(localStorage.getItem("cs.connections") || "[]")[0];
    expect("defaultIgnorePresetId" in trimmed).toBe(false);
  });

  it("updateConnection 修改其它字段时保留引用，显式更新/空串可改可清", () => {
    const created = seedConnection({ defaultIgnorePresetId: "preset-prod" });

    const afterOtherPatch = updateConnection(created.id, { defaultNamespace: "prod-ns" });
    expect(afterOtherPatch.find((c) => c.id === created.id)).toEqual(
      expect.objectContaining({ defaultNamespace: "prod-ns", defaultIgnorePresetId: "preset-prod" })
    );
    expect(loadConnections()[0].defaultIgnorePresetId).toBe("preset-prod");

    updateConnection(created.id, { defaultIgnorePresetId: "preset-staging" });
    expect(loadConnections()[0].defaultIgnorePresetId).toBe("preset-staging");

    updateConnection(created.id, { defaultIgnorePresetId: "" });
    expect(loadConnections()[0].defaultIgnorePresetId).toBeUndefined();
    expect("defaultIgnorePresetId" in loadConnections()[0]).toBe(false);
  });

  it("clearIgnorePresetReferences 只清匹配连接并返回受影响 id", () => {
    const a = seedConnection({ name: "a", defaultIgnorePresetId: "preset-prod" });
    const b = seedConnection({ name: "b", defaultIgnorePresetId: "preset-staging" });
    const c = seedConnection({ name: "c", defaultIgnorePresetId: "preset-prod" });
    const d = seedConnection({ name: "d" });

    const affected = clearIgnorePresetReferences("preset-prod");
    expect(affected).toEqual([a.id, c.id]);

    const loaded = loadConnections();
    expect(loaded.find((conn) => conn.id === a.id)?.defaultIgnorePresetId).toBeUndefined();
    expect(loaded.find((conn) => conn.id === c.id)?.defaultIgnorePresetId).toBeUndefined();
    expect(loaded.find((conn) => conn.id === b.id)?.defaultIgnorePresetId).toBe("preset-staging");
    expect(loaded.find((conn) => conn.id === d.id)?.defaultIgnorePresetId).toBeUndefined();
    expect(loaded).toHaveLength(4);

    const raw = JSON.parse(localStorage.getItem("cs.connections") || "[]") as Array<Record<string, unknown>>;
    expect(raw.filter((conn) => conn.defaultIgnorePresetId === "preset-prod")).toHaveLength(0);
    expect(raw.find((conn) => conn.id === b.id)?.defaultIgnorePresetId).toBe("preset-staging");

    // 再次清理同一 id：没有匹配项时返回空数组，其余连接不受影响。
    expect(clearIgnorePresetReferences("preset-prod")).toEqual([]);
    expect(clearIgnorePresetReferences("")).toEqual([]);
    expect(loadConnections().find((conn) => conn.id === b.id)?.defaultIgnorePresetId).toBe("preset-staging");
  });
});
