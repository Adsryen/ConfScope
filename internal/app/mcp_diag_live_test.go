package app

import (
	"os"
	"strings"
	"testing"

	"confscope/internal/provider"
)

// TestDiagnoseServiceRegistryAgainstLiveData 是本机排查用的口子：不动安装包、不发版，
// 直接用「已装版本的真实数据根 + 系统凭据库」跑一次服务发现诊断。
//
// 用法（PowerShell）：
//
//	$env:CONFSCOPE_MCP_DIAG_IT="$env:LOCALAPPDATA\ConfScope"
//	$env:CONFSCOPE_MCP_DIAG_IT_CONN="c_mv6n2qik_nemeii_2"
//	$env:CONFSCOPE_MCP_DIAG_IT_NS="1d8a3c0e-eb11-4e68-9bfa-87d975fec8a0"
//	go test ./internal/app -run TestDiagnoseServiceRegistryAgainstLiveData -v
//
// 只读：读主数据文档、读凭据库、发一次列服务的请求，不写任何东西。
// 默认跳过（CONFSCOPE_MCP_DIAG_IT 为空），CI 上什么都不做。
func TestDiagnoseServiceRegistryAgainstLiveData(t *testing.T) {
	root := strings.TrimSpace(os.Getenv("CONFSCOPE_MCP_DIAG_IT"))
	if root == "" {
		t.Skip("未设置 CONFSCOPE_MCP_DIAG_IT（已安装版本的数据根）")
	}
	connectionID := strings.TrimSpace(os.Getenv("CONFSCOPE_MCP_DIAG_IT_CONN"))
	if connectionID == "" {
		t.Fatal("还要给 CONFSCOPE_MCP_DIAG_IT_CONN（连接 ID，见 list_connections）")
	}
	namespace := strings.TrimSpace(os.Getenv("CONFSCOPE_MCP_DIAG_IT_NS"))
	group := strings.TrimSpace(os.Getenv("CONFSCOPE_MCP_DIAG_IT_GROUP"))
	if group == "" {
		group = "DEFAULT_GROUP"
	}

	t.Setenv("CONFSCOPE_DATA_DIR", root)
	resetDiagAllowlist(t)

	a := NewApp()
	// 没显式给命名空间时用这条连接自己的默认命名空间：用户在界面上看到的就是这一格。
	if namespace == "" {
		for _, item := range a.readAppDataConnections() {
			if item.ID == connectionID {
				namespace = item.DefaultNS
			}
		}
	}
	profile, err := a.profileForDiagnostics(connectionID)
	if err != nil {
		t.Fatalf("取 profile: %v", err)
	}
	t.Logf("profile: provider=%s distribution=%s auth=%s base=%s mse=%s region=%s ak=%v sk=%v sts=%v token=%v",
		profile.Provider, profile.Distribution, profile.AuthType, profile.BaseURL,
		profile.MSEInstanceID, profile.MSERegion,
		profile.AccessKeyID != "", profile.AccessKeySecret != "",
		profile.SecurityToken != "", profile.AccessToken != "")

	// MSE 修复后的判据：AK/SK 必须从凭据库解出来，否则下面一定又是「需要 AccessKey」。
	if profile.Distribution == provider.DistributionAliyunMSE && profile.AccessKeyID == "" {
		t.Fatal("MSE 连接的 AccessKey 没解出来：凭据库里没值，或者读取入口没接上")
	}

	diag := a.DiagnoseServiceRegistry(profile, namespace, group)
	t.Logf("结论：%s", diag.Conclusion)
	for _, attempt := range diag.Attempts {
		t.Logf("探测 %s → %s status=%d note=%s", attempt.Action, attempt.URL, attempt.Status, attempt.Note)
	}
	if len(diag.Attempts) == 0 {
		t.Fatal("一条探测结果都没有")
	}
}
