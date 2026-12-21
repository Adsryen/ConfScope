/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { auditOperation } from "./operationAudit";
import { sessionsFromJsonlLines } from "./auditSessionLog";
import {
  addRuleToIgnorePreset,
  createIgnoreKeyPreset,
  deleteIgnoreKeyPreset,
  duplicateIgnoreKeyPreset,
  renameIgnoreKeyPreset,
} from "../store/settings";

type BridgeWindow = Window & { __auditBridge?: { appendAuditEvent: (payload: Record<string, unknown>) => void } };

afterEach(() => {
  delete (window as BridgeWindow).__auditBridge;
  localStorage.clear();
});

describe("operationAudit", () => {
  it("记录独立操作会话：kind/scope/result/label/脱敏 detail 可被审计日志解析", () => {
    const appendAuditEvent = vi.fn();
    (window as BridgeWindow).__auditBridge = { appendAuditEvent };
    auditOperation("rule_delete", "删除忽略规则 *.password", { presetId: "p1", pattern: "*.password" });
    expect(appendAuditEvent).toHaveBeenCalledTimes(1);
    const event = appendAuditEvent.mock.calls[0][0];
    expect(event).toMatchObject({
      schema: 1,
      kind: "rule_delete",
      scope: "operation",
      result: "success",
      label: "删除忽略规则 *.password",
      operation: { presetId: "p1", pattern: "*.password" },
    });
    expect(String(event.sessionId)).toMatch(/^op-/);
    const grouped = sessionsFromJsonlLines([JSON.stringify(event)]);
    expect(grouped.get(String(event.sessionId))).toHaveLength(1);
  });

  it("预设与规则的新建/改因/改名/复制/删除自动写入操作审计，不记录令牌", () => {
    const appendAuditEvent = vi.fn();
    (window as BridgeWindow).__auditBridge = { appendAuditEvent };
    const preset = createIgnoreKeyPreset({ name: "审计方案" });
    addRuleToIgnorePreset(preset.id, { pattern: "*.password", reason: "敏感字段" });
    renameIgnoreKeyPreset(preset.id, "审计方案改名");
    const copy = duplicateIgnoreKeyPreset(preset.id);
    expect(copy).toBeTruthy();
    deleteIgnoreKeyPreset(copy!.id);
    deleteIgnoreKeyPreset(preset.id);
    const kinds = appendAuditEvent.mock.calls.map((call) => call[0].kind);
    expect(kinds).toEqual(expect.arrayContaining(["preset_create", "rule_add", "preset_rename", "preset_delete"]));
    const serialized = JSON.stringify(appendAuditEvent.mock.calls);
    expect(serialized).not.toContain("token");
  });
});
