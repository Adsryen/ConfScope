package nacos

import (
	"encoding/json"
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

// ServiceNamePage 服务列表（/v1/ns/service/list）。
type ServiceNamePage struct {
	Count int64
	Names []string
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

	data, err := c.getJSON(baseURL, "/v1/ns/service/list", query, accessToken, version)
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

	data, err := c.getJSON(baseURL, "/v1/ns/instance/list", query, accessToken, version)
	if err != nil {
		return ServiceInstanceInfo{}, err
	}
	obj := unwrapV2(data)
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

	data, err := c.getJSON(baseURL, "/v1/ns/service", query, accessToken, version)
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
