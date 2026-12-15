package nacos

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// 服务发现（Naming）相关的只读接口。
//
// 只覆盖「看」这一段：服务列表、实例列表、服务概要。注册/下线/改权重一律不做——
// 那是写注册中心，与 ConfScope「配置客户端」的定位相冲突，也没有回退路径。
//
// 端点全是 v1（/v1/ns/...）。2.x 的 /v2/ns 只是把同样内容包进 {code,message,data}，
// 字段名与语义一致，因此这里统一按 v1 解析；v2 差异由 decode 时的 data 拆包兜住。
//
// 需要强调的事实（设计稿与实现都以它为准）：
//   - /v1/ns/instance/list 返回的是 ServiceInfo，hosts[] 里只有静态注册信息：
//     ip/port/weight/healthy/enabled/ephemeral/clusterName/serviceName/metadata/instanceId。
//   - 心跳时间、心跳间隔、客户端版本、连接类型都不在这两个接口里，服务端内核才有。
//     所以上层不能展示这些字段，也不能用 lastRefTime 冒充「最后心跳」——它是
//     ServiceInfo 快照的刷新时间，粒度是整个服务而不是单个实例。

// 服务发现在不同代 Nacos 上换了路径与回参形状，这里集中处理。
//
// 实测（2026-12-11）：
//   - Nacos 2.3.2：/v1/ns/service/list、/v1/ns/instance/list、/v1/ns/service，回参是 ServiceInfo 对象
//   - Nacos 3.3.1：naming 的 v1 接口整体下线（/v1/ns/service/list → 501 / “No static resource”），
//     实例列表改到 /v3/client/ns/instance/list，且 data 直接是**实例数组**而不是 ServiceInfo；
//     服务枚举只留在 /v3/admin/ns/service/list（需要控制台/管理员身份）
//
// 所以按 version 走候选路径，命中的那条按 baseURL+version+能力缓存起来，
// 404/501 视为「这条路径不存在」继续下一条，403 视为「存在但没权限」——报错要说清是哪一种。
var servicePathCandidates = map[string][]string{
	// 顺序很重要：先试「这个连接自称的那一代」，再试另一代。
	// 混血部署真实存在（阿里云 MSE 对配置仍保留了 v1 别名，naming 的 v1 却已经下线），
	// 只按声明的版本一条道走到黑，就会在看到 500「No static resource v1/ns/...」时彻底卡住。
	"serviceList": {
		"/v1/ns/service/list",
		"/v2/ns/service/list",
		"/v3/console/ns/service/list",
		"/v3/admin/ns/service/list",
	},
	"instanceList": {
		"/v1/ns/instance/list",
		"/v2/ns/instance/list",
		"/v3/client/ns/instance/list",
		"/v3/admin/ns/instance/list",
		// 控制台口径：Nacos 3 的 console 侧命名接口在 /v3/console/ns/*，
		// 与 admin 侧不是同一套鉴权。前面几条全 500「No static resource」时它是最后一条能命中的。
		"/v3/console/ns/instance/list",
	},
	"service": {
		"/v1/ns/service",
		"/v2/ns/service",
		"/v3/console/ns/service",
		"/v3/admin/ns/service",
	},
}

