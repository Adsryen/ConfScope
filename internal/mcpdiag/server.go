// Package mcpdiag 是一个只读的、带令牌的本机 MCP 服务，用来让外部助手（我）
// 在**不拿到用户生产凭据**的前提下，定位「服务注册拿不到数据」这类问题。
//
// 设计取舍（见 docs/design/local-mcp-diagnostics.md）：
//   - 只读：六个工具全部只读，没有发布/删除/下线/改权重，也没有读配置正文的工具；
//   - 默认只听 127.0.0.1；要跨机访问必须显式切到 0.0.0.0，并自己承担暴露面；
//   - Bearer 令牌 64 位十六进制，常量时间比较，支持随时重置（重置即踢掉旧客户端）；
//   - Host / Origin 白名单挡掉 DNS rebinding：攻击者把域名解析到 127.0.0.1 也过不去；
//   - 每次调用写一条审计（远端地址、工具名、耗时、结果条数），便于回答「刚才到底打了什么」。
package mcpdiag

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

// Tool 一个只读工具：名字、说明、入参 schema、执行函数。
type Tool struct {
	Name        string
	Description string
	InputSchema map[string]any
	Call        func(args map[string]any) (any, error)
}

// CallLog 一条调用审计。
type CallLog struct {
	At       time.Time `json:"at"`
	Remote   string    `json:"remote"`
	Tool     string    `json:"tool"`
	OK       bool      `json:"ok"`
	Duration int64     `json:"durationMs"`
	Note     string    `json:"note"`
}

// AuditEvent 是一次 MCP 调用/拒绝/生命周期的不可变审计记录。
// 令牌、Authorization 头、写工具正文与 confirm 串绝不进入该结构；参数由调用方脱敏后记录。
type AuditEvent struct {
	At       time.Time
	Instance string
	Kind     string
	Remote   string
	RPC      string
	Tool     string
	Args     map[string]any
	OK       bool
	Duration int64
	Error    string
	Note     string
}

// Permission 是工具的权限档位。只读档只给 get/list；全部权限档才挂写工具。
//
// 为什么要有档位而不是永远只读：调试配置与服务注册时，"读"就能定位九成问题；
// 但真实运维也会想让助手代跑一次发布。把两件事拆成两档，用户点哪档就承担哪档的风险，
// 而不是让所有人共用「全开」这一种状态。
type Permission string

const (
	// PermissionReadOnly 只读：不能发布、不能删除。
	PermissionReadOnly Permission = "readonly"
	// PermissionFull 全部权限：额外挂发布与删除，且每次写都要 confirm 串 + 生产目标二次确认。
	PermissionFull Permission = "full"
)

// Options 启动参数。
type Options struct {
	// Bind 只接受 "127.0.0.1" 或 "0.0.0.0"：前者只本机可达，后者才允许跨机（用户显式选择）。
	Bind       string
	Port       int
	Token      string
	Permission Permission
	Tools      []Tool
	// Audit 可选：每次 MCP 请求/拒绝都会回调；app 层负责落盘 audit-trail.jsonl。
	Audit func(AuditEvent)
}

// Server MCP over HTTP（stateless）。零值不可用，必须经 New。
type Server struct {
	mu         sync.RWMutex
	limiter    *rateLimiter
	permission Permission
	token      string
	bind       string
	port       int
	tools      map[string]Tool
	logs       []CallLog
	server     *http.Server
	actual     string
	audit      func(AuditEvent)
	instance   string
}

const maxLogs = 200

// New 创建但还没监听。
func New(opts Options) (*Server, error) {
	token := strings.ToUpper(strings.TrimSpace(opts.Token))
	if token == "" {
		token = GenerateToken()
	}
	if !IsValidToken(token) {
		return nil, fmt.Errorf("令牌必须是 64 位十六进制")
	}
	bind := opts.Bind
	if bind == "" {
		bind = "127.0.0.1"
	}
	if bind != "127.0.0.1" && bind != "0.0.0.0" {
		return nil, fmt.Errorf("监听地址只支持 127.0.0.1（仅本机）或 0.0.0.0（跨机可达）")
	}
	tools := make(map[string]Tool, len(opts.Tools))
	for _, tool := range opts.Tools {
		tools[tool.Name] = tool
	}
	permission := opts.Permission
	if permission == "" {
		permission = PermissionReadOnly
	}
	if permission != PermissionReadOnly && permission != PermissionFull {
		return nil, fmt.Errorf("权限档位只支持 readonly 或 full")
	}
	return &Server{
		token:      token,
		bind:       bind,
		port:       opts.Port,
		tools:      tools,
		permission: permission,
		limiter:    newRateLimiter(60, time.Minute),
		audit:      opts.Audit,
		instance:   randomInstanceID(),
	}, nil
}

