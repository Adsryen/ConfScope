package app

import (
	"strings"
	"testing"

	"confscope/internal/mcpdiag"
)

func TestSanitizeMCPArgsDropsSecretsAndContent(t *testing.T) {
	raw := map[string]any{
		"connectionId": "conn-1", "namespace": "ns", "group": "DEFAULT_GROUP", "dataId": "app.yaml",
		"content": "password: super-secret-value", "confirm": "WRITE app.yaml", "token": "tok-secret",
		"query": "accessToken=secret", "paths": []any{"/a", "/b"}, "allowProduction": true,
	}
	safe := sanitizeMCPArgs(raw)
	if safe["connectionId"] != "conn-1" || safe["dataId"] != "app.yaml" || safe["contentLength"] != len("password: super-secret-value") || safe["pathsCount"] != 2 || safe["allowProduction"] != true {
		t.Fatalf("unexpected safe args: %#v", safe)
	}
	for _, banned := range []string{"content", "confirm", "token", "query"} {
		if _, ok := safe[banned]; ok {
			t.Fatalf("sensitive arg %s must not be audited: %#v", banned, safe)
		}
	}
	encoded := strings.TrimSpace(strings.Join([]string{safe["connectionId"].(string), safe["dataId"].(string)}, " "))
	if strings.Contains(encoded, "secret") {
		t.Fatalf("secret leaked in audit: %s", encoded)
	}
}

func TestMcpAuditLabelIsReadable(t *testing.T) {
	label := mcpAuditLabel(mcpdiag.AuditEvent{Kind: "mcp_tool_call", Tool: "publish_config"}, map[string]any{"dataId": "app.yaml", "connectionId": "conn-1"})
	if !strings.Contains(label, "publish_config") || !strings.Contains(label, "app.yaml") || !strings.Contains(label, "conn-1") {
		t.Fatalf("unexpected label: %s", label)
	}
}