// serviceGet 按候选路径取 JSON，命中路径缓存到 client 上（同一实例不必每次都试错）。
//
// 候选里既有 v1 也有 v3：命中哪条就用哪条，并记住它。
// 判断「这条不行」只看状态码与少量标志文案——403 是「存在但没权限」，要继续试下一条；
// 404/501/500「No static resource」是「这代 Nacos 没有这条路径」，同样继续。
func (c *Client) serviceGet(baseURL, accessToken string, version apiVersion, kind string, query url.Values) (any, error) {
	candidates := servicePathCandidates[kind]
	if len(candidates) == 0 {
		return nil, fmt.Errorf("未知的服务发现能力: %s", kind)
	}
	// 把「本代优先」的顺序排到前面：v3 连接先试 v3，v1 连接先试 v1。
	ordered := make([]string, 0, len(candidates))
	for _, path := range candidates {
		if versionForPath(path, version) == version {
			ordered = append(ordered, path)
		}
	}
	for _, path := range candidates {
		already := false
		for _, kept := range ordered {
			if kept == path {
				already = true
				break
			}
		}
		if !already {
			ordered = append(ordered, path)
		}
	}

	cacheKey := baseURL + "|" + kind
	if cached, ok := c.servicePaths.Load(cacheKey); ok {
		path := cached.(string)
		if data, _, err := c.getJSONStatus(baseURL, path, query, accessToken, versionForPath(path, version)); err == nil {
			return data, nil
		}
		c.servicePaths.Delete(cacheKey)
	}

	var lastErr error
	permissionDenied := false
	triedPaths := make([]string, 0, len(ordered))
	// 逐条记下状态码：只用「最后一条错误」报给用户时，前面那几条到底是 404 还是 501 完全看不见，
	// 而排查 Nacos 3 恰恰全靠这个（v1 → 501、v2 → 404、admin → 403）。
	attempts := make([]string, 0, len(ordered))
	for _, path := range ordered {
		triedPaths = append(triedPaths, path)
		data, status, err := c.getJSONStatus(baseURL, path, query, accessToken, versionForPath(path, version))
		if err == nil {
			c.servicePaths.Store(cacheKey, path)
			return data, nil
		}
		attempts = append(attempts, fmt.Sprintf("%s → %d%s", path, status, errorSnippet(err)))
		lastErr = err
		switch status {
		case http.StatusForbidden, http.StatusUnauthorized:
			permissionDenied = true
		case http.StatusNotFound, http.StatusNotImplemented:
			// 这代 Nacos 没有这条路径
		default:
			if !isMissingEndpoint(err) {
				return nil, err
			}
		}
	}
	if permissionDenied {
		return nil, fmt.Errorf("服务注册查询被拒绝（%s）：需要控制台/管理员权限。逐条结果：%s；原始错误: %w",
			kind, strings.Join(attempts, "；"), lastErr)
	}
	// 逐条结果里已经带了每条的响应原文；再抄一遍 lastErr 会把同一条消息重复一次
	// （真实工单里那段错误有 700 多个字符，一半是重复）。只有单条尝试时才保留包装，
	// 让 errors.Is 仍能认出发送层/鉴权层的哨兵错误。
	if len(attempts) <= 1 {
		return nil, fmt.Errorf("服务注册查询失败（%s）：逐条结果：%s；原始错误: %w",
			kind, strings.Join(attempts, "；"), lastErr)
	}
	return nil, fmt.Errorf("服务注册查询失败（%s）：逐条结果：%s",
		kind, strings.Join(attempts, "；"))
}

// errorSnippet 把服务端那句话压成一行短尾巴，跟在状态码后面。
//
// 只报状态码的时候，「四条全是 500」这种结论等于没说：到底是「没有这条路径」
// （Nacos 3 的 naming 下线）还是「路径在、参数或权限不对」，全看那句 message。
// 这里只做压缩与截断，不改写内容——脱敏由调用方的错误文案负责。
func errorSnippet(err error) string {
	if err == nil {
		return ""
	}
	text := strings.Join(strings.Fields(err.Error()), " ")
	// statusError 的形状是「Nacos 返回 500，请求 /v2/…?accessToken=***: {服务端原文}」：
	// 路径前面已经有一份，这里只留服务端那句话，避免同一条记录里同一路径出现两次。
	if idx := strings.Index(text, "，请求 "); idx >= 0 {
		rest := text[idx:]
		if sep := strings.Index(rest, ": "); sep >= 0 {
			text = strings.TrimSpace(rest[sep+2:])
		}
	}
	if text == "" {
		return ""
	}
	if len(text) > 160 {
		text = text[:160] + "…"
	}
	return " " + text
}

// versionForPath 决定用哪一套响应约定去解：
// /v2 与 /v3 的响应都带 {code,message,data} 包装，按各自那一代解包；v1 原样。
func versionForPath(path string, declared apiVersion) apiVersion {
	if strings.HasPrefix(path, "/v3/") {
		return apiV3
	}
	if strings.HasPrefix(path, "/v2/") {
		return apiV2
	}
	if strings.HasPrefix(path, "/v1/") {
		return apiV1
	}
	return declared
}

// isMissingEndpoint 认出「路径没映射」这一类 500：Spring 会回 “No static resource …” 或 “Not Implemented”。
func isMissingEndpoint(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	for _, marker := range []string{"No static resource", "Not Implemented", "Not Found", "no mapping"} {
		if strings.Contains(msg, marker) {
			return true
		}
	}
	return false
}

