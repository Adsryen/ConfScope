package nacos

import (
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// newServiceTestServer 起一个只服务 127.0.0.1 的测试服务。
// 与 client_test.go 的 newIPv4Server 同义，单独一份是为了不动既有文件。
func newServiceTestServer(t *testing.T, handler http.HandlerFunc) *httptest.Server {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	server := httptest.NewUnstartedServer(handler)
	server.Listener.Close()
	server.Listener = listener
	server.Start()
	t.Cleanup(server.Close)
	return server
}

func TestListServicesParsesDoms(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/ns/catalog/services" || r.URL.Path == "/nacos/v1/ns/catalog/services" {
			// 这条用例验的是「按组列」的解析；catalog 显式当作不可用。
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"status":404}`))
			return
		}
		if r.URL.Path != "/v1/ns/service/list" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		q := r.URL.Query()
		if q.Get("namespaceId") != "public" || q.Get("groupName") != "DEFAULT_GROUP" {
			t.Fatalf("unexpected query: %s", r.URL.RawQuery)
		}
		_, _ = w.Write([]byte(`{"count":3,"doms":["order-service","gateway-service","billing-service"]}`))
	})

	page, err := NewClient().ListServices(server.URL, "", "v1", "public", "DEFAULT_GROUP", 1, 200)
	if err != nil {
		t.Fatalf("ListServices: %v", err)
	}
	if page.Count != 3 || len(page.Names) != 3 {
		t.Fatalf("unexpected page: %+v", page)
	}
	if page.Names[0] != "order-service" {
		t.Fatalf("unexpected first name: %q", page.Names[0])
	}
}

// v2 把内容包进 data 里；同一个解析口径要能吃下。
func TestListServicesUnwrapsV2Envelope(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"code":0,"message":"success","data":{"count":1,"services":["only-service"]}}`))
	})

	page, err := NewClient().ListServices(server.URL, "", "v1", "", "", 1, 200)
	if err != nil {
		t.Fatalf("ListServices: %v", err)
	}
	if page.Count != 1 || len(page.Names) != 1 || page.Names[0] != "only-service" {
		t.Fatalf("unexpected page: %+v", page)
	}
}

func TestListInstancesParsesHosts(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/ns/instance/list" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if r.URL.Query().Get("serviceName") != "order-service" {
			t.Fatalf("unexpected query: %s", r.URL.RawQuery)
		}
		// weight 用字符串、port 用数字：真实响应里两种都出现过，解析必须都吃得下。
		_, _ = w.Write([]byte(`{
			"name":"order-service","groupName":"DEFAULT_GROUP","clusters":"DEFAULT",
			"reachProtectionThreshold":true,"lastRefTime":1765286047000,"checksum":"abc",
			"hosts":[{
				"instanceId":"10.12.8.41#8080#DEFAULT#DEFAULT_GROUP@@order-service",
				"ip":"10.12.8.41","port":8080,"weight":"2.0",
				"healthy":true,"enabled":true,"ephemeral":true,
				"clusterName":"BJ-1","serviceName":"order-service",
				"metadata":{"zone":"bj-1a","version":"1.12.0"}
			}]
		}`))
	})

	info, err := NewClient().ListInstances(server.URL, "", "v1", "public", "DEFAULT_GROUP", "order-service", "", false)
	if err != nil {
		t.Fatalf("ListInstances: %v", err)
	}
	if info.Name != "order-service" || len(info.Hosts) != 1 {
		t.Fatalf("unexpected info: %+v", info)
	}
	if !info.ReachesProtectionThreshold {
		t.Fatalf("reachProtectionThreshold 丢失")
	}
	host := info.Hosts[0]
	if host.IP != "10.12.8.41" || host.Port != 8080 || host.Weight != 2.0 {
		t.Fatalf("unexpected host: %+v", host)
	}
	if !host.Healthy || !host.Enabled || !host.Ephemeral {
		t.Fatalf("实例三态丢失: %+v", host)
	}
	if host.Metadata["zone"] != "bj-1a" || host.Metadata["version"] != "1.12.0" {
		t.Fatalf("metadata 丢失: %+v", host.Metadata)
	}
}

