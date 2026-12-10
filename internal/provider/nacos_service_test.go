package provider

import (
	"net"
	"net/http"
	"net/http/httptest"
	"testing"

	"confscope/internal/nacos"
)

func newProviderServiceServer(t *testing.T, handler http.HandlerFunc) *httptest.Server {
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

func serviceProfile(baseURL string) ConnectionProfile {
	return ConnectionProfile{
		Provider:   ProviderNacos,
		ID:         "conn-1",
		Name:       "test",
		BaseURL:    baseURL,
		APIVersion: "v1",
	}
}

// count 大于返回条数时必须显式标 Truncated：Nacos 1.x 不分页，
// 把切片当全量会让界面少列服务而用户毫无察觉。
func TestListServicesMarksTruncation(t *testing.T) {
	server := newProviderServiceServer(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"count":5,"doms":["a","b"]}`))
	})

	provider := NewNacosProvider(nacos.NewClient())
	page, err := provider.ListServices(serviceProfile(server.URL), ListServicesRequest{Namespace: "public", Group: "DEFAULT_GROUP"})
	if err != nil {
		t.Fatalf("ListServices: %v", err)
	}
	if page.TotalCount != 5 || len(page.Names) != 2 {
		t.Fatalf("unexpected page: %+v", page)
	}
	if !page.Truncated {
		t.Fatal("count 5 > 返回 2 条，必须标 Truncated")
	}
}

func TestGetServiceMergesInstancesAndProtectThreshold(t *testing.T) {
	server := newProviderServiceServer(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/ns/instance/list":
			_, _ = w.Write([]byte(`{
				"name":"order-service","groupName":"DEFAULT_GROUP",
				"reachProtectionThreshold":true,"lastRefTime":1765286047000,
				"hosts":[
					{"instanceId":"i1","ip":"10.0.0.1","port":8080,"weight":1,"healthy":true,"enabled":true,"ephemeral":true,"clusterName":"BJ"},
					{"instanceId":"i2","ip":"10.0.0.2","port":8080,"weight":1,"healthy":false,"enabled":true,"ephemeral":true,"clusterName":"BJ"}
				]
			}`))
		case "/v1/ns/service":
			_, _ = w.Write([]byte(`{"name":"order-service","groupName":"DEFAULT_GROUP","ephemeral":true,"protectThreshold":0.6}`))
		default:
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
	})

	provider := NewNacosProvider(nacos.NewClient())
	detail, err := provider.GetService(
		serviceProfile(server.URL),
		ServiceRef{Provider: ProviderNacos, Namespace: "public", Group: "DEFAULT_GROUP", ServiceName: "order-service"},
		ListInstancesRequest{},
	)
	if err != nil {
		t.Fatalf("GetService: %v", err)
	}
	if detail.InstanceCount != 2 || detail.HealthyCount != 1 {
		t.Fatalf("实例计数错误: %+v", detail)
	}
	if detail.ProtectThreshold != 0.6 {
		t.Fatalf("protectThreshold = %v, want 0.6", detail.ProtectThreshold)
	}
	if !detail.ReachesProtectionThreshold {
		t.Fatal("reachProtectionThreshold 丢失")
	}
	if detail.SnapshotTime != 1765286047000 {
		t.Fatalf("snapshotTime = %d", detail.SnapshotTime)
	}
}

// 服务概要取不到（老版本/权限不足）不影响实例展示：阈值留 0，实例照出。
func TestGetServiceSurvivesMissingServiceDetail(t *testing.T) {
	server := newProviderServiceServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/ns/service" {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"message":"boom"}`))
			return
		}
		_, _ = w.Write([]byte(`{"name":"order-service","hosts":[{"ip":"10.0.0.1","port":8080,"weight":1,"healthy":true,"enabled":true,"ephemeral":true}]}`))
	})

	provider := NewNacosProvider(nacos.NewClient())
	detail, err := provider.GetService(
		serviceProfile(server.URL),
		ServiceRef{Provider: ProviderNacos, Namespace: "public", Group: "DEFAULT_GROUP", ServiceName: "order-service"},
		ListInstancesRequest{},
	)
	if err != nil {
		t.Fatalf("实例可用时不应整体失败: %v", err)
	}
	if detail.InstanceCount != 1 || detail.ProtectThreshold != 0 {
		t.Fatalf("unexpected detail: %+v", detail)
	}
}

// /v1/ns/service 的真实回参里没有 ephemeral（实测 Nacos 2.3.2）。
// 早先实现直接取 summary.Ephemeral，于是「临时注册」被永远判成持久实例；
// 这条用例把「以实例为准」的推导钉住。
func TestGetServiceDerivesEphemeralFromInstances(t *testing.T) {
	server := newProviderServiceServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/ns/service" {
			// 刻意不给 ephemeral 字段，和真实服务端一致
			_, _ = w.Write([]byte(`{"namespaceId":"public","groupName":"DEFAULT_GROUP","name":"order-service","protectThreshold":0.3}`))
			return
		}
		_, _ = w.Write([]byte(`{"name":"order-service","hosts":[
			{"ip":"10.0.0.1","port":8080,"weight":1,"healthy":true,"enabled":true,"ephemeral":true},
			{"ip":"10.0.0.2","port":8080,"weight":1,"healthy":true,"enabled":true,"ephemeral":false}
		]}`))
	})

	provider := NewNacosProvider(nacos.NewClient())
	detail, err := provider.GetService(
		serviceProfile(server.URL),
		ServiceRef{Provider: ProviderNacos, Namespace: "public", Group: "DEFAULT_GROUP", ServiceName: "order-service"},
		ListInstancesRequest{},
	)
	if err != nil {
		t.Fatalf("GetService: %v", err)
	}
	if !detail.Ephemeral {
		t.Fatal("有一个临时实例时，服务层面的 ephemeral 应为 true（不能读 /v1/ns/service 的空字段）")
	}
	if detail.ProtectThreshold != 0.3 {
		t.Fatalf("protectThreshold = %v，期望 0.3", detail.ProtectThreshold)
	}
}
