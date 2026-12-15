package provider

import (
	"fmt"
	"strings"
	"time"

	"confscope/internal/mse"
	"confscope/internal/nacos"
)

type NacosProvider struct {
	client *nacos.Client
}

func NewNacosProvider(client *nacos.Client) *NacosProvider {
	if client == nil {
		client = nacos.NewClient()
	}
	return &NacosProvider{client: client}
}

func (p *NacosProvider) ListNamespaces(profile ConnectionProfile) ([]Namespace, error) {
	client := p.clientFor(profile)
	items, err := client.Namespaces(profile.BaseURL, profile.AccessToken, profile.APIVersion)
	if err != nil {
		return nil, err
	}
	out := make([]Namespace, 0, len(items))
	for _, item := range items {
		out = append(out, Namespace{
			ID:          item.Namespace,
			Name:        item.NamespaceShowName,
			ConfigCount: item.ConfigCount,
			Kind:        item.Kind,
		})
	}
	return out, nil
}

func (p *NacosProvider) ListConfigs(profile ConnectionProfile, req ListConfigsRequest) (ConfigPage, error) {
	client := p.clientFor(profile)
	namespace := normalizeMSERequestNamespace(profile, req.Namespace)
	group := normalizeMSERequestGroup(profile, req.Group)
	page, err := client.ListConfigs(
		profile.BaseURL,
		profile.AccessToken,
		profile.APIVersion,
		namespace,
		req.DataID,
		group,
		req.PageNo,
		req.PageSize,
	)
	if err != nil {
		return ConfigPage{}, err
	}

	out := ConfigPage{
		TotalCount:     page.TotalCount,
		PageNumber:     page.PageNumber,
		PagesAvailable: page.PagesAvailable,
		PageItems:      make([]ConfigSummary, 0, len(page.PageItems)),
	}
	for _, item := range page.PageItems {
		out.PageItems = append(out.PageItems, ConfigSummary{
			Ref: ConfigRef{
				Provider:     ProviderNacos,
				ConnectionID: profile.ID,
				Namespace:    namespace,
				Group:        item.Group,
				DataID:       item.DataId,
			},
			Content:    item.Content,
			Format:     firstNonEmpty(item.Type, item.ConfigType),
			UpdateTime: nacosTimeToString(item.LastModifiedTime),
		})
	}
	return out, nil
}

// firstNonEmpty 返回第一个非空字符串。
func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// nacosTimeToString 把 Nacos 毫秒时间戳字符串转成 "YYYY-MM-DD HH:mm:ss"（本地时区）。
func nacosTimeToString(ms string) string {
	if ms == "" {
		return ""
	}
	var n int64
	if _, err := fmt.Sscanf(ms, "%d", &n); err != nil || n <= 0 {
		return ""
	}
	return time.UnixMilli(n).Format("2006-01-02 15:04:05")
}

func (p *NacosProvider) GetConfig(profile ConnectionProfile, ref ConfigRef) (ConfigDocument, error) {
	client := p.clientFor(profile)
	ref.Namespace = normalizeMSERequestNamespace(profile, ref.Namespace)
	result, err := client.GetConfig(profile.BaseURL, profile.AccessToken, profile.APIVersion, ref.Namespace, ref.DataID, ref.Group)
	if err != nil {
		return ConfigDocument{}, err
	}
	return ConfigDocument{
		Ref:     normalizeRef(profile, ref),
		Content: result.Content,
		Source:  string(ProviderNacos),
		Md5:     result.Md5,
	}, nil
}

func (p *NacosProvider) PublishConfig(profile ConnectionProfile, req PublishConfigRequest) error {
	ref := normalizeRef(profile, req.Ref)
	ref.Namespace = normalizeMSERequestNamespace(profile, ref.Namespace)
	client := p.clientFor(profile)
	return client.PublishConfig(profile.BaseURL, profile.AccessToken, profile.APIVersion, ref.Namespace, ref.DataID, ref.Group, req.Content, req.Format)
}

