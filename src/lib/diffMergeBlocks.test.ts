import { describe, expect, it } from "vitest";
import { changeBlockIndexes } from "./diffMergeBlocks";

function addRows(text: string) {
  return text.split("\n").map((line) => ({ type: "add" as const, left: null, right: line }));
}

describe("changeBlockIndexes · YAML dedent 切块", () => {
  const yaml = [
    "root:",
    "  enabled: true",
    "jetcache:",
    "  local:",
    "    type: caffeine",
    "    limit: 1000",
    "  remote:",
    "    type: redis",
  ];

  it("默认/TEXT 口径保持整段一个块", () => {
    const rows = addRows(yaml.join("\n"));
    expect(changeBlockIndexes(rows, 4)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(changeBlockIndexes(rows, 4, { splitYamlDedent: false })).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("任意缩进退步都切块：enabled→jetcache 切、limit→remote 也切，不限于降一级", () => {
    const rows = addRows(yaml.join("\n"));
    expect(changeBlockIndexes(rows, 0, { splitYamlDedent: true })).toEqual([0, 1]);
    expect(changeBlockIndexes(rows, 1, { splitYamlDedent: true })).toEqual([0, 1]);
    expect(changeBlockIndexes(rows, 2, { splitYamlDedent: true })).toEqual([2, 3, 4, 5]);
    expect(changeBlockIndexes(rows, 4, { splitYamlDedent: true })).toEqual([2, 3, 4, 5]);
    expect(changeBlockIndexes(rows, 6, { splitYamlDedent: true })).toEqual([6, 7]);
    expect(changeBlockIndexes(rows, 7, { splitYamlDedent: true })).toEqual([6, 7]);
  });

  it("多级回退一次到底也切，不论降几级", () => {
    const rows = addRows(["a:", "  b:", "    c:", "      d:", "root: 1", "  x: 2"].join("\n"));
    expect(changeBlockIndexes(rows, 3, { splitYamlDedent: true })).toEqual([0, 1, 2, 3]);
    expect(changeBlockIndexes(rows, 4, { splitYamlDedent: true })).toEqual([4, 5]);
  });

  it("空行与注释不触发边界，但不会错过其后的 dedent 结构行", () => {
    const rows = addRows(["parent:", "  enabled: true", "", "  # note", "next:", "  x: 1"].join("\n"));
    expect(changeBlockIndexes(rows, 0, { splitYamlDedent: true })).toEqual([0, 1, 2, 3]);
    expect(changeBlockIndexes(rows, 4, { splitYamlDedent: true })).toEqual([4, 5]);
  });

  it("块标量 | / > 的内部缩进不误切；块结束后按结构行继续判断", () => {
    const rows = addRows(
      ["script: |", "  echo a", "    echo indented", "  echo c", "next:", "  child: 1", "leaf: 2"].join("\n")
    );
    // script 整段（含内部缩进回退）为一个块；next→leaf 是结构 dedent，切块
    expect(changeBlockIndexes(rows, 1, { splitYamlDedent: true })).toEqual([0, 1, 2, 3, 4, 5]);
    expect(changeBlockIndexes(rows, 6, { splitYamlDedent: true })).toEqual([6]);
  });

  it("左右两侧取 dedent 边界并集；仅一侧存在的行不会阻断该侧判定", () => {
    const rows = [
      { type: "add" as const, left: null, right: "  child: old" },
      { type: "modify" as const, left: "  left-a: old", right: "  right-a: new" },
      { type: "add" as const, left: null, right: "parent:" },
      { type: "modify" as const, left: "top: old", right: "top: new" },
      { type: "del" as const, left: "  left-tail: gone", right: null },
    ];
    // 右侧 boundary@2（2→0）；左侧 boundary@3（2→0）
    expect(changeBlockIndexes(rows, 1, { splitYamlDedent: true })).toEqual([0, 1]);
    expect(changeBlockIndexes(rows, 2, { splitYamlDedent: true })).toEqual([2]);
    expect(changeBlockIndexes(rows, 3, { splitYamlDedent: true })).toEqual([3, 4]);
  });
});
