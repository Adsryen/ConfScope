package app

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"confscope/internal/mcpdiag"
	"confscope/internal/portabledata"
	"confscope/internal/provider"
)

// McpDiagStatus 是「本机诊断通道」的对外状态（不含令牌以外的秘密）。
type McpDiagStatus struct {
	Running bool   `json:"running"`
	Bind    string `json:"bind"`
	Port    int    `json:"port"`
	Address string `json:"address"`
	Token   string `json:"token"`
	// ClientConfig 是可直接粘进 MCP 客户端的 JSON 片段。
	ClientConfig string `json:"clientConfig"`
}

// mcpDiag 是进程内唯一的诊断服务实例。
var mcpDiag struct {
	server *mcpdiag.Server
	bind   string
	port   int
}

// StartMcpDiagnostics 启动本机诊断通道。
//
// bind 只接受 127.0.0.1 与 0.0.0.0：前者只本机可达；后者是用户明确选择「让别的机器连」，
// 由调用方在界面上二次确认。令牌不给就现生成一个。
func (a *App) StartMcpDiagnostics(bind string, port int, token string) (McpDiagStatus, error) {
	if mcpDiag.server != nil {
		mcpDiag.server.Stop()
		mcpDiag.server = nil
	}
	server, err := mcpdiag.New(mcpdiag.Options{
		Bind:  bind,
		Port:  port,
		Token: token,
		Tools: a.diagnosticTools(),
	})
	if err != nil {
		return McpDiagStatus{}, err
	}
	addr, err := server.Start()
	if err != nil {
		return McpDiagStatus{}, err
	}
	mcpDiag.server = server
	mcpDiag.bind = bind
	actualPort := port
	if index := strings.LastIndex(addr, ":"); index > 0 {
		if parsed, convErr := parseInt(addr[index+1:]); convErr == nil {
			actualPort = parsed
		}
	}
	mcpDiag.port = actualPort
	return mcpDiagStatus(), nil
}

// StopMcpDiagnostics 关掉通道（窗口关闭时也应调用）。
func (a *App) StopMcpDiagnostics() McpDiagStatus {
	if mcpDiag.server != nil {
		mcpDiag.server.Stop()
		mcpDiag.server = nil
	}
	return mcpDiagStatus()
}

// ResetMcpDiagnosticsToken 重置令牌：旧客户端下一次请求就是 401。
func (a *App) ResetMcpDiagnosticsToken() (McpDiagStatus, error) {
	if mcpDiag.server == nil {
		return McpDiagStatus{}, fmt.Errorf("诊断通道没在运行")
	}
	if err := mcpDiag.server.ResetToken(mcpdiag.GenerateToken()); err != nil {
		return McpDiagStatus{}, err
	}
	return mcpDiagStatus(), nil
}

// GetMcpDiagnosticsStatus 返回当前状态（含令牌，供界面复制）。
func (a *App) GetMcpDiagnosticsStatus() McpDiagStatus {
	return mcpDiagStatus()
}

// ListMcpDiagnosticsLogs 返回最近的调用审计。
func (a *App) ListMcpDiagnosticsLogs() []mcpdiag.CallLog {
	if mcpDiag.server == nil {
		return nil
	}
	return mcpDiag.server.Logs()
}

func mcpDiagStatus() McpDiagStatus {
	if mcpDiag.server == nil {
		return McpDiagStatus{Running: false, Bind: mcpDiag.bind, Port: mcpDiag.port}
	}
	addr := mcpDiag.server.Address()
	token := mcpDiag.server.Token()
	bind := mcpDiag.bind
	host := bind
	if host == "0.0.0.0" {
		host = "127.0.0.1"
	}
	return McpDiagStatus{
		Running: true,
		Bind:    bind,
		Port:    mcpDiag.port,
		Address: addr,
		Token:   token,
		ClientConfig: fmt.Sprintf(`{
  "mcpServers": {
    "confscope-diagnostics": {
      "transport": "http",
      "url": "http://%s:%d/mcp",
      "headers": { "Authorization": "Bearer %s" }
    }
  }
}`, host, mcpDiag.port, token),
	}
}

func parseInt(value string) (int, error) {
	var out int
	_, err := fmt.Sscanf(value, "%d", &out)
	return out, err
}

