// Package nacos 封装 Nacos OpenAPI 访问逻辑。
//
// 客户端同时兼容 Nacos 1.x/2.x 的 v1 API 和 Nacos 3.x 的 v3 API：
// v1 使用 tenant/group 参数且 accessToken 放在 query 中，v3 使用
// namespaceId/groupName 参数且 accessToken 放在 header 中。
package nacos

import (
	"crypto/tls"
	"net/http"
	"net/url"
	"sync"
	"time"
)

const timeout = 15 * time.Second

// Client 是 Nacos HTTP 客户端。
//
// Client 不保存登录态；accessToken 的缓存和刷新由前端 API 层负责，这里只根据传入
// 的 token 和 API 版本发起请求并归一化响应。
type Client struct {
	http    *http.Client
	mseAuth MSEAuth
	// mseAuthRequired 表示这个客户端被明确配置为「阿里云 MSE + AK/SK」连接：
	// 签名是强制项，凭据不完整时报错而不是匿名发出。
	mseAuthRequired bool
	clock           func() time.Time
	// servicePaths 缓存「服务发现的哪个候选路径在这个实例上可用」。
	// Nacos 2.x 与 3.x 把 naming 拆到了不同前缀（3.x 还分 admin/client/console），
	// 每次请求都试一遍候选会多几次 404；命中一次记住即可。
	servicePaths *sync.Map
}

// NewClient 创建 Nacos HTTP 客户端。
//
// 为了兼容内网自签名证书，这里保持与原 Rust 版本一致的策略：允许无效 TLS 证书。
func NewClient() *Client {
	return newClientWithProxy(false)
}

// newClientWithTimeout 只在测试里用：把超时压到毫秒级，才能在不等待真实超时的前提下
// 覆盖「请求超时」这条分支。生产构造器不允许外部改超时——那是全局常量，改了会影响所有人。
func newClientWithTimeout(d time.Duration) *Client {
	c := NewClient()
	c.http.Timeout = d
	return c
}

// newClientWithProxy 创建 Nacos HTTP 客户端，可选择是否通过环境变量代理。
func newClientWithProxy(useProxy bool) *Client {
	var proxyFunc func(*http.Request) (*url.URL, error)
	if useProxy {
		proxyFunc = http.ProxyFromEnvironment
	}
	return &Client{
		http: &http.Client{
			Timeout: timeout,
			Transport: &http.Transport{
				TLSClientConfig:     &tls.Config{InsecureSkipVerify: true}, // 兼容内网自签名 Nacos 部署。
				IdleConnTimeout:     30 * time.Second,                      // 在公司防火墙断开前主动关闭空闲连接（防火墙通常 30-60s 断开）。
				MaxIdleConnsPerHost: 4,                                     // 限制每 host 的空闲连接数，避免持有死连接。
				Proxy:               proxyFunc,                             // 仅当 useProxy=true 时启用环境代理。
			},
		},
		clock:        time.Now,
		servicePaths: &sync.Map{},
	}
}

// NewClientWithProxy 创建带环境代理的 Nacos HTTP 客户端。
func NewClientWithProxy() *Client {
	return newClientWithProxy(true)
}

func (c *Client) SetMSEAuth(auth MSEAuth) {
	c.mseAuth = auth
	c.mseAuthRequired = true
}

func (c *Client) WithMSEAuth(auth MSEAuth) *Client {
	next := *c
	next.mseAuth = auth
	next.mseAuthRequired = true
	if next.clock == nil {
		next.clock = time.Now
	}
	return &next
}
