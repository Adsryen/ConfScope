/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { parseYamlDocumentCompat } from "./yamlCompat";

const QUOTE_BLOCK = ["tpl:", "  mail: '<p> line one </p> ", "<p> line two </p> '", "next: 1"].join("\n");

const DOUBLE_BLOCK = ["tpl:", '  mail: "line one', '<p> line two </p>"', "next: 1"].join("\n");

describe("parseYamlDocumentCompat", () => {
  it("多行单引号续行顶格：定向修复后无错误，值包含全部段落", () => {
    const { doc, repaired, errors } = parseYamlDocumentCompat(QUOTE_BLOCK);
    expect(errors).toHaveLength(0);
    expect(repaired).toBe(true);
    const value = (doc.toJSON() as { tpl: { mail: string } }).tpl.mail;
    expect(value).toContain("line one");
    expect(value).toContain("line two");
  });

  it("多行双引号续行顶格同样修复", () => {
    const { doc, repaired, errors } = parseYamlDocumentCompat(DOUBLE_BLOCK);
    expect(errors).toHaveLength(0);
    expect(repaired).toBe(true);
    const value = (doc.toJSON() as { tpl: { mail: string } }).tpl.mail;
    expect(value).toContain("line two");
  });

  it("修复后的值与单行写法解析值一致", () => {
    const multi = parseYamlDocumentCompat(QUOTE_BLOCK).doc.toJSON() as { tpl: { mail: string } };
    const single = parseYamlDocumentCompat("tpl:\n  mail: '<p> line one </p> <p> line two </p> '\nnext: 1\n").doc.toJSON() as {
      tpl: { mail: string };
    };
    expect(multi.tpl.mail).toBe(single.tpl.mail);
  });

  it("真正的未闭合引号（延续到文件末尾）不会被洗成合法", () => {
    const { repaired, errors } = parseYamlDocumentCompat("a: 'abc\nb: 2\n");
    expect(repaired).toBe(false);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].message).toContain("Missing closing");
  });

  it("正常内容不做任何修复", () => {
    const { repaired, errors } = parseYamlDocumentCompat("a:\n  b: 1\nnext: 2\n");
    expect(repaired).toBe(false);
    expect(errors).toHaveLength(0);
  });

  it("行内 Tab 与续行顶格同时存在时也能解析", () => {
    const text = "a:\n  mail: 'line\t# note\n<p> x </p> '\nnext: 1\n";
    const { errors } = parseYamlDocumentCompat(text);
    expect(errors).toHaveLength(0);
  });

  it("不吞掉真实的重复键错误", () => {
    const { errors } = parseYamlDocumentCompat("a: 1\na: 2\n");
    expect(errors.some((error) => /Map keys must be unique/.test(error.message))).toBe(true);
  });

  // ── PR #5 review：修复只许动 ASCII 空格，NBSP / 全角空格属于内容 ──────────
  it("续行以 NBSP 开头时，NBSP 原样保留（不许被 trimStart 吞掉）", () => {
    const nbsp = "\u00a0";
    const text = ["tpl:", "  mail: 'line one", `${nbsp}${nbsp}<p> two </p> '`, "next: 1"].join("\n");
    const { doc, repaired, errors } = parseYamlDocumentCompat(text);
    expect(errors).toHaveLength(0);
    expect(repaired).toBe(true);
    const value = (doc.toJSON() as { tpl: { mail: string } }).tpl.mail;
    expect(value).toContain(`${nbsp}${nbsp}<p> two </p>`);
  });

  it("续行以全角空格开头时同样保留", () => {
    const ideographic = "\u3000";
    const text = ["tpl:", "  mail: 'line one", `${ideographic}<p> two </p> '`, "next: 1"].join("\n");
    const { doc, repaired, errors } = parseYamlDocumentCompat(text);
    expect(errors).toHaveLength(0);
    expect(repaired).toBe(true);
    const value = (doc.toJSON() as { tpl: { mail: string } }).tpl.mail;
    expect(value).toContain(`${ideographic}<p> two </p>`);
  });

  it("混合缩进：只补不足的行，已经够深的行一字不动", () => {
    const text = ["tpl:", "  mail: 'a", "b", "    c '", "next: 1"].join("\n");
    const { doc, repaired, errors } = parseYamlDocumentCompat(text);
    expect(errors).toHaveLength(0);
    expect(repaired).toBe(true);
    const value = (doc.toJSON() as { tpl: { mail: string } }).tpl.mail;
    // 折叠后三段内容都在，且已经够深的那一行没有被打散
    expect(value).toMatch(/a\s+b\s+c/);
  });

  it("多轮修复：两处顶格续行都能补齐", () => {
    const text = ["a:", "  mail: 'x", "y '", "b:", '  mail: "z', 'w"', "next: 1"].join("\n");
    const { repaired, errors } = parseYamlDocumentCompat(text);
    expect(errors).toHaveLength(0);
    expect(repaired).toBe(true);
  });

  // ── PR #5 review：修复后剩余错误的坐标必须映射回原文 ──────────────────
  it("修复后仍有重复键错误时，行号指向原文而不是修复后文本", () => {
    const text = ["tpl:", "  mail: 'line one", "<p> two </p> '", "a: 1", "a: 2", "next: 1"].join("\n");
    const { repaired, errors, mapOffsetToOriginal } = parseYamlDocumentCompat(text, { uniqueKeys: true });
    expect(repaired).toBe(true);
    const dup = errors.find((error) => /Map keys must be unique/.test(error.message));
    expect(dup).toBeTruthy();
    const mapped = mapOffsetToOriginal(dup!.pos![0]);
    const line = text.slice(0, mapped).split("\n").length;
    expect(line).toBe(5);
  });

  it("未修复时映射是恒等函数", () => {
    const { mapOffsetToOriginal } = parseYamlDocumentCompat("a: 1\nnext: 2\n");
    expect(mapOffsetToOriginal(7)).toBe(7);
  });
});
