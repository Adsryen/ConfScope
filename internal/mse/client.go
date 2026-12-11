// Package mse 调阿里云微服务引擎（MSE）的 OpenAPI，用来读 Nacos 注册中心里的服务与实例。
//
// 为什么不能复用 Nacos 的 /ns/* 接口：MSE 是托管产品，Nacos 的 naming 面（无论 v1/v2/v3、
// 无论 console 还是 admin 前缀）在托管的 MSE 实例上并不对外开放——实测四条路径都是 404。
// MSE 自己提供的是 OpenAPI（product=mse，version=2019-05-31）：
//
//	ListAnsServices  —— 查询 Nacos 服务列表（支持 GroupName / NamespaceId / InstanceId）
//	ListAnsInstances —— 查询某个服务的实例列表
//
// 这两个走 RPC 风格签名（HMAC-SHA1 + SignatureVersion 1.0），与 Nacos 自身的
// accessToken 鉴权是两套东西，所以单独一个包。
package mse

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"time"
)

const (
	apiVersion = "2019-05-31"
	defaultTTL = 15 * time.Second
)

// Client 是 MSE OpenAPI 的最小客户端：只实现读服务与实例两个动作。
type Client struct {
	AccessKeyID     string
	AccessKeySecret string
	SecurityToken   string
	// Endpoint 形如 https://mse.cn-hangzhou.aliyuncs.com；留空时按 Region 拼。
	Endpoint string
	HTTP     *http.Client
	now      func() time.Time
}

// NewClient 创建客户端；region 为空时按 cn-hangzhou 兜底，但调用方应当显式给。
func NewClient(ak, sk, token, region string) *Client {
	host := "mse." + strings.TrimSpace(region) + ".aliyuncs.com"
	if strings.TrimSpace(region) == "" {
		host = "mse.cn-hangzhou.aliyuncs.com"
	}
	// 测试/私有化部署可以用 MSE_OPENAPI_ENDPOINT 把端点指向别处（例如本地假服务）。
	if override := strings.TrimSpace(os.Getenv("MSE_OPENAPI_ENDPOINT")); override != "" {
		return &Client{
			AccessKeyID:     ak,
			AccessKeySecret: sk,
			SecurityToken:   token,
			Endpoint:        strings.TrimRight(override, "/"),
			HTTP:            &http.Client{Timeout: defaultTTL},
			now:             time.Now,
		}
	}
	return &Client{
		AccessKeyID:     ak,
		AccessKeySecret: sk,
		SecurityToken:   token,
		Endpoint:        "https://" + host,
		HTTP:            &http.Client{Timeout: defaultTTL},
		now:             time.Now,
	}
}

// Service 是 ListAnsServices 的一条记录。
type Service struct {
	Name                 string
	Group                string
	IPCount              int64
	HealthyInstanceCount int64
	ClusterCount         int64
	Source               string
}

// Instance 是 ListAnsInstances 的一条记录。
type Instance struct {
	IP          string
	Port        int64
	Weight      float64
	Healthy     bool
	Enabled     bool
	Ephemeral   bool
	ClusterName string
	Metadata    map[string]string
}

// ServicePage 服务列表 + 总数。
type ServicePage struct {
	Total int64
	Items []Service
}