func TestGetServiceReadsProtectThreshold(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/ns/service" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		_, _ = w.Write([]byte(`{"namespaceId":"public","groupName":"DEFAULT_GROUP","name":"order-service","ephemeral":true,"protectThreshold":0.6}`))
	})

	summary, err := NewClient().GetService(server.URL, "", "v1", "public", "DEFAULT_GROUP", "order-service")
	if err != nil {
		t.Fatalf("GetService: %v", err)
	}
	if summary.Name != "order-service" || !summary.Ephemeral {
		t.Fatalf("unexpected summary: %+v", summary)
	}
	if summary.ProtectThreshold != 0.6 {
		t.Fatalf("protectThreshold = %v, want 0.6", summary.ProtectThreshold)
	}
}

// 403 要当错误抛出去，不能回落成空列表——那会被界面读成「没有服务」。
func TestListInstancesSurfacesHTTPError(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"message":"no permission for namespace public"}`))
	})

	if _, err := NewClient().ListInstances(server.URL, "", "v1", "public", "DEFAULT_GROUP", "order-service", "", false); err == nil {
		t.Fatal("403 必须返回错误，不能是空结果")
	}
}

// 真实 Nacos 的 instance/list 里 name 与 hosts[].serviceName 都是 "GROUP@@服务名"。
// 这条用例把它钉住：假响应里也放带前缀的样本，剥前缀的逻辑回退就会红。
func TestListInstancesStripsGroupPrefix(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{
			"name":"DEFAULT_GROUP@@order-service","groupName":"DEFAULT_GROUP",
			"hosts":[{"ip":"10.0.0.1","port":8080,"weight":1,"healthy":true,"enabled":true,
			"ephemeral":true,"serviceName":"DEFAULT_GROUP@@order-service"}]
		}`))
	})

	info, err := NewClient().ListInstances(server.URL, "", "v1", "public", "", "order-service", "", false)
	if err != nil {
		t.Fatalf("ListInstances: %v", err)
	}
	if info.Name != "order-service" {
		t.Fatalf("info.Name = %q，期望去掉组前缀", info.Name)
	}
	if len(info.Hosts) != 1 || info.Hosts[0].ServiceName != "order-service" {
		t.Fatalf("hosts[].serviceName 未去组前缀: %+v", info.Hosts)
	}
}

