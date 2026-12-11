package nacos

import (
	"net/http"
	"net/url"
	"os"
	"strconv"
	"testing"
)

// 真实 Nacos 上的契约测试。
//
// 为什么必须有一条：其余单测全跑在 httptest 假服务上，而「假服务长什么样」是我按
// 记忆写的——只要记忆和真实服务端不一致，测试永远绿、线上永远错。第一次接真机就
// 抓出三处（服务名带 `DEFAULT_GROUP@@` 前缀、instance/list 其实带心跳三件套、
// /v1/ns/service 没有 ephemeral 字段），都是假服务骗过眼睛的那种错。
//
// 默认跳过；要跑就起一个 Nacos 容器并给地址：
//
//	docker run -d --name nacos-it -e MODE=standalone -p 18848:8848 nacos/nacos-server:v2.3.2
//	CONFSCOPE_NACOS_IT=http://127.0.0.1:18848/nacos go test ./internal/nacos -run Live -v
//
// 它只读写自己注册的那两个临时实例（结束即注销），不碰任何既有服务。
func liveBase(t *testing.T) (string, string) {
	t.Helper()
	base := os.Getenv("CONFSCOPE_NACOS_IT")
	if base == "" {
		t.Skip("未设置 CONFSCOPE_NACOS_IT，跳过真实 Nacos 契约测试")
	}
	version := os.Getenv("CONFSCOPE_NACOS_IT_VERSION")
	if version == "" {
		version = "v1"
	}
	return base, version
}

func registerInstance(t *testing.T, base, version, service, ip string, port int64, weight string, meta string) {
	t.Helper()
	form := url.Values{}
	form.Set("serviceName", service)
	form.Set("ip", ip)
	form.Set("port", strconv.FormatInt(port, 10))
	form.Set("weight", weight)
	form.Set("clusterName", "BJ-1")
	form.Set("namespaceId", "public")
	form.Set("ephemeral", "true")
	if meta != "" {
		form.Set("metadata", meta)
	}
	path := "/v1/ns/instance"
	if version == "v3" {
		// Nacos 3 的 v1 naming 已下线，实例注册走 /v3/client/ns/instance（form 编码）
		path = "/v3/client/ns/instance"
	}
	resp, err := http.PostForm(base+path, form)
	if err != nil {
		t.Fatalf("注册实例失败: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("注册实例返回 %d", resp.StatusCode)
	}
}

func deregisterInstance(t *testing.T, base, service, ip string, port int64) {
	t.Helper()
	form := url.Values{}
	form.Set("serviceName", service)
	form.Set("ip", ip)
	form.Set("port", strconv.FormatInt(port, 10))
	form.Set("clusterName", "BJ-1")
	form.Set("namespaceId", "public")
	form.Set("ephemeral", "true")
	if del, err := http.NewRequest(http.MethodDelete, base+"/v1/ns/instance?"+form.Encode(), nil); err == nil {
		if r, err := http.DefaultClient.Do(del); err == nil && r != nil {
			r.Body.Close()
		}
	}
}

func TestLiveServiceRegistryContract(t *testing.T) {
	base, version := liveBase(t)
	client := NewClient()
	const service = "confscope-it-service"

	registerInstance(t, base, version, service, "10.99.0.1", 8080, "2", `{"zone":"it-a"}`)
	registerInstance(t, base, version, service, "10.99.0.2", 8080, "1", "")
	t.Cleanup(func() {
		deregisterInstance(t, base, service, "10.99.0.1", 8080)
		deregisterInstance(t, base, service, "10.99.0.2", 8080)
	})

	page, err := client.ListServices(base, "", version, "public", "", 1, 50)
	if err != nil {
		t.Fatalf("ListServices: %v", err)
	}
	found := false
	for _, name := range page.Names {
		if name == service {
			found = true
		}
		if name == "" || containsGroupPrefix(name) {
			t.Fatalf("服务名不该带组前缀或是空串: %q", name)
		}
	}
	if !found {
		t.Fatalf("服务列表里找不到刚注册的 %s: %v", service, page.Names)
	}

	info, err := client.ListInstances(base, "", version, "public", "", service, "", false)
	if err != nil {
		t.Fatalf("ListInstances: %v", err)
	}
	// 真实响应里 name 是 "DEFAULT_GROUP@@confscope-it-service"，必须剥掉前缀。
	if info.Name != service {
		t.Fatalf("服务名未去组前缀: %q", info.Name)
	}
	if len(info.Hosts) != 2 {
		t.Fatalf("实例数 = %d，期望 2: %+v", len(info.Hosts), info.Hosts)
	}
	var heavy, light *Instance
	for i := range info.Hosts {
		switch info.Hosts[i].IP {
		case "10.99.0.1":
			heavy = &info.Hosts[i]
		case "10.99.0.2":
			light = &info.Hosts[i]
		}
	}
	if heavy == nil || light == nil {
		t.Fatalf("两个实例没都拿到: %+v", info.Hosts)
	}
	if heavy.Weight != 2 {
		t.Fatalf("weight = %v，期望 2", heavy.Weight)
	}
	if heavy.Metadata["zone"] != "it-a" {
		t.Fatalf("metadata 丢失: %+v", heavy.Metadata)
	}
	if !heavy.Healthy || !heavy.Ephemeral {
		t.Fatalf("healthy/ephemeral 解析错: %+v", heavy)
	}
	// 这一条是第一次接真机才发现的：心跳三件套其实在 instance/list 里。
	if heavy.HeartBeatInterval <= 0 {
		t.Fatalf("instanceHeartBeatInterval 未解析（真实 Nacos 会返回）: %+v", heavy)
	}
	if containsGroupPrefix(heavy.ServiceName) {
		t.Fatalf("hosts[].serviceName 未去组前缀: %q", heavy.ServiceName)
	}

	summary, err := client.GetService(base, "", version, "public", "", service)
	if err != nil {
		t.Fatalf("GetService: %v", err)
	}
	if summary.Name != service {
		t.Fatalf("服务概要名不对: %q", summary.Name)
	}
	if summary.ProtectThreshold < 0 || summary.ProtectThreshold > 1 {
		t.Fatalf("protectThreshold 越界: %v", summary.ProtectThreshold)
	}
}

func containsGroupPrefix(name string) bool {
	for i := 0; i+1 < len(name); i++ {
		if name[i] == '@' && name[i+1] == '@' {
			return true
		}
	}
	return false
}
