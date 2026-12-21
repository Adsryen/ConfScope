// @vitest-environment jsdom
import { describe, it, expect, beforeEach, type Mock, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "../test/react";
import { I18nProvider } from "../i18n";
import LogViewer from "./LogViewer";
import {
  createAuditSession,
  auditSessionEvent,
  endAuditSession,
  __resetAuditSessionsForTest,
} from "../lib/auditSessionLog";

vi.mock("../../wailsjs/go/app/App", () => ({
  ReadAuditLogLines: vi.fn().mockResolvedValue([]),
  GetAppInfo: vi.fn().mockResolvedValue({ name: "ConfScope", version: "1.8.0", updateSources: [] }),
}));
import { ReadAuditLogLines } from "../../wailsjs/go/app/App";

function renderViewer() {
  return render(<I18nProvider><LogViewer /></I18nProvider>);
}

describe("LogViewer 表格视图", () => {
  beforeEach(() => {
    localStorage.setItem("locale", "zh-CN");
    __resetAuditSessionsForTest();
    (ReadAuditLogLines as unknown as Mock).mockClear();
    (ReadAuditLogLines as unknown as Mock).mockResolvedValue([]);
  });

  it("实时对比会话渲染为表格行；点击行内展开事件时间线与原始 JSON", async () => {
    const id = createAuditSession("compare");
    auditSessionEvent(id, { kind: "compare_start", mode: "text", left: "L", right: "R" });
    auditSessionEvent(id, { kind: "compare_result", result: "success", additions: 2, deletions: 1, identical: false });
    endAuditSession(id, "success");
    const { container } = renderViewer();
    await waitFor(() => expect(container.querySelectorAll(".log-table-row").length).toBe(1));
    const row = container.querySelector(`tr[data-session-id="${id}"]`) as HTMLElement;
    expect(row).toBeTruthy();
    expect(row).toHaveTextContent("成功");
    expect(container.querySelector(".data-list")).toBeNull();
    fireEvent.click(row);
    await waitFor(() => expect(container.querySelector(".log-table-expanded-row .log-table-detail")).toBeTruthy());
    expect(container.querySelectorAll(".log-table-timeline-list .log-event").length).toBe(3);
    expect(container.querySelector(".log-jsonl")?.textContent).toContain('"kind":"compare_result"');
    expect(screen.getByRole("button", { name: "复制 JSON" })).toBeTruthy();
    // 点击同一行收起。
    fireEvent.click(row);
    expect(container.querySelector(".log-table-expanded-row")).toBeNull();
  });

  it("持久化会话按 sessionId 分组进表；应用会话展开事件时间线", async () => {
    (ReadAuditLogLines as unknown as Mock).mockResolvedValue([
      '{"schema":1,"ts":"2026-08-28T09:00:00Z","kind":"session_start","sessionId":"apply-1","scope":"apply"}',
      '{"schema":1,"ts":"2026-08-28T09:00:01Z","kind":"apply_plan_start","sessionId":"apply-1","planId":"plan_1","dryRun":false}',
      '{"schema":1,"ts":"2026-08-28T09:00:02Z","kind":"apply_result","sessionId":"apply-1","result":"success"}',
      '{"schema":1,"ts":"2026-08-28T09:00:03Z","kind":"session_end","sessionId":"apply-1","result":"success"}',
    ]);
    const { container } = renderViewer();
    await waitFor(() => expect(container.querySelectorAll(".log-table-row").length).toBe(1));
    const row = container.querySelector('tr[data-session-id="apply-1"]') as HTMLElement;
    expect(row).toHaveTextContent("成功");
    expect(row.querySelector(".log-table-kind")?.textContent).toBe("应用");
    fireEvent.click(row);
    expect(container.querySelectorAll(".log-table-timeline-list .log-event").length).toBe(4);
    expect(container.querySelector(".log-jsonl")?.textContent).toContain('"kind":"apply_result"');
  });

  it("持久化不可用时回退到内存实时会话", async () => {
    (ReadAuditLogLines as unknown as Mock).mockRejectedValue(new Error("no native binding"));
    const id = createAuditSession("audit");
    auditSessionEvent(id, { kind: "audit_run_result", result: "success" });
    endAuditSession(id, "success");
    const { container } = renderViewer();
    await waitFor(() => expect(container.querySelectorAll(".log-table-row").length).toBe(1));
    expect(container.querySelector(".log-table-row")).toHaveAttribute("data-session-id", id);
  });

  it("类型筛选带数量胶囊；再次点击已激活类型恢复全部", async () => {
    const cId = createAuditSession("compare");
    endAuditSession(cId, "success");
    const aId = createAuditSession("audit");
    endAuditSession(aId, "success");
    const { container } = renderViewer();
    await waitFor(() => expect(container.querySelectorAll(".log-table-row").length).toBe(2));
    const compareBtn = screen.getAllByRole("button").find((el) => (el.textContent ?? "").trim().startsWith("对比"));
    expect(compareBtn).toBeTruthy();
    expect(compareBtn?.querySelector(".log-table-tab-count")?.textContent).toBe("1");
    fireEvent.click(compareBtn!);
    await waitFor(() => expect(container.querySelectorAll(".log-table-row").length).toBe(1));
    expect(container.querySelector(".log-table-row")).toHaveAttribute("data-session-id", cId);
    fireEvent.click(compareBtn!);
    await waitFor(() => expect(container.querySelectorAll(".log-table-row").length).toBe(2));
  });

  it("表格行键盘可达：Enter 与空格展开/切换行，aria-expanded/current 同步", async () => {
    const aId = createAuditSession("compare");
    const cId = createAuditSession("audit");
    endAuditSession(aId, "success");
    endAuditSession(cId, "success");
    const { container } = renderViewer();
    await waitFor(() => expect(container.querySelectorAll(".log-table-row").length).toBe(2));
    const rows = Array.from(container.querySelectorAll<HTMLElement>(".log-table-row"));
    expect(rows[0]).toHaveAttribute("role", "button");
    expect(rows[0]).toHaveAttribute("tabindex", "0");
    fireEvent.keyDown(rows[0], { key: "Enter" });
    expect(rows[0]).toHaveAttribute("aria-expanded", "true");
    expect(rows[0]).toHaveAttribute("aria-current", "true");
    fireEvent.keyDown(rows[1], { key: " " });
    expect(rows[1]).toHaveAttribute("aria-expanded", "true");
    expect(rows[1]).toHaveAttribute("aria-current", "true");
    expect(rows[0]).not.toHaveAttribute("aria-current");
    expect(rows[0]).toHaveAttribute("aria-expanded", "false");
  });

  it("MCP 单事件展示工具摘要与脱敏参数；操作审计展示前后结构；搜索无结果显示空态并可清除", async () => {
    const lines = [
      {
        schema: 1, ts: "2026-12-21T16:03:58+08:00", kind: "mcp_tool_call", sessionId: "mcp-1", scope: "mcp", result: "success",
        label: "MCP 工具 · publish_config · app.yaml @ prod", tool: "publish_config", rpc: "tools/call", remote: "127.0.0.1", durationMs: 382,
        operation: { connectionId: "prod", dataId: "app.yaml", allowProduction: true, contentLength: 2841 },
      },
      {
        schema: 1, ts: "2026-12-21T16:03:22+08:00", kind: "rule_delete", sessionId: "op-1", scope: "operation", result: "success",
        label: "删除忽略规则 *.password ←「生产通用」", operation: { presetId: "preset-prod-01", presetName: "生产通用", ruleId: "ignore_rule_77", pattern: "*.password", onlyDataId: "" },
      },
    ];
    (ReadAuditLogLines as unknown as Mock).mockResolvedValue(lines.map((line) => JSON.stringify(line)));
    const { container } = renderViewer();
    await waitFor(() => expect(container.querySelectorAll(".log-table-row").length).toBe(2));
    const mcp = container.querySelector('tr[data-session-id="mcp-1"]') as HTMLElement;
    expect(mcp).toHaveTextContent("MCP");
    expect(mcp).toHaveTextContent("prod / app.yaml");
    expect(mcp).toHaveTextContent("382 ms");
    fireEvent.click(mcp);
    const detail = container.querySelector(".log-table-detail") as HTMLElement;
    expect(detail).toHaveTextContent("publish_config");
    expect(detail).toHaveTextContent("382 ms");
    expect(detail).toHaveTextContent("contentLength");
    expect(detail).toHaveTextContent("2841");
    const op = container.querySelector('tr[data-session-id="op-1"]') as HTMLElement;
    fireEvent.click(op);
    expect(container.querySelector(".log-table-detail")).toHaveTextContent("preset-prod-01");
    expect(container.querySelector(".log-table-detail")).toHaveTextContent("ignore_rule_77");

    const search = screen.getByLabelText("搜索审计日志");
    fireEvent.change(search, { target: { value: "rotate-token" } });
    await waitFor(() => expect(container.querySelectorAll(".log-table-row").length).toBe(0));
    expect(container.querySelector(".log-table-empty-state")).toHaveTextContent("没有匹配的审计记录");
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    await waitFor(() => expect(container.querySelectorAll(".log-table-row").length).toBe(2));
  });
});