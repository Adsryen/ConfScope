package provider

import "strings"

type ProviderType string
type Distribution string
type AuthType string

const (
	ProviderNacos  ProviderType = "nacos"
	ProviderApollo ProviderType = "apollo"
	ProviderConsul ProviderType = "consul"
	ProviderLocal  ProviderType = "local"
)

const (
	DistributionOpenSource Distribution = "opensource"
	DistributionAliyunMSE  Distribution = "aliyun-mse"
)

const (
	AuthNone          AuthType = "none"
	AuthNacosPassword AuthType = "nacos-password"
	AuthAliyunAKSK    AuthType = "aliyun-aksk"
)

type ConnectionProfile struct {
	ID           string       `json:"id"`
	Name         string       `json:"name"`
	Provider     ProviderType `json:"provider"`
	Distribution Distribution `json:"distribution"`
	AuthType     AuthType     `json:"authType"`
	BaseURL      string       `json:"baseUrl"`
	// MSEInstanceID / MSERegion 只在「阿里云 MSE」发行版下有意义：
	// MSE 的注册中心不对外开放 Nacos 的 naming 接口，读服务与实例要走 MSE OpenAPI
	// （ListAnsServices / ListAnsInstances），那两个接口按实例 ID + 地域定位集群。
	MSEInstanceID string `json:"mseInstanceId"`
	MSERegion     string `json:"mseRegion"`
	// ServiceBaseURL 是「服务发现（控制台）」地址，留空表示复用 BaseURL。
	// 自建 Nacos 3 的 console 在 8080、API 在 8848/nacos，两者不同源；
	// 混血部署（MSE）还可能出现配置能走 v1、naming 只能走 console 的情况。
	ServiceBaseURL  string `json:"serviceBaseUrl"`
	AccessToken     string `json:"accessToken"`
	APIVersion      string `json:"apiVersion"`
	AccessKeyID     string `json:"accessKeyId"`
	AccessKeySecret string `json:"accessKeySecret"`
	SecurityToken   string `json:"securityToken"`
	Environment     string `json:"environment"`
	SafetyLevel     string `json:"safetyLevel"`
	UseProxy        bool   `json:"useProxy"`

	ApolloEnv           string `json:"apolloEnv"`
	ApolloAppID         string `json:"apolloAppId"`
	ApolloCluster       string `json:"apolloCluster"`
	ApolloNamespaceName string `json:"apolloNamespaceName"`

	ConsulDatacenter string `json:"consulDatacenter"`
	ConsulKeyPrefix  string `json:"consulKeyPrefix"`
}

// NamespaceForProbe 是「测试连接」时用的命名空间：配置里的默认命名空间优先，
// 空则用 public（无命名空间）。测试连接不该依赖用户在表单里临时选中的值。
func (p ConnectionProfile) NamespaceForProbe() string {
	if strings.TrimSpace(p.ApolloNamespaceName) != "" && p.Provider == ProviderApollo {
		return p.ApolloNamespaceName
	}
	if strings.TrimSpace(p.ConsulKeyPrefix) != "" && p.Provider == ProviderConsul {
		return p.ConsulKeyPrefix
	}
	return ""
}

type ConfigRef struct {
	Provider        ProviderType `json:"provider"`
	ConnectionID    string       `json:"connectionId"`
	Namespace       string       `json:"namespace"`
	Group           string       `json:"group"`
	DataID          string       `json:"dataId"`
	Key             string       `json:"key"`
	ExpectedVersion string       `json:"expectedVersion,omitempty"`
}

type Namespace struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	ConfigCount int64  `json:"configCount"`
	Kind        int64  `json:"kind"`
}

type PageRequest struct {
	PageNo   int64 `json:"pageNo"`
	PageSize int64 `json:"pageSize"`
}

type ListConfigsRequest struct {
	Namespace string `json:"namespace"`
	Group     string `json:"group"`
	DataID    string `json:"dataId"`
	PageNo    int64  `json:"pageNo"`
	PageSize  int64  `json:"pageSize"`
}

type ConfigSummary struct {
	Ref        ConfigRef `json:"ref"`
	Content    string    `json:"content"`
	Format     string    `json:"format"`
	UpdateTime string    `json:"updateTime"`
}

type ConfigPage struct {
	TotalCount     int64           `json:"totalCount"`
	PageNumber     int64           `json:"pageNumber"`
	PagesAvailable int64           `json:"pagesAvailable"`
	PageItems      []ConfigSummary `json:"pageItems"`
}

type ConfigDocument struct {
	Ref        ConfigRef `json:"ref"`
	Content    string    `json:"content"`
	Format     string    `json:"format"`
	Version    string    `json:"version"`
	Source     string    `json:"source"`
	UpdateTime string    `json:"updateTime"`
	// Md5 是内容摘要（Nacos v1 列表接口原生 md5），供前端做内容级指纹。
	Md5 string `json:"md5"`
}

type PublishConfigRequest struct {
	Ref     ConfigRef `json:"ref"`
	Content string    `json:"content"`
	Format  string    `json:"format"`
}