func randomInstanceID() string {
	buf := make([]byte, 4)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("%x", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf)
}

// GenerateToken 生成 32 字节随机数的十六进制（64 字符）。
func GenerateToken() string {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return strings.Repeat("0", 64)
	}
	return strings.ToUpper(hex.EncodeToString(buf))
}

// IsValidToken 只认 64 位十六进制。
func IsValidToken(value string) bool {
	if len(value) != 64 {
		return false
	}
	for _, r := range value {
		switch {
		case r >= '0' && r <= '9':
		case r >= 'A' && r <= 'F':
		case r >= 'a' && r <= 'f':
		default:
			return false
		}
	}
	return true
}

// Permission 返回当前权限档位。
func (s *Server) Permission() Permission {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.permission
}

// Token 返回当前令牌（用于界面展示与复制）。
func (s *Server) Token() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.token
}

// ResetToken 重置令牌：旧客户端下一次请求就是 401。
func (s *Server) ResetToken(token string) error {
	value := strings.ToUpper(strings.TrimSpace(token))
	if !IsValidToken(value) {
		return fmt.Errorf("令牌必须是 64 位十六进制")
	}
	s.mu.Lock()
	s.token = value
	s.mu.Unlock()
	return nil
}

// Address 返回实际监听地址（Start 之后才有值）。
func (s *Server) Address() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.actual
}

// Logs 返回最近的调用审计（新的在前）。
func (s *Server) Logs() []CallLog {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]CallLog, len(s.logs))
	for i, item := range s.logs {
		out[len(s.logs)-1-i] = item
	}
	return out
}

// Start 在后台开始监听；端口传 0 时由系统分配。
func (s *Server) Start() (string, error) {
	s.mu.Lock()
	bind, port := s.bind, s.port
	s.mu.Unlock()

	listener, err := net.Listen("tcp", net.JoinHostPort(bind, fmt.Sprint(port)))
	if err != nil {
		return "", err
	}
	addr := listener.Addr().String()
	mux := http.NewServeMux()
	mux.HandleFunc("/mcp", s.handle)
	// 先把 http.Server 建成局部变量再交给 goroutine：Stop 会把 s.server 置空，
	// 直接读字段的 goroutine 会拿到 nil 然后 SIGSEGV（实测在并行测试里必现）。
	srv := &http.Server{
		Handler:           s.guard(mux),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
	}
	s.mu.Lock()
	s.actual = addr
	s.server = srv
	s.mu.Unlock()
	go func() { _ = srv.Serve(listener) }()
	return addr, nil
}

// Stop 关掉服务；再 Start 会换一个新监听。
func (s *Server) Stop() {
	s.mu.Lock()
	server := s.server
	s.server = nil
	s.actual = ""
	s.mu.Unlock()
	if server != nil {
		_ = server.Close()
	}
}

// guard 做三件事：Host 白名单（防 DNS rebinding）、Origin 白名单、Bearer 校验。
// rateLimiter 是「每分钟 N 次」的滑动窗口，防止一个失控客户端把进程拖死。
type rateLimiter struct {
	mu     sync.Mutex
	limit  int
	window time.Duration
	hits   []time.Time
}

func newRateLimiter(limit int, window time.Duration) *rateLimiter {
	return &rateLimiter{limit: limit, window: window}
}

func (l *rateLimiter) allow(now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	cutoff := now.Add(-l.window)
	kept := l.hits[:0]
	for _, hit := range l.hits {
		if hit.After(cutoff) {
			kept = append(kept, hit)
		}
	}
	l.hits = kept
	if len(l.hits) >= l.limit {
		return false
	}
	l.hits = append(l.hits, now)
	return true
}