// ServiceNamePage 服务列表（/v1/ns/service/list）。
type ServiceNamePage struct {
	Count int64
	Names []string
	// Entries 带分组 —— /v1/ns/catalog/services 会给出每个服务所属的 group。
	// 之前的实现只知道服务名，于是「服务在自定义分组里」这一整类环境永远列不出来：
	// /v1/ns/service/list 的 groupName 是硬过滤，传 DEFAULT_GROUP 就只看得见默认分组。
	Entries []ServiceEntry
}

// ServiceEntry 一个服务：名字 + 分组（分组非默认时界面要标出来）+ 实例摘要。
// 实例摘要（健康数 / 总数）只有 catalog 与 Nacos 3 的 pageItems 会给，按组列的回退路径没有，留 nil。
type ServiceEntry struct {
	Name          string
	Group         string
	HealthyCount  *int
	InstanceCount *int
}

// Instance 单个注册实例。
type Instance struct {
	InstanceID  string
	IP          string
	Port        int64
	Weight      float64
	Healthy     bool
	Enabled     bool
	Ephemeral   bool
	ClusterName string
	ServiceName string
	Metadata    map[string]string
	// 真实 Nacos 2.x 的 instance/list 会带这三个：心跳间隔、心跳超时、IP 摘除超时。
	// 它们是「心跳配置」而不是「最后一次心跳时间」——后者服务端不对外暴露。
	HeartBeatInterval int64
	HeartBeatTimeout  int64
	IPDeleteTimeout   int64
}

// ServiceInstanceInfo 服务 + 其实例（/v1/ns/instance/list）。
type ServiceInstanceInfo struct {
	Name                       string
	GroupName                  string
	Clusters                   string
	Hosts                      []Instance
	ReachesProtectionThreshold bool
	LastRefTime                int64
	Checksum                   string
}

// ServiceSummary 服务概要（/v1/ns/service）。
type ServiceSummary struct {
	NamespaceID      string
	GroupName        string
	Name             string
	Ephemeral        bool
	ProtectThreshold float64
}

// ListServices 查询命名空间下的服务名列表。
//
// 注意 Nacos 1.x 的 /v1/ns/service/list 不分页：pageNo/pageSize 只是服务端的切片窗口，
// 总量由 count 给出。上层若发现 count 大于返回条数，要显式提示「已截断」，
// 不能把它当完整列表（设计稿里那条截断提示就是为它准备的）。
func (c *Client) ListServices(baseURL, accessToken, apiVersion, namespace, group string, pageNo, pageSize int64) (ServiceNamePage, error) {
	version := parseAPI(apiVersion)
	query := url.Values{}
	query.Set("pageNo", strconv.FormatInt(pageNo, 10))
	query.Set("pageSize", strconv.FormatInt(pageSize, 10))
	setNonEmpty(query, "namespaceId", namespace)
	setNonEmpty(query, "groupName", group)

	// 先走 catalog：它是唯一能一次列出「所有分组」的接口（每条带 groupName）。
	// 失败再回退到 /ns/service/list —— 那条按 groupName 硬过滤，只能拿到一组。
	if catalog, err := c.listServicesViaCatalog(baseURL, accessToken, version, namespace, pageNo, pageSize); err == nil && len(catalog.Names) > 0 {
		return catalog, nil
	}

	data, err := c.serviceGet(baseURL, accessToken, version, "serviceList", query)
	if err != nil {
		return ServiceNamePage{}, err
	}
	obj := unwrapV2(data)
	page := ServiceNamePage{Count: i(obj, "count")}
	for _, item := range asArray(obj["doms"]) {
		if name, ok := item.(string); ok && name != "" {
			page.Names = append(page.Names, name)
		}
	}
	// Nacos 3 的 /v3/admin/ns/service/list 把条目放在 pageItems[]，总数在 totalCount。
	// 之前只认 doms/services，于是 3.x 上永远解析成空列表（即使接口返回 200）。
	for _, item := range asArray(obj["pageItems"]) {
		entry, ok := item.(map[string]any)
		if !ok {
			continue
		}
		name := sAny(entry, "name", "serviceName")
		if name == "" {
			continue
		}
		group := s(entry, "groupName")
		if group == "" {
			group = "DEFAULT_GROUP"
		}
		page.Names = append(page.Names, name)
		page.Entries = append(page.Entries, ServiceEntry{
			Name:          name,
			Group:         group,
			HealthyCount:  intPtr(entry, "healthyInstanceCount", "healthyCount"),
			InstanceCount: intPtr(entry, "ipCount", "instanceCount"),
		})
	}
	if total := i(obj, "totalCount"); total > page.Count {
		page.Count = total
	}
	// 部分版本把服务名放在 services[] 里（元素是对象或字符串），一并兼容。
	for _, item := range asArray(obj["services"]) {
		switch v := item.(type) {
		case string:
			if v != "" {
				page.Names = append(page.Names, v)
			}
		case map[string]any:
			if name := sAny(v, "name", "serviceName"); name != "" {
				page.Names = append(page.Names, name)
			}
		}
	}
	if page.Count == 0 {
		page.Count = int64(len(page.Names))
	}
	return page, nil
}

