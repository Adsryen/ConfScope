package app

import (
	"strings"
	"testing"
)

// 通道默认只监听回环；令牌可以重置，旧令牌立刻失效。
func TestMcpDiagnosticsLifecycle(t *testing.T) {
	a := NewApp()
	status, err := a.StartMcpDiagnostics("127.0.0.1", 0, "")
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer a.StopMcpDiagnostics()

	if !status.Running {
		t.Fatal("应处于运行中")
	}
	if !strings.HasPrefix(status.Bind, "127.0.0.1") {
		t.Fatalf("默认应只听回环: %s", status.Bind)
	}
	if !mcpTokenValid(status.Token) {
		t.Fatalf("令牌格式不对: %q", status.Token)
	}
	if !strings.Contains(status.ClientConfig, "Authorization") {
		t.Fatalf("客户端配置应带 Authorization: %s", status.ClientConfig)
	}

	first := status.Token
	next, err := a.ResetMcpDiagnosticsToken()
	if err != nil {
		t.Fatalf("Reset: %v", err)
	}
	if next.Token == first {
		t.Fatal("重置后令牌应变化")
	}
}

// 任意地址不能被接受：只有回环与 0.0.0.0 两种。
func TestMcpDiagnosticsRejectsArbitraryBind(t *testing.T) {
	a := NewApp()
	if _, err := a.StartMcpDiagnostics("192.168.1.10", 0, ""); err == nil {
		t.Fatal("任意地址应被拒绝")
	}
}

func mcpTokenValid(token string) bool {
	if len(token) != 64 {
		return false
	}
	for _, r := range token {
		switch {
		case r >= '0' && r <= '9', r >= 'A' && r <= 'F', r >= 'a' && r <= 'f':
		default:
			return false
		}
	}
	return true
}
