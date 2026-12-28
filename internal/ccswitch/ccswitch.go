package ccswitch

import (
	"fmt"
	"sort"
	"strings"
)

// Scan 发现并读取本机 CC Switch 配置。未安装或未找到数据文件时返回 Found=false 与空数组。
func Scan() (ScanResult, error) {
	empty := []Provider{}
	src, ok, err := discoverSource()
	if err != nil {
		return ScanResult{Providers: empty}, err
	}
	if !ok {
		return ScanResult{Providers: empty}, nil
	}

	providers, err := loadSource(src)
	if err != nil {
		return ScanResult{Found: true, SourcePath: src.path, Format: src.format, Providers: empty}, err
	}
	for i := range providers {
		providers[i].APIKey = ""
	}
	if providers == nil {
		providers = empty
	}
	return ScanResult{
		Found:      true,
		SourcePath: src.path,
		Format:     src.format,
		Providers:  providers,
	}, nil
}

// Import 重新读取本机 CC Switch 配置，按 keys 顺序返回匹配且可导入的提供方，并附带 APIKey。
// 未知、重复或不可导入的 key 会被忽略；keys 为空时返回空切片。
func Import(keys []string) ([]Provider, error) {
	requested := make([]string, 0, len(keys))
	seen := make(map[string]struct{}, len(keys))
	for _, raw := range keys {
		key := strings.TrimSpace(raw)
		if key == "" {
			continue
		}
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		requested = append(requested, key)
	}
	if len(requested) == 0 {
		return []Provider{}, nil
	}

	src, ok, err := discoverSource()
	if err != nil {
		return []Provider{}, err
	}
	if !ok {
		return []Provider{}, nil
	}
	all, err := loadSource(src)
	if err != nil {
		return []Provider{}, err
	}

	byKey := make(map[string]Provider, len(all))
	for _, provider := range all {
		byKey[provider.Key] = provider
	}
	selected := make([]Provider, 0, len(requested))
	for _, key := range requested {
		provider, exists := byKey[key]
		if !exists || !provider.Importable {
			continue
		}
		selected = append(selected, provider)
	}
	return selected, nil
}

func loadSource(src dataSource) ([]Provider, error) {
	switch src.format {
	case sqliteFormat:
		return loadSQLite(src.path)
	case jsonFormat:
		return loadLegacyJSON(src.path)
	default:
		return []Provider{}, fmt.Errorf("不支持的 CC Switch 数据格式：%s", src.format)
	}
}

type loadedProvider struct {
	provider  Provider
	sortIndex int64
}

func finalizeProviders(inputs []providerInput) []Provider {
	loaded := make([]loadedProvider, 0, len(inputs))
	usedKeys := make(map[string]struct{}, len(inputs))
	for _, input := range inputs {
		item := buildProvider(input)
		baseKey := item.provider.Key
		key := baseKey
		for suffix := 2; ; suffix++ {
			if _, exists := usedKeys[key]; !exists {
				break
			}
			key = fmt.Sprintf("%s#%d", baseKey, suffix)
		}
		item.provider.Key = key
		usedKeys[key] = struct{}{}
		loaded = append(loaded, item)
	}

	sort.SliceStable(loaded, func(i, j int) bool {
		a, b := loaded[i], loaded[j]
		if a.provider.AppType != b.provider.AppType {
			return a.provider.AppType < b.provider.AppType
		}
		if a.sortIndex != b.sortIndex {
			return a.sortIndex < b.sortIndex
		}
		if a.provider.Name != b.provider.Name {
			return a.provider.Name < b.provider.Name
		}
		return a.provider.Key < b.provider.Key
	})

	out := make([]Provider, 0, len(loaded))
	for _, item := range loaded {
		out = append(out, item.provider)
	}
	return out
}
