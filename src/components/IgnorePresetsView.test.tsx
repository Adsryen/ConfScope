/**
 * @vitest-environment jsdom
 */
import { fireEvent, render, screen } from "../test/react";
import { beforeEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../i18n";
import IgnorePresetsView from "./IgnorePresetsView";

describe("IgnorePresetsView standalone page", () => {
  beforeEach(() => localStorage.clear());

  it("独立页面带页头并渲染全局预设管理器", () => {
    localStorage.setItem("locale", "zh-CN");
    render(
      <I18nProvider>
        <IgnorePresetsView />
      </I18nProvider>
    );
    expect(screen.getByRole("heading", { level: 3, name: "忽略键预设" })).toBeInTheDocument();
    expect(screen.getByText("全局预设库：在配置对比、配置矩阵间共用；已保存的规则不再需要每次重配。")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 5, name: "默认方案" })).toBeInTheDocument();
    expect(document.querySelector(".ignore-presets-page-body .ignore-preset-manager")).toBeInTheDocument();
    // 独立页把新建主按钮放在页头；点击后由管理器打开左栏行内创建表单。
    expect(document.querySelectorAll(".ignore-preset-new-btn")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "新建预设" }));
    expect(screen.getByLabelText("新预设名称")).toHaveFocus();
  });
});