type HistoryItem struct {
	ID               string    `json:"id"`
	Ref              ConfigRef `json:"ref"`
	OpType           string    `json:"opType"`
	LastModifiedTime string    `json:"lastModifiedTime"`
	SrcIP            string    `json:"srcIp"`
	SrcUser          string    `json:"srcUser"`
	Format           string    `json:"format"`
}

type HistoryPage struct {
	TotalCount     int64         `json:"totalCount"`
	PageNumber     int64         `json:"pageNumber"`
	PagesAvailable int64         `json:"pagesAvailable"`
	PageItems      []HistoryItem `json:"pageItems"`
}

type HistoryDetail struct {
	ID               string    `json:"id"`
	Ref              ConfigRef `json:"ref"`
	Content          string    `json:"content"`
	OpType           string    `json:"opType"`
	CreatedTime      string    `json:"createdTime"`
	LastModifiedTime string    `json:"lastModifiedTime"`
	SrcIP            string    `json:"srcIp"`
	SrcUser          string    `json:"srcUser"`
	Md5              string    `json:"md5"`
	Format           string    `json:"format"`
}

type ConfigProvider interface {
	ListNamespaces(profile ConnectionProfile) ([]Namespace, error)
	ListConfigs(profile ConnectionProfile, req ListConfigsRequest) (ConfigPage, error)
	GetConfig(profile ConnectionProfile, ref ConfigRef) (ConfigDocument, error)
	PublishConfig(profile ConnectionProfile, req PublishConfigRequest) error
	DeleteConfig(profile ConnectionProfile, ref ConfigRef) error
	ListHistory(profile ConnectionProfile, ref ConfigRef, page PageRequest) (HistoryPage, error)
	GetHistoryDetail(profile ConnectionProfile, ref ConfigRef, id string) (HistoryDetail, error)
	TestConnection(profile ConnectionProfile) error
}

// ── 快照相关类型 ──

// SnapshotSource 快照来源。
type SnapshotSource struct {
	Provider       ProviderType `json:"provider"`
	ConnectionID   string       `json:"connectionId"`
	ConnectionName string       `json:"connectionName"`
	Namespace      string       `json:"namespace"`
	NamespaceID    string       `json:"namespaceId"`
}

// ConfigSnapshot 配置快照。
type ConfigSnapshot struct {
	Namespace   string `json:"namespace"`
	DataID      string `json:"dataId"`
	Group       string `json:"group"`
	ContentType string `json:"contentType"`
	Content     string `json:"content"`
	ConfigType  string `json:"configType"`
	UpdateTime  string `json:"updateTime"`
}

// SnapshotImportedFrom 记录远端导入来源。
type SnapshotImportedFrom struct {
	Type       string `json:"type"`
	RemotePath string `json:"remotePath"`
	ImportedAt string `json:"importedAt"`
}

// Snapshot 快照。
type Snapshot struct {
	SchemaVersion    int                   `json:"schemaVersion"`
	ToolVersion      string                `json:"toolVersion"`
	ID               string                `json:"id"`
	Path             string                `json:"path"`
	Name             string                `json:"name"`
	Description      string                `json:"description"`
	CreatedAt        string                `json:"createdAt"`
	UpdatedAt        string                `json:"updatedAt"`
	Source           SnapshotSource        `json:"source"`
	Configs          []ConfigSnapshot      `json:"configs"`
	RemoteSnapshotID string                `json:"remoteSnapshotId,omitempty"`
	ImportedFrom     *SnapshotImportedFrom `json:"importedFrom,omitempty"`
}

// LocalSnapshotValidation 是本地快照目录校验结果。
type LocalSnapshotValidation struct {
	Valid          bool     `json:"valid"`
	Path           string   `json:"path"`
	Code           string   `json:"code"`
	Message        string   `json:"message"`
	ConfigCount    int      `json:"configCount"`
	HasManifest    bool     `json:"hasManifest"`
	MatchedMarkers []string `json:"matchedMarkers"`
	SchemaVersion  int      `json:"schemaVersion"`
	Layout         string   `json:"layout"`
	Legacy         bool     `json:"legacy"`
	CheckedAt      string   `json:"checkedAt"`
}

// SnapshotManager 快照管理器接口。
type SnapshotManager interface {
	CreateSnapshot(source SnapshotSource, configs []ConfigSnapshot) (*Snapshot, error)
	GetSnapshot(id string) (*Snapshot, error)
	ListSnapshots() ([]Snapshot, error)
	DeleteSnapshot(id string) error
	ValidateSnapshot(path string) error
}

// ── 服务发现（只读） ────────────────────────────────────────────────
//
// 与 ConfigProvider 分开是有意的：服务发现和配置不是同一件事，Apollo / Consul /
// 本地快照根本没有这项能力。合进 ConfigProvider 就等于逼这三个实现写空壳方法，
// 而「空实现 + 永远返回空列表」正是最容易被误读成「这个命名空间下没有服务」的形态。
// 所以单独一个接口，配合 ServiceCapability 让前端决定要不要显示入口。

