package nacos

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"
)

// DetectVersion 探测 Nacos API 版本。
//
// v3 的命名空间接口存在时，Nacos 可能返回 200、400 或 403；只有明确 404 时才认为是 v1。
func (c *Client) DetectVersion(baseURL string) (string, error) {
	resp, err := c.http.Get(base(baseURL) + "/v3/console/core/namespace/list")
	if err != nil {
		return "", fmt.Errorf("无法连接到服务器: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return string(apiV1), nil
	}
	return string(apiV3), nil
}

// Login 登录 Nacos 并归一化 token 响应。
//
// v1/v3 登录响应多数是裸对象，部分版本会包在 data 字段中，这里做兼容处理。
func (c *Client) Login(baseURL, username, password, apiVersion string) (LoginResult, error) {
	version := parseAPI(apiVersion)
	// Nacos 3 的登录端点是 /v3/auth/user/login；但「声明 v1」的连接也可能是 3.x 服务端
	// （版本探测失败时就是这样），所以按顺序试：先按声明版本，再试另一侧。
	paths := []string{"/v1/auth/login"}
	if version == apiV3 {
		paths = []string{"/v3/auth/user/login", "/v1/auth/login"}
	} else {
		paths = []string{"/v1/auth/login", "/v3/auth/user/login"}
	}

	var lastErr error
	for _, path := range paths {
		result, err := c.loginAt(baseURL, username, password, path)
		if err == nil {
			return result, nil
		}
		lastErr = err
	}
	return LoginResult{}, lastErr
}

// loginAt 向指定路径发一次登录请求。
func (c *Client) loginAt(baseURL, username, password, path string) (LoginResult, error) {
	form := url.Values{}
	form.Set("username", username)
	form.Set("password", password)
	req, err := http.NewRequest(http.MethodPost, base(baseURL)+path, strings.NewReader(form.Encode()))
	if err != nil {
		return LoginResult{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := c.http.Do(req)
	if err != nil {
		return LoginResult{}, fmt.Errorf("登录请求失败: %w", err)
	}
	defer resp.Body.Close()
	text, err := readBody(resp)
	if err != nil {
		return LoginResult{}, fmt.Errorf("读取登录响应失败: %w", err)
	}
	if resp.StatusCode == http.StatusForbidden {
		return LoginResult{}, fmt.Errorf("账号或密码错误（Nacos 返回 403）")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return LoginResult{}, fmt.Errorf("登录失败 %d: %s", resp.StatusCode, truncate(text))
	}

	v, err := decodeJSON(text)
	if err != nil {
		return LoginResult{}, fmt.Errorf("解析登录响应失败: %w —— %s", err, truncate(text))
	}
	body := v
	if _, ok := v["accessToken"]; !ok {
		if data := asObject(v["data"]); data != nil {
			body = data
		}
	}
	return LoginResult{
		AccessToken: s(body, "accessToken"),
		TokenTtl:    i(body, "tokenTtl"),
		GlobalAdmin: boolValue(body, "globalAdmin"),
	}, nil
}