func (p *NacosProvider) DeleteConfig(profile ConnectionProfile, ref ConfigRef) error {
	ref = normalizeRef(profile, ref)
	ref.Namespace = normalizeMSERequestNamespace(profile, ref.Namespace)
	client := p.clientFor(profile)
	return client.DeleteConfig(profile.BaseURL, profile.AccessToken, profile.APIVersion, ref.Namespace, ref.DataID, ref.Group)
}

func (p *NacosProvider) ListHistory(profile ConnectionProfile, ref ConfigRef, page PageRequest) (HistoryPage, error) {
	ref = normalizeRef(profile, ref)
	ref.Namespace = normalizeMSERequestNamespace(profile, ref.Namespace)
	client := p.clientFor(profile)
	history, err := client.HistoryList(profile.BaseURL, profile.AccessToken, profile.APIVersion, ref.Namespace, ref.DataID, ref.Group, page.PageNo, page.PageSize)
	if err != nil {
		return HistoryPage{}, err
	}
	out := HistoryPage{
		TotalCount:     history.TotalCount,
		PageNumber:     history.PageNumber,
		PagesAvailable: history.PagesAvailable,
		PageItems:      make([]HistoryItem, 0, len(history.PageItems)),
	}
	for _, item := range history.PageItems {
		itemRef := ref
		itemRef.DataID = item.DataId
		itemRef.Group = item.Group
		out.PageItems = append(out.PageItems, HistoryItem{
			ID:               item.Id,
			Ref:              itemRef,
			OpType:           item.OpType,
			LastModifiedTime: item.LastModifiedTime,
			SrcIP:            item.SrcIP,
			SrcUser:          item.SrcUser,
			Format:           item.Format,
		})
	}
	return out, nil
}

func (p *NacosProvider) GetHistoryDetail(profile ConnectionProfile, ref ConfigRef, id string) (HistoryDetail, error) {
	ref = normalizeRef(profile, ref)
	ref.Namespace = normalizeMSERequestNamespace(profile, ref.Namespace)
	client := p.clientFor(profile)
	detail, err := client.HistoryDetail(profile.BaseURL, profile.AccessToken, profile.APIVersion, ref.Namespace, ref.DataID, ref.Group, id)
	if err != nil {
		return HistoryDetail{}, err
	}
	detailRef := ref
	detailRef.DataID = detail.DataId
	detailRef.Group = detail.Group
	return HistoryDetail{
		ID:               detail.Id,
		Ref:              detailRef,
		Content:          detail.Content,
		OpType:           detail.OpType,
		CreatedTime:      detail.CreatedTime,
		LastModifiedTime: detail.LastModifiedTime,
		SrcIP:            detail.SrcIP,
		SrcUser:          detail.SrcUser,
		Md5:              detail.Md5,
		Format:           detail.Format,
	}, nil
}

func (p *NacosProvider) TestConnection(profile ConnectionProfile) error {
	client := p.clientFor(profile)
	if nacosRequestSignRequested(profile) {
		// 要签名的连接（阿里云 MSE）没有开源的 console 命名空间接口，探活只能走配置列表。
		_, err := client.ListConfigs(profile.BaseURL, "", "v1", "", "", "DEFAULT_GROUP", 1, 1)
		return err
	}
	_, err := client.Namespaces(profile.BaseURL, profile.AccessToken, profile.APIVersion)
	return err
}

// nacosRequestSignRequested 是「这个连接的请求要不要带阿里云 MSE（Spas）签名」的唯一判据。
//
// 命中任意一条即签名：
//  1. 连接声明了「阿里云 MSE + AK/SK」。即使凭据还没填也要走签名通路——由 nacos 包在
//     发请求前报 ErrMSEAuthMissing（轮60），不允许静默退化成匿名请求。
//  2. 连接里 AccessKey/SecretKey 都填齐了。服务端要不要签名取决于请求里有没有
//     AccessKey，不取决于用户把哪两个下拉配成了一对（2026-10-22 真机 403
//     "accessKeyId can't be null" 就是这个形态：AK/SK 填了，标记没配）。
//
// namespace/group 的归一、探活走哪个接口、要不要挂签名，必须共用这一个判据：
// 各写一处枚举比较，就会出现「签名的 resource 和实际发出去的参数不是同一个」，
// 那是另一颗更难查的 403。
func nacosRequestSignRequested(profile ConnectionProfile) bool {
	if profile.Distribution == DistributionAliyunMSE && profile.AuthType == AuthAliyunAKSK {
		return true
	}
	return strings.TrimSpace(profile.AccessKeyID) != "" && strings.TrimSpace(profile.AccessKeySecret) != ""
}

