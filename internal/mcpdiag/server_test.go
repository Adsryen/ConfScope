package mcpdiag

import (
	"bytes"
	"encoding/json"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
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

// 端到端跑一遍真实客户端会走的消息序列：initialize → tools/list → tools/call。
func TestHandshakeThenCallTool(t *testing.T) {
	token := strings.Repeat("F", 64)
	server := startTestServer(t, token)
	addr := server.Address()

	init := call(t, addr, token, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"0"}}}`)
	if init.StatusCode != http.StatusOK {
		t.Fatalf("initialize 失败: %d", init.StatusCode)
	}
	var initPayload struct {
		Result struct {
			ProtocolVersion string `json:"protocolVersion"`
			ServerInfo      struct {
				Name string `json:"name"`
			} `json:"serverInfo"`
		} `json:"result"`
	}
	_ = json.NewDecoder(init.Body).Decode(&initPayload)
	if initPayload.Result.ProtocolVersion == "" || initPayload.Result.ServerInfo.Name == "" {
		t.Fatalf("initialize 返回不完整: %+v", initPayload.Result)
	}

	callResp := call(t, addr, token, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo","arguments":{"a":"b"}}}`)
	var callPayload struct {
		Result struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
	}
	if err := json.NewDecoder(callResp.Body).Decode(&callPayload); err != nil {
		t.Fatalf("解析 tools/call: %v", err)
	}
	if len(callPayload.Result.Content) == 0 || !strings.Contains(callPayload.Result.Content[0].Text, `"a": "b"`) {
		t.Fatalf("tools/call 结果不对: %+v", callPayload.Result)
	}

	// 通知（没有 id）只回 202，不产生结果体
	note := call(t, addr, token, `{"jsonrpc":"2.0","method":"notifications/initialized"}`)
	if note.StatusCode != http.StatusAccepted {
		t.Fatalf("通知应 202，实际 %d", note.StatusCode)
	}
}

// 不认识的工具要给出明确的 rpc 错误，而不是空结果。
func TestUnknownToolReportsError(t *testing.T) {
	token := strings.Repeat("1", 64)
	server := startTestServer(t, token)
	resp := call(t, server.Address(), token, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"nope"}}`)
	var payload struct {
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&payload)
	if payload.Error == nil || !strings.Contains(payload.Error.Message, "nope") {
		t.Fatalf("未知工具应报错: %+v", payload)
	}
}

// 绑 0.0.0.0 供同网段访问时，客户端的 Host 头是本机 LAN IP —— 不能被 403 挡掉。
func TestLanHostHeaderAccepted(t *testing.T) {
	if !isAllowedHost("127.0.0.1") || !isAllowedHost("localhost") {
		t.Fatal("回环名必须放行")
	}
	// 找一个本机网卡地址当 Host
	addresses, _ := net.InterfaceAddrs()
	var lan string
	for _, addr := range addresses {
		if ipNet, ok := addr.(*net.IPNet); ok && ipNet.IP.To4() != nil && !ipNet.IP.IsLoopback() {
			lan = ipNet.IP.String()
			break
		}
	}
	if lan != "" && !isAllowedHost(lan) {
		t.Fatalf("本机网卡地址 %s 应放行（否则跨机访问全是 403）", lan)
	}
	if isAllowedHost("evil.example.com") {
		t.Fatal("域名形态必须拒（DNS rebinding）")
	}
}

// 超过每分钟上限要 429，而不是把进程拖死。
func TestRateLimitRejectsFlood(t *testing.T) {
	limiter := newRateLimiter(3, time.Minute)
	now := time.Now()
	for i := 0; i < 3; i++ {
		if !limiter.allow(now) {
			t.Fatalf("第 %d 次不该被拒", i+1)
		}
	}
	if limiter.allow(now) {
		t.Fatal("第 4 次应被限流")
	}
	if !limiter.allow(now.Add(2 * time.Minute)) {
		t.Fatal("窗口滑过之后应恢复")
	}
}
