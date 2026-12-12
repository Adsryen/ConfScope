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

// 阿里云的错误码要先于「404」这句判据：MSE OpenAPI 的拒绝也走 HTTP 404，
// 先撞上 404 会把「密钥不对」说成「还在打 Nacos 接口」，把人指到错的方向。
func TestConcludePrefersAliyunErrorCodeOver404(t *testing.T) {
	mseFacts := ServiceConnectionFacts{Distribution: string(provider.DistributionAliyunMSE)}
	body := `MSE OpenAPI 返回 404: {"RequestId":"01A2","Message":"Specified access key is not found.",` +
		`"HostId":"mse.cn-chengdu.aliyuncs.com","Code":"InvalidAccessKeyId.NotFound"}`

	if got := conclude(fakeError(body), mseFacts); !strings.Contains(got, "InvalidAccessKeyId") {
		t.Fatalf("应指向 AccessKey 失效，实际：%s", got)
	}
	if got := conclude(fakeError(`404 {"Code":"SignatureDoesNotMatch"}`), mseFacts); !strings.Contains(got, "SignatureDoesNotMatch") {
		t.Fatalf("应指向密钥不匹配，实际：%s", got)
	}
	// 没有任何云错误码时，404 才落回「在打 Nacos 接口」那条。
	if got := conclude(fakeError("404 page not found"), mseFacts); !strings.Contains(got, "Nacos 的服务接口") {
		t.Fatalf("裸 404 应指到接口路径，实际：%s", got)
	}
}

// fakeError 让用例直接喂错误文本。
type fakeError string

func (e fakeError) Error() string { return string(e) }