func (p *NacosProvider) clientFor(profile ConnectionProfile) *nacos.Client {
	base := p.client
	if profile.UseProxy {
		base = nacos.NewClientWithProxy()
	}
	if !nacosRequestSignRequested(profile) {
		return base
	}
	return base.WithMSEAuth(nacos.MSEAuth{
		AccessKeyID:     strings.TrimSpace(profile.AccessKeyID),
		AccessKeySecret: strings.TrimSpace(profile.AccessKeySecret),
		SecurityToken:   strings.TrimSpace(profile.SecurityToken),
	})
}

func normalizeMSERequestNamespace(profile ConnectionProfile, namespace string) string {
	if nacosRequestSignRequested(profile) && namespace == "public" {
		return ""
	}
	return namespace
}

func normalizeMSERequestGroup(profile ConnectionProfile, group string) string {
	if nacosRequestSignRequested(profile) && group == "" {
		return "DEFAULT_GROUP"
	}
	return group
}

func normalizeRef(profile ConnectionProfile, ref ConfigRef) ConfigRef {
	if ref.Provider == "" {
		ref.Provider = ProviderNacos
	}
	if ref.ConnectionID == "" {
		ref.ConnectionID = profile.ID
	}
	return ref
}

// ── 服务发现（只读） ──────────────────────────────────────────────

// ListServices 读取命名空间下的服务名列表。

// serviceBase 决定服务发现请求打到哪里。
//
// 默认与配置链路共用 profile.BaseURL；连接上填了「服务发现基址」时用它。
// 真实场景：自建 Nacos 3 的 console 在 8080、API 在 8848/nacos；MSE 也可能给控制台单独域名。
// 末尾斜杠去掉，避免拼出 //v3/console 这种路径。
func serviceBase(profile ConnectionProfile) string {
	base := strings.TrimSpace(profile.ServiceBaseURL)
	if base == "" {
		return profile.BaseURL
	}
	return strings.TrimRight(base, "/")
}

// mseClientFor 在该连接是「阿里云 MSE + 有实例 ID」时返回 MSE OpenAPI 客户端。
//
// MSE 的注册中心不对外开放 Nacos naming（v1/v2/v3、console/admin 全是 404，2026-12-11 实测），
// 读服务必须走 MSE 自己的 OpenAPI（ListAnsServices / ListAnsInstances）。
func (p *NacosProvider) mseClientFor(profile ConnectionProfile) *mse.Client {
	if profile.Distribution != DistributionAliyunMSE {
		return nil
	}
	if strings.TrimSpace(profile.MSEInstanceID) == "" {
		return nil
	}
	return mse.NewClient(profile.AccessKeyID, profile.AccessKeySecret, profile.SecurityToken, profile.MSERegion)
}

// errMSEInstanceMissing 说明「这条路走不通」的具体原因，而不是让用户看到一串 404。
//
// 现实里最常见的两种误配置：选了「阿里云 MSE」却没填实例 ID；或者根本没更新到带
// MSE OpenAPI 的版本。前者能靠这行字当场纠正。
var errMSEInstanceMissing = fmt.Errorf("这条连接是阿里云 MSE，但没填「MSE 实例 ID」：MSE 不开放 Nacos 的服务接口，读服务必须走它的 OpenAPI（连接管理 → 高级）")

