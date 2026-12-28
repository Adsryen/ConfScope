package app

import (
	"strings"

	"confscope/internal/ccswitch"
)

// CCSwitchScanProviders 只读扫描本机 CC Switch 配置；返回结果不含任何 APIKey。
func (a *App) CCSwitchScanProviders() (ccswitch.ScanResult, error) {
	return ccswitch.Scan()
}

// CCSwitchImportProviders 按 key 重新读取本机 CC Switch 配置，并仅返回匹配且可导入的提供方。
// 审计只记录数量、应用类型、名称与 key，不记录 BaseURL、APIKey 或设置正文。
func (a *App) CCSwitchImportProviders(keys []string) ([]ccswitch.Provider, error) {
	providers, err := ccswitch.Import(keys)
	detail := buildCCSwitchImportAuditDetail(providers)
	if err != nil {
		errText := redactCCSwitchAuditText(err.Error(), providers)
		appendOperationalAudit(
			"ccswitch_import",
			"从本机 CC Switch 导入 AI 服务",
			"failure",
			errText,
			detail,
		)
		return []ccswitch.Provider{}, err
	}
	if providers == nil {
		providers = []ccswitch.Provider{}
	}
	appendOperationalAudit(
		"ccswitch_import",
		"从本机 CC Switch 导入 AI 服务",
		"success",
		"",
		detail,
	)
	return providers, nil
}

func buildCCSwitchImportAuditDetail(providers []ccswitch.Provider) map[string]any {
	names := make([]string, 0, len(providers))
	appTypes := make([]string, 0, len(providers))
	keys := make([]string, 0, len(providers))
	seenAppTypes := make(map[string]struct{}, len(providers))
	for _, provider := range providers {
		name := redactCCSwitchAuditText(provider.Name, []ccswitch.Provider{provider})
		appType := redactCCSwitchAuditText(provider.AppType, []ccswitch.Provider{provider})
		key := redactCCSwitchAuditText(provider.Key, []ccswitch.Provider{provider})
		names = append(names, name)
		keys = append(keys, key)
		if _, exists := seenAppTypes[appType]; exists {
			continue
		}
		seenAppTypes[appType] = struct{}{}
		appTypes = append(appTypes, appType)
	}

	return map[string]any{
		"count":    len(providers),
		"appTypes": appTypes,
		"names":    names,
		"keys":     keys,
	}
}

func redactCCSwitchAuditText(text string, providers []ccswitch.Provider) string {
	for _, provider := range providers {
		secret := strings.TrimSpace(provider.APIKey)
		if secret != "" {
			text = strings.ReplaceAll(text, secret, "***")
		}
	}
	return text
}
