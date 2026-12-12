package app

import (
	"fmt"
	"net/url"
	"sort"
	"strings"

	"confscope/internal/nacos"
	"confscope/internal/provider"
)

// ServiceDiagnostics 是「服务注册为什么拿不到数据」的脱敏诊断包。
//
// 为什么要它：这类问题一半出在配置（连的是哪个实例、填没填 MSE 实例 ID、命名空间对不对），
// 另一半出在网络与权限（哪条路径回了 404/403）。用户往往不能直接把生产地址与凭据发出来，
// 所以这里只输出**能定位问题、又不泄露凭据**的事实：
//   - 主机只留「掩码后的域名/地址」，路径与查询原样保留（路径才是定位关键）
//   - AccessKey / 密码 / token 一律不出现在结果里，只报「有没有配」
//   - 每条被尝试的路径都带上状态码与响应前缀，错误不再被压成一句话
type ServiceDiagnostics struct {
	Version string `json:"version"`
	// Connection 描述这条连接是什么：不联网就能看出来的一半问题都在这。
	Connection ServiceConnectionFacts `json:"connection"`
	// Attempts 是逐条路径的探测结果（MSE 会走 OpenAPI，则是逐参数的请求概要）。
	Attempts []ServiceProbeAttempt `json:"attempts"`
	// Conclusion 是按规则得出的结论，给用户和我看的同一句话。
	Conclusion string `json:"conclusion"`
	// Clipboard 是可直接粘贴的纯文本（已脱敏），用户自己看一眼就能发。
	Clipboard string `json:"clipboard"`
}

// ServiceConnectionFacts 是连接的静态事实（不含凭据）。
type ServiceConnectionFacts struct {
	Provider        string `json:"provider"`
	Distribution    string `json:"distribution"`
	AuthType        string `json:"authType"`
	BaseURL         string `json:"baseUrl"`
	ServiceBaseURL  string `json:"serviceBaseUrl"`
	Namespace       string `json:"namespace"`
	Group           string `json:"group"`
	APIVersion      string `json:"apiVersion"`
	HasAccessKey    bool   `json:"hasAccessKey"`
	HasSecurityTok  bool   `json:"hasSecurityToken"`
	MSEInstanceSet  bool   `json:"mseInstanceSet"`
	MSERegion       string `json:"mseRegion"`
	ServiceBaseSame bool   `json:"serviceBaseSameAsMain"`
}

// ServiceProbeAttempt 一条探测记录。
type ServiceProbeAttempt struct {
	Action string `json:"action"`
	URL    string `json:"url"`
	Status int    `json:"status"`
	Note   string `json:"note"`
}

// DiagnoseServiceRegistry 探一次服务发现并把过程脱敏汇报出来。
// 只读：不注册、不下线、不改权重。
func (a *App) DiagnoseServiceRegistry(profile provider.ConnectionProfile, namespace, group string) ServiceDiagnostics {
	diag := ServiceDiagnostics{Version: appVersion}
	diag.Connection = ServiceConnectionFacts{
		Provider:        string(profile.Provider),
		Distribution:    string(profile.Distribution),
		AuthType:        string(profile.AuthType),
		BaseURL:         maskURL(profile.BaseURL),
		ServiceBaseURL:  maskURL(profile.ServiceBaseURL),
		Namespace:       namespace,
		Group:           group,
		APIVersion:      profile.APIVersion,
		HasAccessKey:    strings.TrimSpace(profile.AccessKeyID) != "",
		HasSecurityTok:  strings.TrimSpace(profile.SecurityToken) != "",
		MSEInstanceSet:  strings.TrimSpace(profile.MSEInstanceID) != "",
		MSERegion:       profile.MSERegion,
		ServiceBaseSame: strings.TrimSpace(profile.ServiceBaseURL) == "",
	}

	// 第一条：能力判定（不联网），它决定下面该跑哪条链路。
	if profile.Provider != provider.ProviderNacos {
		diag.Attempts = append(diag.Attempts, ServiceProbeAttempt{
			Action: "capability",
			Status: 0,
			Note:   fmt.Sprintf("%s 不支持服务发现（只有 Nacos 有）", profile.Provider),
		})
		diag.Conclusion = "这个来源本身没有注册中心可读，服务页签不该出现。"
		diag.Clipboard = renderDiagnostics(diag)
		return diag
	}

	// 第二条：真的去列一次服务；错误信息里已经带了每一条试过的路径。
	page, err := a.ConfigCenterListServices(profile, provider.ListServicesRequest{
		Namespace: namespace,
		Group:     group,
		PageNo:    1,
		PageSize:  20,
	})
	attempt := ServiceProbeAttempt{Action: "listServices", URL: maskURL(profile.BaseURL)}
	if err != nil {
		attempt.Note = err.Error()
		diag.Attempts = append(diag.Attempts, attempt)
		diag.Conclusion = conclude(err, diag.Connection)
		diag.Clipboard = renderDiagnostics(diag)
		return diag
	}
	attempt.Status = 200
	attempt.Note = fmt.Sprintf("读到 %d 个服务：%s", len(page.Names), strings.Join(head(page.Names, 5), ", "))
	diag.Attempts = append(diag.Attempts, attempt)
	if len(page.Names) == 0 {
		diag.Conclusion = "接口通了但列表为空：确认命名空间 ID、分组是否与服务实际注册的位置一致。"
	} else {
		diag.Conclusion = "服务发现链路正常。"
	}
	diag.Clipboard = renderDiagnostics(diag)
	return diag
}

