// Package ccswitch 以只读方式读取本机 CC Switch 的 AI 服务配置，并转换为 ConfScope 可导入的提供方。
package ccswitch

// Provider 是 CC Switch 中一个 AI 服务提供方的只读投影。
// APIKey 仅供 Import 返回；Scan 始终将其清空。
type Provider struct {
	Key         string   `json:"key"`
	AppType     string   `json:"appType"`
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Protocol    string   `json:"protocol"`
	BaseURL     string   `json:"baseUrl"`
	Model       string   `json:"model"`
	Models      []string `json:"models,omitempty"`
	Description string   `json:"description,omitempty"`
	IsCurrent   bool     `json:"isCurrent"`
	HasAPIKey   bool     `json:"hasApiKey"`
	Importable  bool     `json:"importable"`
	SkipReason  string   `json:"skipReason,omitempty"`
	Category    string   `json:"category,omitempty"`
	WebsiteURL  string   `json:"websiteUrl,omitempty"`
	APIKey      string   `json:"apiKey,omitempty"`
}

// ScanResult 是一次本机 CC Switch 扫描的结果。
type ScanResult struct {
	Found      bool       `json:"found"`
	SourcePath string     `json:"sourcePath"`
	Format     string     `json:"format"`
	Providers  []Provider `json:"providers"`
}
