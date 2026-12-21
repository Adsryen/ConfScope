package app

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync/atomic"
	"time"

	"confscope/internal/audit"
	"confscope/internal/mcpdiag"
)

var auditSeq atomic.Uint64

func nextAuditSessionID(prefix string) string {
	seq := auditSeq.Add(1)
	return fmt.Sprintf("%s-%d-%d", prefix, time.Now().UnixMilli(), seq)
}

// appendAuditJSON 是 Go 侧结构化审计事件的唯一写入口（与前端 __auditBridge 共用 audit-trail.jsonl）。
// 写失败不阻断主流程；调用方必须先完成脱敏。
func appendAuditJSON(event map[string]any) {
	dir := auditDataDir()
	if dir == "" {
		return
	}
	raw, err := json.Marshal(event)
	if err != nil {
		return
	}
	if err := audit.Append(dir, string(raw)); err != nil {
		println("audit append failed:", err.Error())
	}
}

// appendOperationalAudit 记录后端主动执行/拒绝的高影响操作（备份、恢复、快照、隧道、策略等）。
func appendOperationalAudit(kind, label, result, errText string, detail map[string]any) {
	if result == "" {
		result = "success"
	}
	event := map[string]any{
		"schema":    1,
		"ts":        time.Now().UTC().Format(time.RFC3339Nano),
		"kind":      kind,
		"sessionId": nextAuditSessionID("op"),
		"scope":     "operation",
		"result":    result,
		"label":     label,
	}
	if errText != "" {
		event["error"] = errText
	}
	if len(detail) > 0 {
		event["operation"] = detail
	}
	appendAuditJSON(event)
}

func sanitizeString(value string, limit int) string {
	value = strings.TrimSpace(value)
	if len(value) > limit {
		return value[:limit] + "…"
	}
	return value
}

// sanitizeMCPArgs 只保留定位与风险判断所需的参数；绝不记录令牌、confirm 串、配置正文或 probe query。
func sanitizeMCPArgs(args map[string]any) map[string]any {
	out := map[string]any{}
	for _, key := range []string{"connectionId", "namespace", "group", "dataId", "serviceName", "pageSize", "limit", "allowProduction"} {
		value, ok := args[key]
		if !ok {
			continue
		}
		switch v := value.(type) {
		case string:
			out[key] = sanitizeString(v, 160)
		case float64, bool:
			out[key] = v
		}
	}
	if raw, ok := args["content"].(string); ok {
		out["contentLength"] = len(raw)
	}
	if paths, ok := args["paths"].([]any); ok {
		out["pathsCount"] = len(paths)
	}
	return out
}

func mcpAuditLabel(event mcpdiag.AuditEvent, safeArgs map[string]any) string {
	switch event.Kind {
	case "mcp_tool_call":
		label := "MCP 工具 · " + event.Tool
		if dataID, _ := safeArgs["dataId"].(string); dataID != "" {
			label += " · " + dataID
		}
		if connID, _ := safeArgs["connectionId"].(string); connID != "" {
			label += " @ " + connID
		}
		return label
	case "mcp_rpc":
		return "MCP RPC · " + event.RPC
	case "mcp_notification":
		return "MCP 通知 · " + event.RPC
	case "mcp_auth_failed":
		return "MCP 请求被拒绝 · 令牌无效或缺失"
	case "mcp_rate_limited":
		return "MCP 请求被拒绝 · 超过速率上限"
	case "mcp_rejected":
		return "MCP 请求被拒绝 · " + event.Error
	case "mcp_error":
		if event.Tool != "" {
			return "MCP 工具失败 · " + event.Tool
		}
		if event.RPC != "" {
			return "MCP 调用失败 · " + event.RPC
		}
		return "MCP 请求失败"
	default:
		return "MCP · " + event.Kind
	}
}

// auditMCPCall 把 mcpdiag 的每次请求/拒绝写成独立审计会话（一个请求一行可读记录）。
func auditMCPCall(event mcpdiag.AuditEvent) {
	safeArgs := sanitizeMCPArgs(event.Args)
	result := "success"
	if !event.OK {
		result = "failure"
	}
	record := map[string]any{
		"schema":     1,
		"ts":         event.At.UTC().Format(time.RFC3339Nano),
		"kind":       event.Kind,
		"sessionId":  fmt.Sprintf("mcp-%s-%d", event.Instance, auditSeq.Add(1)),
		"scope":      "mcp",
		"result":     result,
		"label":      mcpAuditLabel(event, safeArgs),
		"tool":       event.Tool,
		"rpc":        event.RPC,
		"remote":     event.Remote,
		"durationMs": event.Duration,
		"note":       event.Note,
	}
	if event.Error != "" {
		record["error"] = sanitizeString(event.Error, 400)
	}
	if len(safeArgs) > 0 {
		record["operation"] = safeArgs
		if dataID, _ := safeArgs["dataId"].(string); dataID != "" {
			record["dataId"] = dataID
		}
		if group, _ := safeArgs["group"].(string); group != "" {
			record["group"] = group
		}
	}
	appendAuditJSON(record)
}

func appendMcpLifecycleAudit(kind, label, result, errText string, detail map[string]any) {
	if result == "" {
		result = "success"
	}
	record := map[string]any{
		"schema":    1,
		"ts":        time.Now().UTC().Format(time.RFC3339Nano),
		"kind":      kind,
		"sessionId": nextAuditSessionID("mcp"),
		"scope":     "mcp",
		"result":    result,
		"label":     label,
	}
	if errText != "" {
		record["error"] = errText
	}
	if len(detail) > 0 {
		record["operation"] = detail
	}
	appendAuditJSON(record)
}
