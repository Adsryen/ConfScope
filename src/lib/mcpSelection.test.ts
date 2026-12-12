import { describe, expect, it } from "vitest";
import { clearVisible, invertVisible, normalizeAllowed, selectAllVisible } from "./mcpSelection";

describe("mcpSelection", () => {
  it("全选可见只动可见范围，顺序稳定且去重", () => {
    expect(selectAllVisible(["a"], ["b", "c"])).toEqual(["a", "b", "c"]);
    // 已经勾过的不重复追加
    expect(selectAllVisible(["a", "b"], ["b", "c"])).toEqual(["a", "b", "c"]);
    // 可见为空时原样返回
    expect(selectAllVisible(["a"], [])).toEqual(["a"]);
  });

  it("反选只翻转可见范围，范围外保持不变", () => {
    // 可见 b/c：b 已勾 → 去掉；c 未勾 → 加上；a 在范围外，必须留着
    expect(invertVisible(["a", "b"], ["b", "c"])).toEqual(["a", "c"]);
    // 全没勾 → 全勾上
    expect(invertVisible([], ["a", "b"])).toEqual(["a", "b"]);
    // 全勾了 → 全去掉
    expect(invertVisible(["a", "b"], ["a", "b"])).toEqual([]);
  });

  it("取消可见只移除可见的那些", () => {
    expect(clearVisible(["a", "b", "c"], ["b"])).toEqual(["a", "c"]);
    expect(clearVisible(["a"], [])).toEqual(["a"]);
  });

  it("落盘前丢掉已不存在的连接 id，并保持已选顺序", () => {
    expect(normalizeAllowed(["b", "gone", "a", "b"], ["a", "b"])).toEqual(["b", "a"]);
  });
});