// 心跳三件套在真实 instance/list 里是有的（曾误判为「接口不给」）。
// 解析回退就会让界面上那行「心跳间隔 N 秒」消失。
func TestListInstancesParsesHeartbeatConfig(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{
			"name":"order-service","hosts":[{"ip":"10.0.0.1","port":8080,"weight":1,
			"healthy":true,"enabled":true,"ephemeral":true,
			"instanceHeartBeatInterval":5000,"instanceHeartBeatTimeOut":15000,"ipDeleteTimeout":30000}]
		}`))
	})

	info, err := NewClient().ListInstances(server.URL, "", "v1", "public", "", "order-service", "", false)
	if err != nil {
		t.Fatalf("ListInstances: %v", err)
	}
	host := info.Hosts[0]
	if host.HeartBeatInterval != 5000 || host.HeartBeatTimeout != 15000 || host.IPDeleteTimeout != 30000 {
		t.Fatalf("心跳配置未解析: %+v", host)
	}
}

// Nacos 3 把 naming 的 v1 接口下线了（实测 3.3.1：/v1/ns/service/list → 501）。
// 这条用例模拟「v1 返回 501、v3 可用」，钉住按版本换路径 + 命中缓存的行为。
func TestServicePathsFallBackToV3(t *testing.T) {
	hits := map[string]int{}
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		hits[r.URL.Path]++
		switch r.URL.Path {
		case "/v1/ns/catalog/services":
			w.WriteHeader(http.StatusNotImplemented)
			_, _ = w.Write([]byte(`{"status":501,"error":"Not Implemented"}`))
		case "/v1/ns/service/list":
			w.WriteHeader(http.StatusNotImplemented)
			_, _ = w.Write([]byte(`{"status":501,"error":"Not Implemented"}`))
		case "/v3/console/ns/service/list":
			_, _ = w.Write([]byte(`{"code":0,"data":{"count":1,"services":["order-service"]},"message":"success"}`))
		default:
			t.Fatalf("未预期的路径: %s", r.URL.Path)
		}
	})

	client := NewClient()
	page, err := client.ListServices(server.URL, "", "v3", "public", "DEFAULT_GROUP", 1, 50)
	if err != nil {
		t.Fatalf("ListServices(v3): %v", err)
	}
	if len(page.Names) != 1 || page.Names[0] != "order-service" {
		t.Fatalf("v3 服务列表解析失败: %+v", page)
	}
	// 第二次应走缓存，不再打 v1
	before := hits["/v1/ns/service/list"]
	if _, err := client.ListServices(server.URL, "", "v3", "public", "DEFAULT_GROUP", 1, 50); err != nil {
		t.Fatalf("第二次 ListServices: %v", err)
	}
	if hits["/v1/ns/service/list"] != before {
		t.Fatalf("命中 v3 后仍在重试 v1：hits=%v", hits)
	}
}

// v3 的实例列表 data 直接是数组，不是 ServiceInfo 对象。
func TestListInstancesAcceptsV3ArrayShape(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v3/client/ns/instance/list" {
			t.Fatalf("未预期路径: %s", r.URL.Path)
		}
		_, _ = w.Write([]byte(`{"code":0,"data":[
			{"ip":"10.1.1.1","port":8080,"weight":2.0,"healthy":true,"enabled":true,"ephemeral":true,
			 "clusterName":"DEFAULT","serviceName":"DEFAULT_GROUP@@it-svc","metadata":{},
			 "instanceHeartBeatInterval":5000}
		],"message":"success"}`))
	})

	info, err := NewClient().ListInstances(server.URL, "", "v3", "public", "DEFAULT_GROUP", "it-svc", "", false)
	if err != nil {
		t.Fatalf("ListInstances(v3): %v", err)
	}
	if len(info.Hosts) != 1 {
		t.Fatalf("v3 实例数组未解析: %+v", info)
	}
	host := info.Hosts[0]
	if host.IP != "10.1.1.1" || host.Weight != 2 || !host.Healthy || host.HeartBeatInterval != 5000 {
		t.Fatalf("v3 实例字段不对: %+v", host)
	}
	if info.Name != "it-svc" {
		t.Fatalf("服务名应从入参回填且不带组前缀: %q", info.Name)
	}
}

// 混血部署：配置仍能走 v1，naming 的 v1 已经下线（真实工单：500 "No static resource v1/ns/service/list"）。
// 这条用例钉住「v1 声明也要能回退到 v3 路径」。
func TestServicePathsFallBackForV1DeclaredConnection(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/ns/catalog/services", "/nacos/v1/ns/catalog/services":
			// catalog 也当作不存在，逼它走「按组列 → 逐代回退」那条路
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"status":404,"error":"Not Found"}`))
		case "/v1/ns/service/list":
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"status":500,"error":"Internal Server Error","message":"No static resource v1/ns/service/list.","path":"/v1/ns/service/list"}`))
		case "/v2/ns/service/list", "/nacos/v2/ns/service/list":
			// 混血部署里 v2 也可能不存在，继续往下一代找
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"status":404,"error":"Not Found","path":"/v2/ns/service/list"}`))
		case "/v3/console/ns/service/list":
			_, _ = w.Write([]byte(`{"code":0,"data":{"count":1,"services":["order-service"]},"message":"success"}`))
		default:
			t.Fatalf("未预期路径: %s", r.URL.Path)
		}
	})

	page, err := NewClient().ListServices(server.URL, "", "v1", "public", "DEFAULT_GROUP", 1, 50)
	if err != nil {
		t.Fatalf("v1 声明连接应回退到 v3：%v", err)
	}
	if len(page.Names) != 1 || page.Names[0] != "order-service" {
		t.Fatalf("回退后的服务列表解析失败: %+v", page)
	}
}