// ListInstances 查询某个服务的实例列表。
//
// healthyOnly 为真时只返回健康实例（服务端过滤）；clusters 为逗号分隔的集群名。
func (c *Client) ListInstances(baseURL, accessToken, apiVersion, namespace, group, serviceName, clusters string, healthyOnly bool) (ServiceInstanceInfo, error) {
	version := parseAPI(apiVersion)
	query := url.Values{}
	query.Set("serviceName", serviceName)
	setNonEmpty(query, "namespaceId", namespace)
	setNonEmpty(query, "groupName", group)
	setNonEmpty(query, "clusters", clusters)
	if healthyOnly {
		query.Set("healthyOnly", "true")
	}

	data, err := c.serviceGet(baseURL, accessToken, version, "instanceList", query)
	if err != nil {
		return ServiceInstanceInfo{}, err
	}
	// 两种 v3 形状都要认：
	//   /v3/client/ns/instance/list  → data 直接是实例数组（Nacos 3.3 实测）
	//   /v3/console/ns/instance/list → data 是 {totalCount, pageItems:[…]}（控制台口径，
	//   与 /v3/console/ns/service/list 同一个分页外壳）
	// 只认数组会把控制台口径的实例读成 0 个——「接口 200、实例空」比报错更难查。
	if arr := asArray(data); arr != nil {
		data = map[string]any{"hosts": arr, "name": serviceName}
	}
	obj := unwrapV2(data)
	if obj != nil && asArray(obj["hosts"]) == nil {
		if items := asArray(obj["pageItems"]); items != nil {
			obj["hosts"] = items
		}
	}
	info := ServiceInstanceInfo{
		Name:                       bareServiceName(sAny(obj, "name", "serviceName")),
		GroupName:                  sAny(obj, "groupName", "group"),
		Clusters:                   s(obj, "clusters"),
		ReachesProtectionThreshold: boolValue(obj, "reachProtectionThreshold"),
		LastRefTime:                i(obj, "lastRefTime"),
		Checksum:                   s(obj, "checksum"),
	}
	for _, raw := range asArray(obj["hosts"]) {
		host := asObject(raw)
		if host == nil {
			continue
		}
		info.Hosts = append(info.Hosts, Instance{
			InstanceID:        s(host, "instanceId"),
			IP:                s(host, "ip"),
			Port:              i(host, "port"),
			Weight:            f(host, "weight"),
			Healthy:           boolValue(host, "healthy"),
			Enabled:           boolValue(host, "enabled"),
			Ephemeral:         boolValue(host, "ephemeral"),
			ClusterName:       s(host, "clusterName"),
			ServiceName:       bareServiceName(s(host, "serviceName")),
			Metadata:          stringMap(host["metadata"]),
			HeartBeatInterval: i(host, "instanceHeartBeatInterval"),
			HeartBeatTimeout:  i(host, "instanceHeartBeatTimeOut"),
			IPDeleteTimeout:   i(host, "ipDeleteTimeout"),
		})
	}
	return info, nil
}

