package provider

import (
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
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
	// 按组列的回退接口只有名字，没有实例计数：留 nil，不能编成 0/0
	if page.Entries[0].HealthyCount != nil || page.Entries[0].InstanceCount != nil {
		t.Fatalf("回退路径不该有实例计数: %+v", page.Entries[0])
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

// 「服务发现基址」填了就只影响服务发现，配置链路仍走主地址。
func TestServiceBaseOverridesOnlyForServiceDiscovery(t *testing.T) {
	var serviceHits, configHits int
	main := newProviderServiceServer(t, func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/v1/cs/") {
			configHits++
			_, _ = w.Write([]byte(`{"totalCount":0,"pageItems":[]}`))
			return
		}
		t.Fatalf("服务请求不该打到主地址: %s", r.URL.Path)
	})
	console := newProviderServiceServer(t, func(w http.ResponseWriter, r *http.Request) {
		serviceHits++
		_, _ = w.Write([]byte(`{"code":0,"data":{"count":0,"services":["order-service"]},"message":"success"}`))
	})

	profile := serviceProfile(main.URL)
	profile.ServiceBaseURL = console.URL

	provider := NewNacosProvider(nacos.NewClient())
	if _, err := provider.ListServices(profile, ListServicesRequest{Namespace: "public", Group: "DEFAULT_GROUP"}); err != nil {
		t.Fatalf("ListServices: %v", err)
	}
	if serviceHits < 1 {
		t.Fatalf("服务请求应打到服务发现基址，实际 %d 次", serviceHits)
	}

	if _, err := provider.ListConfigs(profile, ListConfigsRequest{Namespace: "public", Group: "DEFAULT_GROUP", PageNo: 1, PageSize: 10}); err != nil {
		t.Fatalf("ListConfigs: %v", err)
	}
	if configHits != 1 {
		t.Fatalf("配置请求应仍走主地址，实际 %d 次", configHits)
	}
}

// 留空时行为不变：服务发现复用主地址。
func TestServiceBaseFallsBackToMainURL(t *testing.T) {
	var hits int
	main := newProviderServiceServer(t, func(w http.ResponseWriter, r *http.Request) {
		hits++
		// catalog 与 /ns/service/list 都可能被问；只要结果为空就算成功返回。
		_, _ = w.Write([]byte(`{"code":0,"data":{"count":0,"services":[],"serviceList":[]},"message":"success"}`))
	})
	profile := serviceProfile(main.URL)
	provider := NewNacosProvider(nacos.NewClient())
	if _, err := provider.ListServices(profile, ListServicesRequest{Namespace: "public"}); err != nil {
		t.Fatalf("ListServices: %v", err)
	}
	// 现在会先试 catalog 再回退到按组列，次数不再固定为 1；断言「打到了主地址」即可。
	if hits < 1 {
		t.Fatalf("空值时应打主地址，实际 %d 次", hits)
	}
}

// 测试连接的两条链路：配置正常、服务失败时，探针必须如实报失败而不是跟着成功。
func TestProbeServiceReportsFailureIndependently(t *testing.T) {
	server := newProviderServiceServer(t, func(w http.ResponseWriter, r *http.Request) {
		// 模拟 naming v1 下线：所有服务路径 501
		w.WriteHeader(http.StatusNotImplemented)
		_, _ = w.Write([]byte(`{"status":501,"error":"Not Implemented"}`))
	})
	profile := serviceProfile(server.URL)
	probe := NewNacosProvider(nacos.NewClient()).ProbeService(profile)
	if probe.OK {
		t.Fatal("服务发现链路全 501 时，探针不该报成功")
	}
	if probe.Message == "" {
		t.Fatal("失败时要留下原因")
	}
}