// conclude 把错误翻成一句「下一步做什么」。
func conclude(err error, facts ServiceConnectionFacts) string {
	text := err.Error()
	switch {
	case strings.Contains(text, "MSE 实例 ID"):
		return "这是 MSE 连接但没填实例 ID：去连接管理 → 高级，填上 MSE 实例 ID 与地域。"
	// 阿里云的错误码必须先于下面的 404 判据：MSE OpenAPI 的错也走 HTTP 404，
	// 先撞上 404 就会把「密钥不对」说成「还在打 Nacos 接口」，指错方向。
	case strings.Contains(text, "InvalidAccessKeyId"), strings.Contains(text, "access key is not found"):
		return "阿里云不认这个 AccessKey（InvalidAccessKeyId）：凭据库里多半是旧值，去连接管理把 AK/SK 重新填一遍。"
	case strings.Contains(text, "SignatureDoesNotMatch"):
		return "SecretKey 与 AccessKey 对不上（SignatureDoesNotMatch）：把这一对密钥整对重新填一遍。"
	case strings.Contains(text, "NoPermission"):
		return "AccessKey 没有注册中心读权限：RAM 需要 mse:ListAnsServices / mse:ListAnsInstances。"
	case strings.Contains(text, "InvalidParameter"):
		return "MSE 参数不对：检查实例 ID 与地域是否与该实例一致。"
	case strings.Contains(text, "RequestId") && facts.Distribution == string(provider.DistributionAliyunMSE):
		return "MSE OpenAPI 拒绝了这次请求：按响应里的 Code 排查（AK/SK 属于哪个账号、实例 ID 与地域是否对得上）。"
	case strings.Contains(text, "No static resource"), strings.Contains(text, "404"):
		if facts.Distribution == string(provider.DistributionAliyunMSE) {
			return "这是 MSE 连接，但还在尝试 Nacos 的服务接口（MSE 不开放）；确认版本与服务发现基址。"
		}
		return "服务接口在目标实例上不存在：可能是 Nacos 3 的命名接口下线，或路径前缀不对（服务发现基址）。"
	case strings.Contains(text, "403"), strings.Contains(text, "401"):
		return "被鉴权挡住：确认账号权限，或这条连接是否配了正确的 AccessKey / 账号密码。"
	case strings.Contains(text, "超时"), strings.Contains(text, "timeout"):
		return "请求超时：确认网络是否可达（是否要走代理或 SSH 隧道）。"
	}
	return "把这段诊断发给维护者即可定位。"
}

// maskURL 只保留协议、主机（打码后半段）与路径，去掉查询串里的敏感值。
func maskURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" {
		return raw
	}
	host := parsed.Hostname()
	// 只留「首字母 + *** + 最后两段域名」：实例前缀（mse-abc123-p）本身也是敏感信息，
	// 而后缀（aliyuncs.com）能让人一眼认出是哪家云、哪个产品。
	if labels := strings.Split(host, "."); len(labels) >= 3 {
		host = host[:1] + "***." + strings.Join(labels[len(labels)-2:], ".")
	} else if len(labels) == 2 {
		host = host[:1] + "***." + labels[1]
	} else if len(host) > 2 {
		host = host[:1] + "***"
	}
	port := parsed.Port()
	if port != "" {
		host = host + ":" + port
	}
	out := parsed.Scheme + "://" + host + parsed.Path
	if parsed.RawQuery != "" {
		keys := make([]string, 0, 4)
		for key := range parsed.Query() {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		out += "?" + strings.Join(keys, "&") + "（值已省略）"
	}
	return out
}

func head(items []string, n int) []string {
	if len(items) <= n {
		return items
	}
	return items[:n]
}

// renderDiagnostics 生成可直接粘贴的纯文本（已脱敏）。
func renderDiagnostics(diag ServiceDiagnostics) string {
	var b strings.Builder
	fmt.Fprintf(&b, "ConfScope %s · 服务注册诊断\n", diag.Version)
	fmt.Fprintf(&b, "来源：%s / %s / 认证=%s\n", diag.Connection.Provider, diag.Connection.Distribution, diag.Connection.AuthType)
	fmt.Fprintf(&b, "主地址：%s\n", diag.Connection.BaseURL)
	if diag.Connection.ServiceBaseSame {
		b.WriteString("服务发现基址：（复用主地址）\n")
	} else {
		fmt.Fprintf(&b, "服务发现基址：%s\n", diag.Connection.ServiceBaseURL)
	}
	fmt.Fprintf(&b, "命名空间：%q 分组：%q API：%s\n", diag.Connection.Namespace, diag.Connection.Group, diag.Connection.APIVersion)
	fmt.Fprintf(&b, "凭据：AccessKey=%v SecurityToken=%v MSE实例ID=%v 地域=%q\n",
		diag.Connection.HasAccessKey, diag.Connection.HasSecurityTok, diag.Connection.MSEInstanceSet, diag.Connection.MSERegion)
	b.WriteString("探测：\n")
	for _, item := range diag.Attempts {
		fmt.Fprintf(&b, "  - %s %s → %d %s\n", item.Action, item.URL, item.Status, item.Note)
	}
	fmt.Fprintf(&b, "结论：%s\n", diag.Conclusion)
	return b.String()
}

// 让「诊断」也能拿到底层客户端的原始路径尝试，便于和 MCP 工具的返回对齐。
var _ = nacos.Client{}