// GetService 读取服务概要（保护阈值、是否临时、selector）。
//
// 保护阈值只有这个接口给：instance/list 只回「是否已触发」（reachProtectionThreshold），
// 阈值本身不在里面。两者要一起看才有意义，所以 UI 上必须都取。
func (c *Client) GetService(baseURL, accessToken, apiVersion, namespace, group, serviceName string) (ServiceSummary, error) {
	version := parseAPI(apiVersion)
	query := url.Values{}
	query.Set("serviceName", serviceName)
	setNonEmpty(query, "namespaceId", namespace)
	setNonEmpty(query, "groupName", group)

	data, err := c.serviceGet(baseURL, accessToken, version, "service", query)
	if err != nil {
		return ServiceSummary{}, err
	}
	obj := unwrapV2(data)
	return ServiceSummary{
		NamespaceID:      sAny(obj, "namespaceId", "namespace"),
		GroupName:        sAny(obj, "groupName", "group"),
		Name:             sAny(obj, "name", "serviceName"),
		Ephemeral:        boolValue(obj, "ephemeral"),
		ProtectThreshold: f(obj, "protectThreshold"),
	}, nil
}

// bareServiceName 去掉 Nacos 的「GROUP@@」前缀。
//
// 真实响应里 instance/list 的 name 与 hosts[].serviceName 都是
// "DEFAULT_GROUP@@order-service"，而 /v1/ns/service 的 name 是裸名。
// 直接把前者显示出来，界面上就会出现 "DEFAULT_GROUP@@order-service" 这种串。
func bareServiceName(name string) string {
	if idx := strings.Index(name, "@@"); idx >= 0 {
		return name[idx+2:]
	}
	return name
}

// unwrapV2 把 v2 的 {code,message,data:{...}} 拆成内层对象；v1 原样返回。
func unwrapV2(data any) map[string]any {
	obj := asObject(data)
	if obj == nil {
		return nil
	}
	if inner := asObject(obj["data"]); inner != nil {
		return inner
	}
	return obj
}

// f 读取浮点字段，兼容 json.Number / float64 / 字符串。
func f(obj map[string]any, key string) float64 {
	if obj == nil {
		return 0
	}
	switch x := obj[key].(type) {
	case float64:
		return x
	case json.Number:
		v, _ := x.Float64()
		return v
	case string:
		v, _ := strconv.ParseFloat(x, 64)
		return v
	default:
		return 0
	}
}

// stringMap 把 metadata 转成 map[string]string；非字符串值转成其字面量。
func stringMap(v any) map[string]string {
	obj := asObject(v)
	if obj == nil {
		return nil
	}
	out := make(map[string]string, len(obj))
	for key, raw := range obj {
		out[key] = stringValue(raw)
	}
	return out
}

// listServicesViaCatalog 用 /v1/ns/catalog/services 列服务：它返回每个服务的 groupName，
// 因此能一次看到**所有分组**。这是唯一能解决「服务在自定义分组里、列表却永远是 0」的接口：
// /v1/ns/service/list 的 groupName 是硬过滤，不给就默认 DEFAULT_GROUP。
//
// 只走 v1：实测 Nacos 2.3.2 的 /v2/ns/catalog/services 是 404；3.x 的 catalog 在 admin 下且需要权限。
func (c *Client) listServicesViaCatalog(baseURL, accessToken string, version apiVersion, namespace string, pageNo, pageSize int64) (ServiceNamePage, error) {
	query := url.Values{}
	query.Set("pageNo", strconv.FormatInt(pageNo, 10))
	query.Set("pageSize", strconv.FormatInt(pageSize, 10))
	setNonEmpty(query, "namespaceId", namespace)

	data, status, err := c.getJSONStatus(baseURL, "/v1/ns/catalog/services", query, accessToken, apiV1)
	if err != nil {
		_ = status
		return ServiceNamePage{}, err
	}
	obj := unwrapV2(data)
	page := ServiceNamePage{Count: i(obj, "count")}
	for _, item := range asArray(obj["serviceList"]) {
		entry, ok := item.(map[string]any)
		if !ok {
			continue
		}
		name := sAny(entry, "name", "serviceName")
		if name == "" {
			continue
		}
		group := s(entry, "groupName")
		if group == "" {
			group = "DEFAULT_GROUP"
		}
		page.Names = append(page.Names, name)
		page.Entries = append(page.Entries, ServiceEntry{
			Name:          name,
			Group:         group,
			HealthyCount:  intPtr(entry, "healthyInstanceCount", "healthyCount"),
			InstanceCount: intPtr(entry, "ipCount", "instanceCount"),
		})
	}
	return page, nil
}