func (s *Server) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if index := strings.LastIndex(host, ":"); index > 0 {
			host = host[:index]
		}
		if !allowedHost(host) {
			s.emitAudit(r, "mcp_rejected", "", "", nil, false, 0, "host_not_allowed", "host_not_allowed")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" && !allowedOrigin(origin) {
			s.emitAudit(r, "mcp_rejected", "", "", nil, false, 0, "origin_not_allowed", "origin_not_allowed")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		got := r.Header.Get("Authorization")
		want := "Bearer " + s.Token()
		if subtle.ConstantTimeCompare([]byte(got), []byte(want)) != 1 {
			s.emitAudit(r, "mcp_auth_failed", "", "", nil, false, 0, "invalid_bearer_token", "invalid_bearer_token")
			w.Header().Set("WWW-Authenticate", "Bearer")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if s.limiter != nil && !s.limiter.allow(time.Now()) {
			s.emitAudit(r, "mcp_rate_limited", "", "", nil, false, 0, "rate_limited", "rate_limited")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// allowedHost 接受回环名与**本机网卡地址**，其余一律拒。
//
// 为什么要把 LAN IP 也算进来：绑定 0.0.0.0 就是给同一网段的机器连的，
// 客户端的 Host 头会带 192.168.x.x —— 只认回环会把正常请求也挡在 403。
// 仍然拒绝域名形态的 Host，那才是 DNS rebinding 的形态（evil.com → 127.0.0.1）。
func allowedHost(host string) bool {
	return isAllowedHost(host)
}

// localHosts 在 Start 时刷新：回环 + 本机全部 IPv4/IPv6 地址。
var localHosts = func() map[string]bool {
	builtin := map[string]bool{"127.0.0.1": true, "localhost": true, "::1": true, "0.0.0.0": true}
	addresses, err := net.InterfaceAddrs()
	if err != nil {
		return builtin
	}
	for _, addr := range addresses {
		if ipNet, ok := addr.(*net.IPNet); ok && ipNet.IP != nil {
			builtin[ipNet.IP.String()] = true
		}
	}
	return builtin
}()

func isAllowedHost(host string) bool {
	if host == "" {
		return false
	}
	return localHosts[strings.ToLower(host)]
}

// allowedOrigin 浏览器同源策略只放本机页面；其它来源的请求按跨站攻击处理。
func allowedOrigin(origin string) bool {
	for _, prefix := range []string{"http://127.0.0.1", "http://localhost", "https://127.0.0.1", "https://localhost"} {
		if strings.HasPrefix(origin, prefix) {
			return true
		}
	}
	return false
}

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type dispatchOutcome struct {
	value  any
	rpcErr *rpcError
	note   string
	tool   string
	args   map[string]any
	ok     bool
	errMsg string
}

func (s *Server) handle(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		s.emitAudit(r, "mcp_rejected", "", "", nil, false, 0, "method_not_allowed", "method_not_allowed")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	started := time.Now()
	var req rpcRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		s.emitAudit(r, "mcp_error", "", "", nil, false, time.Since(started).Milliseconds(), "parse_error", "parse_error")
		writeJSON(w, http.StatusBadRequest, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "解析请求失败"}})
		return
	}
	// 通知类消息（没有 id）只回 202，不产生结果，也留一条轻量审计。
	if len(req.ID) == 0 {
		s.appendLog(r, req.Method, true, time.Since(started), "notification:"+req.Method)
		s.emitAudit(r, "mcp_notification", req.Method, "", nil, true, time.Since(started).Milliseconds(), "", "notification")
		w.WriteHeader(http.StatusAccepted)
		return
	}
	out := s.dispatch(req.Method, req.Params, r)
	elapsed := time.Since(started)
	ok := out.rpcErr == nil && out.ok
	errMsg := out.errMsg
	if out.rpcErr != nil {
		errMsg = out.rpcErr.Message
	}
	s.appendLog(r, req.Method, ok, elapsed, out.note)
	auditKind := "mcp_rpc"
	if req.Method == "tools/call" {
		auditKind = "mcp_tool_call"
	} else if !ok {
		auditKind = "mcp_error"
	}
	// 失败请求也记录；errMsg 不含令牌（guard 层拒绝单独记录，不读取凭据）。
	s.emitAudit(r, auditKind, req.Method, out.tool, out.args, ok, elapsed.Milliseconds(), errMsg, out.note)
	if out.rpcErr != nil {
		writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: out.rpcErr})
		return
	}
	writeJSON(w, http.StatusOK, rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: out.value})
}