// Nacos 2 的 naming 有 v2（/v2/ns/*，回参 {code,message,data}）与 v1 两套。
// v2 声明优先走 v2；v2 不可用时回退 v1。这条用例钉住 v2 的解析与优先级。
func TestServicePathsPreferV2WhenDeclared(t *testing.T) {
	hits := []string{}
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		hits = append(hits, r.URL.Path)
		switch r.URL.Path {
		case "/v1/ns/catalog/services", "/nacos/v1/ns/catalog/services":
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"status":404}`))
		case "/v2/ns/service/list":
			_, _ = w.Write([]byte(`{"code":0,"message":"success","data":{"count":1,"services":["order-service"]}}`))
		default:
			t.Fatalf("v2 可用时不该再打 %s", r.URL.Path)
		}
	})

	page, err := NewClient().ListServices(server.URL, "", "v2", "public", "DEFAULT_GROUP", 1, 50)
	if err != nil {
		t.Fatalf("ListServices(v2): %v", err)
	}
	if len(page.Names) != 1 || page.Names[0] != "order-service" {
		t.Fatalf("v2 服务列表解析失败: %+v", page)
	}
	// catalog 只走 v1，这里被显式 404，所以真正取数的那次必须是 v2。
	for _, path := range hits {
		if path == "/v1/ns/service/list" {
			t.Fatalf("v2 声明不该回退到 v1 按组列，实际顺序: %v", hits)
		}
	}
}

// v2 的实例列表仍是 ServiceInfo 形状（data 里带 hosts），与 v1 一致但多一层包封。
func TestListInstancesV2Envelope(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v2/ns/instance/list" {
			t.Fatalf("未预期路径: %s", r.URL.Path)
		}
		_, _ = w.Write([]byte(`{"code":0,"message":"success","data":{
			"name":"DEFAULT_GROUP@@order-service","groupName":"DEFAULT_GROUP","clusters":"",
			"reachProtectionThreshold":false,"lastRefTime":1796952585164,
			"hosts":[{"ip":"10.0.0.1","port":8080,"weight":2.0,"healthy":true,"enabled":true,
			"ephemeral":true,"clusterName":"BJ-1","serviceName":"DEFAULT_GROUP@@order-service",
			"metadata":{"zone":"bj-1a"},"instanceHeartBeatInterval":5000}]
		}}`))
	})

	info, err := NewClient().ListInstances(server.URL, "", "v2", "public", "DEFAULT_GROUP", "order-service", "", false)
	if err != nil {
		t.Fatalf("ListInstances(v2): %v", err)
	}
	if info.Name != "order-service" || len(info.Hosts) != 1 {
		t.Fatalf("v2 实例列表解析失败: %+v", info)
	}
	host := info.Hosts[0]
	if host.Weight != 2 || host.HeartBeatInterval != 5000 || host.Metadata["zone"] != "bj-1a" {
		t.Fatalf("v2 实例字段不对: %+v", host)
	}
	if info.LastRefTime != 1796952585164 {
		t.Fatalf("v2 lastRefTime 未解析: %d", info.LastRefTime)
	}
}

// 错误路径：服务端返回半截 JSON（连接被掐、网关截断）时必须报错，不能 panic 也不能当空列表。
func TestListServicesTruncatedJSONIsError(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("{\"count\":3,\"dom"))
	})
	_, err := NewClient().ListServices(server.URL, "", "v1", "public", "", 1, 10)
	if err == nil {
		t.Fatal("半截 JSON 必须报错")
	}
}

// 错误路径：网关回了 HTML（502 页面），错误信息要能看出是「状态码/响应体不是 JSON」，
// 而不是抛一个看不出所以然的 parse error 给界面。
func TestListInstancesHTMLResponseIsError(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(`<html><body><h1>502 Bad Gateway</h1></body></html>`))
	})
	_, err := NewClient().ListInstances(server.URL, "", "v1", "public", "", "svc", "", false)
	if err == nil {
		t.Fatal("502 + HTML 必须报错")
	}
	if !strings.Contains(err.Error(), "502") {
		t.Fatalf("错误里应带状态码 502，实际: %v", err)
	}
}

// 超时路径：服务端迟迟不回，客户端必须报超时而不是一直挂着。
// 用 newClientWithTimeout 把超时压到 80ms，不依赖真实网络等待。
func TestListServicesTimeoutIsError(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(400 * time.Millisecond)
		_, _ = w.Write([]byte(`{"count":0,"domes":[]}`))
	})
	client := newClientWithTimeout(80 * time.Millisecond)
	started := time.Now()
	_, err := client.ListServices(server.URL, "", "v1", "public", "", 1, 10)
	if err == nil {
		t.Fatal("服务端超时必须报错")
	}
	// 现在会先试 catalog 再回退，单次超时 80ms × 两次请求 + 退避，放宽到 8s 仍能证明「没有挂死」。
	if elapsed := time.Since(started); elapsed > 8*time.Second {
		t.Fatalf("超时没有生效，耗时 %v", elapsed)
	}
}

// 自定义分组里的服务必须能列出来。
//
// 真实故障：用户的自建 Nacos 有服务，界面却显示「共 0 个服务」。
// 原因是 /v1/ns/service/list 的 groupName 是硬过滤（不给就默认 DEFAULT_GROUP），
// 服务注册在 CUSTOM_GROUP 里就永远列不出来。修法是先走 catalog（带 groupName）。
func TestListServicesIncludesCustomGroups(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/ns/catalog/services" {
			_, _ = w.Write([]byte(`{"count":2,"serviceList":[
				{"name":"order-service","groupName":"DEFAULT_GROUP","ipCount":3,"healthyInstanceCount":2},
				{"name":"billing-service","groupName":"CUSTOM_GROUP","ipCount":1,"healthyInstanceCount":0}]}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"status":404}`))
	})

	page, err := NewClient().ListServices(server.URL, "", "v1", "public", "DEFAULT_GROUP", 1, 500)
	if err != nil {
		t.Fatalf("ListServices: %v", err)
	}
	if len(page.Names) != 2 {
		t.Fatalf("应列出两个分组共 2 个服务，实际 %v", page.Names)
	}
	groups := map[string]string{}
	for _, e := range page.Entries {
		groups[e.Name] = e.Group
	}
	if groups["billing-service"] != "CUSTOM_GROUP" {
		t.Fatalf("自定义分组没解析出来: %+v", page.Entries)
	}
	// 服务列表行右侧的「健康/总数」来自 catalog 的 healthyInstanceCount / ipCount
	if page.Entries[0].HealthyCount == nil || *page.Entries[0].HealthyCount != 2 ||
		page.Entries[0].InstanceCount == nil || *page.Entries[0].InstanceCount != 3 {
		t.Fatalf("实例摘要没解析出来: %+v", page.Entries[0])
	}
	if page.Entries[1].HealthyCount == nil || *page.Entries[1].HealthyCount != 0 {
		t.Fatalf("0 也是一个有效计数: %+v", page.Entries[1])
	}
}

// catalog 不可用时回退到按组列（老版本 Nacos / 权限不足）。
func TestListServicesFallsBackToGroupList(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/ns/catalog/services" {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"status":404}`))
			return
		}
		_, _ = w.Write([]byte(`{"count":1,"doms":["order-service"]}`))
	})
	page, err := NewClient().ListServices(server.URL, "", "v1", "public", "DEFAULT_GROUP", 1, 500)
	if err != nil {
		t.Fatalf("ListServices: %v", err)
	}
	if len(page.Names) != 1 || page.Names[0] != "order-service" {
		t.Fatalf("回退结果不对: %+v", page)
	}
}

