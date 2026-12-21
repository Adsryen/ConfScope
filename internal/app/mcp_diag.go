package app

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"confscope/internal/mcpdiag"
	"confscope/internal/nacos"
	"confscope/internal/portabledata"
	"confscope/internal/provider"
)

// McpDiagStatus 是「MCP 服务」的对外状态（不含令牌以外的秘密）。
type McpDiagStatus struct {
	Running bool   `json:"running"`
	Bind    string `json:"bind"`
	Port    int    `json:"port"`
	Address string `json:"address"`
	// Endpoint 是给客户端粘的那条完整地址（http://host:port/mcp）：界面要显示它，
	// 前端自己拼会在「绑 0.0.0.0 时要换成网卡地址」这条规则上重新发明一遍。
	Endpoint   string `json:"endpoint"`
	Permission string `json:"permission"`
	Token      string `json:"token"`
	// ClientConfig 是可直接粘进 MCP 客户端的 JSON 片段。
	ClientConfig string `json:"clientConfig"`
}

// mcpDiag 是进程内唯一的诊断服务实例。
var mcpDiag struct {
	server *mcpdiag.Server
	bind   string
	port   int
	// allowedConnectionIDs 非 nil 时只放行这些连接：令牌泄露时把影响面限制在勾选的那几条。
	allowedConnectionIDs []string
	// lastToken 记住上一次的令牌：重启通道（换端口/权限）不该换令牌，
	// 只有用户点「重置令牌」才换。否则每重启一次，客户端配置就全废。
	lastToken string
}

// StartMcpDiagnostics 启动 MCP 服务（HTTP + Bearer，工具面由权限档位决定）。
//
// bind 只接受 127.0.0.1 与 0.0.0.0：前者只本机可达；后者是用户明确选择「让别的机器连」，
// 由调用方在界面上二次确认。令牌不给就现生成一个。
func (a *App) StartMcpDiagnostics(bind string, port int, token string, permission string) (McpDiagStatus, error) {
	if mcpDiag.server != nil {
		mcpDiag.server.Stop()
		mcpDiag.server = nil
	}
	// 令牌优先级：参数显式给 > 上一次用过的 > 现生成。
	// 「重启通道」是换监听参数，不是换凭据——凭据只由「重置令牌」改。
	token = strings.TrimSpace(token)
	if token == "" {
		token = mcpDiag.lastToken
	}
	level := mcpdiag.Permission(permission)
	if level != mcpdiag.PermissionFull {
		level = mcpdiag.PermissionReadOnly
	}
	server, err := mcpdiag.New(mcpdiag.Options{
		Bind:       bind,
		Port:       port,
		Token:      token,
		Permission: level,
		Tools:      a.diagnosticTools(level),
		Audit:      auditMCPCall,
	})
	if err != nil {
		appendMcpLifecycleAudit("mcp_server_start", "MCP 服务启动失败", "failure", err.Error(), map[string]any{"bind": bind, "port": port, "permission": string(level)})
		return McpDiagStatus{}, err
	}
	addr, err := server.Start()
	if err != nil {
		appendMcpLifecycleAudit("mcp_server_start", "MCP 服务启动失败", "failure", err.Error(), map[string]any{"bind": bind, "port": port, "permission": string(level)})
		return McpDiagStatus{}, err
	}
	// 白名单必须跟着设置走：重启后不能静默变成「全部连接可用」。
	if mcpDiag.allowedConnectionIDs == nil {
		mcpDiag.allowedConnectionIDs = a.allowedConnectionsFromSettings()
	}
	mcpDiag.server = server
	mcpDiag.lastToken = server.Token()
	mcpDiag.bind = bind
	actualPort := port
	if index := strings.LastIndex(addr, ":"); index > 0 {
		if parsed, convErr := parseInt(addr[index+1:]); convErr == nil {
			actualPort = parsed
		}
	}
	mcpDiag.port = actualPort
	appendMcpLifecycleAudit("mcp_server_start", "MCP 服务启动", "success", "", map[string]any{
		"bind": bind, "port": actualPort, "permission": string(level),
	})
	return mcpDiagStatus(), nil
}

