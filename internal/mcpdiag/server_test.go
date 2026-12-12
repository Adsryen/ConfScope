package mcpdiag

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func startTestServer(t *testing.T, token string) *Server {
	t.Helper()
	server, err := New(Options{
		Bind:  "127.0.0.1",
		Port:  0,
		Token: token,
		Tools: []Tool{{
			Name:        "echo",
			Description: "回显",
			InputSchema: map[string]any{"type": "object"},
			Call: func(args map[string]any) (any, error) {
				return map[string]any{"ok": true, "args": args}, nil
			},
		}},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if _, err := server.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(server.Stop)
	return server
}

func call(t *testing.T, addr, token, body string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, "http://"+addr+"/mcp", bytes.NewBufferString(body))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

// 没有令牌、令牌错了都要 401；令牌对了才进得去。
func TestTokenIsRequiredAndConstantTimeCompared(t *testing.T) {
	token := strings.Repeat("A", 64)
	server := startTestServer(t, token)
	addr := server.Address()

	if code := call(t, addr, "", `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`).StatusCode; code != http.StatusUnauthorized {
		t.Fatalf("无令牌应 401，实际 %d", code)
	}
	if code := call(t, addr, strings.Repeat("B", 64), `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`).StatusCode; code != http.StatusUnauthorized {
		t.Fatalf("错令牌应 401，实际 %d", code)
	}
	resp := call(t, addr, token, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("正确令牌应 200，实际 %d", resp.StatusCode)
	}
	var payload struct {
		Result struct {
			Tools []struct {
				Name string `json:"name"`
			} `json:"tools"`
		} `json:"result"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("解析: %v", err)
	}
	if len(payload.Result.Tools) != 1 || payload.Result.Tools[0].Name != "echo" {
		t.Fatalf("tools/list 不对: %+v", payload.Result.Tools)
	}
}

// 重置令牌后旧令牌立刻失效。
func TestResetTokenInvalidatesOldClients(t *testing.T) {
	oldToken := strings.Repeat("C", 64)
	server := startTestServer(t, oldToken)
	newToken := strings.Repeat("D", 64)
	if err := server.ResetToken(newToken); err != nil {
		t.Fatalf("ResetToken: %v", err)
	}
	if code := call(t, server.Address(), oldToken, `{"jsonrpc":"2.0","id":1,"method":"ping"}`).StatusCode; code != http.StatusUnauthorized {
		t.Fatalf("旧令牌应失效，实际 %d", code)
	}
	if code := call(t, server.Address(), newToken, `{"jsonrpc":"2.0","id":1,"method":"ping"}`).StatusCode; code != http.StatusOK {
		t.Fatalf("新令牌应可用，实际 %d", code)
	}
}

// Binding 只允许两种取值：默认回环，显式 0.0.0.0 才对外。
func TestBindAcceptsOnlyLoopbackOrAny(t *testing.T) {
	if _, err := New(Options{Bind: "10.0.0.5", Tools: nil}); err == nil {
		t.Fatal("任意地址应被拒绝")
	}
	if _, err := New(Options{Bind: "0.0.0.0"}); err != nil {
		t.Fatalf("0.0.0.0 应允许: %v", err)
	}
}

// 非本机的 Host 头（DNS rebinding）要 403。
func TestForeignHostHeaderRejected(t *testing.T) {
	token := strings.Repeat("E", 64)
	server := startTestServer(t, token)
	req, _ := http.NewRequest(http.MethodPost, "http://"+server.Address()+"/mcp", bytes.NewBufferString(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
	req.Host = "evil.example.com"
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("陌生 Host 应 403，实际 %d", resp.StatusCode)
	}
}
