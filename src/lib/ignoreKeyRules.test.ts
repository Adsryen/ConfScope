import { describe, expect, it } from "vitest";
import {
  annotatePreparedLines,
  countRuleHits,
  countRuleHitsFromAnnotations,
  effectiveIgnoreKeyRules,
  filterIgnoredLines,
  keyLinesFromText,
  makeIgnoreKeyRule,
  matchIgnoreKeyRule,
  resolvePreparedView,
  resolveRawLineKeyInfo,
  ruleMatchesKey,
  wildcardSuggestionsForKey,
} from "./ignoreKeyRules";

describe("ignoreKeyRules", () => {
  it("按 * 通配匹配键名，onlyDataId 精确限定配置，disabled 不生效", () => {
    const wildcard = makeIgnoreKeyRule({ pattern: "*.password", reason: "凭据" });
    expect(ruleMatchesKey(wildcard, "spring.datasource.password", "application-prod.yaml")).toBe(true);
    expect(ruleMatchesKey(wildcard, "password", "application-prod.yaml")).toBe(false);
    expect(ruleMatchesKey(wildcard, "spring.datasource.password2", "application-prod.yaml")).toBe(false);

    const scoped = makeIgnoreKeyRule({ pattern: "spring.datasource.username", onlyDataId: "application-prod.yaml" });
    expect(ruleMatchesKey(scoped, "spring.datasource.username", "application-prod.yaml")).toBe(true);
    expect(ruleMatchesKey(scoped, "spring.datasource.username", "application-dev.yaml")).toBe(false);
    expect(ruleMatchesKey({ ...wildcard, enabled: false }, "spring.datasource.password", "application-prod.yaml")).toBe(false);
    expect(effectiveIgnoreKeyRules([wildcard, scoped, { ...wildcard, enabled: false }])).toHaveLength(2);
    expect(matchIgnoreKeyRule([scoped, wildcard], "spring.datasource.password", "application-prod.yaml")?.pattern).toBe("*.password");
    expect(makeIgnoreKeyRule({ pattern: "  *.secret  ", onlyDataId: " a.yaml ", reason: " r " })).toMatchObject({
      pattern: "*.secret",
      onlyDataId: "a.yaml",
      reason: "r",
      enabled: true,
    });
  });

  it("keysDoc 文本拆键、每规则命中数按去重键计数", () => {
    const keys = keyLinesFromText("a.b\nc.d\na.b\n\n");
    expect(keys).toEqual(["a.b", "c.d"]);
    const rules = [
      makeIgnoreKeyRule({ pattern: "*.password" }),
      makeIgnoreKeyRule({ pattern: "spring.*" }),
      makeIgnoreKeyRule({ pattern: "*.password", onlyDataId: "other.yaml" }),
    ];
    const counts = countRuleHits(rules, ["spring.datasource.password", "spring.datasource.username", "other.password"], "app.yaml");
    expect(counts[rules[0].id]).toBe(2);
    expect(counts[rules[1].id]).toBe(2);
    expect(counts[rules[2].id]).toBe(0);
  });

  it("所有模式的逐行标注：YAML 嵌套路径 / Properties / JSON / lines 排序后仍对齐", () => {
    const passRule = makeIgnoreKeyRule({ pattern: "*.password" });
    const rules = [passRule];
    const yaml = "server:\n  port: 8080\nspring:\n  datasource:\n    password: old-secret\n    username: svc\n";
    const textAnn = annotatePreparedLines(yaml, "YAML", "text", rules, "app.yaml");
    const yamlLines = yaml.split("\n");
    expect(yamlLines[textAnn.findIndex(Boolean)]).toBe("    password: old-secret");
    expect(textAnn.filter(Boolean)).toHaveLength(1);
    expect(filterIgnoredLines(yaml, textAnn)).not.toContain("old-secret");
    expect(filterIgnoredLines(yaml, textAnn)).toContain("spring:");
    // 忽略整段父键：缩进子行（含列表项）一起标注
    const blockAnn = annotatePreparedLines("tokens:\n  - alpha\n  - beta\nnext: 1\n", "YAML", "text", [makeIgnoreKeyRule({ pattern: "tokens" })], "app.yaml");
    expect(blockAnn.slice(0, 3).every(Boolean)).toBe(true);
    expect(blockAnn[3]).toBeUndefined();
    // Properties / JSON
    const propAnn = annotatePreparedLines("server.port=8080\nspring.datasource.password=secret\n", "Properties", "text", rules, "app.properties");
    expect(propAnn[1]?.pattern).toBe("*.password");
    expect(propAnn[0]).toBeUndefined();
    const json = '{\n  "spring": {\n    "datasource": {\n      "password": "secret",\n      "username": "svc"\n    }\n  }\n}';
    const jsonAnn = annotatePreparedLines(json, "JSON", "text", rules, "app.json");
    expect(json.split("\n")[jsonAnn.findIndex(Boolean)]).toContain('"password"');
    expect(jsonAnn.filter(Boolean)).toHaveLength(1);
    // lines：标注数组必须跟排序后的行对齐
    const linesAnn = annotatePreparedLines(yaml, "YAML", "lines", rules, "app.yaml");
    const sortedLines = yaml.replace(/\s+$/gm, "").split("\n").filter((l) => l.trim() !== "").sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const sortedHit = sortedLines[linesAnn.findIndex(Boolean)];
    expect(sortedHit?.trim()).toBe("password: old-secret");
    expect(linesAnn.filter(Boolean)).toHaveLength(1);
    // key：keysDoc 行对齐
    const keyAnn = annotatePreparedLines(yaml, "YAML", "key", rules, "app.yaml");
    expect(keyAnn.filter(Boolean)).toHaveLength(1);
  });

  it("onlyDataId 不匹配的标注为空；rule hit 计数取左右行标注较大值", () => {
    const rules = [makeIgnoreKeyRule({ pattern: "*.password", onlyDataId: "only.yaml" })];
    const yaml = "spring.datasource.password: secret\n";
    expect(annotatePreparedLines(yaml, "YAML", "text", rules, "app.yaml").filter(Boolean)).toHaveLength(0);
    const hitRule = makeIgnoreKeyRule({ pattern: "*.secret" });
    const counts = countRuleHitsFromAnnotations([hitRule], [undefined, hitRule], [hitRule, hitRule]);
    expect(counts[hitRule.id]).toBe(2);
  });

  it("行号键路径解析：YAML 嵌套 / 列表续行 / JSON / Properties，注释与空行无归属", () => {
    const yaml = "spring:\n  datasource:\n    # note\n    username: svc\n    password: hidden\n  profiles:\n    active: prod";
    const info = resolveRawLineKeyInfo(yaml, "YAML");
    expect(info.map((x) => x?.key)).toEqual([
      "spring",
      "spring.datasource",
      undefined,
      "spring.datasource.username",
      "spring.datasource.password",
      "spring.profiles",
      "spring.profiles.active",
    ]);
    expect(info[0]?.kind).toBe("container");
    expect(info[3]?.kind).toBe("key");
    const tokens = resolveRawLineKeyInfo("servers:\n  - host: a\n    port: 80\n  - host: b", "YAML");
    expect(tokens[1]?.key).toBe("servers.host");
    expect(tokens[2]?.key).toBe("servers.host.port");
    const jsonInfo = resolveRawLineKeyInfo('{\n  "spring": {\n    "password": "hidden"\n  }\n}', "JSON");
    expect(jsonInfo[1]).toEqual({ key: "spring", kind: "container" });
    expect(jsonInfo[2]).toEqual({ key: "spring.password", kind: "key" });
    expect(resolveRawLineKeyInfo("a.b=1\nc.d=2", "Properties").map((x) => x?.key)).toEqual(["a.b", "c.d"]);
  });

  it("resolvePreparedView 在 text / lines / key 三模式都给出行级键路径，与排序后行对齐", () => {
    const raw = "spring:\n  username: svc\n  password: hidden\nserver:\n  port: 8080";
    const rule = makeIgnoreKeyRule({ pattern: "*.password" });
    const textView = resolvePreparedView(raw, "YAML", "text", [rule], "app.yaml");
    expect(textView.keysByLine[2]).toBe("spring.password");
    expect(textView.rulesByLine[2]?.id).toBe(rule.id);
    const linesView = resolvePreparedView(raw, "YAML", "lines", [rule], "app.yaml");
    const sortedLines = raw.split("\n").map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim() !== "").sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const idx = sortedLines.findIndex((l) => l.trim() === "password: hidden");
    expect(linesView.keysByLine[idx]).toBe("spring.password");
    expect(linesView.rulesByLine[idx]?.id).toBe(rule.id);
    const keyView = resolvePreparedView(raw, "YAML", "key", [rule], "app.yaml");
    expect(keyView.keysByLine).toContain("spring.password");
    expect(keyView.rulesByLine[keyView.keysByLine.indexOf("spring.password")]?.id).toBe(rule.id);
    // rules 为空时仍返回键路径，供行号加键使用
    expect(resolvePreparedView(raw, "YAML", "text", [], "app.yaml").keysByLine[2]).toBe("spring.password");
  });

  it("行号快速通配：嵌套键生成 *.leaf 与 parent.*，根键生成 *leaf* 且不产生空父路径", () => {
    expect(wildcardSuggestionsForKey("spring.datasource.password")).toEqual([
      { pattern: "*.password", kind: "leaf" },
      { pattern: "spring.datasource.*", kind: "parent" },
    ]);
    expect(wildcardSuggestionsForKey("server.port")).toEqual([
      { pattern: "*.port", kind: "leaf" },
      { pattern: "server.*", kind: "parent" },
    ]);
    expect(wildcardSuggestionsForKey("password")).toEqual([{ pattern: "*password*", kind: "leaf" }]);
    expect(wildcardSuggestionsForKey("")).toEqual([]);
  });
});
