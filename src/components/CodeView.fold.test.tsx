/**
 * @vitest-environment jsdom
 */
import { fireEvent, render, waitFor } from "../test/react";
import { beforeEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../i18n";
import CodeView from "./CodeView";

/**
 * YAML 层级折叠（轮·二开）：默认全展开，点行号槽的三角按块收起。
 *
 * 三条硬口径：
 * 1. 被收起的行只是 display:none，`.code-area` 的 textContent 必须与原文逐字相等；
 * 2. 行号仍然显示**真实行号**，但几何按可见行排（top = PAD_TOP + displayIndex * ROW_H）；
 * 3. 折叠槽里的三角不得进入 `.code-ln` 的 textContent —— 既有几何断言靠文本找行号。
 */
const YAML = ["server:", "  port: 8080", "  ssl:", "    enabled: true", "    key: /a", "  name: x", "other: 1"].join("\n");

function renderView(code = YAML, format: "YAML" | "TEXT" = "YAML") {
  localStorage.setItem("locale", "zh-CN");
  return render(
    <I18nProvider>
      <CodeView code={code} format={format} />
    </I18nProvider>
  );
}

function lineNumbers(container: HTMLElement): (string | null)[] {
  return [...container.querySelectorAll<HTMLElement>(".code-gutter .code-ln")].map((el) => el.textContent);
}

function foldButton(container: HTMLElement, lineText: string): HTMLButtonElement {
  const row = [...container.querySelectorAll<HTMLElement>(".code-ln")].find((el) => el.textContent === lineText);
  expect(row, `行号槽里没有第 ${lineText} 行`).toBeTruthy();
  const button = row!.querySelector<HTMLButtonElement>(".code-fold-btn");
  expect(button).toBeTruthy();
  return button!;
}

function areaText(container: HTMLElement): string {
  return (container.querySelector(".code-area") as HTMLElement).textContent ?? "";
}

beforeEach(() => {
  localStorage.clear();
});

describe("CodeView YAML 层级折叠", () => {
  it("默认全展开：行号齐全、不产生行包装、正文文本不变", () => {
    const { container } = renderView();
    expect(lineNumbers(container)).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
    expect(container.querySelectorAll(".code-row")).toHaveLength(0);
    expect(areaText(container)).toBe(YAML);
  });

  it("可折叠行带三角，文案说清会收起几行；三角文本不进行号", () => {
    const { container } = renderView();
    expect(foldButton(container, "1").title).toBe("收起这 5 行");
    expect(foldButton(container, "3").title).toBe("收起这 2 行");
    // 第 2 / 7 行没有子块，不应有槽
    const second = [...container.querySelectorAll<HTMLElement>(".code-ln")].find((el) => el.textContent === "2");
    expect(second?.querySelector(".code-fold-btn")).toBeNull();
  });

  it("收起源块：子行连同行号一起消失，正文 textContent 仍与原文逐字相等", () => {
    const { container } = renderView();
    fireEvent.click(foldButton(container, "1"));

    expect(lineNumbers(container)).toEqual(["1", "7"]);
    expect(container.querySelectorAll(".code-row.is-folded")).toHaveLength(5);
    expect(areaText(container)).toBe(YAML);
    expect(foldButton(container, "1").title).toBe("展开这 5 行");

    // 第 7 行现在是第 2 个可见行：top = PAD_TOP(6) + 1 * ROW_H(20)
    const lastRow = [...container.querySelectorAll<HTMLElement>(".code-ln")].find((el) => el.textContent === "7");
    expect(lastRow?.style.top).toBe("26px");
  });

  it("再点一下展开回原样", () => {
    const { container } = renderView();
    fireEvent.click(foldButton(container, "1"));
    expect(lineNumbers(container)).toEqual(["1", "7"]);

    fireEvent.click(foldButton(container, "1"));
    expect(lineNumbers(container)).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
    expect(container.querySelectorAll(".code-row")).toHaveLength(0);
  });

  it("只收内层时，同父块的兄弟行仍然可见", () => {
    const { container } = renderView();
    fireEvent.click(foldButton(container, "3"));

    expect(lineNumbers(container)).toEqual(["1", "2", "3", "6", "7"]);
    expect(container.querySelectorAll(".code-row.is-folded")).toHaveLength(2);
    expect(areaText(container)).toBe(YAML);
  });

  it("换正文后折叠状态清零，不会按旧行号折错块", () => {
    const view = renderView();
    fireEvent.click(foldButton(view.container, "1"));
    expect(lineNumbers(view.container)).toEqual(["1", "7"]);

    view.rerender(
      <I18nProvider>
        <CodeView code={"a: 1\nb: 2"} format="YAML" />
      </I18nProvider>
    );
    expect(lineNumbers(view.container)).toEqual(["1", "2"]);
  });

  it("TEXT 等无层级格式不出现折叠槽", () => {
    const { container } = renderView("a\n  b\n  c", "TEXT");
    expect(container.querySelector(".code-fold-btn")).toBeNull();
  });

  it("查找定位到被收起的行时自动展开，不让命中藏在折叠块里", async () => {
    localStorage.setItem("locale", "zh-CN");
    const view = render(
      <I18nProvider>
        <CodeView code={YAML} format="YAML" />
      </I18nProvider>
    );
    // jsdom 没有布局：clientHeight 恒 0 时定位逻辑会主动放弃，先把可滚几何撑出来。
    const area = view.container.querySelector(".code-area") as HTMLElement;
    let scrollTop = 0;
    Object.defineProperty(area, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    Object.defineProperty(area, "clientHeight", { configurable: true, get: () => 100 });
    Object.defineProperty(area, "scrollHeight", { configurable: true, get: () => 600 });

    fireEvent.click(foldButton(view.container, "1"));
    expect(lineNumbers(view.container)).toEqual(["1", "7"]);

    // 外部内容搜索词命中第 5 行（key: /a），而它正被收起
    view.rerender(
      <I18nProvider>
        <CodeView code={YAML} format="YAML" searchTerm="key: /a" />
      </I18nProvider>
    );
    await waitFor(() => expect(lineNumbers(view.container)).toEqual(["1", "2", "3", "4", "5", "6", "7"]));
    expect(view.container.querySelectorAll(".code-row")).toHaveLength(0);
    expect(areaText(view.container)).toBe(YAML);
  });
});
