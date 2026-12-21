import { describe, expect, it } from "vitest";
import { analyzeCommentLine, filterIgnoredComments, isCommentFormatSupported, prepareCommentSide } from "./ignoreComments";

describe("ignoreComments", () => {
  it("区分纯注释、行尾注释与不在引号/URL 内的普通内容", () => {
    expect(analyzeCommentLine("  # full line", "YAML")).toMatchObject({ pure: true, inline: false });
    expect(analyzeCommentLine("port: 8080 # dev port", "YAML")).toMatchObject({ pure: false, inline: true, compareLine: "port: 8080" });
    expect(analyzeCommentLine("url: jdbc:mysql://db/app#fragment", "YAML")).toMatchObject({ pure: false, inline: false });
    expect(analyzeCommentLine("value: \"# not comment\" # tail", "YAML")).toMatchObject({ pure: false, inline: true, compareLine: "value: \"# not comment\"" });
    expect(analyzeCommentLine("! properties comment", "Properties")).toMatchObject({ pure: true });
    expect(analyzeCommentLine("key=value", "Properties")).toMatchObject({ pure: false, inline: false });
    expect(isCommentFormatSupported("JSON")).toBe(false);
    expect(isCommentFormatSupported("YAML")).toBe(true);
  });

  it("pure 只忽略整行注释；all 还会剥离行尾注释但保留键值与引号内 #", () => {
    const yaml = ["# dev", "port: 8080 # dev", "  value: \"keep # inside\""].join("\n");
    const pure = prepareCommentSide(yaml, "YAML", "pure");
    expect(pure.pureRules.filter(Boolean)).toHaveLength(1);
    expect(pure.normalizedText).toBe(yaml);
    const all = prepareCommentSide(yaml, "YAML", "all");
    expect(all.pureRules.filter(Boolean)).toHaveLength(1);
    expect(all.normalizedText).toBe(["# dev", "port: 8080", "  value: \"keep # inside\""].join("\n"));
    expect(all.inlineFlags).toEqual([false, true, false]);
    expect(filterIgnoredComments(yaml, "YAML", "all")).toBe(["port: 8080", "  value: \"keep # inside\""].join("\n"));
  });

  it("JSON 不支持注释：分析不变、过滤原样返回", () => {
    const text = "{\n  \"a\": \"# value\"\n}";
    expect(analyzeCommentLine("  # not a json comment", "JSON")).toMatchObject({ pure: false, inline: false });
    expect(prepareCommentSide(text, "JSON", "all").normalizedText).toBe(text);
    expect(filterIgnoredComments(text, "JSON", "all")).toBe(text);
  });
});