func (p *NacosProvider) ListServices(profile ConnectionProfile, req ListServicesRequest) (ServicePage, error) {
	if profile.Distribution == DistributionAliyunMSE && strings.TrimSpace(profile.MSEInstanceID) == "" {
		return ServicePage{}, errMSEInstanceMissing
	}
	if mseClient := p.mseClientFor(profile); mseClient != nil {
		page, err := mseClient.ListServices(profile.MSEInstanceID, req.Namespace, req.Group, 1, 500)
		if err != nil {
			return ServicePage{}, err
		}
		entries := make([]ServiceEntry, 0, len(page.Items))
		names := make([]string, 0, len(page.Items))
		for _, item := range page.Items {
			// MSE 的 ListAnsServices 直接带 IpCount / HealthyInstanceCount：列表行右侧显示「健康/总数」
			healthy := int(item.HealthyInstanceCount)
			total := int(item.IPCount)
			entries = append(entries, ServiceEntry{Name: item.Name, Group: item.Group, HealthyCount: &healthy, InstanceCount: &total})
			names = append(names, item.Name)
		}
		return ServicePage{TotalCount: page.Total, Names: names, Entries: entries, Truncated: page.Total > int64(len(names))}, nil
	}
	client := p.clientFor(profile)
	namespace := normalizeMSERequestNamespace(profile, req.Namespace)
	group := normalizeMSERequestGroup(profile, req.Group)
	pageNo, pageSize := req.PageNo, req.PageSize
	if pageNo <= 0 {
		pageNo = 1
	}
	if pageSize <= 0 {
		pageSize = 200
	}
	page, err := client.ListServices(
		serviceBase(profile),
		profile.AccessToken,
		profile.APIVersion,
		namespace,
		group,
		pageNo,
		pageSize,
	)
	if err != nil {
		return ServicePage{}, err
	}
	entries := make([]ServiceEntry, 0, len(page.Names))
	if len(page.Entries) > 0 {
		for _, item := range page.Entries {
			entries = append(entries, ServiceEntry{
				Name:          item.Name,
				Group:         item.Group,
				HealthyCount:  item.HealthyCount,
				InstanceCount: item.InstanceCount,
			})
		}
	} else {
		// 回退路径（/ns/service/list）只有名字，分组就是请求里那一个。
		for _, name := range page.Names {
			entries = append(entries, ServiceEntry{Name: name, Group: group})
		}
	}
	return ServicePage{
		TotalCount: page.Count,
		Names:      page.Names,
		Entries:    entries,
		Truncated:  page.Count > int64(len(page.Names)),
	}, nil
}

// GetService 读取服务概要并合并实例列表。
//
// 两次请求合并进一个方法：UI 上一屏同时要「保护阈值」和「实例表」，
// 拆成两个绑定就会各自失败、各自重试，最后拼出一个半真半假的页面。
// 服务概要拿不到（老版本或权限不足）不致命——实例仍然要显示，只是阈值留空。
func (p *NacosProvider) GetService(profile ConnectionProfile, ref ServiceRef, req ListInstancesRequest) (ServiceDetail, error) {
	if profile.Distribution == DistributionAliyunMSE && strings.TrimSpace(profile.MSEInstanceID) == "" {
		return ServiceDetail{}, errMSEInstanceMissing
	}
	if mseClient := p.mseClientFor(profile); mseClient != nil {
		return p.getServiceViaMSE(mseClient, profile, ref, req)
	}
	client := p.clientFor(profile)
	namespace := normalizeMSERequestNamespace(profile, ref.Namespace)
	group := normalizeMSERequestGroup(profile, ref.Group)

	info, err := client.ListInstances(
		serviceBase(profile),
		profile.AccessToken,
		profile.APIVersion,
		namespace,
		group,
		ref.ServiceName,
		req.Clusters,
		req.HealthyOnly,
	)
	if err != nil {
		return ServiceDetail{}, err
	}

	detail := ServiceDetail{
		Name:                       info.Name,
		GroupName:                  info.GroupName,
		Namespace:                  namespace,
		ReachesProtectionThreshold: info.ReachesProtectionThreshold,
		SnapshotTime:               info.LastRefTime,
	}
	if detail.Name == "" {
		detail.Name = ref.ServiceName
	}
	if detail.GroupName == "" {
		detail.GroupName = group
	}

	for _, item := range info.Hosts {
		instance := ServiceInstance{
			InstanceID:        item.InstanceID,
			IP:                item.IP,
			Port:              item.Port,
			Weight:            item.Weight,
			Healthy:           item.Healthy,
			Enabled:           item.Enabled,
			Ephemeral:         item.Ephemeral,
			ClusterName:       item.ClusterName,
			Metadata:          item.Metadata,
			HeartBeatInterval: item.HeartBeatInterval,
			HeartBeatTimeout:  item.HeartBeatTimeout,
			IPDeleteTimeout:   item.IPDeleteTimeout,
		}
		detail.Instances = append(detail.Instances, instance)
		detail.InstanceCount++
		if item.Healthy {
			detail.HealthyCount++
		}
	}

	// 保护阈值单独取；取不到就当「未知」，不阻断实例展示。
	if summary, sumErr := client.GetService(
		profile.BaseURL,
		profile.AccessToken,
		profile.APIVersion,
		namespace,
		group,
		ref.ServiceName,
	); sumErr == nil {
		detail.ProtectThreshold = summary.ProtectThreshold
		// 真实 Nacos 的 /v1/ns/service 回参里没有 ephemeral 字段（实测 v2.3.2），
		// 用它会把「实例是临时的」判成持久实例。以实例为准：只要有一个实例是临时的，
		// 这个服务在当前视图里就是临时注册。
		for _, item := range detail.Instances {
			if item.Ephemeral {
				detail.Ephemeral = true
				break
			}
		}
		if summary.Name != "" {
			detail.Name = summary.Name
		}
		if summary.GroupName != "" {
			detail.GroupName = summary.GroupName
		}
	}
	return detail, nil
}

