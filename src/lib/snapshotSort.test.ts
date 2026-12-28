import { describe, expect, it } from "vitest";
import type { Snapshot } from "../api/snapshot";
import { snapshotTimestamp, sortSnapshots } from "./snapshotSort";

/** 排序只关心 createdAt，其它字段给最小占位。 */
function snap(id: string, createdAt: unknown): Snapshot {
  return { id, createdAt: createdAt as string } as Snapshot;
}

describe("snapshotTimestamp", () => {
  it("解析 RFC3339 带时区偏移与 ISO UTC 字符串为同一时间轴", () => {
    expect(snapshotTimestamp(snap("a", "2026-12-25T10:00:00+08:00"))).toBe(Date.parse("2026-12-25T02:00:00Z"));
    expect(snapshotTimestamp(snap("b", "2026-12-25T02:00:00Z"))).toBe(Date.parse("2026-12-25T02:00:00Z"));
    expect(snapshotTimestamp(snap("c", "2026-12-25T02:00:00.500Z"))).toBe(Date.parse("2026-12-25T02:00:00.500Z"));
  });

  it("空值、缺失与非法字符串返回 null", () => {
    expect(snapshotTimestamp(snap("a", ""))).toBeNull();
    expect(snapshotTimestamp(snap("a", "   "))).toBeNull();
    expect(snapshotTimestamp(snap("a", "not-a-date"))).toBeNull();
    expect(snapshotTimestamp({} as Pick<Snapshot, "createdAt">)).toBeNull();
    expect(snapshotTimestamp(snap("a", undefined))).toBeNull();
  });
});

describe("sortSnapshots", () => {
  // 故意打乱：最新在中间、两条同一时刻、一条非法时间、一条缺失时间
  const input: Snapshot[] = [
    snap("mid", "2026-12-20T08:00:00Z"),
    snap("tie-a", "2026-12-24T09:00:00Z"),
    snap("bad", "not-a-date"),
    snap("newest", "2026-12-25T09:00:00+08:00"), // = 2026-12-25T01:00:00Z
    snap("tie-b", "2026-12-24T09:00:00Z"),
    snap("missing", undefined),
    snap("oldest", "2025-01-01T00:00:00Z"),
  ];

  it("newest：按真实时间戳降序，最新在前，同时间保持输入相对顺序，非法/缺失沉底", () => {
    const ids = sortSnapshots(input, "newest").map((s) => s.id);
    expect(ids).toEqual(["newest", "tie-a", "tie-b", "mid", "oldest", "bad", "missing"]);
  });

  it("oldest：按真实时间戳升序，同时间保持输入相对顺序，非法/缺失仍沉底", () => {
    const ids = sortSnapshots(input, "oldest").map((s) => s.id);
    expect(ids).toEqual(["oldest", "mid", "tie-a", "tie-b", "newest", "bad", "missing"]);
  });

  it("按时间轴比较而非字符串字典序：不同时区偏移的字符串也能排对", () => {
    const list = [
      snap("utc-02", "2026-12-25T02:00:00Z"),
      snap("cst-10", "2026-12-25T10:00:00+08:00"), // = 02:00Z，与 utc-02 同刻
      snap("utc-03", "2026-12-25T03:00:00Z"), // 更新
    ];
    expect(sortSnapshots(list, "newest").map((s) => s.id)).toEqual(["utc-03", "utc-02", "cst-10"]);
    expect(sortSnapshots(list, "oldest").map((s) => s.id)).toEqual(["utc-02", "cst-10", "utc-03"]);
  });

  it("不修改入参数组与快照对象，并返回新数组", () => {
    const frozen = Object.freeze(input.map((s) => Object.freeze({ ...s })));
    const before = frozen.map((s) => s.id);
    const sorted = sortSnapshots(frozen, "newest");
    expect(sorted).not.toBe(frozen);
    expect(frozen.map((s) => s.id)).toEqual(before);
  });

  it("全部非法/缺失或空数组时不崩溃并保持输入顺序", () => {
    const invalid = [snap("x", ""), snap("y", "oops"), snap("z", undefined)];
    expect(sortSnapshots(invalid, "newest").map((s) => s.id)).toEqual(["x", "y", "z"]);
    expect(sortSnapshots(invalid, "oldest").map((s) => s.id)).toEqual(["x", "y", "z"]);
    expect(sortSnapshots([], "newest")).toEqual([]);
  });
});
