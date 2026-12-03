/**
 * 编辑态测试驱动：编辑区是 CodeMirror（contenteditable），不再是 textarea。
 * 测试只通过「正文」这一个口径读写，避免各自去摸 DOM 细节。
 *
 * 仅测试引用；生产入口不 import 本文件。
 */
import { act, fireEvent } from "../test/react";
import { EditorView } from "@codemirror/view";

const CONTENT = ".cm-content";

/** 编辑区正文容器；编辑器不在场时返回 null（旧测试用它判断「编辑态是否关闭」）。 */
export function editorContent(scope: ParentNode = document): HTMLElement | null {
  return scope.querySelector<HTMLElement>(CONTENT);
}

export function editorView(scope: ParentNode = document): EditorView {
  const element = editorContent(scope);
  if (!element) throw new Error("找不到编辑区（.cm-content）：编辑器不在场");
  const view = EditorView.findFromDOM(element);
  if (!view) throw new Error("找不到 CodeMirror 实例");
  return view;
}

export function getEditorText(scope: ParentNode = document): string {
  return editorView(scope).state.doc.toString();
}

/** 整篇替换正文，走与用户输入同一条 onChange 出口。 */
export function setEditorText(text: string, scope: ParentNode = document): void {
  const view = editorView(scope);
  // 与 fireEvent 同一条 act 边界：宿主立刻读到新草稿。
  act(() => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  });
}

/** 在编辑区里按键（快捷键与编辑器自身的 keymap 都挂在这里）。 */
export function pressInEditor(init: KeyboardEventInit, scope: ParentNode = document): void {
  fireEvent.keyDown(editorView(scope).contentDOM, init);
}

/** 设置编辑区的选区（0 基字符偏移；from === to 表示折叠光标）。 */
export function setEditorSelection(from: number, to: number = from, scope: ParentNode = document): void {
  const view = editorView(scope);
  act(() => {
    view.dispatch({ selection: { anchor: from, head: to } });
  });
}

/** 把焦点放进编辑区正文。 */
export function focusEditor(scope: ParentNode = document): HTMLElement {
  const element = editorContent(scope);
  if (!element) throw new Error("找不到编辑区（.cm-content）：编辑器不在场");
  act(() => {
    element.focus();
  });
  return element;
}