// StopMcpDiagnostics 关掉通道（窗口关闭时也应调用）。
func (a *App) StopMcpDiagnostics() McpDiagStatus {
	wasRunning := mcpDiag.server != nil
	if mcpDiag.server != nil {
		mcpDiag.server.Stop()
		mcpDiag.server = nil
	}
	if wasRunning {
		appendMcpLifecycleAudit("mcp_server_stop", "MCP 服务已停止", "success", "", map[string]any{"port": mcpDiag.port})
	}
	return mcpDiagStatus()
}

// ResetMcpDiagnosticsToken 重置令牌：旧客户端下一次请求就是 401。
func (a *App) ResetMcpDiagnosticsToken() (McpDiagStatus, error) {
	if mcpDiag.server == nil {
		err := fmt.Errorf("MCP 服务没在运行")
		appendMcpLifecycleAudit("mcp_token_reset", "MCP 令牌重置失败", "failure", err.Error(), nil)
		return McpDiagStatus{}, err
	}
	if err := mcpDiag.server.ResetToken(mcpdiag.GenerateToken()); err != nil {
		appendMcpLifecycleAudit("mcp_token_reset", "MCP 令牌重置失败", "failure", err.Error(), nil)
		return McpDiagStatus{}, err
	}
	mcpDiag.lastToken = mcpDiag.server.Token()
	appendMcpLifecycleAudit("mcp_token_reset", "MCP 访问令牌已重置", "success", "", nil)
	return mcpDiagStatus(), nil
}

// SetMcpDiagnosticsAllowedConnections 设置「哪些连接允许被 MCP 使用」。
// 传空切片表示一个都不许（比"不限"安全，避免误以为默认全开）。
func (a *App) SetMcpDiagnosticsAllowedConnections(ids []string) []string {
	// nil 表示「不限」，必须保留 nil 语义；空切片表示「一个都不许」。
	if ids == nil {
		mcpDiag.allowedConnectionIDs = nil
		appendMcpLifecycleAudit("mcp_allowlist_update", "MCP 连接白名单更新 · 不限连接", "success", "", map[string]any{"restricted": false})
		return nil
	}
	cleaned := make([]string, 0, len(ids))
	for _, id := range ids {
		if strings.TrimSpace(id) != "" {
			cleaned = append(cleaned, strings.TrimSpace(id))
		}
	}
	mcpDiag.allowedConnectionIDs = cleaned
	appendMcpLifecycleAudit("mcp_allowlist_update", fmt.Sprintf("MCP 连接白名单更新 · %d 条连接", len(cleaned)), "success", "", map[string]any{"restricted": true, "allowedCount": len(cleaned)})
	return cleaned
}

