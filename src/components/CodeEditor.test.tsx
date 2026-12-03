/**
 * @vitest-environment jsdom
 */
import { createRef } from "react";
import { fireEvent, render, waitFor } from "../test/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { I18nProvider } from "../i18n";
import CodeEditor, { type CodeEditorHandle } from "./CodeEditor";

/**
 * 编辑器已从 textarea + 高亮层换成 CodeMirror 6（编辑态折叠 + 缩进引导线）。
 * 这里的用例按**行为**断言：受控值、保存、跳行、折叠槽、缩进线、搜索标红、缩略图。
 * 旧实现中与 textarea 光标/镜像层几何强绑定的用例随之移除——那些行为由 CodeMirror 承担。
 */

const DOC = ["server:", "  port: 8080", "  ssl:", "    enabled: true", "other: 1"].join("\n");

function editorView(container: HTMLElement): EditorView {
  const dom = container.querySelector(".cm-editor") as HTMLElement | null;
  expect(dom, "没有渲染出 CodeMirror 编辑器").toBeTruthy();
  const view = EditorView.findFromDOM(dom!);
  expect(view, "拿不到 EditorView 实例").toBeTruthy();
  return view!;
}

function mount(value = DOC, props: Record<string, unknown> = {}) {
  localStorage.setItem("locale", "zh-CN");
  const onChange = vi.fn();
  const view = render(
    <I18nProvider>
      <CodeEditor value={value} onChange={onChange} format="YAML" {...props} />
    </I18nProvider>
  );
  return { ...view, onChange };
}

beforeEach(() => {
  localStorage.clear();
});

describe("CodeEditor（CodeMirror）基础行为", () => {
  it("渲染正文与行号", () => {
    const { container } = mount();
    const view = editorView(container);
    expect(view.state.doc.toString()).toBe(DOC);
    expect(container.querySelector(".cm-lineNumbers")?.textContent).toContain("5");
  });

  it("外部 value 变化同步进编辑器", () => {
    const { container, rerender } = mount();
    rerender(
      <I18nProvider>
        <CodeEditor value={"a: 1"} onChange={() => {}} format="YAML" />
      </I18nProvider>
    );
    const view = editorView(container);
    expect(view.state.doc.toString()).toBe("a: 1");
  });

  it("编辑触发 onChange，且内容是完整正文", () => {
    const { container, onChange } = mount();
    const view = editorView(container);
    view.dispatch({ changes: { from: 0, to: 0, insert: "# x\n" } });
    expect(onChange).toHaveBeenCalled();
    expect(onChange.mock.calls.at(-1)?.[0]).toBe(`# x\n${DOC}`);
  });

  it("空内容不渲染缩略图，非空时渲染", () => {
    const empty = mount("");
    expect(empty.container.querySelector(".code-minimap")).toBeNull();

    const full = mount();
    expect(full.container.querySelector(".code-minimap")).not.toBeNull();
  });

  it("showMinimap=false 时收起缩略图", () => {
    const { container } = mount(DOC, { showMinimap: false });
    expect(container.querySelector(".code-minimap")).toBeNull();
  });

  it("aria-label 与 placeholder 落到内容区", () => {
    const { container } = mount("", { ariaLabel: "配置内容", placeholder: "请输入" });
    const content = container.querySelector(".cm-content") as HTMLElement;
    expect(content.getAttribute("aria-label")).toBe("配置内容");
    expect(container.querySelector(".cm-placeholder")?.textContent).toBe("请输入");
  });
});

describe("CodeEditor 保存与跳行", () => {
  it("Ctrl+S 触发 onSave", () => {
    const onSave = vi.fn();
    const { container } = mount(DOC, { onSave });
    fireEvent.keyDown(editorView(container).contentDOM, { key: "s", ctrlKey: true });
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("焦点在查找框里时 Ctrl+S 不算保存：不动宿主的保存（R47 既有口径）", async () => {
    const onSave = vi.fn();
    const { container } = mount(DOC, { onSave });
    fireEvent.keyDown(editorView(container).contentDOM, { key: "f", ctrlKey: true });
    const input = await waitFor(() => {
      const el = container.querySelector(".code-find input") as HTMLInputElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    input.focus();
    fireEvent.keyDown(input, { key: "s", ctrlKey: true });
    expect(onSave).not.toHaveBeenCalled();
  });

  it("revealLine 把光标落到指定行", () => {
    const ref = createRef<CodeEditorHandle>();
    const { container } = render(
      <I18nProvider>
        <CodeEditor ref={ref} value={DOC} onChange={() => {}} format="YAML" />
      </I18nProvider>
    );
    ref.current?.revealLine(3);
    const view = editorView(container);
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(3);
  });
});

describe("CodeEditor 折叠与缩进线", () => {
  it("有折叠槽，且缩进层级处画出引导线", async () => {
    const { container } = mount();
    expect(container.querySelector(".cm-foldGutter")).not.toBeNull();
    await waitFor(() => expect(container.querySelectorAll(".cm-indent-line").length).toBeGreaterThan(0));
    const lines = [...container.querySelectorAll<HTMLElement>(".cm-indent-line")];
    expect(lines.some((el) => el.style.getPropertyValue("--cm-indent-depth") === "1")).toBe(true);
    expect(lines.some((el) => el.style.getPropertyValue("--cm-indent-depth") === "2")).toBe(true);
  });

  it("TEXT 格式不画缩进线也不给折叠区间", () => {
    const { container } = mount(DOC, { format: "TEXT" });
    expect(container.querySelectorAll(".cm-indent-line")).toHaveLength(0);
  });
});

describe("CodeEditor 查找栏（项目自己的 FindBar）", () => {
  it("Ctrl+F 打开查找栏，输入后标红命中，Esc 关闭", async () => {
    const { container } = mount("a\nneedle\nb\nneedle\n");
    fireEvent.keyDown(editorView(container).contentDOM, { key: "f", ctrlKey: true });

    const bar = await waitFor(() => {
      const el = container.querySelector(".code-find");
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    const input = bar.querySelector("input") as HTMLInputElement;
    expect(input).toBeTruthy();

    fireEvent.change(input, { target: { value: "needle" } });
    await waitFor(() => expect(container.querySelectorAll(".cm-search-hit").length).toBe(2));

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(container.querySelectorAll(".cm-search-hit-current").length).toBeGreaterThan(0));

    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(container.querySelector(".code-find")).toBeNull());
  });

  it("关栏后外部内容搜索词仍然标红", async () => {
    const { container } = mount("a\nneedle\nb\n", { searchTerm: "needle" });
    await waitFor(() => expect(container.querySelectorAll(".cm-search-hit").length).toBe(1));
  });

  it("空搜索词不产生标记", () => {
    const { container } = mount(DOC, { searchTerm: "   " });
    expect(container.querySelectorAll(".cm-search-hit")).toHaveLength(0);
  });
});