// diagnosticTools 是六个只读工具。刻意不提供任何写操作、读配置正文、任意 URL 抓取。
func (a *App) diagnosticTools() []mcpdiag.Tool {
	obj := func(props map[string]any, required ...string) map[string]any {
		schema := map[string]any{"type": "object", "properties": props}
		if len(required) > 0 {
			schema["required"] = required
		}
		return schema
	}
	str := func(desc string) map[string]any { return map[string]any{"type": "string", "description": desc} }

	return []mcpdiag.Tool{
		{
			Name:        "get_app_info",
			Description: "返回 ConfScope 的版本与运行形态，用来判断是否已更新到带修复的版本。",
			InputSchema: obj(nil),
			Call: func(map[string]any) (any, error) {
				return a.GetFeedbackDiagnostics(), nil
			},
		},
		{
			Name:        "list_connections",
			Description: "列出已保存的连接（地址打码、只报有没有凭据，不含任何密钥）。",
			InputSchema: obj(nil),
			Call: func(map[string]any) (any, error) {
				return a.listConnectionsForDiagnostics(), nil
			},
		},
		{
			Name:        "diagnose_service_registry",
			Description: "检查某条连接的服务发现链路：试了哪些路径、各自状态码、结论（已脱敏）。",
			InputSchema: obj(map[string]any{
				"connectionId": str("连接 ID（来自 list_connections）"),
				"namespace":    str("命名空间 ID，留空用默认"),
				"group":        str("分组，留空用 DEFAULT_GROUP"),
			}, "connectionId"),
			Call: func(args map[string]any) (any, error) {
				profile, err := a.profileForDiagnostics(stringArg(args, "connectionId"))
				if err != nil {
					return nil, err
				}
				return a.DiagnoseServiceRegistry(profile, stringArg(args, "namespace"), stringArg(args, "group")), nil
			},
		},
		{
			Name:        "list_services",
			Description: "只读列出某连接某命名空间下的服务（含分组）。",
			InputSchema: obj(map[string]any{
				"connectionId": str("连接 ID"),
				"namespace":    str("命名空间 ID"),
				"group":        str("分组，留空则列出所有分组"),
			}, "connectionId"),
			Call: func(args map[string]any) (any, error) {
				profile, err := a.profileForDiagnostics(stringArg(args, "connectionId"))
				if err != nil {
					return nil, err
				}
				page, err := a.ConfigCenterListServices(profile, provider.ListServicesRequest{
					Namespace: stringArg(args, "namespace"),
					Group:     stringArg(args, "group"),
					PageNo:    1,
					PageSize:  50,
				})
				if err != nil {
					return nil, err
				}
				return map[string]any{"totalCount": page.TotalCount, "entries": page.Entries, "truncated": page.Truncated}, nil
			},
		},
		{
			Name:        "get_service_detail",
			Description: "只读读取某服务的实例列表（实例 IP 按段打码）。",
			InputSchema: obj(map[string]any{
				"connectionId": str("连接 ID"),
				"namespace":    str("命名空间 ID"),
				"group":        str("分组"),
				"serviceName":  str("服务名"),
			}, "connectionId", "serviceName"),
			Call: func(args map[string]any) (any, error) {
				profile, err := a.profileForDiagnostics(stringArg(args, "connectionId"))
				if err != nil {
					return nil, err
				}
				detail, err := a.ConfigCenterGetService(
					profile,
					provider.ServiceRef{
						Provider:     profile.Provider,
						ConnectionID: profile.ID,
						Namespace:    stringArg(args, "namespace"),
						Group:        stringArg(args, "group"),
						ServiceName:  stringArg(args, "serviceName"),
					},
					provider.ListInstancesRequest{},
				)
				if err != nil {
					return nil, err
				}
				return maskDetailIPs(detail), nil
			},
		},
		{
			Name:        "tail_call_log",
			Description: "返回本通道最近的调用审计（谁在什么时候调了什么）。",
			InputSchema: obj(nil),
			Call: func(map[string]any) (any, error) {
				return a.ListMcpDiagnosticsLogs(), nil
			},
		},
	}
}

func stringArg(args map[string]any, key string) string {
	if args == nil {
		return ""
	}
	if value, ok := args[key].(string); ok {
		return value
	}
	return ""
}