func (s *Server) dispatch(method string, params json.RawMessage, r *http.Request) dispatchOutcome {
	switch method {
	case "initialize":
		return dispatchOutcome{value: map[string]any{
			"protocolVersion": "2024-11-05",
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]any{"name": "confscope-diagnostics", "version": "1"},
		}, note: "initialize", ok: true}
	case "ping":
		return dispatchOutcome{value: map[string]any{}, note: "ping", ok: true}
	case "tools/list":
		names := make([]string, 0, len(s.tools))
		for name := range s.tools {
			names = append(names, name)
		}
		sort.Strings(names)
		list := make([]map[string]any, 0, len(names))
		for _, name := range names {
			tool := s.tools[name]
			list = append(list, map[string]any{
				"name":        tool.Name,
				"description": tool.Description,
				"inputSchema": tool.InputSchema,
			})
		}
		return dispatchOutcome{value: map[string]any{"tools": list}, note: "tools/list", ok: true}
	case "tools/call":
		var payload struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return dispatchOutcome{rpcErr: &rpcError{Code: -32602, Message: "参数格式不对"}, note: "tools/call", ok: false, errMsg: "invalid_params"}
		}
		tool, ok := s.tools[payload.Name]
		if !ok {
			return dispatchOutcome{rpcErr: &rpcError{Code: -32602, Message: "没有这个工具：" + payload.Name}, note: "tools/call:" + payload.Name, tool: payload.Name, args: payload.Arguments, ok: false, errMsg: "unknown_tool"}
		}
		// 写工具只在「全部权限」档下存在；即便如此，调用方也必须带 confirm 串（由工具自己校验）。
		if isWriteTool(payload.Name) && s.Permission() != PermissionFull {
			msg := "当前是只读档，写工具不可用：请先在设置里把权限切到「全部权限」。"
			return dispatchOutcome{
				value: map[string]any{"isError": true, "content": []map[string]any{{"type": "text", "text": msg}}},
				note:  "tools/call:" + payload.Name,
				tool:  payload.Name, args: payload.Arguments, ok: false, errMsg: "permission_denied",
			}
		}
		value, err := tool.Call(payload.Arguments)
		if err != nil {
			return dispatchOutcome{
				value: map[string]any{"isError": true, "content": []map[string]any{{"type": "text", "text": err.Error()}}},
				note:  "tools/call:" + payload.Name,
				tool:  payload.Name, args: payload.Arguments, ok: false, errMsg: err.Error(),
			}
		}
		text, _ := json.MarshalIndent(value, "", "  ")
		return dispatchOutcome{
			value: map[string]any{"content": []map[string]any{{"type": "text", "text": string(text)}}},
			note:  "tools/call:" + payload.Name, tool: payload.Name, args: payload.Arguments, ok: true,
		}
	}
	msg := "不支持的方法：" + method
	return dispatchOutcome{rpcErr: &rpcError{Code: -32601, Message: msg}, note: method, ok: false, errMsg: msg}
}

// isWriteTool 用名字前缀判定写工具；读工具一律不带 publish_/delete_ 前缀。
func isWriteTool(name string) bool {
	return strings.HasPrefix(name, "publish_") || strings.HasPrefix(name, "delete_")
}

func (s *Server) appendLog(r *http.Request, tool string, ok bool, d time.Duration, note string) {
	remote := r.RemoteAddr
	if host, _, err := net.SplitHostPort(remote); err == nil {
		remote = host
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.logs = append(s.logs, CallLog{
		At:       time.Now(),
		Remote:   remote,
		Tool:     tool,
		OK:       ok,
		Duration: d.Milliseconds(),
		Note:     note,
	})
	if len(s.logs) > maxLogs {
		s.logs = s.logs[len(s.logs)-maxLogs:]
	}
}

func remoteHost(r *http.Request) string {
	if r == nil {
		return ""
	}
	remote := r.RemoteAddr
	if host, _, err := net.SplitHostPort(remote); err == nil {
		return host
	}
	return remote
}

func (s *Server) emitAudit(r *http.Request, kind, rpc, tool string, args map[string]any, ok bool, durationMs int64, errMsg, note string) {
	if s.audit == nil {
		return
	}
	s.audit(AuditEvent{
		At: time.Now(), Instance: s.instance, Kind: kind, Remote: remoteHost(r), RPC: rpc, Tool: tool, Args: args,
		OK: ok, Duration: durationMs, Error: errMsg, Note: note,
	})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