// ProbeService 单独探一次服务发现链路：拉一页服务名即可。
//
// 不打全量：pageSize=1 足够证明「接口存在 + 有权限 + 解析得通」，
// 代价是一次 GET，不会在大命名空间上拖住测试连接的按钮。
func (p *NacosProvider) ProbeService(profile ConnectionProfile) ServiceProbe {
	started := time.Now()
	page, err := p.ListServices(profile, ListServicesRequest{
		Namespace: profile.NamespaceForProbe(),
		Group:     "",
		PageNo:    1,
		PageSize:  1,
	})
	probe := ServiceProbe{ElapsedMs: time.Since(started).Milliseconds()}
	if err != nil {
		probe.Message = err.Error()
		return probe
	}
	probe.OK = true
	probe.ServiceCount = page.TotalCount
	if probe.ServiceCount == 0 {
		probe.ServiceCount = int64(len(page.Names))
	}
	return probe
}

// getServiceViaMSE 用 MSE OpenAPI 组装服务详情。
// MSE 没有「服务概要」这一层（保护阈值取不到），所以阈值留 0 并在前端按「该来源不提供」显示。
func (p *NacosProvider) getServiceViaMSE(client *mse.Client, profile ConnectionProfile, ref ServiceRef, req ListInstancesRequest) (ServiceDetail, error) {
	items, err := client.ListInstances(profile.MSEInstanceID, ref.Namespace, ref.Group, ref.ServiceName, req.Clusters, 1, 500)
	if err != nil {
		return ServiceDetail{}, err
	}
	detail := ServiceDetail{
		Name:      ref.ServiceName,
		GroupName: ref.Group,
		Namespace: ref.Namespace,
		Instances: make([]ServiceInstance, 0, len(items)),
	}
	var healthy int
	for _, item := range items {
		instance := ServiceInstance{
			InstanceID:  fmt.Sprintf("%s#%d#%s#%s@@%s", item.IP, item.Port, item.ClusterName, ref.Group, ref.ServiceName),
			IP:          item.IP,
			Port:        item.Port,
			Weight:      item.Weight,
			Healthy:     item.Healthy,
			Enabled:     item.Enabled,
			Ephemeral:   item.Ephemeral,
			ClusterName: item.ClusterName,
			Metadata:    item.Metadata,
		}
		if item.Healthy {
			healthy++
		}
		if item.Ephemeral {
			detail.Ephemeral = true
		}
		detail.Instances = append(detail.Instances, instance)
	}
	detail.InstanceCount = len(detail.Instances)
	detail.HealthyCount = healthy
	return detail, nil
}
