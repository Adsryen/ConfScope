package app

import (
	"strings"
	"testing"

	"confscope/internal/provider"
)

// 诊断包必须能定位问题，但不能把凭据带出去。
func TestServiceDiagnosticsRedactsSecrets(t *testing.T) {
	diag := NewApp().DiagnoseServiceRegistry(provider.ConnectionProfile{
		Provider:        provider.ProviderNacos,
		Distribution:    provider.DistributionAliyunMSE,
		AuthType:        "aliyun-aksk",
		BaseURL:         "https://mse-abc123-p.nacos-ans.mse.aliyuncs.com:8848/nacos?x=1&accessToken=SECRET",
		AccessKeyID:     "LTAI-should-not-appear",
		AccessKeySecret: "secret-should-not-appear",
		MSEInstanceID:   "",
	}, "7f7d7fcb-52ee-4913-87db-758ba64a1f23", "DEFAULT_GROUP")

	text := diag.Clipboard
	for _, leaked := range []string{"LTAI-should-not-appear", "secret-should-not-appear", "accessToken=SECRET", "mse-abc123"} {
		if strings.Contains(text, leaked) {
			t.Fatalf("诊断包里泄露了 %q：\n%s", leaked, text)
		}
	}
	// 主机只留「首字母 + 顶级域名」，实例前缀本身也算敏感信息。
	if !strings.Contains(text, "m***.aliyuncs.com") {
		t.Fatalf("主机应打码成一个可辨认的外壳：\n%s", text)
	}
	// MSE 没填实例 ID 是最常见的误配置，结论要直接指出来。
	if !strings.Contains(diag.Conclusion, "MSE 实例 ID") {
		t.Fatalf("结论应指到字段上：%s", diag.Conclusion)
	}
	if !strings.Contains(text, "query") && !strings.Contains(text, "值已省略") {
		t.Fatalf("查询串应保留键名并说明值省略：\n%s", text)
	}
}

func TestMaskURLKeepsPathDropsValues(t *testing.T) {
	got := maskURL("https://10.12.8.31:8848/nacos/v1/ns/service/list?namespaceId=abc&groupName=DEFAULT_GROUP")
	if strings.Contains(got, "abc") {
		t.Fatalf("查询值不该出现: %s", got)
	}
	if !strings.Contains(got, "/nacos/v1/ns/service/list") {
		t.Fatalf("路径要保留（定位关键）: %s", got)
	}
	if !strings.Contains(got, "8848") {
		t.Fatalf("端口要保留: %s", got)
	}
}
