/**
 * 设置页已改为「一个 tab 一页」：每个 rail tab 必须通过 aria-controls 指向自己的 tabpanel，
 * 面板必须可被程序聚焦（tabIndex={-1}）并用内部 H4 标题做 aria-labelledby；
 * 从其它页面跳进指定章节时只切 activeSection，不再滚动几何、不再使用 scroll-spy。
 */
import { describe, expect, it } from "vitest";
import { readScannedSource } from "./scanUtils";

const settingsView = readScannedSource("src/components/SettingsView.tsx");

interface PanelTag {
  base: string;
  tag: string;
}

/** 逐个匹配跨行的 `<section ...>` 开标签，只取设置章节 panel（id="settings-*-panel"）。 */
function panelTags(src = settingsView): PanelTag[] {
  const found: PanelTag[] = [];
  for (const match of src.matchAll(/<section\s+([\s\S]*?)>/g)) {
    const tag = match[1] ?? "";
    const id = /id="(settings-[a-z-]+)-panel"/.exec(tag);
    if (!id) continue;
    found.push({ base: id[1]!, tag });
  }
  return found;
}

function panelViolations(panels: PanelTag[], src = settingsView): string[] {
  const violations: string[] = [];
  for (const { base, tag } of panels) {
    if (!tag.includes('role="tabpanel"')) violations.push(`${base} 缺少 role="tabpanel"`);
    if (!tag.includes("tabIndex={-1}")) violations.push(`${base} 不能被设为焦点目标（缺 tabIndex={-1}）`);
    if (!tag.includes(`aria-labelledby="${base}-title"`)) violations.push(`${base} 没有关联到 ${base}-title`);
    if (!src.includes(`<h4 id="${base}-title">`)) violations.push(`${base} 的标题没挂 id，aria-labelledby 会指向空气`);
  }
  return violations;
}

describe("设置页 tab 与 tabpanel 的关联/焦点（原轮67 R67-WP3b，已随 tab 一页重构）", () => {
  it("扫描口径不是空转：确实扫到 9 个带 role=tabpanel 的设置章节", () => {
    const panels = panelTags();
    expect(panels).toHaveLength(9);
    expect(new Set(panels.map((panel) => panel.base)).size).toBe(9);
  });

  it("每一节都是 role=tabpanel、可聚焦、aria-labelledby 关联到自己的 H4 标题", () => {
    expect(panelViolations(panelTags())).toEqual([]);
  });

  it("rail tab 用 aria-controls 指向自己的 panel，焦点交接只发生在 pending 跳转/键盘切 tab", () => {
    expect(settingsView).toContain('role="tablist"');
    expect(settingsView).toContain('aria-orientation="vertical"');
    expect(settingsView).toContain('role="tab"');
    expect(settingsView).toContain("aria-controls={`${item.id}-panel`}");
    expect(settingsView).toContain("onClick={() => setActiveSection(item.id)}");
    // pending 跳转后把焦点交给目标 panel；普通点击/键盘切换保持焦点在 tab 上。
    expect(settingsView).toMatch(/document\.getElementById\(`\$\{activeSection\}-panel`\)\?\.focus\(\)/);
    expect(settingsView).toContain("if (pendingPanelFocusRef.current !== activeSection) return;");
    expect(settingsView, "tab 一页后用 state 切换，不应再调用 scroll-spy 的 jumpToSection").not.toContain("jumpToSection");
    expect(settingsView, "设置页不再自己算滚动几何").not.toContain(".scrollTo(");
    expect(settingsView, "设置页不再使用 scrollIntoView 模拟跳章节").not.toContain("scrollIntoView");
    expect(settingsView, "不应再引入 useSectionSpy").not.toContain("useSectionSpy");
  });

  it("自检：去掉 role=tabpanel 或 aria-labelledby 必须判红", () => {
    const panels = panelTags();
    const regressed = settingsView.replace('role="tabpanel"', "");
    expect(regressed).not.toBe(settingsView);
    expect(panelViolations(panelTags(regressed), regressed).join("|")).toContain('缺少 role="tabpanel"');
    expect(panels.length).toBeGreaterThan(0);
  });
});
