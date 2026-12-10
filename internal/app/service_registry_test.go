package app

import (
	"errors"
	"testing"

	"confscope/internal/provider"
)

// 服务发现只属于 Nacos。Apollo / Consul / 本地快照必须返回「不支持」这条独立错误，
// 而不是空列表——空列表在界面上等于「这个命名空间下没有注册任何服务」。
func TestServiceRegistryUnsupportedProviders(t *testing.T) {
	app := NewApp()
	unsupported := []provider.ProviderType{
		provider.ProviderApollo,
		provider.ProviderConsul,
		provider.ProviderLocal,
	}
	for _, kind := range unsupported {
		profile := provider.ConnectionProfile{Provider: kind, ID: "conn-" + string(kind)}
		if app.ConfigCenterServiceCapability(profile) {
			t.Fatalf("%s 不该具备服务发现能力", kind)
		}
		if _, err := app.ConfigCenterListServices(profile, provider.ListServicesRequest{Namespace: "public"}); !errors.Is(err, errServiceRegistryUnsupported) {
			t.Fatalf("%s 的 ListServices 应返回 errServiceRegistryUnsupported，实际: %v", kind, err)
		}
		if _, err := app.ConfigCenterGetService(
			profile,
			provider.ServiceRef{Provider: kind, Namespace: "public", ServiceName: "svc"},
			provider.ListInstancesRequest{},
		); !errors.Is(err, errServiceRegistryUnsupported) {
			t.Fatalf("%s 的 GetService 应返回 errServiceRegistryUnsupported，实际: %v", kind, err)
		}
	}
}

// Nacos 有能力（不联网也能判定），未知 provider 则连 provider 都找不到。
func TestServiceRegistryCapabilityNacosAndUnknown(t *testing.T) {
	app := NewApp()
	if !app.ConfigCenterServiceCapability(provider.ConnectionProfile{Provider: provider.ProviderNacos}) {
		t.Fatal("Nacos 应当具备服务发现能力")
	}
	unknown := provider.ProviderType("nope")
	if app.ConfigCenterServiceCapability(provider.ConnectionProfile{Provider: unknown}) {
		t.Fatal("未知 provider 不该具备服务发现能力")
	}
	if _, err := app.ConfigCenterListServices(provider.ConnectionProfile{Provider: unknown}, provider.ListServicesRequest{}); err == nil {
		t.Fatal("未知 provider 应报错，而不是返回空列表")
	}
}
