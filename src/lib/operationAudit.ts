import { appendAuditEvent } from "./auditSession";

let operationSeq = 0;

/** 记录一条用户/后台可读的操作审计；secret/token/正文不放进 detail。 */
export function auditOperation(
  kind: string,
  label: string,
  detail?: Record<string, unknown>,
  result: "success" | "failure" = "success",
  error?: string,
): void {
  try {
    operationSeq += 1;
    appendAuditEvent({
      kind,
      sessionId: `op-${Date.now().toString(36)}-${operationSeq.toString(36)}`,
      scope: "operation",
      result,
      label,
      ...(error ? { error } : {}),
      ...(detail && Object.keys(detail).length > 0 ? { operation: detail } : {}),
    });
  } catch {
    // 审计失败不影响主流程
  }
}