// connectionAllowed 判断某连接能不能被 MCP 用；allowedConnectionIDs 为 nil 表示不限。
func connectionAllowed(connectionID string) bool {
	if mcpDiag.allowedConnectionIDs == nil {
		return true
	}
	for _, id := range mcpDiag.allowedConnectionIDs {
		if id == connectionID {
			return true
		}
	}
	return false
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
		// 绑 0.0.0.0 时客户端的 url 不能写 127.0.0.1：别的机器照着粘就连自己了。
		// 取第一个非回环 IPv4，拿不到才退回回环并标明。
		host = firstLANIPv4()
	}
	return McpDiagStatus{
		Running:    true,
		Permission: string(mcpDiag.server.Permission()),
		Bind:       bind,
		Port:       mcpDiag.port,
		Address:    addr,
		Endpoint:   fmt.Sprintf("http://%s:%d/mcp", host, mcpDiag.port),
		Token:      token,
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
func (a *App) diagnosticTools(level mcpdiag.Permission) []mcpdiag.Tool {
	obj := func(props map[string]any, required ...string) map[string]any {
		schema := map[string]any{"type": "object", "properties": props}
		if len(required) > 0 {
			schema["required"] = required
		}
		return schema
	}
	str := func(desc string) map[string]any { return map[string]any{"type": "string", "description": desc} }

	tools := []mcpdiag.Tool{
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
			Name:        "list_namespaces",
			Description: "只读列出某连接的命名空间（配置侧的能力）。",
			InputSchema: obj(map[string]any{"connectionId": str("连接 ID")}, "connectionId"),
			Call: func(args map[string]any) (any, error) {
				profile, err := a.profileForDiagnostics(stringArg(args, "connectionId"))
				if err != nil {
					return nil, err
				}
				items, err := a.ConfigCenterListNamespaces(profile)
				if err != nil {
					return nil, err
				}
				return items, nil
			},
		},
		{
			Name:        "list_configs",
			Description: "只读列出某命名空间下的配置项（dataId / group / 更新时间），不含正文。",
			InputSchema: obj(map[string]any{
				"connectionId": str("连接 ID"),
				"namespace":    str("命名空间"),
				"group":        str("分组"),
				"dataId":       str("按 dataId 过滤，可空"),
				"pageSize":     map[string]any{"type": "number", "description": "最多 200"},
			}, "connectionId"),
			Call: func(args map[string]any) (any, error) {
				profile, err := a.profileForDiagnostics(stringArg(args, "connectionId"))
				if err != nil {
					return nil, err
				}
				size := 50
				if raw, ok := args["pageSize"].(float64); ok && raw > 0 {
					size = int(raw)
				}
				if size > 200 {
					size = 200
				}
				page, err := a.ConfigCenterListConfigs(profile, provider.ListConfigsRequest{
					Namespace: stringArg(args, "namespace"),
					Group:     stringArg(args, "group"),
					DataID:    stringArg(args, "dataId"),
					PageNo:    1,
					PageSize:  int64(size),
				})
				if err != nil {
					return nil, err
				}
				return page, nil
			},
		},
		{
			Name:        "get_config",
			Description: "只读读取一份配置的正文（默认截断到 8000 字符）。写操作的 before 快照也用这个。",
			InputSchema: obj(map[string]any{
				"connectionId": str("连接 ID"),
				"namespace":    str("命名空间"),
				"group":        str("分组"),
				"dataId":       str("配置 dataId"),
				"limit":        map[string]any{"type": "number", "description": "最多 20000 字符"},
			}, "connectionId", "dataId"),
			Call: func(args map[string]any) (any, error) {
				profile, err := a.profileForDiagnostics(stringArg(args, "connectionId"))
				if err != nil {
					return nil, err
				}
				limit := 8000
				if raw, ok := args["limit"].(float64); ok && raw > 0 {
					limit = int(raw)
				}
				if limit > 20000 {
					limit = 20000
				}
				doc, err := a.ConfigCenterGetConfig(profile, provider.ConfigRef{
					Provider:     profile.Provider,
					ConnectionID: profile.ID,
					Namespace:    stringArg(args, "namespace"),
					Group:        stringArg(args, "group"),
					DataID:       stringArg(args, "dataId"),
				})
				if err != nil {
					return nil, err
				}
				content := doc.Content
				truncated := false
				if len(content) > limit {
					content = content[:limit]
					truncated = true
				}
				return map[string]any{
					"dataId":    doc.Ref.DataID,
					"group":     doc.Ref.Group,
					"namespace": doc.Ref.Namespace,
					"content":   content,
					"truncated": truncated,
					"charCount": len(doc.Content),
					"version":   doc.Version,
				}, nil
			},
		},
		{
			Name:        "publish_config",
			Description: "【全部权限】发布一份配置。必须带 confirm=\"WRITE <dataId>\"；生产目标还要 allowProduction=true。返回 before 快照与写后回读结果。",
			InputSchema: obj(map[string]any{
				"connectionId":    str("连接 ID"),
				"namespace":       str("命名空间"),
				"group":           str("分组"),
				"dataId":          str("配置 dataId"),
				"content":         str("新的配置正文"),
				"confirm":         str("写成 WRITE <dataId> 才执行"),
				"allowProduction": map[string]any{"type": "boolean", "description": "目标是生产环境时必须显式 true"},
			}, "connectionId", "dataId", "content", "confirm"),
			Call: func(args map[string]any) (any, error) {
				if level != mcpdiag.PermissionFull {
					return nil, fmt.Errorf("当前是只读档，写工具不可用")
				}
				return a.mcpPublishConfig(args)
			},
		},
		{
			Name:        "delete_config",
			Description: "【全部权限】删除一份配置。必须带 confirm=\"DELETE <dataId>\"；生产目标还要 allowProduction=true。",
			InputSchema: obj(map[string]any{
				"connectionId":    str("连接 ID"),
				"namespace":       str("命名空间"),
				"group":           str("分组"),
				"dataId":          str("配置 dataId"),
				"confirm":         str("写成 DELETE <dataId> 才执行"),
				"allowProduction": map[string]any{"type": "boolean", "description": "目标是生产环境时必须显式 true"},
			}, "connectionId", "dataId", "confirm"),
			Call: func(args map[string]any) (any, error) {
				if level != mcpdiag.PermissionFull {
					return nil, fmt.Errorf("当前是只读档，写工具不可用")
				}
				return a.mcpDeleteConfig(args)
			},
		},
		{
			Name:        "get_storage_info",
			Description: "返回本机数据根、主数据文件是否存在、读到多少条连接、白名单是否生效。排查「看不到连接」用。",
			InputSchema: obj(nil),
			Call: func(map[string]any) (any, error) {
				return a.storageInfoForDiagnostics(), nil
			},
		},
		{
			Name:        "probe_nacos_endpoints",
			Description: "对某连接的候选接口逐个发一次 GET，返回每条路径的状态码与响应前缀（排查「服务列表 404」用）。",
			InputSchema: obj(map[string]any{
				"connectionId": str("连接 ID"),
				"paths":        map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "路径列表，留空则用内置候选"},
				"query":        str("附加查询串，例如 namespaceId=xxx&groupName=DEFAULT_GROUP"),
			}, "connectionId"),
			Call: func(args map[string]any) (any, error) {
				return a.probeNacosEndpoints(args)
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
	if level == mcpdiag.PermissionFull {
		return tools
	}
	// 只读档：把写工具整条摘掉，tools/list 里也不出现——权限不是"调用时拒绝"，而是根本不存在。
	kept := make([]mcpdiag.Tool, 0, len(tools))
	for _, tool := range tools {
		if strings.HasPrefix(tool.Name, "publish_") || strings.HasPrefix(tool.Name, "delete_") {
			continue
		}
		kept = append(kept, tool)
	}
	return kept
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
	SecurityToken  string `json:"securityToken"`
	MSEInstanceID  string `json:"mseInstanceId"`
	MSERegion      string `json:"mseRegion"`
	APIVersion     string `json:"apiVersion"`
}

// appDataDoc 只取要用的那一层：真实文档是 { schemaVersion, savedAt, appVersion, data: { connections, … } }，
// 按顶层 connections 去解会永远是 0 条（线上实测踩过）。
type appDataDoc struct {
	Data struct {
		Connections []appDataConnection `json:"connections"`
	} `json:"data"`
}

func (a *App) readAppDataConnections() []appDataConnection {
	// 必须用应用自己的运行形态解析出的数据根：传空串会当成「未安装」形态，
	// 装好的版本读的是 %LOCALAPPDATA%\ConfScopeData，两处不一致就永远是空列表。
	layout, err := currentRuntimeLayout()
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
	return doc.Data.Connections
}

// listConnectionsForDiagnostics 只吐「能不能看出问题」的那几项：地址打码、凭据只报有没有配。
func (a *App) listConnectionsForDiagnostics() []map[string]any {
	out := make([]map[string]any, 0)
	for _, item := range a.readAppDataConnections() {
		if !connectionAllowed(item.ID) {
			continue
		}
		// 凭据在安全存储迁移之后只留在系统凭据库，文档里是空串：只看文档会得出
		// 「没配凭据」的错误判断（线上实测：MSE 连接明明能用，诊断说 AccessKey=false）。
		hasAccessKey := a.secretOrField(item.ID, "accessKeyId", item.AccessKeyID) != ""
		hasUsername := a.secretOrField(item.ID, "username", item.Username) != ""
		out = append(out, map[string]any{
			"id":             item.ID,
			"name":           item.Name,
			"provider":       item.Provider,
			"distribution":   item.Distribution,
			"baseUrl":        maskURL(item.BaseURL),
			"serviceBaseUrl": maskURL(item.ServiceBaseURL),
			"namespace":      item.DefaultNS,
			"group":          item.DefaultGroup,
			"hasCredentials": hasAccessKey || hasUsername,
			"hasAccessKey":   hasAccessKey,
			"hasUsername":    hasUsername,
			"mseInstanceSet": item.MSEInstanceID != "",
			"mseRegion":      item.MSERegion,
		})
	}
	return out
}

// profileForDiagnostics 把磁盘上的连接变成 provider 用的 profile（凭据照实填，
// 因为诊断需要真的发一次请求；但工具返回值里永远不回显凭据）。
func (a *App) profileForDiagnostics(connectionID string) (provider.ConnectionProfile, error) {
	if !connectionAllowed(connectionID) {
		return provider.ConnectionProfile{}, fmt.Errorf("这条连接没有授权给 MCP 服务使用：请在设置 → MCP 服务里勾上它")
	}
	for _, item := range a.readAppDataConnections() {
		if item.ID != connectionID {
			continue
		}
		apiVersion := item.APIVersion
		if apiVersion == "" {
			apiVersion = "v1"
		}
		profile := provider.ConnectionProfile{
			ID:             item.ID,
			Name:           item.Name,
			Provider:       provider.ProviderType(item.Provider),
			Distribution:   provider.Distribution(item.Distribution),
			AuthType:       provider.AuthType(item.AuthType),
			BaseURL:        normalizeBaseURL(item.BaseURL),
			ServiceBaseURL: normalizeBaseURL(item.ServiceBaseURL),
			APIVersion:     apiVersion,
			// 凭据一律先问系统凭据库：迁移后文档里只剩空串 + secretRefs 占位，
			// 照文档填出来的 profile 会走到「MSE OpenAPI 需要 AccessKey/SecretKey」这条死路。
			AccessKeyID:     a.secretOrField(item.ID, "accessKeyId", item.AccessKeyID),
			AccessKeySecret: a.secretOrField(item.ID, "accessKeySecret", item.AccessSecret),
			SecurityToken:   a.secretOrField(item.ID, "securityToken", item.SecurityToken),
			MSEInstanceID:   item.MSEInstanceID,
			MSERegion:       item.MSERegion,
		}
		// 用户名/密码型连接：通道这边没有前端帮忙换 token，自己登一次拿 accessToken。
		// 登失败不在这里抛错——让诊断照实把 401/403 说出来，比在这里吞掉更有用。
		if profile.AuthType == provider.AuthNacosPassword && strings.TrimSpace(profile.AccessToken) == "" {
			username, password := a.connectionLogin(item.ID)
			if username != "" && password != "" {
				if result, loginErr := a.NacosLogin(profile.BaseURL, username, password, apiVersion); loginErr == nil {
					profile.AccessToken = result.AccessToken
				}
			}
		}
		return profile, nil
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

// confirmFor 校验「手敲串」：写工具都必须带一串把动作与对象连起来的确认词。
func confirmFor(value, verb, dataID string) error {
	want := verb + " " + dataID
	if strings.TrimSpace(value) != want {
		return fmt.Errorf("确认串不对：应写成 %q", want)
	}
	return nil
}

// isProductionProfile 用连接上显式声明的安全级别判断，不猜环境名。
func isProductionProfile(profile provider.ConnectionProfile) bool {
	return strings.EqualFold(profile.SafetyLevel, "production")
}

// mcpPublishConfig 是「全部权限」档下的发布：先取 before 快照，再写，再回读比对。
//
// 为什么不照搬 ApplyPlan 的整套流程：MCP 是给运维临时动手用的，没有 UI 的 dry-run 会话。
// 但底线必须一样——before 快照、生产目标二次确认、写后回读、调用审计，一个都不省。
func (a *App) mcpPublishConfig(args map[string]any) (any, error) {
	profile, err := a.profileForDiagnostics(stringArg(args, "connectionId"))
	if err != nil {
		return nil, err
	}
	dataID := stringArg(args, "dataId")
	if err := confirmFor(stringArg(args, "confirm"), "WRITE", dataID); err != nil {
		return nil, err
	}
	allowProduction, _ := args["allowProduction"].(bool)
	if isProductionProfile(profile) && !allowProduction {
		return nil, fmt.Errorf("目标是生产环境（safetyLevel=production）：需要 allowProduction=true 才允许写入")
	}
	ref := provider.ConfigRef{
		Provider:     profile.Provider,
		ConnectionID: profile.ID,
		Namespace:    stringArg(args, "namespace"),
		Group:        stringArg(args, "group"),
		DataID:       dataID,
	}
	before, beforeErr := a.ConfigCenterGetConfig(profile, ref)
	if err := a.ConfigCenterPublishConfigFromApplyPlan(profile, provider.PublishConfigRequest{
		Ref:     ref,
		Content: stringArg(args, "content"),
		Format:  "",
	}); err != nil {
		return nil, err
	}
	after, afterErr := a.ConfigCenterGetConfig(profile, ref)
	result := map[string]any{
		"dataId": dataID,
		"before": map[string]any{"found": beforeErr == nil, "version": before.Version},
		"after":  map[string]any{"readable": afterErr == nil, "version": after.Version},
	}
	if beforeErr == nil {
		result["beforeContentPreview"] = preview(before.Content, 400)
	}
	if afterErr == nil {
		result["afterMatches"] = after.Content == stringArg(args, "content")
		result["afterContentPreview"] = preview(after.Content, 400)
	}
	return result, nil
}

// mcpDeleteConfig 同上，只是动词换成 DELETE。
func (a *App) mcpDeleteConfig(args map[string]any) (any, error) {
	profile, err := a.profileForDiagnostics(stringArg(args, "connectionId"))
	if err != nil {
		return nil, err
	}
	dataID := stringArg(args, "dataId")
	if err := confirmFor(stringArg(args, "confirm"), "DELETE", dataID); err != nil {
		return nil, err
	}
	allowProduction, _ := args["allowProduction"].(bool)
	if isProductionProfile(profile) && !allowProduction {
		return nil, fmt.Errorf("目标是生产环境（safetyLevel=production）：需要 allowProduction=true 才允许删除")
	}
	ref := provider.ConfigRef{
		Provider:     profile.Provider,
		ConnectionID: profile.ID,
		Namespace:    stringArg(args, "namespace"),
		Group:        stringArg(args, "group"),
		DataID:       dataID,
	}
	before, beforeErr := a.ConfigCenterGetConfig(profile, ref)
	if err := a.ConfigCenterDeleteConfigFromApplyPlan(profile, ref); err != nil {
		return nil, err
	}
	return map[string]any{
		"dataId":  dataID,
		"deleted": true,
		"before":  map[string]any{"found": beforeErr == nil, "version": before.Version},
	}, nil
}

func preview(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	return text[:limit] + "…"
}

// firstLANIPv4 挑一个「最像真局域网」的 IPv4 写进客户端配置。
//
// 多网卡机器上「第一个非回环地址」经常是错的：Hyper-V / WSL / Docker / 蓝牙都会插进来，
// 拿到 169.254.x.x（链路本地）或 172.x 的虚拟网段，别处照着粘就连不通。
// 这里按可信度排序，并显式排除链路本地与已知虚拟网卡名。
func firstLANIPv4() string {
	addresses, err := net.InterfaceAddrs()
	if err != nil {
		return "127.0.0.1"
	}
	best := ""
	bestScore := -1
	for _, addr := range addresses {
		ipNet, ok := addr.(*net.IPNet)
		if !ok || ipNet.IP == nil || ipNet.IP.IsLoopback() {
			continue
		}
		v4 := ipNet.IP.To4()
		if v4 == nil {
			continue
		}
		if iface := ifaceNameFor(v4); iface != "" && looksVirtual(iface) {
			continue
		}
		score := scoreIPv4(v4)
		if score > bestScore {
			best, bestScore = v4.String(), score
		}
	}
	if best == "" {
		return "127.0.0.1"
	}
	return best
}

// scoreIPv4 给候选地址打分：192.168 > 10 > 172.16-31 > 其它公网；链路本地与回环得 -1。
func scoreIPv4(ip net.IP) int {
	v4 := ip.To4()
	if v4 == nil {
		return -1
	}
	if v4[0] == 127 {
		return -1 // 回环
	}
	if v4[0] == 169 && v4[1] == 254 {
		return -1 // 链路本地：基本都连不通别人
	}
	switch {
	case v4[0] == 192 && v4[1] == 168:
		return 3
	case v4[0] == 10:
		return 2
	case v4[0] == 172 && v4[1] >= 16 && v4[1] <= 31:
		return 1
	}
	return 0
}

// looksVirtual 判掉常见的虚拟网卡名（Hyper-V / WSL / Docker / VirtualBox / TAP）。
func looksVirtual(name string) bool {
	lowered := strings.ToLower(name)
	for _, marker := range []string{"vethernet", "hyper-v", "wsl", "docker", "veth", "virbr", "vmnet", "virtualbox", "tap", "tun", "loopback"} {
		if strings.Contains(lowered, marker) {
			return true
		}
	}
	return false
}

// ifaceNameFor 反查某地址属于哪块网卡（拿不到就返回空串，不阻断选择）。
func ifaceNameFor(ip net.IP) string {
	interfaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	for _, iface := range interfaces {
		addresses, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addresses {
			if ipNet, ok := addr.(*net.IPNet); ok && ipNet.IP.Equal(ip) {
				return iface.Name
			}
		}
	}
	return ""
}

// storageInfoForDiagnostics 只回「路径与计数」，不回任何凭据与正文。
func (a *App) storageInfoForDiagnostics() map[string]any {
	layout, err := currentRuntimeLayout()
	info := map[string]any{
		"layoutError": "",
		"mode":        "",
		"dataRoot":    "",
	}
	if err != nil {
		info["layoutError"] = err.Error()
	} else {
		info["mode"] = string(layout.Mode)
		info["dataRoot"] = layout.DataRoot
	}
	path := ""
	if err == nil {
		path = portabledata.MainDataDocPath(layout.DataRoot)
		info["appDataFile"] = path
		if stat, statErr := os.Stat(path); statErr == nil {
			info["appDataExists"] = true
			info["appDataSize"] = stat.Size()
		} else {
			info["appDataExists"] = false
		}
	}
	connections := a.readAppDataConnections()
	info["connectionCount"] = len(connections)
	restricted := mcpDiag.allowedConnectionIDs != nil
	info["restrictActive"] = restricted
	info["allowedCount"] = len(mcpDiag.allowedConnectionIDs)
	visible := 0
	for _, item := range connections {
		if connectionAllowed(item.ID) {
			visible++
		}
	}
	info["visibleCount"] = visible
	// 凭据「在不在系统凭据库里」只回布尔：排查「明明配了却报没配」时看它，
	// 但绝不回显值本身。
	stored := make(map[string]map[string]bool, len(connections))
	for _, item := range connections {
		stored[item.ID] = map[string]bool{
			"password":        a.secretOrField(item.ID, "password", "") != "",
			"accessKeyId":     a.secretOrField(item.ID, "accessKeyId", "") != "",
			"accessKeySecret": a.secretOrField(item.ID, "accessKeySecret", "") != "",
		}
	}
	info["storedSecrets"] = stored
	return info
}

// normalizeBaseURL 修两种常见形态：没有协议头（MSE 控制台给的是 host:port）、
// 以及缺 /nacos 上下文的裸地址。只在明显缺失时补，不猜用户的路径。
func normalizeBaseURL(raw string) string {
	value := strings.TrimSpace(raw)
	if value == "" {
		return ""
	}
	if strings.HasPrefix(value, "http://") || strings.HasPrefix(value, "https://") {
		return value
	}
	// 本地快照是路径，不是 URL，原样返回。
	if strings.Contains(value, "\\") || strings.HasPrefix(value, "/") {
		return value
	}
	return "http://" + value
}

// readConnectionSecret 是 MCP 服务取连接凭据的唯一入口。
//
// 抽成包级变量是为了让单测能换掉它：真实路径走系统凭据库（Windows Credential Manager /
// Keychain），测试里既不该碰真实凭据，也没法在 CI 上预置。
var readConnectionSecret = func(a *App, connectionID, field string) (string, error) {
	return a.ReadSecureSecret(SecureSecretRef{Namespace: "connection", OwnerID: connectionID, Field: field})
}

// secretOrField 优先从系统凭据库取：连接密码/密钥早就搬到凭据库了，
// 主数据文档里对应字段是空的（迁移后只留占位），只看文档会以为「没配凭据」。
func (a *App) secretOrField(connectionID, field, fallback string) string {
	if strings.TrimSpace(fallback) != "" {
		return fallback
	}
	value, err := readConnectionSecret(a, connectionID, field)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(value)
}

// allowedConnectionsFromSettings 从主数据文档里的 settings.mcpDiagnostics 恢复白名单。
// 不限制时返回 nil（=不限）；限制了但一条没勾返回空切片（=全禁）。
func (a *App) allowedConnectionsFromSettings() []string {
	layout, err := currentRuntimeLayout()
	if err != nil {
		return nil
	}
	data, err := os.ReadFile(portabledata.MainDataDocPath(layout.DataRoot))
	if err != nil {
		return nil
	}
	var doc struct {
		Data struct {
			Settings struct {
				McpDiagnostics struct {
					Restrict             bool     `json:"restrictConnections"`
					AllowedConnectionIDs []string `json:"allowedConnectionIds"`
				} `json:"mcpDiagnostics"`
			} `json:"settings"`
		} `json:"data"`
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		return nil
	}
	if !doc.Data.Settings.McpDiagnostics.Restrict {
		return nil
	}
	ids := doc.Data.Settings.McpDiagnostics.AllowedConnectionIDs
	if ids == nil {
		return []string{}
	}
	return ids
}

// probeNacosEndpoints 直接打候选接口，把状态码与响应前缀原样返回。
// 为什么不复用 ListServices：那里会把失败折叠成一句人话，排查时反而看不到每条路径的真实返回。
func (a *App) probeNacosEndpoints(args map[string]any) (any, error) {
	profile, err := a.profileForDiagnostics(stringArg(args, "connectionId"))
	if err != nil {
		return nil, err
	}
	paths := []string{
		"/v1/ns/service/list",
		"/v2/ns/service/list",
		"/v3/admin/ns/service/list",
		"/v3/console/ns/service/list",
		"/v1/ns/catalog/services",
	}
	if raw, ok := args["paths"].([]any); ok && len(raw) > 0 {
		paths = paths[:0]
		for _, item := range raw {
			if text, ok := item.(string); ok && strings.TrimSpace(text) != "" {
				paths = append(paths, strings.TrimSpace(text))
			}
		}
	}
	query := stringArg(args, "query")
	if query == "" {
		query = "pageNo=1&pageSize=10"
	}
	base := strings.TrimRight(profile.BaseURL, "/")

	// 有账号就登录一次拿 accessToken：Nacos 3 的 admin 接口需要它。
	// 用户名在连接记录里，密码在系统凭据库（迁移后主数据里是空的）。
	token := ""
	username, password := a.connectionLogin(stringArg(args, "connectionId"))
	if username != "" && password != "" {
		client := nacos.NewClient()
		if result, err := client.Login(base, username, password, profile.APIVersion); err == nil {
			token = result.AccessToken
		}
	}

	httpClient := &http.Client{Timeout: 10 * time.Second}
	results := make([]map[string]any, 0, len(paths))
	for _, path := range paths {
		url := base + path + "?" + query
		req, reqErr := http.NewRequest(http.MethodGet, url, nil)
		if reqErr != nil {
			results = append(results, map[string]any{"path": path, "error": reqErr.Error()})
			continue
		}
		if token != "" {
			req.Header.Set("accessToken", token)
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, doErr := httpClient.Do(req)
		if doErr != nil {
			results = append(results, map[string]any{"path": path, "error": doErr.Error()})
			continue
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 400))
		resp.Body.Close()
		results = append(results, map[string]any{
			"path":     path,
			"status":   resp.StatusCode,
			"body":     string(body),
			"hadToken": token != "",
		})
	}
	return map[string]any{
		"baseUrl":    maskURL(profile.BaseURL),
		"loggedIn":   token != "",
		"results":    results,
		"apiVersion": profile.APIVersion,
	}, nil
}

// connectionLogin 取连接的用户名与密码（密码优先从系统凭据库读）。
func (a *App) connectionLogin(connectionID string) (string, string) {
	for _, item := range a.readAppDataConnections() {
		if item.ID != connectionID {
			continue
		}
		password := a.secretOrField(item.ID, "password", item.Password)
		return item.Username, password
	}
	return "", ""
}