// Nacos 3 的 /v3/admin/ns/service/list 真实响应（本地 3.3.1 容器抓的）：
// 条目在 data.pageItems[]，总数在 data.totalCount，分组在 groupName。
func TestListServicesParsesV3PageItems(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/ns/catalog/services" || r.URL.Path == "/nacos/v1/ns/catalog/services" {
			w.WriteHeader(http.StatusNotImplemented)
			_, _ = w.Write([]byte(`{"status":501}`))
			return
		}
		if r.URL.Path != "/v3/admin/ns/service/list" {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"status":404}`))
			return
		}
		if r.Header.Get("accessToken") == "" {
			t.Error("v3 admin 请求必须带 accessToken 头")
		}
		_, _ = w.Write([]byte(`{"code":0,"data":{"pageItems":[
			{"clusterCount":0,"groupName":"DEFAULT_GROUP","healthyInstanceCount":1,"ipCount":1,"name":"order-service","triggerFlag":"false"},
			{"clusterCount":1,"groupName":"CUSTOM_GROUP","healthyInstanceCount":1,"ipCount":2,"name":"billing-service","triggerFlag":"false"}],
			"pageNumber":1,"pagesAvailable":1,"totalCount":2},"message":"success"}`))
	})

	page, err := NewClient().ListServices(server.URL, "token-123", "v3", "public", "DEFAULT_GROUP", 1, 20)
	if err != nil {
		t.Fatalf("ListServices: %v", err)
	}
	if page.Count != 2 || len(page.Names) != 2 {
		t.Fatalf("应解析出 2 个服务，实际 %+v", page)
	}
	if page.Entries[1].Group != "CUSTOM_GROUP" {
		t.Fatalf("分组没解出来: %+v", page.Entries)
	}
	// Nacos 3 的 pageItems 也带 healthyInstanceCount / ipCount：列表行要显示「健康/总数」
	if page.Entries[1].HealthyCount == nil || *page.Entries[1].HealthyCount != 1 ||
		page.Entries[1].InstanceCount == nil || *page.Entries[1].InstanceCount != 2 {
		t.Fatalf("v3 pageItems 的实例摘要没解析出来: %+v", page.Entries[1])
	}
}

// Nacos 3 的控制台口径命名接口在 /v3/console/ns/*：前面四条（v1/v2/client/admin）
// 全 500「No static resource」时，它才是能命中那条。真实工单：opc-gateway 实例列表四条全 500。
func TestInstanceListFallsBackToConsolePath(t *testing.T) {
	hits := map[string]int{}
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		hits[r.URL.Path]++
		if r.URL.Path == "/v3/console/ns/instance/list" {
			_, _ = w.Write([]byte(`{"code":0,"data":[{"ip":"10.2.2.2","port":8848,"healthy":true,"enabled":true}],"message":"success"}`))
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"code":500,"message":"caused: No static resource ` + strings.TrimPrefix(r.URL.Path, "/") + `.;","data":null}`))
	})

	info, err := NewClient().ListInstances(server.URL, "tok", "v3", "public", "DEFAULT_GROUP", "opc-gateway", "", false)
	if err != nil {
		t.Fatalf("控制台口径应能命中: %v", err)
	}
	if len(info.Hosts) != 1 || info.Hosts[0].IP != "10.2.2.2" {
		t.Fatalf("实例没解出来: %+v", info)
	}
	if hits["/v3/console/ns/instance/list"] != 1 {
		t.Fatalf("没打到控制台口径: hits=%v", hits)
	}
}

