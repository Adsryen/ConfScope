package mse

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func newTestClient(t *testing.T, handler http.HandlerFunc) (*Client, *httptest.Server) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	client := &Client{
		AccessKeyID:     "ak",
		AccessKeySecret: "sk",
		Endpoint:        server.URL,
		HTTP:            server.Client(),
		now:             func() time.Time { return time.Unix(1765000000, 0) },
	}
	return client, server
}

// 请求必须带上 RPC 签名的固定要素，且参数名与官方文档一致。
func TestListServicesSendsSignedRPCRequest(t *testing.T) {
	client, _ := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		for _, key := range []string{"Action", "Version", "AccessKeyId", "Signature", "SignatureMethod", "SignatureVersion", "SignatureNonce", "Timestamp"} {
			if q.Get(key) == "" {
				t.Fatalf("缺少签名参数 %s", key)
			}
		}
		if q.Get("Action") != "ListAnsServices" {
			t.Fatalf("Action = %s", q.Get("Action"))
		}
		if q.Get("Version") != "2019-05-31" {
			t.Fatalf("Version = %s", q.Get("Version"))
		}
		if q.Get("InstanceId") != "mse-xxx" || q.Get("NamespaceId") != "ns-1" {
			t.Fatalf("业务参数没带上: %v", q)
		}
		_, _ = w.Write([]byte(`{"Success":true,"TotalCount":2,"Data":[
			{"Name":"order-service","GroupName":"DEFAULT_GROUP","IpCount":2,"HealthyInstanceCount":1,"ClusterCount":1,"Source":"sdk"},
			{"Name":"billing-service","GroupName":"CUSTOM_GROUP","IpCount":1,"HealthyInstanceCount":1,"ClusterCount":1,"Source":"console"}]}`))
	})

	page, err := client.ListServices("mse-xxx", "ns-1", "", 1, 500)
	if err != nil {
		t.Fatalf("ListServices: %v", err)
	}
	if page.Total != 2 || len(page.Items) != 2 {
		t.Fatalf("解析结果不对: %+v", page)
	}
	if page.Items[1].Group != "CUSTOM_GROUP" {
		t.Fatalf("分组没带出来: %+v", page.Items[1])
	}
}

func TestListInstancesParsesFields(t *testing.T) {
	client, _ := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("Action") != "ListAnsInstances" {
			t.Fatalf("Action = %s", r.URL.Query().Get("Action"))
		}
		_, _ = w.Write([]byte(`{"Success":true,"Data":[
			{"Ip":"10.1.1.1","Port":8080,"Weight":2,"Healthy":true,"Enabled":true,"Ephemeral":true,"ClusterName":"DEFAULT","Metadata":{"zone":"a"}}]}`))
	})
	items, err := client.ListInstances("mse-xxx", "ns-1", "DEFAULT_GROUP", "order-service", "", 1, 100)
	if err != nil {
		t.Fatalf("ListInstances: %v", err)
	}
	if len(items) != 1 || items[0].IP != "10.1.1.1" || items[0].Weight != 2 || items[0].Metadata["zone"] != "a" {
		t.Fatalf("实例字段不对: %+v", items)
	}
}

// MSE 用 Success=false + ErrorCode 表示业务失败，不能被当成空列表。
func TestFailureIsNotAnEmptyList(t *testing.T) {
	client, _ := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"Success":false,"ErrorCode":"NoPermission","Message":"You are not authorized"}`))
	})
	if _, err := client.ListServices("mse-xxx", "ns-1", "", 1, 10); err == nil {
		t.Fatal("Success=false 必须返回错误")
	} else if !strings.Contains(err.Error(), "NoPermission") {
		t.Fatalf("错误里应带 ErrorCode: %v", err)
	}
}
