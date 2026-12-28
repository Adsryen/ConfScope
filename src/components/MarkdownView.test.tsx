/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const clipboardMocks = vi.hoisted(() => ({ copyText: vi.fn() }));
vi.mock("../lib/clipboard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/clipboard")>();
  return { ...actual, copyText: clipboardMocks.copyText };
});

import { fireEvent, render, screen, waitFor } from "../test/react";
import { I18nProvider } from "../i18n";
import MarkdownView from "./MarkdownView";

function renderMarkdown(content: string) {
  return render(
    <I18nProvider>
      <MarkdownView content={content} />
    </I18nProvider>
  );
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("locale", "zh-CN");
  clipboardMocks.copyText.mockReset();
  clipboardMocks.copyText.mockResolvedValue(true);
});

describe("MarkdownView 块级与行内语法", () => {
  it("支持 h1..h6 标题、段落、多行软换行与粗体/斜体/删除线/行内代码", () => {
    const { container } = renderMarkdown(
      [
        "# 一级标题",
        "## 二级标题",
        "### 三级标题",
        "#### 四级标题",
        "##### 五级标题",
        "###### 六级标题",
        "",
        "这是 **粗体**、*斜体*、~~删除线~~ 与 `const x = 1`。",
        "第二行接续",
        "第三行接续",
      ].join("\n")
    );
    expect(container.querySelectorAll(".md-view h1")).toHaveLength(1);
    expect(container.querySelector("h1")!.textContent).toBe("一级标题");
    expect(container.querySelector("h2")!.textContent).toBe("二级标题");
    expect(container.querySelector("h3")!.textContent).toBe("三级标题");
    expect(container.querySelector("h4")!.textContent).toBe("四级标题");
    expect(container.querySelector("h5")!.textContent).toBe("五级标题");
    expect(container.querySelector("h6")!.textContent).toBe("六级标题");

    const paragraph = container.querySelector("p")!;
    expect(paragraph.querySelector("strong")!.textContent).toBe("粗体");
    expect(paragraph.querySelector("em")!.textContent).toBe("斜体");
    expect(paragraph.querySelector("del")!.textContent).toBe("删除线");
    const inlineCode = paragraph.querySelector("code.md-inline-code")!;
    expect(inlineCode.textContent).toBe("const x = 1");
    // 单换行在段落内保留为 <br>
    expect(paragraph.querySelectorAll("br")).toHaveLength(2);
    expect(paragraph.textContent).toContain("第二行接续第三行接续");
  });

  it("支持围栏代码块：保留空白/缩进、显示语言与无语言兜底、复制按钮调用 copyText、pre 可键盘访问", async () => {
    const code = 'function hello(name) {\n  const msg = "hi " + name;\n\treturn msg;\n}';
    const { container } = renderMarkdown(["```ts", code, "```", "", "```", "plain line", "  indented", "```"].join("\n"));

    const blocks = container.querySelectorAll(".md-code-block");
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.querySelector(".md-code-lang")!.textContent).toBe("ts");
    expect(blocks[1]!.querySelector(".md-code-lang")!.textContent).toBe("纯文本");
    const pre0 = blocks[0]!.querySelector("pre.md-code-pre") as HTMLElement;
    expect(pre0.textContent).toBe(code);
    expect(pre0.getAttribute("tabindex")).toBe("0");
    expect(pre0.getAttribute("role")).toBe("region");
    expect(pre0.getAttribute("aria-label")).toBe("代码块：ts");
    const pre1 = blocks[1]!.querySelector("pre.md-code-pre") as HTMLElement;
    expect(pre1.textContent).toBe("plain line\n  indented");
    expect(pre1.getAttribute("aria-label")).toBe("代码块");

    const copyButton = screen.getByRole("button", { name: "复制 ts 代码" });
    fireEvent.click(copyButton);
    await waitFor(() => expect(clipboardMocks.copyText).toHaveBeenCalledTimes(1));
    expect(clipboardMocks.copyText).toHaveBeenCalledWith(code);
    await waitFor(() => expect(copyButton.textContent).toContain("已复制"));
  });

  it("支持无序/有序列表与简单嵌套，列表项内支持粗体和行内代码", () => {
    const { container } = renderMarkdown(
      ["- 第一项 **重点**", "- 第二项 `code`", "  - 子项 A", "  - 子项 B", "", "1. 有序一", "2. 有序二"].join("\n")
    );
    const lists = container.querySelectorAll("ul.md-list, ol.md-list");
    expect(lists.length).toBeGreaterThanOrEqual(2);
    const firstList = container.querySelector("ul.md-list")!;
    const topItems = Array.from(firstList.children).filter((el) => el.tagName === "LI") as HTMLElement[];
    expect(topItems).toHaveLength(2);
    expect(topItems[0]!.querySelector("strong")!.textContent).toBe("重点");
    expect(topItems[1]!.querySelector("code.md-inline-code")!.textContent).toBe("code");
    const nested = topItems[1]!.querySelector("ul.md-list")!;
    expect(nested).toBeTruthy();
    expect(Array.from(nested.querySelectorAll("li")).map((li) => li.textContent)).toEqual(["子项 A", "子项 B"]);

    const ordered = container.querySelector("ol.md-list")!;
    expect(Array.from(ordered.children).map((li) => li.textContent)).toEqual(["有序一", "有序二"]);
  });

  it("支持引用、水平线与标题/段落组合", () => {
    const { container } = renderMarkdown(["> 引用 **第一行**", "> 引用第二行", "", "---", "", "***", "", "结束段落"].join("\n"));
    const quote = container.querySelector("blockquote.md-quote")!;
    expect(quote).toBeTruthy();
    expect(quote.querySelector("strong")!.textContent).toBe("第一行");
    expect(quote.textContent).toContain("引用第二行");
    expect(container.querySelectorAll("hr.md-hr")).toHaveLength(2);
    expect(Array.from(container.querySelectorAll("p")).at(-1)!.textContent).toBe("结束段落");
  });

  it("支持 [text](url)、尖括号自动链接与裸 URL；仅 http/https/mailto 生成外链并带安全 rel", () => {
    const { container } = renderMarkdown(
      [
        "[示例](https://example.com/docs) 和 [邮件](mailto:hi@example.com)",
        "",
        "<https://auto.example.com/a?b=1&c=2>",
        "",
        "裸链接 https://bare.example.com/path。",
      ].join("\n")
    );
    const links = Array.from(container.querySelectorAll("a.md-link")) as HTMLAnchorElement[];
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "https://example.com/docs",
      "mailto:hi@example.com",
      "https://auto.example.com/a?b=1&c=2",
      "https://bare.example.com/path",
    ]);
    links.forEach((link) => {
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    });
    expect(links[0]!.textContent).toBe("示例");
    expect(links[2]!.textContent).toBe("https://auto.example.com/a?b=1&c=2");
    expect(container.textContent).toContain("裸链接");
  });

  it("支持 GFM 管道表格：thead/tbody/th/td、对齐、单元格内行内格式、横向滚动容器可键盘访问", () => {
    const { container } = renderMarkdown(
      ["| 名称 | 数量 | 说明 |", "| :--- | ---: | :---: |", "| **甲** | `12` | 第一行 |", "| 乙 | 3 | 第二行 |"].join("\n")
    );
    const wrap = container.querySelector(".md-table-wrap") as HTMLElement;
    expect(wrap).toBeTruthy();
    expect(wrap.getAttribute("tabindex")).toBe("0");
    expect(wrap.getAttribute("role")).toBe("region");
    expect(wrap.getAttribute("aria-label")).toBe("表格");
    const table = wrap.querySelector("table.md-table")!;
    expect(Array.from(table.querySelectorAll("thead th")).map((th) => th.textContent)).toEqual(["名称", "数量", "说明"]);
    const rows = Array.from(table.querySelectorAll("tbody tr"));
    expect(rows).toHaveLength(2);
    expect(Array.from(rows[0]!.querySelectorAll("td")).map((td) => td.textContent)).toEqual(["甲", "12", "第一行"]);
    expect(rows[0]!.querySelector("strong")!.textContent).toBe("甲");
    expect(rows[0]!.querySelector("code.md-inline-code")!.textContent).toBe("12");
    expect((table.querySelectorAll("thead th")[0] as HTMLElement).style.textAlign).toBe("left");
    expect((table.querySelectorAll("thead th")[1] as HTMLElement).style.textAlign).toBe("right");
    expect((table.querySelectorAll("thead th")[2] as HTMLElement).style.textAlign).toBe("center");
  });

  it("反斜杠转义与多段空行合并、未闭合围栏与空内容都不崩溃", () => {
    const first = renderMarkdown("\\*不是斜体\\* 与 \\`不是代码\\`");
    expect(first.container.querySelector("em")).toBeNull();
    expect(first.container.querySelector("code")).toBeNull();
    expect(first.container.querySelector("p")!.textContent).toBe("*不是斜体* 与 `不是代码`");
    first.unmount();

    const second = renderMarkdown("```js\nconst unclosed = true;");
    expect(second.container.querySelector("pre.md-code-pre")!.textContent).toBe("const unclosed = true;");
    second.unmount();

    const empty = renderMarkdown("   \n\n");
    expect(empty.container.querySelector(".md-view")).toBeTruthy();
    expect(empty.container.querySelector(".md-view")!.textContent).toBe("");
  });
});