// ServiceRef 指向一个注册中心里的服务。
type ServiceRef struct {
	Provider     ProviderType `json:"provider"`
	ConnectionID string       `json:"connectionId"`
	Namespace    string       `json:"namespace"`
	Group        string       `json:"group"`
	ServiceName  string       `json:"serviceName"`
}

// ListServicesRequest 服务列表查询。
type ListServicesRequest struct {
	Namespace string `json:"namespace"`
	Group     string `json:"group"`
	PageNo    int64  `json:"pageNo"`
	PageSize  int64  `json:"pageSize"`
}

// ServicePage 服务列表结果。
//
// Truncated 为真表示服务端给出的总数大于本次返回的条数（Nacos 1.x 不分页，
// 只回一个切片窗口）。上层必须把它显示成「已截断」，不能当完整列表用。
// ServiceEntry 服务名 + 分组：分组非 DEFAULT_GROUP 时界面要标出来，
// 点进去也要用这个分组查实例（服务身份是 group+name）。
type ServiceEntry struct {
	Name  string `json:"name"`
	Group string `json:"group"`
	// 健康实例数 / 实例总数：服务列表一次带回的摘要（Nacos catalog、MSE OpenAPI 都给）。
	// 按组列的老接口没有这两个字段，此时保持 nil（前端据此不显示「健康/总数」）。
	HealthyCount  *int `json:"healthyCount,omitempty"`
	InstanceCount *int `json:"instanceCount,omitempty"`
}

type ServicePage struct {
	TotalCount int64          `json:"totalCount"`
	Names      []string       `json:"names"`
	Entries    []ServiceEntry `json:"entries"`
	Truncated  bool           `json:"truncated"`
}

// ListInstancesRequest 实例列表查询条件。
type ListInstancesRequest struct {
	Clusters    string `json:"clusters"`
	HealthyOnly bool   `json:"healthyOnly"`
}

// ServiceInstance 单个注册实例。
//
// 只保留 Nacos naming API 真会返回的字段：心跳时间、心跳间隔、客户端版本、
// 连接类型都不在里面（它们在服务端内核或 2.x ClientInfo 里）。上层不要补，
// 补了就是编数据。
type ServiceInstance struct {
	InstanceID  string            `json:"instanceId"`
	IP          string            `json:"ip"`
	Port        int64             `json:"port"`
	Weight      float64           `json:"weight"`
	Healthy     bool              `json:"healthy"`
	Enabled     bool              `json:"enabled"`
	Ephemeral   bool              `json:"ephemeral"`
	ClusterName string            `json:"clusterName"`
	Metadata    map[string]string `json:"metadata"`
	// 心跳配置（毫秒）。Nacos 2.x 的 instance/list 会带这三项；1.x 可能没有，此时为 0，
	// 界面要按「该连接不提供」处理，而不是显示 0 秒。
	HeartBeatInterval int64 `json:"heartbeatIntervalMs"`
	HeartBeatTimeout  int64 `json:"heartbeatTimeoutMs"`
	IPDeleteTimeout   int64 `json:"ipDeleteTimeoutMs"`
}

// ServiceDetail 一个服务的概要 + 其实例。
//
// ProtectThreshold 来自 /v1/ns/service，ReachesProtectionThreshold 来自
// /v1/ns/instance/list —— 一个是阈值、一个是「是否已触发」，分属两个接口，
// 合并在这一次调用里返回，避免前端两条链各自失败一半。
type ServiceDetail struct {
	Name                       string            `json:"name"`
	GroupName                  string            `json:"groupName"`
	Namespace                  string            `json:"namespace"`
	ProtectThreshold           float64           `json:"protectThreshold"`
	Ephemeral                  bool              `json:"ephemeral"`
	ReachesProtectionThreshold bool              `json:"reachesProtectionThreshold"`
	SnapshotTime               int64             `json:"snapshotTime"`
	InstanceCount              int               `json:"instanceCount"`
	HealthyCount               int               `json:"healthyCount"`
	Instances                  []ServiceInstance `json:"instances"`
}

// ServiceRegistry 只读的服务发现能力。
// ServiceProbe 是「服务发现这条链路单独探一次」的结果。
//
// 为什么单独探：真实故障形态是「配置能读、服务读不到」（naming 接口被下线、AK 无权限、
// 控制台地址不同源）。只测配置链路会让「测试连接」显示成功，用户点进「服务」页签才撞墙。
type ServiceProbe struct {
	OK           bool   `json:"ok"`
	ServiceCount int64  `json:"serviceCount"`
	Message      string `json:"message"`
	ElapsedMs    int64  `json:"elapsedMs"`
}

// ServiceProber 由具备服务发现能力的 provider 实现（目前只有 Nacos）。
type ServiceProber interface {
	ProbeService(profile ConnectionProfile) ServiceProbe
}

type ServiceRegistry interface {
	ListServices(profile ConnectionProfile, req ListServicesRequest) (ServicePage, error)
	GetService(profile ConnectionProfile, ref ServiceRef, req ListInstancesRequest) (ServiceDetail, error)
}