// 全都不存在时，逐条结果必须带服务端原文：只报「四条全是 500」等于没说，
// 到底是「没有这条路径」还是「路径在、参数不对」，全看那句 message。
func TestInstanceListFailureKeepsServerMessagePerPath(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"code":500,"message":"caused: No static resource ` + strings.TrimPrefix(r.URL.Path, "/") + `.;","data":null}`))
	})

	_, err := NewClient().ListInstances(server.URL, "tok", "v3", "public", "DEFAULT_GROUP", "opc-gateway", "", false)
	if err == nil {
		t.Fatal("应该报错")
	}
	text := err.Error()
	for _, path := range []string{"/v1/ns/instance/list", "/v2/ns/instance/list", "/v3/client/ns/instance/list", "/v3/admin/ns/instance/list", "/v3/console/ns/instance/list"} {
		if !strings.Contains(text, path+" → 500") {
			t.Fatalf("逐条结果里缺 %s：%s", path, text)
		}
	}
	if !strings.Contains(text, "No static resource") {
		t.Fatalf("逐条结果应带服务端原文：%s", text)
	}
	if strings.Contains(text, "Nacos 返回 500，请求") {
		t.Fatalf("服务端原文应只留一次，不要把整句再抄一遍：%s", text)
	}
}

// 片段里不能带出 accessToken：statusError 已经把查询串脱敏，这里只是别绕过它。
func TestErrorSnippetDropsRequestPrefix(t *testing.T) {
	err := errors.New(`Nacos 返回 500，请求 /v2/ns/instance/list?accessToken=***: {"code":500,"message":"caused: No static resource v2/ns/instance/list.;"}`)
	got := errorSnippet(err)
	if !strings.Contains(got, "No static resource") {
		t.Fatalf("应保留服务端原文: %q", got)
	}
	if strings.Contains(got, "Nacos 返回") || strings.Contains(got, "accessToken") {
		t.Fatalf("不该重复请求行: %q", got)
	}
}

// 控制台口径的实例列表：data 是 {totalCount,pageItems:[…]}，不是数组也不是 ServiceInfo。
// 真实工单：Nacos 3 上 v1/v2/client/admin 全 500，只有 /v3/console/ns/instance/list 回 200，
// 而它曾被解析成 0 个实例——「接口 200、实例空」比报错更难查。
func TestListInstancesAcceptsConsolePageItemsShape(t *testing.T) {
	server := newServiceTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v3/console/ns/instance/list" {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"code":500,"message":"caused: No static resource ` + strings.TrimPrefix(r.URL.Path, "/") + `.;"}`))
			return
		}
		_, _ = w.Write([]byte(`{"code":0,"message":"success","data":{"totalCount":1,"pageNumber":1,"pagesAvailable":1,
			"pageItems":[{"instanceId":"192.168.0.121#60001##DEFAULT_GROUP@@opc-gateway","ip":"192.168.0.121","port":60001,
			"weight":1.0,"healthy":true,"enabled":true,"ephemeral":true,"clusterName":"DEFAULT",
			"serviceName":"DEFAULT_GROUP@@opc-gateway","metadata":{"preserved.register.source":"SPRING_CLOUD"}}]}}`))
	})

	info, err := NewClient().ListInstances(server.URL, "tok", "v3", "35167797-8978-496c-8e95-6254822a52e4", "DEFAULT_GROUP", "opc-gateway", "", false)
	if err != nil {
		t.Fatalf("控制台口径应命中: %v", err)
	}
	if len(info.Hosts) != 1 {
		t.Fatalf("pageItems 没解成实例: %+v", info)
	}
	host := info.Hosts[0]
	if host.IP != "192.168.0.121" || host.Port != 60001 || !host.Healthy {
		t.Fatalf("实例字段不对: %+v", host)
	}
	if host.ServiceName != "opc-gateway" {
		t.Fatalf("服务名应去掉组前缀: %q", host.ServiceName)
	}
}
