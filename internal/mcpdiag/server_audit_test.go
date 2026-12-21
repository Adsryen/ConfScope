package mcpdiag

import (
	"net/http"
	"strings"
	"sync"
	"testing"
)

func TestAuditCallbackCapturesCallsAndRejections(t *testing.T) {
	token := strings.Repeat("A", 64)
	var mu sync.Mutex
	var events []AuditEvent
	server, err := New(Options{
		Bind: "127.0.0.1", Port: 0, Token: token, Permission: PermissionReadOnly,
		Tools: []Tool{
			{Name: "echo", Call: func(args map[string]any) (any, error) { return args, nil }},
			{Name: "fail_tool", Call: func(map[string]any) (any, error) { return nil, errTestFail }},
			{Name: "publish_config", Call: func(map[string]any) (any, error) { return "should_not_run", nil }},
		},
		Audit: func(event AuditEvent) {
			mu.Lock()
			events = append(events, event)
			mu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if _, err := server.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer server.Stop()
	addr := server.Address()
	// 鉴权失败、非 ID 通知、成功工具、工具失败、写权限拒绝、未知工具、解析失败都必须有审计记录。
	if code := call(t, addr, "", `{"jsonrpc":"2.0","id":1,"method":"ping"}`).StatusCode; code != http.StatusUnauthorized {
		t.Fatalf("want 401 got %d", code)
	}
	_ = call(t, addr, token, `{"jsonrpc":"2.0","method":"notifications/initialized"}`)
	_ = call(t, addr, token, `{"jsonrpc":"2.0","id":2,"method":"initialize"}`)
	_ = call(t, addr, token, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{"a":"b"}}}`)
	_ = call(t, addr, token, `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"fail_tool","arguments":{"dataId":"app.yaml"}}}`)
	_ = call(t, addr, token, `{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"publish_config","arguments":{"dataId":"app.yaml"}}}`)
	_ = call(t, addr, token, `{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"nope"}}`)
	_ = call(t, addr, token, `{bad json`)
	mu.Lock()
	defer mu.Unlock()
	want := map[string]int{"mcp_auth_failed": 1, "mcp_notification": 1, "mcp_rpc": 1, "mcp_tool_call": 4, "mcp_error": 1}
	for kind, count := range want {
		got := 0
		for _, event := range events {
			if event.Kind == kind {
				got++
			}
		}
		if got != count {
			t.Fatalf("kind %s want %d got %d; events=%+v", kind, count, got, events)
		}
	}
	failedTools := 0
	for _, event := range events {
		if event.Tool == "fail_tool" || event.Tool == "publish_config" || event.Tool == "nope" {
			if event.OK || event.Error == "" {
				t.Fatalf("failed tool call must be audited as failed with reason: %+v", event)
			}
			failedTools++
		}
		if event.Kind == "mcp_auth_failed" && strings.Contains(event.Error+event.Note, token) {
			t.Fatalf("audit event leaked token: %+v", event)
		}
	}
	if failedTools != 3 {
		t.Fatalf("want 3 failed tool audit events got %d", failedTools)
	}
}

type auditTestError string

func (e auditTestError) Error() string { return string(e) }

const errTestFail = auditTestError("test tool failure")