describe("MarkdownView 安全渲染", () => {
  it("原始 HTML（script/img onerror）只作为文本转义显示，不产生真实 DOM 元素", () => {
    const payload = '<script>window.xss = 1</script>\n\n<img src=x onerror="window.xss=2">\n\n**<b>bold?</b>**';
    const { container } = renderMarkdown(payload);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("<script>window.xss = 1</script>");
    expect(container.textContent).toContain('<img src=x onerror="window.xss=2">');
    expect(container.querySelector("strong")!.textContent).toBe("<b>bold?</b>");
    expect(container.querySelector(".md-view")!.innerHTML).not.toContain("<script>");
    expect(container.querySelector(".md-view")!.innerHTML).not.toContain("<img");
  });

  it("危险协议链接（javascript:/data:/vbscript:/大小写混淆/空白注入）不生成可点 href，只保留标签文本", () => {
    const { container } = renderMarkdown(
      [
        "[js](javascript:alert(1))",
        "[data](data:text/html,<script>alert(1)</script>)",
        "[vb](vbscript:msgbox(1))",
        "[mixed](JaVaScRiPt:alert(1))",
        "[spaced]( javascript:alert(1))",
        "[ftp](ftp://example.com/file)",
        "<javascript:alert(1)>",
      ].join("\n\n")
    );
    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.textContent).toContain("js");
    expect(container.textContent).toContain("data");
    expect(container.textContent).toContain("vb");
    expect(container.textContent).toContain("mixed");
    expect(container.textContent).toContain("spaced");
    expect(container.textContent).toContain("ftp");
    expect(container.textContent).toContain("<javascript:alert(1)>");
    expect(container.innerHTML).not.toContain("href=");
  });

  it("代码块/行内代码中的 HTML 保持原样文本，不执行/不解析；合法链接仍能生成", () => {
    const { container } = renderMarkdown(
      ["```html", "<img src=x onerror=alert(1)>", "```", "", "`<script>alert(1)</script>`", "", "[ok](https://ok.example.com)"].join("\n")
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("pre.md-code-pre")!.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(container.querySelector("code.md-inline-code")!.textContent).toBe("<script>alert(1)</script>");
    const link = container.querySelector("a.md-link") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("https://ok.example.com");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });
});
