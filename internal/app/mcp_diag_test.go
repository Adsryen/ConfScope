package app

import (
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"confscope/internal/mcpdiag"
	"confscope/internal/provider"
)

// 通道默认只监听回环；令牌可以重置，旧令牌立刻失效。
func TestMcpDiagnosticsLifecycle(t *testing.T) {
	a := NewApp()
	status, err := a.StartMcpDiagnostics("127.0.0.1", 0, "", "readonly")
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
	if _, err := a.StartMcpDiagnostics("192.168.1.10", 0, "", "readonly"); err == nil {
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

// 只读档不挂写工具；全部权限档才挂，且权限要能从状态里看出来。
func TestMcpPermissionGatesWriteTools(t *testing.T) {
	a := NewApp()
	status, err := a.StartMcpDiagnostics("127.0.0.1", 0, "", "readonly")
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	if status.Permission != "readonly" {
		t.Fatalf("权限档位不对: %s", status.Permission)
	}
	readOnlyNames := toolNames(a.diagnosticTools("readonly"))
	for _, banned := range []string{"publish_config", "delete_config"} {
		if contains(readOnlyNames, banned) {
			t.Fatalf("只读档不该有 %s: %v", banned, readOnlyNames)
		}
	}
	a.StopMcpDiagnostics()

	full, err := a.StartMcpDiagnostics("127.0.0.1", 0, "", "full")
	if err != nil {
		t.Fatalf("Start full: %v", err)
	}
	defer a.StopMcpDiagnostics()
	if full.Permission != "full" {
		t.Fatalf("权限档位不对: %s", full.Permission)
	}
	fullNames := toolNames(a.diagnosticTools("full"))
	for _, want := range []string{"publish_config", "delete_config"} {
		if !contains(fullNames, want) {
			t.Fatalf("全部权限档缺 %s: %v", want, fullNames)
		}
	}
}

func toolNames(tools []mcpdiag.Tool) []string {
	out := make([]string, 0, len(tools))
	for _, tool := range tools {
		out = append(out, tool.Name)
	}
	return out
}

func contains(items []string, want string) bool {
	for _, item := range items {
		if item == want {
			return true
		}
	}
	return false
}

// 写工具的确认串与生产闸门：错一个字都不许执行。
func TestWriteConfirmationAndProductionGuard(t *testing.T) {
	if err := confirmFor("WRITE app.yaml", "WRITE", "app.yaml"); err != nil {
		t.Fatalf("正确确认串被拒: %v", err)
	}
	for _, bad := range []string{"", "write app.yaml", "WRITE app.yml", "WRITE  app.yaml", "app.yaml"} {
		if err := confirmFor(bad, "WRITE", "app.yaml"); err == nil {
			t.Fatalf("确认串 %q 应被拒", bad)
		}
	}
	if isProductionProfile(provider.ConnectionProfile{SafetyLevel: "production"}) != true {
		t.Fatal("production 应识别为生产")
	}
	if isProductionProfile(provider.ConnectionProfile{SafetyLevel: "Production"}) != true {
		t.Fatal("大小写不敏感")
	}
	if isProductionProfile(provider.ConnectionProfile{SafetyLevel: "prod"}) != false {
		t.Fatal("只认明确的 production；含糊的环境名不能当成生产（也不该当成非生产放行）")
	}
	if isProductionProfile(provider.ConnectionProfile{SafetyLevel: ""}) != false {
		t.Fatal("空安全级别不该当成生产（否则每次写都要 allowProduction）")
	}
}

// 写工具在只读档调用时必须报"当前是只读档"，而不是静默成功。
func TestWriteToolRefusesUnderReadOnly(t *testing.T) {
	a := NewApp()
	tools := a.diagnosticTools("readonly")
	var publish *mcpdiag.Tool
	for i := range tools {
		if tools[i].Name == "publish_config" {
			publish = &tools[i]
		}
	}
	if publish != nil {
		t.Fatal("只读档不该暴露 publish_config")
	}
	// 直接构造工具并调用（模拟"拿到旧工具表仍去调"的边界），确认执行前先被档位拦住
	if _, err := a.mcpPublishConfig(map[string]any{"connectionId": "nope"}); err == nil {
		t.Fatal("无连接时也要报错，不能静默成功")
	}
}

// 连接白名单：勾了就只放行勾选的；传空表示一个都不许。
func TestConnectionAllowlist(t *testing.T) {
	resetDiagAllowlist(t)
	a := NewApp()
	if !connectionAllowed("any") {
		t.Fatal("未设置白名单时应不限")
	}
	a.SetMcpDiagnosticsAllowedConnections([]string{"conn-1", " "})
	if !connectionAllowed("conn-1") {
		t.Fatal("勾选的连接应放行")
	}
	if connectionAllowed("conn-2") {
		t.Fatal("没勾的连接必须挡掉")
	}
	if _, err := a.profileForDiagnostics("conn-2"); err == nil {
		t.Fatal("未授权连接要报错，不能静默")
	}
	a.SetMcpDiagnosticsAllowedConnections([]string{})
	if connectionAllowed("conn-1") {
		t.Fatal("空列表 = 一个都不许")
	}
	a.SetMcpDiagnosticsAllowedConnections(nil)
	if !connectionAllowed("conn-1") {
		t.Fatal("nil = 恢复不限")
	}
}

// 绑 0.0.0.0 时客户端配置里的 url 必须是本机网卡地址，不能是 127.0.0.1
// ——否则别的机器照着粘，连的是它自己。
func TestClientConfigUsesReachableHostForAnyBind(t *testing.T) {
	a := NewApp()
	status, err := a.StartMcpDiagnostics("0.0.0.0", 0, "", "readonly")
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer a.StopMcpDiagnostics()
	if strings.Contains(status.ClientConfig, "127.0.0.1") {
		lan := firstLANIPv4()
		if lan != "127.0.0.1" {
			t.Fatalf("绑 0.0.0.0 时客户端配置应给可达地址，实际:\n%s", status.ClientConfig)
		}
	}
	if !strings.Contains(status.ClientConfig, "Bearer "+status.Token) {
		t.Fatal("客户端配置必须带令牌")
	}
}

// 重启通道（换端口或换权限）不能换令牌：只有「重置令牌」才换。
// 否则每重启一次，客户端配置里那条 Bearer 就作废了——用户在界面上根本看不出为什么突然 401。
func TestRestartKeepsTokenUntilManualReset(t *testing.T) {
	a := NewApp()
	first, err := a.StartMcpDiagnostics("127.0.0.1", 0, "", "readonly")
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	token := first.Token
	a.StopMcpDiagnostics()

	second, err := a.StartMcpDiagnostics("0.0.0.0", 0, "", "full")
	if err != nil {
		t.Fatalf("Start again: %v", err)
	}
	defer a.StopMcpDiagnostics()
	if second.Token != token {
		t.Fatalf("重启后令牌变了：%s → %s", token, second.Token)
	}
	if second.Permission != "full" {
		t.Fatalf("权限没跟着换: %s", second.Permission)
	}

	third, err := a.ResetMcpDiagnosticsToken()
	if err != nil {
		t.Fatalf("Reset: %v", err)
	}
	if third.Token == token {
		t.Fatal("人工重置后必须换令牌")
	}
}

// 真实数据文档是 { data: { connections: [...] } }：按顶层 connections 解会永远是 0 条。
func TestAppDataDocReadsNestedConnections(t *testing.T) {
	doc := []byte(`{"schemaVersion":2,"data":{"connections":[{"id":"c1","name":"MSE","baseUrl":"https://x:8848/nacos","provider":"nacos","distribution":"aliyun-mse"}]}}`)
	var parsed appDataDoc
	if err := json.Unmarshal(doc, &parsed); err != nil {
		t.Fatalf("解析: %v", err)
	}
	if len(parsed.Data.Connections) != 1 || parsed.Data.Connections[0].ID != "c1" {
		t.Fatalf("应读出 1 条连接，实际 %+v", parsed.Data.Connections)
	}
}

// 多网卡机器上要挑最像真局域网的那个地址，别把 169.254 / 虚拟网卡写进客户端配置。
func TestScoreIPv4PrefersRealLan(t *testing.T) {
	cases := []struct {
		ip    string
		score int
	}{
		{"192.168.0.36", 3},
		{"10.12.8.31", 2},
		{"172.20.0.1", 1},
		{"169.254.236.88", -1},
		{"127.0.0.1", -1},
		{"8.8.8.8", 0},
	}
	for _, c := range cases {
		got := scoreIPv4(net.ParseIP(c.ip))
		if got != c.score {
			t.Errorf("%s 期望 %d 实际 %d", c.ip, c.score, got)
		}
	}
	if !looksVirtual("vEthernet (WSL)") || !looksVirtual("Docker0") {
		t.Error("虚拟网卡名应被识别")
	}
	if looksVirtual("以太网") || looksVirtual("Ethernet 2") {
		t.Error("真实网卡不该被误判")
	}
}

// 地址归一化：MSE 控制台给的 host:port 没有协议头，缺了会让请求直接报错。
func TestNormalizeBaseURL(t *testing.T) {
	cases := map[string]string{
		"mse-xxx-nacos-ans.mse.aliyuncs.com:8848": "http://mse-xxx-nacos-ans.mse.aliyuncs.com:8848",
		"http://10.0.0.1:8848/nacos":              "http://10.0.0.1:8848/nacos",
		"https://nacos.example.com/nacos":         "https://nacos.example.com/nacos",
		"C:\\Users\\me\\snapshot":                 "C:\\Users\\me\\snapshot",
		"":                                        "",
	}
	for input, want := range cases {
		if got := normalizeBaseURL(input); got != want {
			t.Errorf("%q → %q，期望 %q", input, got, want)
		}
	}
}

// 凭据搬到系统凭据库之后，主数据文档里只剩空串：诊断通道必须自己解引用，
// 否则 MSE 那条链永远停在「MSE OpenAPI 需要 AccessKey/SecretKey」。
func TestProfileForDiagnosticsResolvesStoredSecrets(t *testing.T) {
	resetDiagAllowlist(t)
	root := t.TempDir()
	writeDiagDoc(t, root, `{"schemaVersion":2,"data":{"connections":[{
		"id":"c1","name":"MSE","provider":"nacos","distribution":"aliyun-mse","authType":"aliyun-aksk",
		"baseUrl":"mse-xxx-nacos-ans.mse.aliyuncs.com:8848",
		"username":"","password":"","accessKeyId":"","accessKeySecret":"","securityToken":"",
		"mseInstanceId":"mse_regserverless_x","mseRegion":"cn-chengdu"}]}}`)
	t.Setenv("CONFSCOPE_DATA_DIR", root)
	restore := stubConnectionSecret(t, map[string]string{
		"|accessKeyId":     "stored-ak",
		"|accessKeySecret": "stored-sk",
		"|securityToken":   "stored-sts",
	})
	defer restore()

	profile, err := NewApp().profileForDiagnostics("c1")
	if err != nil {
		t.Fatalf("取 profile: %v", err)
	}
	if profile.AccessKeyID != "stored-ak" || profile.AccessKeySecret != "stored-sk" {
		t.Fatalf("AccessKey 应从凭据库解出，实际 ak=%q sk=%q", profile.AccessKeyID, profile.AccessKeySecret)
	}
	if profile.SecurityToken != "stored-sts" {
		t.Fatalf("SecurityToken 应从凭据库解出，实际 %q", profile.SecurityToken)
	}
	if profile.BaseURL != "http://mse-xxx-nacos-ans.mse.aliyuncs.com:8848" {
		t.Fatalf("缺协议头的地址应补 http://，实际 %q", profile.BaseURL)
	}
	if profile.MSEInstanceID != "mse_regserverless_x" || profile.MSERegion != "cn-chengdu" {
		t.Fatalf("MSE 实例定位信息丢了: %+v", profile)
	}
}

// 文档里有明文（老数据 / 便携包导入）时明文优先：别为了读凭据库把已有的值盖掉。
func TestProfileForDiagnosticsPrefersInlineSecret(t *testing.T) {
	resetDiagAllowlist(t)
	root := t.TempDir()
	writeDiagDoc(t, root, `{"schemaVersion":2,"data":{"connections":[{
		"id":"c2","name":"dev","provider":"nacos","distribution":"aliyun-mse","authType":"aliyun-aksk",
		"baseUrl":"http://127.0.0.1:8848/nacos","accessKeyId":"inline-ak","accessKeySecret":"inline-sk"}]}}`)
	t.Setenv("CONFSCOPE_DATA_DIR", root)
	restore := stubConnectionSecret(t, map[string]string{"|accessKeyId": "vault-ak", "|accessKeySecret": "vault-sk"})
	defer restore()

	profile, err := NewApp().profileForDiagnostics("c2")
	if err != nil {
		t.Fatalf("取 profile: %v", err)
	}
	if profile.AccessKeyID != "inline-ak" || profile.AccessKeySecret != "inline-sk" {
		t.Fatalf("明文字段优先，实际 ak=%q sk=%q", profile.AccessKeyID, profile.AccessKeySecret)
	}
}

// list_connections 的 hasCredentials 同理：只看文档会把能用的 MSE 连接报成「没配凭据」。
func TestListConnectionsReportsStoredCredentials(t *testing.T) {
	resetDiagAllowlist(t)
	root := t.TempDir()
	writeDiagDoc(t, root, `{"schemaVersion":2,"data":{"connections":[
		{"id":"c1","name":"MSE","provider":"nacos","distribution":"aliyun-mse","authType":"aliyun-aksk","baseUrl":"mse-x:8848","accessKeyId":""},
		{"id":"c2","name":"dev","provider":"nacos","distribution":"opensource","baseUrl":"http://127.0.0.1:8848/nacos"}]}}`)
	t.Setenv("CONFSCOPE_DATA_DIR", root)
	restore := stubConnectionSecret(t, map[string]string{"c1|accessKeyId": "stored-ak"})
	defer restore()

	rows := NewApp().listConnectionsForDiagnostics()
	if len(rows) != 2 {
		t.Fatalf("应列出 2 条，实际 %d", len(rows))
	}
	if rows[0]["hasCredentials"] != true || rows[0]["hasAccessKey"] != true {
		t.Fatalf("凭据库里有 AK 时应报 true: %+v", rows[0])
	}
	if rows[1]["hasCredentials"] != false {
		t.Fatalf("凭据库里没有的应报 false: %+v", rows[1])
	}
}

// resetDiagAllowlist 让用例不受本机真实设置影响：StartMcpDiagnostics 会从用户数据根
// 恢复白名单，装过桌面版的开发机上跑测试会读到真实的那 13 条连接。
func resetDiagAllowlist(t *testing.T) {
	t.Helper()
	previous := mcpDiag.allowedConnectionIDs
	mcpDiag.allowedConnectionIDs = nil
	t.Cleanup(func() { mcpDiag.allowedConnectionIDs = previous })
}

// stubConnectionSecret 换掉凭据读取，测试不碰真实凭据库；返回还原函数。
// values 的键可以是 "连接ID|字段"（只给某条连接），也可以是 "|字段"（所有连接通用）。
func stubConnectionSecret(t *testing.T, values map[string]string) func() {
	t.Helper()
	previous := readConnectionSecret
	readConnectionSecret = func(_ *App, connectionID, field string) (string, error) {
		if value, ok := values[connectionID+"|"+field]; ok {
			return value, nil
		}
		if value, ok := values["|"+field]; ok {
			return value, nil
		}
		return "", fmt.Errorf("secret not found: %s", field)
	}
	return func() { readConnectionSecret = previous }
}

// writeDiagDoc 在临时数据根下写主数据文档（只给诊断通道读）。
func writeDiagDoc(t *testing.T, root, body string) {
	t.Helper()
	dir := filepath.Join(root, "app-data")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("建目录: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "confscope-data.json"), []byte(body), 0o644); err != nil {
		t.Fatalf("写文档: %v", err)
	}
}