// ListServices 查服务列表。instanceID 与 clusterID 二者其一必填（用 instanceID）。
func (c *Client) ListServices(instanceID, namespaceID, groupName string, pageNum, pageSize int64) (ServicePage, error) {
	params := map[string]string{
		"InstanceId":  instanceID,
		"NamespaceId": namespaceID,
		"GroupName":   groupName,
		"PageNum":     fmt.Sprint(pageNum),
		"PageSize":    fmt.Sprint(pageSize),
		"HasIpCount":  "true",
	}
	body, err := c.call("ListAnsServices", params)
	if err != nil {
		return ServicePage{}, err
	}
	var resp struct {
		Success    bool   `json:"Success"`
		Message    string `json:"Message"`
		ErrorCode  string `json:"ErrorCode"`
		TotalCount int64  `json:"TotalCount"`
		Data       []struct {
			Name                 string `json:"Name"`
			GroupName            string `json:"GroupName"`
			IPCount              int64  `json:"IpCount"`
			HealthyInstanceCount int64  `json:"HealthyInstanceCount"`
			ClusterCount         int64  `json:"ClusterCount"`
			Source               string `json:"Source"`
		} `json:"Data"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return ServicePage{}, fmt.Errorf("解析 ListAnsServices 响应失败: %w", err)
	}
	if !resp.Success {
		return ServicePage{}, fmt.Errorf("MSE 返回 %s: %s", resp.ErrorCode, resp.Message)
	}
	page := ServicePage{Total: resp.TotalCount}
	for _, item := range resp.Data {
		group := item.GroupName
		if group == "" {
			group = groupName
		}
		page.Items = append(page.Items, Service{
			Name:                 item.Name,
			Group:                group,
			IPCount:              item.IPCount,
			HealthyInstanceCount: item.HealthyInstanceCount,
			ClusterCount:         item.ClusterCount,
			Source:               item.Source,
		})
	}
	return page, nil
}

// ListInstances 查某个服务的实例列表。
func (c *Client) ListInstances(instanceID, namespaceID, groupName, serviceName, clusterName string, pageNum, pageSize int64) ([]Instance, error) {
	params := map[string]string{
		"InstanceId":  instanceID,
		"NamespaceId": namespaceID,
		"GroupName":   groupName,
		"ServiceName": serviceName,
		"ClusterName": clusterName,
		"PageNum":     fmt.Sprint(pageNum),
		"PageSize":    fmt.Sprint(pageSize),
	}
	body, err := c.call("ListAnsInstances", params)
	if err != nil {
		return nil, err
	}
	var resp struct {
		Success   bool   `json:"Success"`
		Message   string `json:"Message"`
		ErrorCode string `json:"ErrorCode"`
		Data      []struct {
			IP          string            `json:"Ip"`
			Port        int64             `json:"Port"`
			Weight      float64           `json:"Weight"`
			Healthy     bool              `json:"Healthy"`
			Enabled     bool              `json:"Enabled"`
			Ephemeral   bool              `json:"Ephemeral"`
			ClusterName string            `json:"ClusterName"`
			Metadata    map[string]string `json:"Metadata"`
		} `json:"Data"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, fmt.Errorf("解析 ListAnsInstances 响应失败: %w", err)
	}
	if !resp.Success {
		return nil, fmt.Errorf("MSE 返回 %s: %s", resp.ErrorCode, resp.Message)
	}
	out := make([]Instance, 0, len(resp.Data))
	for _, item := range resp.Data {
		out = append(out, Instance{
			IP:          item.IP,
			Port:        item.Port,
			Weight:      item.Weight,
			Healthy:     item.Healthy,
			Enabled:     item.Enabled,
			Ephemeral:   item.Ephemeral,
			ClusterName: item.ClusterName,
			Metadata:    item.Metadata,
		})
	}
	return out, nil
}

// call 发一次 RPC 风格请求并返回响应体。
func (c *Client) call(action string, params map[string]string) ([]byte, error) {
	if c.AccessKeyID == "" || c.AccessKeySecret == "" {
		return nil, fmt.Errorf("MSE OpenAPI 需要 AccessKey/SecretKey")
	}
	q := url.Values{}
	q.Set("Action", action)
	q.Set("Version", apiVersion)
	q.Set("Format", "JSON")
	q.Set("AccessKeyId", c.AccessKeyID)
	q.Set("SignatureMethod", "HMAC-SHA1")
	q.Set("SignatureVersion", "1.0")
	q.Set("SignatureNonce", nonce())
	q.Set("Timestamp", c.now().UTC().Format("2006-01-02T15:04:05Z"))
	if c.SecurityToken != "" {
		q.Set("SecurityToken", c.SecurityToken)
	}
	for k, v := range params {
		if strings.TrimSpace(v) != "" {
			q.Set(k, v)
		}
	}
	q.Set("Signature", sign("GET", q, c.AccessKeySecret))

	req, err := http.NewRequest(http.MethodGet, c.Endpoint+"/?"+q.Encode(), nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求 MSE OpenAPI 失败: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("读取 MSE 响应失败: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("MSE OpenAPI 返回 %d: %s", resp.StatusCode, truncate(string(body)))
	}
	return body, nil
}

// sign 实现阿里云 RPC 风格签名（SignatureVersion 1.0）：
// 参数按 key 排序 → 逐项 percentEncode 拼成 CanonicalizedQueryString →
// StringToSign = "GET&%2F&" + percentEncode(CanonicalizedQueryString) →
// Signature = Base64(HMAC-SHA1(AccessKeySecret + "&", StringToSign))
func sign(method string, q url.Values, secret string) string {
	keys := make([]string, 0, len(q))
	for k := range q {
		if k == "Signature" {
			continue
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, percentEncode(k)+"="+percentEncode(q.Get(k)))
	}
	stringToSign := method + "&" + percentEncode("/") + "&" + percentEncode(strings.Join(parts, "&"))
	mac := hmac.New(sha1.New, []byte(secret+"&"))
	mac.Write([]byte(stringToSign))
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}

// percentEncode 按阿里云要求编码：空格→%20、*→%2A、%7E→~。
func percentEncode(value string) string {
	encoded := url.QueryEscape(value)
	encoded = strings.ReplaceAll(encoded, "+", "%20")
	encoded = strings.ReplaceAll(encoded, "*", "%2A")
	encoded = strings.ReplaceAll(encoded, "%7E", "~")
	return encoded
}

func nonce() string {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprint(time.Now().UnixNano())
	}
	return hex.EncodeToString(buf)
}

func truncate(s string) string {
	if len(s) <= 300 {
		return s
	}
	return s[:300] + "…"
}