func TestProbeServiceCountsServices(t *testing.T) {
	server := newProviderServiceServer(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"code":0,"data":{"count":3,"services":["a","b","c"]},"message":"success"}`))
	})
	probe := NewNacosProvider(nacos.NewClient()).ProbeService(serviceProfile(server.URL))
	if !probe.OK || probe.ServiceCount != 3 {
		t.Fatalf("探针结果不对: %+v", probe)
	}
}

// MSE 发行版 + 有实例 ID 时，服务列表必须走 MSE OpenAPI，而不是去打 Nacos 的 /ns/*。
func TestMSEUsesOpenAPIForServiceList(t *testing.T) {
	var mseHits, nacosHits int
	server := newProviderServiceServer(t, func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("Action") == "ListAnsServices" {
			mseHits++
			_, _ = w.Write([]byte(`{"Success":true,"TotalCount":1,"Data":[{"Name":"order-service","GroupName":"CUSTOM_GROUP","IpCount":3,"HealthyInstanceCount":2,"ClusterCount":1}]}`))
			return
		}
		nacosHits++
		w.WriteHeader(http.StatusNotFound)
	})

	profile := serviceProfile(server.URL)
	profile.Distribution = DistributionAliyunMSE
	profile.AccessKeyID = "ak"
	profile.AccessKeySecret = "sk"
	profile.MSEInstanceID = "mse-xxx"
	profile.MSERegion = "cn-hangzhou"

	// MSE 客户端默认打公网域名；这里用环境变量把它指到测试服务上。
	t.Setenv("MSE_OPENAPI_ENDPOINT", server.URL)

	page, err := NewNacosProvider(nacos.NewClient()).ListServices(profile, ListServicesRequest{Namespace: "ns-1"})
	if err != nil {
		t.Fatalf("ListServices: %v", err)
	}
	if mseHits == 0 {
		t.Fatal("应走 MSE OpenAPI 的 ListAnsServices")
	}
	if nacosHits != 0 {
		t.Fatalf("不该请求 Nacos naming 接口，实际 %d 次", nacosHits)
	}
	if len(page.Names) != 1 || page.Entries[0].Group != "CUSTOM_GROUP" {
		t.Fatalf("结果不对: %+v", page)
	}
	// MSE 的 IpCount / HealthyInstanceCount 要一路带到列表行：健康 2 / 总 3
	if page.Entries[0].HealthyCount == nil || *page.Entries[0].HealthyCount != 2 ||
		page.Entries[0].InstanceCount == nil || *page.Entries[0].InstanceCount != 3 {
		t.Fatalf("MSE 实例摘要不对: %+v", page.Entries[0])
	}
}

// MSE 连接没填实例 ID 时，必须当场说清楚，而不是去撞一串 Nacos 命名接口的 404。
func TestMSEMissingInstanceIdExplainsItself(t *testing.T) {
	var hits int
	server := newProviderServiceServer(t, func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"status":404}`))
	})
	profile := serviceProfile(server.URL)
	profile.Distribution = DistributionAliyunMSE
	profile.AccessKeyID = "ak"
	profile.AccessKeySecret = "sk"

	_, err := NewNacosProvider(nacos.NewClient()).ListServices(profile, ListServicesRequest{Namespace: "ns-1"})
	if err == nil {
		t.Fatal("应报「缺 MSE 实例 ID」")
	}
	if !strings.Contains(err.Error(), "MSE 实例 ID") {
		t.Fatalf("错误信息要指到字段上: %v", err)
	}
	if hits != 0 {
		t.Fatalf("不该发任何 HTTP 请求，实际 %d 次", hits)
	}

	if _, err := NewNacosProvider(nacos.NewClient()).GetService(
		profile,
		ServiceRef{Provider: ProviderNacos, Namespace: "ns-1", Group: "DEFAULT_GROUP", ServiceName: "svc"},
		ListInstancesRequest{},
	); err == nil || !strings.Contains(err.Error(), "MSE 实例 ID") {
		t.Fatalf("GetService 也要报同一条: %v", err)
	}
}