// appDataConnections 从主数据文件里读出连接列表（只读）。
// 连接是前端 store 的事实源，但那份数据落盘在固定位置，Go 侧读得到，不需要再加一条 IPC。
type appDataConnection struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	Provider       string `json:"provider"`
	Distribution   string `json:"distribution"`
	BaseURL        string `json:"baseUrl"`
	ServiceBaseURL string `json:"serviceBaseUrl"`
	DefaultGroup   string `json:"defaultGroup"`
	DefaultNS      string `json:"defaultNamespace"`
	AuthType       string `json:"authType"`
	Username       string `json:"username"`
	AccessKeyID    string `json:"accessKeyId"`
	Password       string `json:"password"`
	AccessSecret   string `json:"accessKeySecret"`
	MSEInstanceID  string `json:"mseInstanceId"`
	MSERegion      string `json:"mseRegion"`
	APIVersion     string `json:"apiVersion"`
}

type appDataDoc struct {
	Connections []appDataConnection `json:"connections"`
}

func (a *App) readAppDataConnections() []appDataConnection {
	layout, err := portabledata.LayoutFor("")
	if err != nil {
		return nil
	}
	data, err := os.ReadFile(portabledata.MainDataDocPath(layout.DataRoot))
	if err != nil {
		return nil
	}
	var doc appDataDoc
	if err := json.Unmarshal(data, &doc); err != nil {
		return nil
	}
	return doc.Connections
}

// listConnectionsForDiagnostics 只吐「能不能看出问题」的那几项：地址打码、凭据只报有没有配。
func (a *App) listConnectionsForDiagnostics() []map[string]any {
	out := make([]map[string]any, 0)
	for _, item := range a.readAppDataConnections() {
		out = append(out, map[string]any{
			"id":             item.ID,
			"name":           item.Name,
			"provider":       item.Provider,
			"distribution":   item.Distribution,
			"baseUrl":        maskURL(item.BaseURL),
			"serviceBaseUrl": maskURL(item.ServiceBaseURL),
			"namespace":      item.DefaultNS,
			"group":          item.DefaultGroup,
			"hasCredentials": item.AccessKeyID != "" || item.Username != "",
			"mseInstanceSet": item.MSEInstanceID != "",
			"mseRegion":      item.MSERegion,
		})
	}
	return out
}

// profileForDiagnostics 把磁盘上的连接变成 provider 用的 profile（凭据照实填，
// 因为诊断需要真的发一次请求；但工具返回值里永远不回显凭据）。
func (a *App) profileForDiagnostics(connectionID string) (provider.ConnectionProfile, error) {
	for _, item := range a.readAppDataConnections() {
		if item.ID != connectionID {
			continue
		}
		apiVersion := item.APIVersion
		if apiVersion == "" {
			apiVersion = "v1"
		}
		return provider.ConnectionProfile{
			ID:              item.ID,
			Name:            item.Name,
			Provider:        provider.ProviderType(item.Provider),
			Distribution:    provider.Distribution(item.Distribution),
			AuthType:        provider.AuthType(item.AuthType),
			BaseURL:         item.BaseURL,
			ServiceBaseURL:  item.ServiceBaseURL,
			APIVersion:      apiVersion,
			AccessKeyID:     item.AccessKeyID,
			AccessKeySecret: item.AccessSecret,
			MSEInstanceID:   item.MSEInstanceID,
			MSERegion:       item.MSERegion,
		}, nil
	}
	return provider.ConnectionProfile{}, fmt.Errorf("找不到连接：%s", connectionID)
}

// maskDetailIPs 把实例 IP 按段打码：10.12.8.41 → 10.*.*.41。
func maskDetailIPs(detail provider.ServiceDetail) map[string]any {
	instances := make([]map[string]any, 0, len(detail.Instances))
	for _, item := range detail.Instances {
		instances = append(instances, map[string]any{
			"ip":           maskIP(item.IP),
			"port":         item.Port,
			"weight":       item.Weight,
			"healthy":      item.Healthy,
			"enabled":      item.Enabled,
			"ephemeral":    item.Ephemeral,
			"clusterName":  item.ClusterName,
			"metadataKeys": metadataKeys(item.Metadata),
		})
	}
	return map[string]any{
		"name":          detail.Name,
		"groupName":     detail.GroupName,
		"namespace":     detail.Namespace,
		"instanceCount": detail.InstanceCount,
		"healthyCount":  detail.HealthyCount,
		"instances":     instances,
	}
}

func maskIP(ip string) string {
	parts := strings.Split(ip, ".")
	if len(parts) != 4 {
		return ip
	}
	return parts[0] + ".*.*." + parts[3]
}

// metadataKeys 只回键名：元数据里经常塞着地址、账号之类的业务信息。
func metadataKeys(metadata map[string]string) []string {
	keys := make([]string, 0, len(metadata))
	for key := range metadata {
		keys = append(keys, key)
	}
	return keys
}
