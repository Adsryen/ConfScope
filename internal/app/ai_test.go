package app

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"confscope/internal/ai"
	"confscope/internal/audit"
	"confscope/internal/portabledata"
)

func isZeroAIChatResult(result AIChatResult) bool {
	return result.Content == "" &&
		result.ReasoningContent == "" &&
		len(result.ToolCalls) == 0 &&
		result.Model == "" &&
		result.DurationMs == 0 &&
		result.PromptTokens == 0 &&
		result.CompletionTokens == 0 &&
		result.TotalTokens == 0
}

type aiWireMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type aiWireRequest struct {
	Model       string          `json:"model"`
	Messages    []aiWireMessage `json:"messages"`
	Temperature *float64        `json:"temperature"`
	MaxTokens   *int            `json:"max_tokens"`
	Stream      *bool           `json:"stream"`
}

type aiCapturedRequest struct {
	Method      string
	Path        string
	ContentType string
	Auth        string
	AuthValues  []string
	Body        aiWireRequest
	Raw         map[string]any
}

func newAICaptureServer(t *testing.T, respond func(http.ResponseWriter)) (*httptest.Server, <-chan aiCapturedRequest) {
	t.Helper()
	capturedCh := make(chan aiCapturedRequest, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		var raw map[string]any
		var body aiWireRequest
		_ = json.Unmarshal(payload, &raw)
		_ = json.Unmarshal(payload, &body)
		capturedCh <- aiCapturedRequest{
			Method:      r.Method,
			Path:        r.URL.Path,
			ContentType: r.Header.Get("Content-Type"),
			Auth:        r.Header.Get("Authorization"),
			AuthValues:  r.Header.Values("Authorization"),
			Body:        body,
			Raw:         raw,
		}
		respond(w)
	}))
	t.Cleanup(server.Close)
	return server, capturedCh
}

func writeAICompletion(w http.ResponseWriter, model, content string, promptTokens, completionTokens, totalTokens int) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"model": model,
		"choices": []any{
			map[string]any{
				"index": 0,
				"message": map[string]any{
					"role":    "assistant",
					"content": content,
				},
				"finish_reason": "stop",
			},
		},
		"usage": map[string]any{
			"prompt_tokens":     promptTokens,
			"completion_tokens": completionTokens,
			"total_tokens":      totalTokens,
		},
	})
}

func setupAIAuditDir(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	t.Setenv(portabledata.DataDirEnvName, root)
	return root
}

func readAIAuditRaw(t *testing.T, root string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(root, audit.TrailFileName))
	if err != nil {
		t.Fatalf("read audit trail: %v", err)
	}
	return string(raw)
}

func readAIAuditRawIfExists(t *testing.T, root string) (string, bool) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(root, audit.TrailFileName))
	if os.IsNotExist(err) {
		return "", false
	}
	if err != nil {
		t.Fatalf("read audit trail: %v", err)
	}
	return string(raw), true
}

func assertNoAIAuditTrail(t *testing.T, root string) {
	t.Helper()
	if raw, exists := readAIAuditRawIfExists(t, root); exists {
		t.Fatalf("expected no audit trail for suppressed request, got: %s", raw)
	}
}

func parseAIAuditEvents(t *testing.T, raw string) []map[string]any {
	t.Helper()
	var events []map[string]any
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var event map[string]any
		if err := json.Unmarshal([]byte(line), &event); err != nil {
			t.Fatalf("audit line is not JSON: %v; line=%q", err, line)
		}
		events = append(events, event)
	}
	return events
}

func aiAuditEventsOfKind(events []map[string]any, kind string) []map[string]any {
	var matched []map[string]any
	for _, event := range events {
		if event["kind"] == kind {
			matched = append(matched, event)
		}
	}
	return matched
}

func aiEventOperation(t *testing.T, event map[string]any) map[string]any {
	t.Helper()
	operation, ok := event["operation"].(map[string]any)
	if !ok {
		t.Fatalf("audit event missing operation object: %#v", event)
	}
	if len(operation) != 7 {
		t.Fatalf("operation must contain only model/apiFormat/reasoningEffort/permissionMode/baseHost/durationMs/totalTokens, got %#v", operation)
	}
	for _, key := range []string{"model", "apiFormat", "reasoningEffort", "permissionMode", "baseHost", "durationMs", "totalTokens"} {
		if _, ok := operation[key]; !ok {
			t.Fatalf("operation missing %q: %#v", key, operation)
		}
	}
	return operation
}

func TestAIChatSuccessAssemblesMessagesAndAudits(t *testing.T) {
	root := setupAIAuditDir(t)
	server, capturedCh := newAICaptureServer(t, func(w http.ResponseWriter) {
		writeAICompletion(w, "relay-model-2026", "这是回复正文", 21, 9, 30)
	})

	const secret = "sk-app-secret-123"
	const systemPrompt = "系统提示词-不要写入审计"
	const userContent = "用户消息-不要写入审计"
	app := &App{}
	result, err := app.AIChat(AIChatRequest{
		BaseURL:      server.URL + "/relay/v1",
		APIKey:       secret,
		Model:        "relay-model",
		SystemPrompt: systemPrompt,
		Temperature:  0.7,
		MaxTokens:    512,
		Messages: []AIChatMessage{
			{Role: "user", Content: userContent},
			{Role: "assistant", Content: "上一条回复-不要写入审计"},
			{Role: "user", Content: "继续-不要写入审计"},
		},
	})
	if err != nil {
		t.Fatalf("AIChat returned error: %v", err)
	}

	got := <-capturedCh
	if got.Method != http.MethodPost {
		t.Fatalf("method = %q, want POST", got.Method)
	}
	if got.Path != "/relay/v1/chat/completions" {
		t.Fatalf("path = %q, want /relay/v1/chat/completions", got.Path)
	}
	if !strings.HasPrefix(got.ContentType, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", got.ContentType)
	}
	if got.Auth != "Bearer "+secret {
		t.Fatalf("Authorization = %q, want Bearer key", got.Auth)
	}
	if got.Body.Model != "relay-model" {
		t.Fatalf("model = %q, want relay-model", got.Body.Model)
	}
	wantMessages := []aiWireMessage{
		{Role: "system", Content: systemPrompt},
		{Role: "user", Content: userContent},
		{Role: "assistant", Content: "上一条回复-不要写入审计"},
		{Role: "user", Content: "继续-不要写入审计"},
	}
	if len(got.Body.Messages) != len(wantMessages) {
		t.Fatalf("messages = %#v, want %#v", got.Body.Messages, wantMessages)
	}
	for i := range wantMessages {
		if got.Body.Messages[i] != wantMessages[i] {
			t.Fatalf("messages[%d] = %#v, want %#v", i, got.Body.Messages[i], wantMessages[i])
		}
	}
	if got.Body.Temperature == nil || *got.Body.Temperature != 0.7 {
		t.Fatalf("temperature = %v, want 0.7 present", got.Body.Temperature)
	}
	if got.Body.MaxTokens == nil || *got.Body.MaxTokens != 512 {
		t.Fatalf("max_tokens = %v, want 512 present", got.Body.MaxTokens)
	}
	if got.Body.Stream == nil || *got.Body.Stream {
		t.Fatalf("stream = %v, want false present", got.Body.Stream)
	}
	if len(got.Raw) != 5 {
		t.Fatalf("request body keys = %v, want model/messages/temperature/max_tokens/stream", got.Raw)
	}

	if result.Content != "这是回复正文" || result.Model != "relay-model-2026" {
		t.Fatalf("result content/model = %q / %q", result.Content, result.Model)
	}
	if result.DurationMs < 0 {
		t.Fatalf("DurationMs = %d, want >= 0", result.DurationMs)
	}
	if result.PromptTokens != 21 || result.CompletionTokens != 9 || result.TotalTokens != 30 {
		t.Fatalf("tokens = %d/%d/%d, want 21/9/30", result.PromptTokens, result.CompletionTokens, result.TotalTokens)
	}

	rawAudit := readAIAuditRaw(t, root)
	events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_chat")
	if len(events) != 1 {
		t.Fatalf("ai_chat audit events = %d, want 1; raw=%s", len(events), rawAudit)
	}
	event := events[0]
	if event["result"] != "success" || event["label"] != "AI 对话" {
		t.Fatalf("unexpected audit result/label: %#v", event)
	}
	if _, hasError := event["error"]; hasError {
		t.Fatalf("success audit must not carry error: %#v", event)
	}
	operation := aiEventOperation(t, event)
	if operation["model"] != "relay-model" || operation["baseHost"] != "127.0.0.1" {
		t.Fatalf("unexpected operation model/baseHost: %#v", operation)
	}
	if operation["apiFormat"] != "openai-chat" {
		t.Fatalf("operation apiFormat = %v, want openai-chat", operation["apiFormat"])
	}
	if operation["reasoningEffort"] != "" {
		t.Fatalf("operation reasoningEffort = %v, want empty", operation["reasoningEffort"])
	}
	if operation["durationMs"] != float64(result.DurationMs) || operation["totalTokens"] != float64(30) {
		t.Fatalf("unexpected operation duration/tokens: %#v", operation)
	}

	for _, banned := range []string{secret, systemPrompt, userContent, "上一条回复-不要写入审计", "继续-不要写入审计", server.URL, "/relay/v1", "Bearer"} {
		if strings.Contains(rawAudit, banned) {
			t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
		}
	}
}

func TestAIChatDefaultsAndBoundaries(t *testing.T) {
	cases := []struct {
		name            string
		temperature     float64
		maxTokens       int
		wantTemperature float64
		wantMaxTokens   int
	}{
		{name: "zero temperature and zero maxTokens", temperature: 0, maxTokens: 0, wantTemperature: 0, wantMaxTokens: 2048},
		{name: "zero temperature and negative maxTokens", temperature: 0, maxTokens: -10, wantTemperature: 0, wantMaxTokens: 2048},
		{name: "zero temperature with minimum maxTokens", temperature: 0, maxTokens: 1, wantTemperature: 0, wantMaxTokens: 1},
		{name: "upper bounds", temperature: 2, maxTokens: 8192, wantTemperature: 2, wantMaxTokens: 8192},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			server, capturedCh := newAICaptureServer(t, func(w http.ResponseWriter) {
				writeAICompletion(w, "m", "ok", 1, 1, 2)
			})

			result, err := (&App{}).AIChat(AIChatRequest{
				BaseURL:     server.URL,
				APIKey:      "sk-app-secret-defaults",
				Model:       "m",
				Temperature: tc.temperature,
				MaxTokens:   tc.maxTokens,
				Messages:    []AIChatMessage{{Role: "user", Content: "hi"}},
			})
			if err != nil {
				t.Fatalf("AIChat returned error: %v", err)
			}
			got := <-capturedCh
			if got.Path != "/chat/completions" {
				t.Fatalf("path = %q, want /chat/completions", got.Path)
			}
			if got.Body.Temperature == nil || *got.Body.Temperature != tc.wantTemperature {
				t.Fatalf("temperature = %v, want %v present", got.Body.Temperature, tc.wantTemperature)
			}
			if got.Body.MaxTokens == nil || *got.Body.MaxTokens != tc.wantMaxTokens {
				t.Fatalf("max_tokens = %v, want %d present", got.Body.MaxTokens, tc.wantMaxTokens)
			}
			if got.Body.Stream == nil || *got.Body.Stream {
				t.Fatalf("stream = %v, want false present", got.Body.Stream)
			}
			if result.Content != "ok" || result.TotalTokens != 2 || result.DurationMs < 0 {
				t.Fatalf("unexpected result: %+v", result)
			}

			events := aiAuditEventsOfKind(parseAIAuditEvents(t, readAIAuditRaw(t, root)), "ai_chat")
			if len(events) != 1 || events[0]["result"] != "success" {
				t.Fatalf("unexpected audit events: %#v", events)
			}
		})
	}
}

func TestAIChatDefaultPurposeAuditsAsBefore(t *testing.T) {
	cases := []struct {
		name     string
		fromJSON bool
		purpose  string
	}{
		{name: "purpose omitted from JSON", fromJSON: true},
		{name: "explicit empty purpose", purpose: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			server, capturedCh := newAICaptureServer(t, func(w http.ResponseWriter) {
				writeAICompletion(w, "m", "ok", 1, 1, 2)
			})

			var req AIChatRequest
			if tc.fromJSON {
				rawReq := fmt.Sprintf(`{"baseUrl":%q,"model":"m","permissionMode":"readonly","messages":[{"role":"user","content":"hi"}]}`, server.URL)
				if err := json.Unmarshal([]byte(rawReq), &req); err != nil {
					t.Fatalf("unmarshal AIChatRequest: %v", err)
				}
			} else {
				req = AIChatRequest{
					BaseURL:  server.URL,
					Model:    "m",
					Purpose:  tc.purpose,
					Messages: []AIChatMessage{{Role: "user", Content: "hi"}},
				}
			}

			result, err := (&App{}).AIChat(req)
			if err != nil {
				t.Fatalf("AIChat returned error: %v", err)
			}
			if result.Content != "ok" {
				t.Fatalf("result.Content = %q, want ok", result.Content)
			}
			if got := <-capturedCh; got.Path != "/chat/completions" {
				t.Fatalf("path = %q, want /chat/completions", got.Path)
			}

			rawAudit := readAIAuditRaw(t, root)
			events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_chat")
			if len(events) != 1 {
				t.Fatalf("ai_chat audit events = %d, want 1; raw=%s", len(events), rawAudit)
			}
			event := events[0]
			if event["result"] != "success" || event["label"] != "AI 对话" {
				t.Fatalf("unexpected audit result/label: %#v", event)
			}
			operation := aiEventOperation(t, event)
			if operation["model"] != "m" || operation["permissionMode"] != "readonly" || operation["totalTokens"] != float64(2) {
				t.Fatalf("unexpected operation: %#v", operation)
			}
		})
	}
}

func TestAIChatTitlePurposeSkipsOperationalAudit(t *testing.T) {
	const secret = "sk-title-purpose-secret"
	const systemPrompt = "标题生成系统提示-勿审计"
	const titlePrompt = "请为以下会话生成短标题-勿审计"
	cases := []struct {
		name           string
		permissionMode string
		failUpstream   bool
		wantError      bool
		wantErrSubstr  string
		wantHits       int32
	}{
		{
			name:           "success keeps existing client and result without audit",
			permissionMode: "readonly",
			wantHits:       1,
		},
		{
			name:           "upstream failure skips audit",
			permissionMode: "readonly",
			failUpstream:   true,
			wantError:      true,
			wantErrSubstr:  "401",
			wantHits:       1,
		},
		{
			name:           "existing validation still rejects without network and audit",
			permissionMode: "admin",
			wantError:      true,
			wantErrSubstr:  "permissionMode",
			wantHits:       0,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			var hits atomic.Int32
			type titleCapture struct {
				path string
				body aiWireRequest
			}
			capturedCh := make(chan titleCapture, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				payload, _ := io.ReadAll(r.Body)
				var body aiWireRequest
				_ = json.Unmarshal(payload, &body)
				select {
				case capturedCh <- titleCapture{path: r.URL.Path, body: body}:
				default:
				}
				if tc.failUpstream {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusUnauthorized)
					_ = json.NewEncoder(w).Encode(map[string]any{
						"error": map[string]any{"message": "Incorrect API key provided: " + secret},
					})
					return
				}
				writeAICompletion(w, "title-model-2026", "标题：配置对比", 12, 4, 16)
			}))
			defer server.Close()

			result, err := (&App{}).AIChat(AIChatRequest{
				BaseURL:        server.URL + "/v1",
				APIKey:         secret,
				Model:          "title-model",
				Purpose:        "title",
				PermissionMode: tc.permissionMode,
				SystemPrompt:   systemPrompt,
				Messages:       []AIChatMessage{{Role: "user", Content: titlePrompt}},
			})
			if got := hits.Load(); got != tc.wantHits {
				t.Fatalf("network hits = %d, want %d", got, tc.wantHits)
			}
			if tc.wantError {
				if err == nil || !strings.Contains(err.Error(), tc.wantErrSubstr) {
					t.Fatalf("error = %v, want substring %q", err, tc.wantErrSubstr)
				}
				if strings.Contains(err.Error(), secret) {
					t.Fatalf("error leaked API key: %v", err)
				}
				if !isZeroAIChatResult(result) {
					t.Fatalf("failed call must return zero result, got %+v", result)
				}
			} else {
				if err != nil {
					t.Fatalf("AIChat returned error: %v", err)
				}
				if result.Content != "标题：配置对比" || result.Model != "title-model-2026" || result.TotalTokens != 16 {
					t.Fatalf("unexpected result: %+v", result)
				}
				got := <-capturedCh
				if got.path != "/v1/chat/completions" {
					t.Fatalf("path = %q, want /v1/chat/completions", got.path)
				}
				wantMessages := []aiWireMessage{
					{Role: "system", Content: systemPrompt},
					{Role: "user", Content: titlePrompt},
				}
				if !reflect.DeepEqual(got.body.Messages, wantMessages) {
					t.Fatalf("upstream messages = %#v, want %#v", got.body.Messages, wantMessages)
				}
			}
			assertNoAIAuditTrail(t, root)
		})
	}
}

func TestAIChatRejectsUnknownPurposeWithoutNetworkOrAudit(t *testing.T) {
	const secret = "sk-unknown-purpose-secret"
	for _, purpose := range []string{"chat", "summary", "title ", " title", "TITLE", "Title", "title\n"} {
		t.Run(fmt.Sprintf("purpose=%q", purpose), func(t *testing.T) {
			root := setupAIAuditDir(t)
			var hits atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				writeAICompletion(w, "m", "unexpected", 1, 1, 2)
			}))
			defer server.Close()

			result, err := (&App{}).AIChat(AIChatRequest{
				BaseURL:        server.URL + "/v1",
				APIKey:         secret,
				Model:          "m",
				Purpose:        purpose,
				PermissionMode: "readonly",
				SystemPrompt:   "系统提示-勿审计-unknown-purpose",
				Messages:       []AIChatMessage{{Role: "user", Content: "正文-勿审计-unknown-purpose"}},
			})
			if err == nil || !strings.Contains(err.Error(), "purpose") {
				t.Fatalf("error = %v, want readable purpose validation error", err)
			}
			if strings.Contains(err.Error(), secret) {
				t.Fatalf("error leaked API key: %v", err)
			}
			if !isZeroAIChatResult(result) {
				t.Fatalf("rejected call must return zero result, got %+v", result)
			}
			if hits.Load() != 0 {
				t.Fatalf("unknown purpose must not reach network, hits=%d", hits.Load())
			}
			assertNoAIAuditTrail(t, root)
		})
	}
}

func TestAIChatValidationFailuresAreAuditedWithoutSecrets(t *testing.T) {
	const secret = "sk-app-secret-validation"
	const promptSecret = "系统提示-不入审计-validation"
	const messageSecret = "用户正文-不入审计-validation"
	validMessages := []AIChatMessage{{Role: "user", Content: messageSecret}}

	cases := []struct {
		name          string
		mutate        func(*AIChatRequest)
		wantModel     string
		wantHost      string
		wantErrSubstr string
	}{
		{
			name:          "missing base url",
			mutate:        func(req *AIChatRequest) { req.BaseURL = "  " },
			wantModel:     "m",
			wantHost:      "",
			wantErrSubstr: "Base URL",
		},
		{
			name:          "unsupported scheme",
			mutate:        func(req *AIChatRequest) { req.BaseURL = "ftp://relay.example.com/v1" },
			wantModel:     "m",
			wantHost:      "relay.example.com",
			wantErrSubstr: "http",
		},
		{
			name:          "missing model",
			mutate:        func(req *AIChatRequest) { req.Model = "  " },
			wantModel:     "",
			wantHost:      "127.0.0.1",
			wantErrSubstr: "模型",
		},
		{
			name:          "temperature below zero",
			mutate:        func(req *AIChatRequest) { req.Temperature = -0.1 },
			wantModel:     "m",
			wantHost:      "127.0.0.1",
			wantErrSubstr: "temperature",
		},
		{
			name:          "temperature above two",
			mutate:        func(req *AIChatRequest) { req.Temperature = 2.1 },
			wantModel:     "m",
			wantHost:      "127.0.0.1",
			wantErrSubstr: "temperature",
		},
		{
			name:          "temperature NaN",
			mutate:        func(req *AIChatRequest) { req.Temperature = math.NaN() },
			wantModel:     "m",
			wantHost:      "127.0.0.1",
			wantErrSubstr: "temperature",
		},
		{
			name:          "temperature infinity",
			mutate:        func(req *AIChatRequest) { req.Temperature = math.Inf(1) },
			wantModel:     "m",
			wantHost:      "127.0.0.1",
			wantErrSubstr: "temperature",
		},
		{
			name:          "maxTokens above limit",
			mutate:        func(req *AIChatRequest) { req.MaxTokens = ai.MaxOutputTokens + 1 },
			wantModel:     "m",
			wantHost:      "127.0.0.1",
			wantErrSubstr: "maxTokens",
		},
		{
			name:          "empty messages",
			mutate:        func(req *AIChatRequest) { req.Messages = nil; req.SystemPrompt = "" },
			wantModel:     "m",
			wantHost:      "127.0.0.1",
			wantErrSubstr: "messages",
		},
		{
			name: "too many messages",
			mutate: func(req *AIChatRequest) {
				req.Messages = make([]AIChatMessage, ai.MaxMessages+1)
				for i := range req.Messages {
					req.Messages[i] = AIChatMessage{Role: "user", Content: "x"}
				}
			},
			wantModel:     "m",
			wantHost:      "127.0.0.1",
			wantErrSubstr: "messages",
		},
		{
			name: "messages too long",
			mutate: func(req *AIChatRequest) {
				req.Messages = []AIChatMessage{{Role: "user", Content: strings.Repeat("x", ai.MaxTotalMessageBytes+1)}}
			},
			wantModel:     "m",
			wantHost:      "127.0.0.1",
			wantErrSubstr: "长度",
		},
		{
			name:          "message missing role",
			mutate:        func(req *AIChatRequest) { req.Messages = []AIChatMessage{{Role: "  ", Content: "hi"}} },
			wantModel:     "m",
			wantHost:      "127.0.0.1",
			wantErrSubstr: "role",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			var hits atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				writeAICompletion(w, "m", "unexpected", 1, 1, 2)
			}))
			defer server.Close()

			req := AIChatRequest{
				BaseURL:      server.URL + "/v1",
				APIKey:       secret,
				Model:        " m ",
				SystemPrompt: promptSecret,
				Temperature:  0.2,
				MaxTokens:    128,
				Messages:     validMessages,
			}
			tc.mutate(&req)

			result, err := (&App{}).AIChat(req)
			if err == nil {
				t.Fatalf("expected validation error for %s", tc.name)
			}
			if !strings.Contains(err.Error(), tc.wantErrSubstr) {
				t.Fatalf("error = %q, want substring %q", err.Error(), tc.wantErrSubstr)
			}
			if strings.Contains(err.Error(), secret) {
				t.Fatalf("error leaked API key: %v", err)
			}
			if !isZeroAIChatResult(result) {
				t.Fatalf("failed call must return zero result, got %+v", result)
			}
			if hits.Load() != 0 {
				t.Fatalf("invalid request must not reach network, hits=%d", hits.Load())
			}

			rawAudit := readAIAuditRaw(t, root)
			events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_chat")
			if len(events) != 1 {
				t.Fatalf("ai_chat audit events = %d, want 1; raw=%s", len(events), rawAudit)
			}
			event := events[0]
			if event["result"] != "failure" || event["label"] != "AI 对话失败" {
				t.Fatalf("unexpected audit result/label: %#v", event)
			}
			errText, _ := event["error"].(string)
			if !strings.Contains(errText, tc.wantErrSubstr) || strings.Contains(errText, secret) {
				t.Fatalf("unexpected audit error: %q", errText)
			}
			operation := aiEventOperation(t, event)
			if operation["model"] != tc.wantModel {
				t.Fatalf("operation model = %v, want %q", operation["model"], tc.wantModel)
			}
			if operation["baseHost"] != tc.wantHost {
				t.Fatalf("operation baseHost = %v, want %q", operation["baseHost"], tc.wantHost)
			}
			if operation["totalTokens"] != float64(0) {
				t.Fatalf("operation totalTokens = %v, want 0", operation["totalTokens"])
			}
			if operation["durationMs"].(float64) < 0 {
				t.Fatalf("operation durationMs = %v, want >= 0", operation["durationMs"])
			}
			for _, banned := range []string{secret, promptSecret, messageSecret, "Bearer"} {
				if strings.Contains(rawAudit, banned) {
					t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
				}
			}
		})
	}
}

func TestAITestConnectionSendsProbeAndAudits(t *testing.T) {
	cases := []struct {
		name           string
		systemPrompt   string
		wantMessages   []aiWireMessage
		unwantedPrompt string
	}{
		{
			name:         "without system prompt",
			systemPrompt: "",
			wantMessages: []aiWireMessage{{Role: "user", Content: "ping"}},
		},
		{
			name:           "with system prompt",
			systemPrompt:   "只回复 pong-系统提示-勿审计",
			wantMessages:   []aiWireMessage{{Role: "system", Content: "只回复 pong-系统提示-勿审计"}, {Role: "user", Content: "ping"}},
			unwantedPrompt: "只回复 pong-系统提示-勿审计",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			server, capturedCh := newAICaptureServer(t, func(w http.ResponseWriter) {
				writeAICompletion(w, "probe-model-2026", "pong", 5, 1, 6)
			})

			const secret = "sk-app-secret-probe"
			result, err := (&App{}).AITestConnection(AIChatRequest{
				BaseURL:      server.URL + "/v1/",
				APIKey:       secret,
				Model:        "probe-model",
				SystemPrompt: tc.systemPrompt,
				Temperature:  0.3,
				MaxTokens:    4096,
				Messages:     []AIChatMessage{{Role: "user", Content: "不应发送-忽略"}},
			})
			if err != nil {
				t.Fatalf("AITestConnection returned error: %v", err)
			}

			got := <-capturedCh
			if got.Method != http.MethodPost || got.Path != "/v1/chat/completions" {
				t.Fatalf("method/path = %s %s, want POST /v1/chat/completions", got.Method, got.Path)
			}
			if !strings.HasPrefix(got.ContentType, "application/json") {
				t.Fatalf("Content-Type = %q, want application/json", got.ContentType)
			}
			if got.Auth != "Bearer "+secret {
				t.Fatalf("Authorization = %q, want Bearer key", got.Auth)
			}
			if got.Body.Model != "probe-model" {
				t.Fatalf("model = %q, want probe-model", got.Body.Model)
			}
			if got.Body.MaxTokens == nil || *got.Body.MaxTokens != 16 {
				t.Fatalf("max_tokens = %v, want fixed probe value 16", got.Body.MaxTokens)
			}
			if got.Body.Temperature == nil || *got.Body.Temperature != 0.3 {
				t.Fatalf("temperature = %v, want 0.3 present", got.Body.Temperature)
			}
			if got.Body.Stream == nil || *got.Body.Stream {
				t.Fatalf("stream = %v, want false present", got.Body.Stream)
			}
			if len(got.Body.Messages) != len(tc.wantMessages) {
				t.Fatalf("probe messages = %#v, want %#v", got.Body.Messages, tc.wantMessages)
			}
			for i := range tc.wantMessages {
				if got.Body.Messages[i] != tc.wantMessages[i] {
					t.Fatalf("probe messages[%d] = %#v, want %#v", i, got.Body.Messages[i], tc.wantMessages[i])
				}
				if got.Body.Messages[i].Content == "不应发送-忽略" {
					t.Fatalf("probe request must ignore req.Messages: %#v", got.Body.Messages)
				}
			}

			if result.Content != "pong" || result.Model != "probe-model-2026" {
				t.Fatalf("result content/model = %q / %q", result.Content, result.Model)
			}
			if result.ReasoningContent != "" {
				t.Fatalf("probe result reasoningContent = %q, want empty", result.ReasoningContent)
			}
			if result.DurationMs < 0 || result.PromptTokens != 5 || result.CompletionTokens != 1 || result.TotalTokens != 6 {
				t.Fatalf("unexpected result: %+v", result)
			}

			rawAudit := readAIAuditRaw(t, root)
			events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_test")
			if len(events) != 1 {
				t.Fatalf("ai_test audit events = %d, want 1; raw=%s", len(events), rawAudit)
			}
			event := events[0]
			if event["result"] != "success" || event["label"] != "AI 连接测试" {
				t.Fatalf("unexpected audit result/label: %#v", event)
			}
			if _, hasError := event["error"]; hasError {
				t.Fatalf("success audit must not carry error: %#v", event)
			}
			operation := aiEventOperation(t, event)
			if operation["model"] != "probe-model" || operation["baseHost"] != "127.0.0.1" {
				t.Fatalf("unexpected operation model/baseHost: %#v", operation)
			}
			if operation["durationMs"] != float64(result.DurationMs) || operation["totalTokens"] != float64(6) {
				t.Fatalf("unexpected operation duration/tokens: %#v", operation)
			}
			for _, banned := range []string{secret, tc.unwantedPrompt, "ping", "不应发送-忽略", server.URL, "/v1/", "Bearer"} {
				if banned != "" && strings.Contains(rawAudit, banned) {
					t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
				}
			}
		})
	}
}

func TestAIFailureAuditRedactsSecret(t *testing.T) {
	const secret = "sk-app-secret-failure-123"
	cases := []struct {
		name   string
		kind   string
		label  string
		invoke func(*App, AIChatRequest) (AIChatResult, error)
	}{
		{
			name:   "chat",
			kind:   "ai_chat",
			label:  "AI 对话失败",
			invoke: func(a *App, req AIChatRequest) (AIChatResult, error) { return a.AIChat(req) },
		},
		{
			name:   "test connection",
			kind:   "ai_test",
			label:  "AI 连接测试失败",
			invoke: func(a *App, req AIChatRequest) (AIChatResult, error) { return a.AITestConnection(req) },
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"message": "Incorrect API key provided: " + secret},
				})
			}))
			defer server.Close()

			result, err := tc.invoke(&App{}, AIChatRequest{
				BaseURL:      server.URL + "/v1",
				APIKey:       secret,
				Model:        "m",
				SystemPrompt: "系统提示-勿审计-failure",
				Messages:     []AIChatMessage{{Role: "user", Content: "正文-勿审计-failure"}},
			})
			if err == nil {
				t.Fatalf("%s: expected error", tc.name)
			}
			if !strings.Contains(err.Error(), "401") || !strings.Contains(err.Error(), "Incorrect API key provided") {
				t.Fatalf("%s: unexpected error: %v", tc.name, err)
			}
			if strings.Contains(err.Error(), secret) {
				t.Fatalf("%s: returned error leaked key: %v", tc.name, err)
			}
			if !strings.Contains(err.Error(), "***") {
				t.Fatalf("%s: expected redaction marker in error: %v", tc.name, err)
			}
			if !isZeroAIChatResult(result) {
				t.Fatalf("%s: failed call must return zero result, got %+v", tc.name, result)
			}

			rawAudit := readAIAuditRaw(t, root)
			events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), tc.kind)
			if len(events) != 1 {
				t.Fatalf("%s: audit events for %s = %d, want 1; raw=%s", tc.name, tc.kind, len(events), rawAudit)
			}
			event := events[0]
			if event["result"] != "failure" || event["label"] != tc.label {
				t.Fatalf("%s: unexpected audit result/label: %#v", tc.name, event)
			}
			errText, _ := event["error"].(string)
			if !strings.Contains(errText, "401") || !strings.Contains(errText, "Incorrect API key provided") || !strings.Contains(errText, "***") {
				t.Fatalf("%s: unexpected audit error: %q", tc.name, errText)
			}
			operation := aiEventOperation(t, event)
			if operation["model"] != "m" || operation["baseHost"] != "127.0.0.1" {
				t.Fatalf("%s: unexpected operation model/baseHost: %#v", tc.name, operation)
			}
			if operation["totalTokens"] != float64(0) || operation["durationMs"].(float64) < 0 {
				t.Fatalf("%s: unexpected operation tokens/duration: %#v", tc.name, operation)
			}
			for _, banned := range []string{secret, "系统提示-勿审计-failure", "正文-勿审计-failure", server.URL, "/v1", "Bearer"} {
				if strings.Contains(rawAudit, banned) {
					t.Fatalf("%s: audit trail leaked %q: %s", tc.name, banned, rawAudit)
				}
			}
		})
	}
}

func TestAIChatHonorsAppContext(t *testing.T) {
	root := setupAIAuditDir(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeAICompletion(w, "m", "should not be reached", 1, 1, 2)
	}))
	defer server.Close()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	const secret = "sk-app-secret-cancel"
	started := time.Now()
	result, err := (&App{ctx: ctx}).AIChat(AIChatRequest{
		BaseURL:  server.URL,
		APIKey:   secret,
		Model:    "m",
		Messages: []AIChatMessage{{Role: "user", Content: "hi"}},
	})
	elapsed := time.Since(started)
	if err == nil {
		t.Fatal("expected canceled app context to fail the call")
	}
	if !strings.Contains(err.Error(), "取消") {
		t.Fatalf("error = %q, want cancellation message", err.Error())
	}
	if strings.Contains(err.Error(), secret) {
		t.Fatalf("error leaked API key: %v", err)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("canceled call took too long: %s", elapsed)
	}
	if !isZeroAIChatResult(result) {
		t.Fatalf("failed call must return zero result, got %+v", result)
	}

	rawAudit := readAIAuditRaw(t, root)
	events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_chat")
	if len(events) != 1 {
		t.Fatalf("ai_chat audit events = %d, want 1", len(events))
	}
	event := events[0]
	if event["result"] != "failure" || event["label"] != "AI 对话失败" {
		t.Fatalf("unexpected audit result/label: %#v", event)
	}
	errText, _ := event["error"].(string)
	if !strings.Contains(errText, "取消") || strings.Contains(rawAudit, secret) {
		t.Fatalf("unexpected audit error: %q", errText)
	}
	operation := aiEventOperation(t, event)
	if operation["baseHost"] != "127.0.0.1" || operation["totalTokens"] != float64(0) {
		t.Fatalf("unexpected operation: %#v", operation)
	}
}

func TestAIChatJSONContract(t *testing.T) {
	raw := `{"baseUrl":"https://relay.example.com/v1","apiKey":"sk-contract","model":"m","apiFormat":"openai-responses","permissionMode":"full","reasoningEffort":"xhigh","purpose":"title","systemPrompt":"s","temperature":0.2,"maxTokens":2048,"messages":[{"role":"user","content":"hi"}]}`
	var req AIChatRequest
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		t.Fatalf("unmarshal AIChatRequest: %v", err)
	}
	if req.BaseURL != "https://relay.example.com/v1" || req.APIKey != "sk-contract" || req.Model != "m" || req.SystemPrompt != "s" {
		t.Fatalf("unexpected decoded request fields: %+v", req)
	}
	if req.APIFormat != "openai-responses" {
		t.Fatalf("decoded apiFormat = %q, want openai-responses", req.APIFormat)
	}
	if req.PermissionMode != "full" {
		t.Fatalf("decoded permissionMode = %q, want full", req.PermissionMode)
	}
	if req.ReasoningEffort != "xhigh" {
		t.Fatalf("decoded reasoningEffort = %q, want xhigh", req.ReasoningEffort)
	}
	if req.Purpose != "title" {
		t.Fatalf("decoded purpose = %q, want title", req.Purpose)
	}
	if req.Temperature != 0.2 || req.MaxTokens != 2048 || len(req.Messages) != 1 || req.Messages[0].Role != "user" || req.Messages[0].Content != "hi" {
		t.Fatalf("unexpected decoded request values: %+v", req)
	}

	encoded, err := json.Marshal(AIChatRequest{
		BaseURL:         "https://relay.example.com/v1",
		APIKey:          "sk-contract",
		Model:           "m",
		APIFormat:       "openai-responses",
		PermissionMode:  "readonly",
		ReasoningEffort: "xhigh",
		SystemPrompt:    "s",
		Temperature:     0.2,
		MaxTokens:       2048,
		Messages:        []AIChatMessage{{Role: "user", Content: "hi"}},
	})
	if err != nil {
		t.Fatalf("marshal AIChatRequest: %v", err)
	}
	var requestObject map[string]any
	if err := json.Unmarshal(encoded, &requestObject); err != nil {
		t.Fatalf("unmarshal encoded request: %v", err)
	}
	wantRequestKeys := []string{"baseUrl", "apiKey", "model", "apiFormat", "permissionMode", "reasoningEffort", "systemPrompt", "temperature", "maxTokens", "messages"}
	if len(requestObject) != len(wantRequestKeys) {
		t.Fatalf("request JSON keys = %v, want exactly %v", requestObject, wantRequestKeys)
	}
	for _, key := range wantRequestKeys {
		if _, ok := requestObject[key]; !ok {
			t.Fatalf("request JSON missing %q: %v", key, requestObject)
		}
	}
	if _, ok := requestObject["purpose"]; ok {
		t.Fatalf("empty purpose must be omitted from request JSON: %v", requestObject)
	}
	messageObject, ok := requestObject["messages"].([]any)[0].(map[string]any)
	if !ok || len(messageObject) != 2 || messageObject["role"] != "user" || messageObject["content"] != "hi" {
		t.Fatalf("unexpected message JSON: %#v", requestObject["messages"])
	}

	titleEncoded, err := json.Marshal(AIChatRequest{
		BaseURL:  "https://relay.example.com/v1",
		Model:    "m",
		Purpose:  "title",
		Messages: []AIChatMessage{{Role: "user", Content: "hi"}},
	})
	if err != nil {
		t.Fatalf("marshal AIChatRequest with purpose: %v", err)
	}
	var titleObject map[string]any
	if err := json.Unmarshal(titleEncoded, &titleObject); err != nil {
		t.Fatalf("unmarshal encoded request with purpose: %v", err)
	}
	if titleObject["purpose"] != "title" {
		t.Fatalf("request JSON purpose = %v, want title; object=%v", titleObject["purpose"], titleObject)
	}

	resultEncoded, err := json.Marshal(AIChatResult{
		Content:          "c",
		ReasoningContent: "r",
		Model:            "m",
		DurationMs:       12,
		PromptTokens:     1,
		CompletionTokens: 2,
		TotalTokens:      3,
	})
	if err != nil {
		t.Fatalf("marshal AIChatResult: %v", err)
	}
	var resultObject map[string]any
	if err := json.Unmarshal(resultEncoded, &resultObject); err != nil {
		t.Fatalf("unmarshal encoded result: %v", err)
	}
	wantResultKeys := []string{"content", "reasoningContent", "model", "durationMs", "promptTokens", "completionTokens", "totalTokens"}
	if len(resultObject) != len(wantResultKeys) {
		t.Fatalf("result JSON keys = %v, want exactly %v", resultObject, wantResultKeys)
	}
	for _, key := range wantResultKeys {
		if _, ok := resultObject[key]; !ok {
			t.Fatalf("result JSON missing %q: %v", key, resultObject)
		}
	}
	if resultObject["reasoningContent"] != "r" {
		t.Fatalf("result reasoningContent = %v, want r", resultObject["reasoningContent"])
	}
}

type appResponsesContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type appResponsesItem struct {
	Role    string                `json:"role"`
	Content []appResponsesContent `json:"content"`
}

type appResponsesRequest struct {
	Model           string             `json:"model"`
	Input           []appResponsesItem `json:"input"`
	Instructions    *string            `json:"instructions"`
	MaxOutputTokens *int               `json:"max_output_tokens"`
	Stream          *bool              `json:"stream"`
}

type appAnthropicRequest struct {
	Model       string          `json:"model"`
	MaxTokens   *int            `json:"max_tokens"`
	Temperature *float64        `json:"temperature"`
	System      *string         `json:"system"`
	Messages    []aiWireMessage `json:"messages"`
}

func writeAppResponsesSuccess(w http.ResponseWriter, model, content string, inputTokens, outputTokens, totalTokens int) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"model": model,
		"output": []any{
			map[string]any{
				"type": "message",
				"role": "assistant",
				"content": []any{
					map[string]any{"type": "output_text", "text": content},
				},
			},
		},
		"usage": map[string]any{
			"input_tokens":  inputTokens,
			"output_tokens": outputTokens,
			"total_tokens":  totalTokens,
		},
	})
}

func writeAppAnthropicSuccess(w http.ResponseWriter, model, content string, inputTokens, outputTokens int) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"type":  "message",
		"role":  "assistant",
		"model": model,
		"content": []any{
			map[string]any{"type": "text", "text": content},
		},
		"usage": map[string]any{
			"input_tokens":  inputTokens,
			"output_tokens": outputTokens,
		},
	})
}

func TestAIChatResponsesFormatForwardedAndAudited(t *testing.T) {
	root := setupAIAuditDir(t)
	type captured struct {
		method      string
		path        string
		contentType string
		auth        string
		xAPIKey     string
		raw         map[string]any
		body        appResponsesRequest
	}
	capturedCh := make(chan captured, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		var raw map[string]any
		var body appResponsesRequest
		_ = json.Unmarshal(payload, &raw)
		_ = json.Unmarshal(payload, &body)
		capturedCh <- captured{
			method:      r.Method,
			path:        r.URL.Path,
			contentType: r.Header.Get("Content-Type"),
			auth:        r.Header.Get("Authorization"),
			xAPIKey:     r.Header.Get("x-api-key"),
			raw:         raw,
			body:        body,
		}
		writeAppResponsesSuccess(w, "responses-model-2026", "这是 responses 回复", 10, 5, 15)
	}))
	defer server.Close()

	const secret = "sk-app-responses-secret-123"
	const systemPrompt = "系统提示词-responses-不要写入审计"
	const userContent = "用户消息-responses-不要写入审计"
	result, err := (&App{}).AIChat(AIChatRequest{
		BaseURL:      server.URL + "/v1/",
		APIKey:       secret,
		Model:        "responses-model",
		APIFormat:    " OpenAI-Responses ",
		SystemPrompt: systemPrompt,
		Temperature:  0.7,
		MaxTokens:    512,
		Messages: []AIChatMessage{
			{Role: "user", Content: userContent},
			{Role: "assistant", Content: "上一条回复-responses-不要写入审计"},
			{Role: "user", Content: "继续-responses-不要写入审计"},
		},
	})
	if err != nil {
		t.Fatalf("AIChat returned error: %v", err)
	}

	got := <-capturedCh
	if got.method != http.MethodPost || got.path != "/v1/responses" {
		t.Fatalf("method/path = %s %s, want POST /v1/responses", got.method, got.path)
	}
	if !strings.HasPrefix(got.contentType, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", got.contentType)
	}
	if got.auth != "Bearer "+secret {
		t.Fatalf("Authorization = %q, want Bearer key", got.auth)
	}
	if got.xAPIKey != "" {
		t.Fatalf("responses request must not send x-api-key, got %q", got.xAPIKey)
	}
	if got.body.Model != "responses-model" {
		t.Fatalf("model = %q, want responses-model", got.body.Model)
	}
	if got.body.Instructions == nil || *got.body.Instructions != systemPrompt {
		t.Fatalf("instructions = %v, want system prompt", got.body.Instructions)
	}
	wantInput := []appResponsesItem{
		{Role: "user", Content: []appResponsesContent{{Type: "input_text", Text: userContent}}},
		{Role: "assistant", Content: []appResponsesContent{{Type: "output_text", Text: "上一条回复-responses-不要写入审计"}}},
		{Role: "user", Content: []appResponsesContent{{Type: "input_text", Text: "继续-responses-不要写入审计"}}},
	}
	if len(got.body.Input) != len(wantInput) {
		t.Fatalf("input = %#v, want %#v", got.body.Input, wantInput)
	}
	for i := range wantInput {
		if got.body.Input[i].Role != wantInput[i].Role || len(got.body.Input[i].Content) != 1 || got.body.Input[i].Content[0] != wantInput[i].Content[0] {
			t.Fatalf("input[%d] = %#v, want %#v", i, got.body.Input[i], wantInput[i])
		}
	}
	if got.body.MaxOutputTokens == nil || *got.body.MaxOutputTokens != 512 {
		t.Fatalf("max_output_tokens = %v, want 512 present", got.body.MaxOutputTokens)
	}
	if got.body.Stream == nil || *got.body.Stream {
		t.Fatalf("stream = %v, want false present", got.body.Stream)
	}
	if _, ok := got.raw["temperature"]; ok {
		t.Fatalf("responses request must not send temperature: %v", got.raw)
	}
	if len(got.raw) != 5 {
		t.Fatalf("request body keys = %v, want model/input/instructions/max_output_tokens/stream", got.raw)
	}

	if result.Content != "这是 responses 回复" || result.Model != "responses-model-2026" {
		t.Fatalf("result content/model = %q / %q", result.Content, result.Model)
	}
	if result.DurationMs < 0 || result.PromptTokens != 10 || result.CompletionTokens != 5 || result.TotalTokens != 15 {
		t.Fatalf("unexpected result: %+v", result)
	}

	rawAudit := readAIAuditRaw(t, root)
	events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_chat")
	if len(events) != 1 {
		t.Fatalf("ai_chat audit events = %d, want 1; raw=%s", len(events), rawAudit)
	}
	event := events[0]
	if event["result"] != "success" || event["label"] != "AI 对话" {
		t.Fatalf("unexpected audit result/label: %#v", event)
	}
	operation := aiEventOperation(t, event)
	if operation["model"] != "responses-model" || operation["baseHost"] != "127.0.0.1" {
		t.Fatalf("unexpected operation model/baseHost: %#v", operation)
	}
	if operation["apiFormat"] != "openai-responses" {
		t.Fatalf("operation apiFormat = %v, want normalized openai-responses", operation["apiFormat"])
	}
	if operation["totalTokens"] != float64(15) {
		t.Fatalf("operation totalTokens = %v, want 15", operation["totalTokens"])
	}
	for _, banned := range []string{secret, systemPrompt, userContent, "不要写入审计", server.URL, "/v1/responses", "/v1/", "Bearer", "instructions", "max_output_tokens"} {
		if strings.Contains(rawAudit, banned) {
			t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
		}
	}
}

func TestAIChatAnthropicFormatForwardedAndAudited(t *testing.T) {
	root := setupAIAuditDir(t)
	type captured struct {
		method           string
		path             string
		contentType      string
		auth             string
		xAPIKey          string
		anthropicVersion string
		raw              map[string]any
		body             appAnthropicRequest
	}
	capturedCh := make(chan captured, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		var raw map[string]any
		var body appAnthropicRequest
		_ = json.Unmarshal(payload, &raw)
		_ = json.Unmarshal(payload, &body)
		capturedCh <- captured{
			method:           r.Method,
			path:             r.URL.Path,
			contentType:      r.Header.Get("Content-Type"),
			auth:             r.Header.Get("Authorization"),
			xAPIKey:          r.Header.Get("x-api-key"),
			anthropicVersion: r.Header.Get("anthropic-version"),
			raw:              raw,
			body:             body,
		}
		writeAppAnthropicSuccess(w, "claude-model-2026", "这是 anthropic 回复", 12, 4)
	}))
	defer server.Close()

	const secret = "sk-app-anthropic-secret-123"
	const systemPrompt = "系统提示词-anthropic-不要写入审计"
	const userContent = "用户消息-anthropic-不要写入审计"
	result, err := (&App{}).AIChat(AIChatRequest{
		BaseURL:      server.URL + "/anthropic",
		APIKey:       secret,
		Model:        "claude-model",
		APIFormat:    " Anthropic ",
		SystemPrompt: systemPrompt,
		Temperature:  0.5,
		MaxTokens:    256,
		Messages: []AIChatMessage{
			{Role: "user", Content: userContent},
			{Role: "assistant", Content: "上一条回复-anthropic-不要写入审计"},
			{Role: "user", Content: "继续-anthropic-不要写入审计"},
		},
	})
	if err != nil {
		t.Fatalf("AIChat returned error: %v", err)
	}

	got := <-capturedCh
	if got.method != http.MethodPost || got.path != "/anthropic/v1/messages" {
		t.Fatalf("method/path = %s %s, want POST /anthropic/v1/messages", got.method, got.path)
	}
	if !strings.HasPrefix(got.contentType, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", got.contentType)
	}
	if got.auth != "Bearer "+secret {
		t.Fatalf("Authorization = %q, want Bearer key", got.auth)
	}
	if got.xAPIKey != secret {
		t.Fatalf("x-api-key = %q, want key", got.xAPIKey)
	}
	if got.anthropicVersion != "2023-06-01" {
		t.Fatalf("anthropic-version = %q, want 2023-06-01", got.anthropicVersion)
	}
	if got.body.Model != "claude-model" {
		t.Fatalf("model = %q, want claude-model", got.body.Model)
	}
	if got.body.MaxTokens == nil || *got.body.MaxTokens != 256 {
		t.Fatalf("max_tokens = %v, want 256 present", got.body.MaxTokens)
	}
	if got.body.Temperature == nil || *got.body.Temperature != 0.5 {
		t.Fatalf("temperature = %v, want 0.5 present", got.body.Temperature)
	}
	if got.body.System == nil || *got.body.System != systemPrompt {
		t.Fatalf("system = %v, want system prompt", got.body.System)
	}
	wantMessages := []aiWireMessage{
		{Role: "user", Content: userContent},
		{Role: "assistant", Content: "上一条回复-anthropic-不要写入审计"},
		{Role: "user", Content: "继续-anthropic-不要写入审计"},
	}
	if len(got.body.Messages) != len(wantMessages) {
		t.Fatalf("messages = %#v, want %#v", got.body.Messages, wantMessages)
	}
	for i := range wantMessages {
		if got.body.Messages[i] != wantMessages[i] {
			t.Fatalf("messages[%d] = %#v, want %#v", i, got.body.Messages[i], wantMessages[i])
		}
	}
	if len(got.raw) != 5 {
		t.Fatalf("request body keys = %v, want model/max_tokens/temperature/system/messages", got.raw)
	}
	if _, ok := got.raw["stream"]; ok {
		t.Fatalf("anthropic request must not send stream: %v", got.raw)
	}

	if result.Content != "这是 anthropic 回复" || result.Model != "claude-model-2026" {
		t.Fatalf("result content/model = %q / %q", result.Content, result.Model)
	}
	if result.DurationMs < 0 || result.PromptTokens != 12 || result.CompletionTokens != 4 || result.TotalTokens != 16 {
		t.Fatalf("unexpected result: %+v", result)
	}

	rawAudit := readAIAuditRaw(t, root)
	events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_chat")
	if len(events) != 1 {
		t.Fatalf("ai_chat audit events = %d, want 1; raw=%s", len(events), rawAudit)
	}
	event := events[0]
	if event["result"] != "success" || event["label"] != "AI 对话" {
		t.Fatalf("unexpected audit result/label: %#v", event)
	}
	operation := aiEventOperation(t, event)
	if operation["model"] != "claude-model" || operation["baseHost"] != "127.0.0.1" {
		t.Fatalf("unexpected operation model/baseHost: %#v", operation)
	}
	if operation["apiFormat"] != "anthropic" {
		t.Fatalf("operation apiFormat = %v, want normalized anthropic", operation["apiFormat"])
	}
	if operation["totalTokens"] != float64(16) {
		t.Fatalf("operation totalTokens = %v, want 16", operation["totalTokens"])
	}
	for _, banned := range []string{secret, systemPrompt, userContent, "不要写入审计", server.URL, "/anthropic", "Bearer", "x-api-key", "anthropic-version"} {
		if strings.Contains(rawAudit, banned) {
			t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
		}
	}
}

func TestAITestConnectionProbesAllProtocols(t *testing.T) {
	cases := []struct {
		name         string
		format       string
		baseSuffix   string
		wantPath     string
		systemPrompt string
	}{
		{
			name:       "responses without system prompt",
			format:     " openai-responses ",
			baseSuffix: "/v1",
			wantPath:   "/v1/responses",
		},
		{
			name:         "responses with system prompt",
			format:       "OpenAI-Responses",
			baseSuffix:   "/anthropic",
			wantPath:     "/anthropic/responses",
			systemPrompt: "只回复 pong-responses-系统提示-勿审计",
		},
		{
			name:       "anthropic without system prompt",
			format:     " Anthropic ",
			baseSuffix: "/v1",
			wantPath:   "/v1/messages",
		},
		{
			name:         "anthropic with system prompt",
			format:       "anthropic",
			baseSuffix:   "/anthropic",
			wantPath:     "/anthropic/v1/messages",
			systemPrompt: "只回复 pong-anthropic-系统提示-勿审计",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			type captured struct {
				method      string
				path        string
				contentType string
				auth        string
				xAPIKey     string
				raw         map[string]any
			}
			capturedCh := make(chan captured, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				payload, _ := io.ReadAll(r.Body)
				var raw map[string]any
				_ = json.Unmarshal(payload, &raw)
				capturedCh <- captured{
					method:      r.Method,
					path:        r.URL.Path,
					contentType: r.Header.Get("Content-Type"),
					auth:        r.Header.Get("Authorization"),
					xAPIKey:     r.Header.Get("x-api-key"),
					raw:         raw,
				}
				switch ai.NormalizeAPIFormat(tc.format) {
				case ai.APIFormatOpenAIResponses:
					writeAppResponsesSuccess(w, "probe-model-2026", "pong", 5, 1, 6)
				case ai.APIFormatAnthropic:
					writeAppAnthropicSuccess(w, "probe-model-2026", "pong", 5, 1)
				default:
					writeAICompletion(w, "probe-model-2026", "pong", 5, 1, 6)
				}
			}))
			defer server.Close()

			const secret = "sk-app-secret-probe-protocols"
			result, err := (&App{}).AITestConnection(AIChatRequest{
				BaseURL:      server.URL + tc.baseSuffix,
				APIKey:       secret,
				Model:        "probe-model",
				APIFormat:    tc.format,
				SystemPrompt: tc.systemPrompt,
				Temperature:  0.3,
				MaxTokens:    4096,
				Messages:     []AIChatMessage{{Role: "user", Content: "不应发送-忽略"}},
			})
			if err != nil {
				t.Fatalf("AITestConnection returned error: %v", err)
			}

			got := <-capturedCh
			if got.method != http.MethodPost || got.path != tc.wantPath {
				t.Fatalf("method/path = %s %s, want POST %s", got.method, got.path, tc.wantPath)
			}
			if !strings.HasPrefix(got.contentType, "application/json") {
				t.Fatalf("Content-Type = %q, want application/json", got.contentType)
			}
			if got.auth != "Bearer "+secret {
				t.Fatalf("Authorization = %q, want Bearer key", got.auth)
			}

			switch ai.NormalizeAPIFormat(tc.format) {
			case ai.APIFormatOpenAIResponses:
				if got.xAPIKey != "" {
					t.Fatalf("responses probe must not send x-api-key: %q", got.xAPIKey)
				}
				payload, _ := json.Marshal(got.raw)
				var rawBody appResponsesRequest
				if err := json.Unmarshal(payload, &rawBody); err != nil {
					t.Fatalf("decode responses probe: %v", err)
				}
				if rawBody.Model != "probe-model" {
					t.Fatalf("model = %q, want probe-model", rawBody.Model)
				}
				if rawBody.MaxOutputTokens == nil || *rawBody.MaxOutputTokens != 16 {
					t.Fatalf("max_output_tokens = %v, want fixed probe value 16", rawBody.MaxOutputTokens)
				}
				if rawBody.Stream == nil || *rawBody.Stream {
					t.Fatalf("stream = %v, want false present", rawBody.Stream)
				}
				if tc.systemPrompt == "" {
					if rawBody.Instructions != nil {
						t.Fatalf("instructions must be omitted without system prompt, got %q", *rawBody.Instructions)
					}
				} else if rawBody.Instructions == nil || *rawBody.Instructions != tc.systemPrompt {
					t.Fatalf("instructions = %v, want %q", rawBody.Instructions, tc.systemPrompt)
				}
				wantInput := []appResponsesItem{{Role: "user", Content: []appResponsesContent{{Type: "input_text", Text: "ping"}}}}
				if len(rawBody.Input) != len(wantInput) || rawBody.Input[0].Role != wantInput[0].Role || len(rawBody.Input[0].Content) != 1 || rawBody.Input[0].Content[0] != wantInput[0].Content[0] {
					t.Fatalf("probe input = %#v, want only user ping", rawBody.Input)
				}
				if _, ok := got.raw["temperature"]; ok {
					t.Fatalf("responses probe must not send temperature: %v", got.raw)
				}
			case ai.APIFormatAnthropic:
				if got.xAPIKey != secret {
					t.Fatalf("x-api-key = %q, want key", got.xAPIKey)
				}
				payload, _ := json.Marshal(got.raw)
				var rawBody appAnthropicRequest
				if err := json.Unmarshal(payload, &rawBody); err != nil {
					t.Fatalf("decode anthropic probe: %v", err)
				}
				if rawBody.Model != "probe-model" {
					t.Fatalf("model = %q, want probe-model", rawBody.Model)
				}
				if rawBody.MaxTokens == nil || *rawBody.MaxTokens != 16 {
					t.Fatalf("max_tokens = %v, want fixed probe value 16", rawBody.MaxTokens)
				}
				if rawBody.Temperature == nil || *rawBody.Temperature != 0.3 {
					t.Fatalf("temperature = %v, want 0.3 present", rawBody.Temperature)
				}
				if tc.systemPrompt == "" {
					if _, ok := got.raw["system"]; ok {
						t.Fatalf("system must be omitted without system prompt: %v", got.raw)
					}
				} else if rawBody.System == nil || *rawBody.System != tc.systemPrompt {
					t.Fatalf("system = %v, want %q", rawBody.System, tc.systemPrompt)
				}
				wantMessages := []aiWireMessage{{Role: "user", Content: "ping"}}
				if len(rawBody.Messages) != 1 || rawBody.Messages[0] != wantMessages[0] {
					t.Fatalf("probe messages = %#v, want only user ping", rawBody.Messages)
				}
			default:
				t.Fatalf("unexpected format %q", tc.format)
			}

			if result.Content != "pong" || result.Model != "probe-model-2026" {
				t.Fatalf("result content/model = %q / %q", result.Content, result.Model)
			}
			if result.DurationMs < 0 || result.PromptTokens != 5 || result.CompletionTokens != 1 || result.TotalTokens != 6 {
				t.Fatalf("unexpected result: %+v", result)
			}

			rawAudit := readAIAuditRaw(t, root)
			events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_test")
			if len(events) != 1 {
				t.Fatalf("ai_test audit events = %d, want 1; raw=%s", len(events), rawAudit)
			}
			event := events[0]
			if event["result"] != "success" || event["label"] != "AI 连接测试" {
				t.Fatalf("unexpected audit result/label: %#v", event)
			}
			operation := aiEventOperation(t, event)
			if operation["apiFormat"] != ai.NormalizeAPIFormat(tc.format) {
				t.Fatalf("operation apiFormat = %v, want %q", operation["apiFormat"], ai.NormalizeAPIFormat(tc.format))
			}
			if operation["model"] != "probe-model" || operation["totalTokens"] != float64(6) {
				t.Fatalf("unexpected operation: %#v", operation)
			}
			for _, banned := range []string{secret, tc.systemPrompt, "ping", "不应发送-忽略", server.URL, tc.baseSuffix, "Bearer", "x-api-key"} {
				if banned != "" && strings.Contains(rawAudit, banned) {
					t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
				}
			}
		})
	}
}

func TestAIChatUnknownFormatRejectedAuditedWithoutSecrets(t *testing.T) {
	root := setupAIAuditDir(t)
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		writeAICompletion(w, "m", "unexpected", 1, 1, 2)
	}))
	defer server.Close()

	const secret = "sk-app-secret-unknown-format"
	result, err := (&App{}).AIChat(AIChatRequest{
		BaseURL:   server.URL + "/v1?token=" + secret,
		APIKey:    secret,
		Model:     "m",
		APIFormat: " Gemini ",
		Messages:  []AIChatMessage{{Role: "user", Content: "正文-勿审计-unknown"}},
	})
	if err == nil {
		t.Fatal("expected unsupported APIFormat error")
	}
	if !strings.Contains(err.Error(), "不支持") || !strings.Contains(err.Error(), "API 格式") {
		t.Fatalf("error = %q, want explicit unsupported format message", err.Error())
	}
	for _, banned := range []string{secret, "token="} {
		if strings.Contains(err.Error(), banned) {
			t.Fatalf("error leaked %q: %v", banned, err)
		}
	}
	if !isZeroAIChatResult(result) {
		t.Fatalf("failed call must return zero result, got %+v", result)
	}
	if hits.Load() != 0 {
		t.Fatalf("invalid format must not reach network, hits=%d", hits.Load())
	}

	rawAudit := readAIAuditRaw(t, root)
	events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_chat")
	if len(events) != 1 {
		t.Fatalf("ai_chat audit events = %d, want 1; raw=%s", len(events), rawAudit)
	}
	event := events[0]
	if event["result"] != "failure" || event["label"] != "AI 对话失败" {
		t.Fatalf("unexpected audit result/label: %#v", event)
	}
	operation := aiEventOperation(t, event)
	if operation["apiFormat"] != "gemini" {
		t.Fatalf("operation apiFormat = %v, want normalized gemini", operation["apiFormat"])
	}
	for _, banned := range []string{secret, "token=", "正文-勿审计-unknown", server.URL, "Bearer"} {
		if strings.Contains(rawAudit, banned) {
			t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
		}
	}
}

func TestAIChatPermissionModeDefaultsReadonlyAndFullAudited(t *testing.T) {
	root := setupAIAuditDir(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeAICompletion(w, "m", "ok", 1, 1, 2)
	}))
	defer server.Close()

	for _, tc := range []struct {
		raw  string
		want string
	}{
		{"", "readonly"},
		{"readonly", "readonly"},
		{" Full ", "full"},
	} {
		result, err := (&App{}).AIChat(AIChatRequest{
			BaseURL:        server.URL + "/v1",
			Model:          "m",
			PermissionMode: tc.raw,
			Messages:       []AIChatMessage{{Role: "user", Content: "hi"}},
		})
		if err != nil || result.Content != "ok" {
			t.Fatalf("permission %q: result=%+v err=%v", tc.raw, result, err)
		}
	}
	events := aiAuditEventsOfKind(parseAIAuditEvents(t, readAIAuditRaw(t, root)), "ai_chat")
	if len(events) != 3 {
		t.Fatalf("ai_chat audit events = %d, want 3", len(events))
	}
	for i, want := range []string{"readonly", "readonly", "full"} {
		if got := aiEventOperation(t, events[i])["permissionMode"]; got != want {
			t.Fatalf("event %d permissionMode = %v, want %s", i, got, want)
		}
	}
}

func TestAIChatInvalidPermissionModeRejectedWithoutNetwork(t *testing.T) {
	root := setupAIAuditDir(t)
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		writeAICompletion(w, "m", "unexpected", 1, 1, 2)
	}))
	defer server.Close()

	const secret = "sk-app-secret-invalid-permission"
	result, err := (&App{}).AIChat(AIChatRequest{
		BaseURL:        server.URL + "/v1",
		APIKey:         secret,
		Model:          "m",
		PermissionMode: "admin",
		Messages:       []AIChatMessage{{Role: "user", Content: "正文-勿审计-permission"}},
	})
	if err == nil || !strings.Contains(err.Error(), "permissionMode") {
		t.Fatalf("error = %v, want explicit permissionMode validation error", err)
	}
	if strings.Contains(err.Error(), secret) {
		t.Fatalf("error leaked API key: %v", err)
	}
	if !isZeroAIChatResult(result) || hits.Load() != 0 {
		t.Fatalf("invalid permission must not reach network: result=%+v hits=%d", result, hits.Load())
	}
	rawAudit := readAIAuditRaw(t, root)
	events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_chat")
	if len(events) != 1 || events[0]["result"] != "failure" {
		t.Fatalf("unexpected audit events: %#v", events)
	}
	operation := aiEventOperation(t, events[0])
	if operation["permissionMode"] != "invalid" {
		t.Fatalf("permissionMode audit = %v, want invalid", operation["permissionMode"])
	}
	for _, banned := range []string{secret, "admin", "正文-勿审计-permission", server.URL} {
		if strings.Contains(rawAudit, banned) {
			t.Fatalf("audit leaked %q: %s", banned, rawAudit)
		}
	}
}

func TestAIChatReasoningEffortForwardedAndAudited(t *testing.T) {
	cases := []struct {
		name             string
		apiFormat        string
		reasoningInput   string
		wantAudit        string
		maxTokens        int
		temperature      float64
		wantPath         string
		chatEffort       string
		responsesEffort  string
		wantThinking     bool
		wantBudget       int
		anthropicWantMax int
	}{
		{
			name:             "chat default empty omits reasoning_effort",
			apiFormat:        "",
			reasoningInput:   "",
			wantAudit:        "",
			maxTokens:        128,
			temperature:      0.7,
			wantPath:         "/v1/chat/completions",
			anthropicWantMax: 0,
		},
		{
			name:             "chat whitespace omits reasoning_effort",
			apiFormat:        ai.APIFormatOpenAIChat,
			reasoningInput:   "   ",
			wantAudit:        "",
			maxTokens:        128,
			temperature:      0.7,
			wantPath:         "/v1/chat/completions",
			anthropicWantMax: 0,
		},
		{
			name:             "chat xhigh raw with trim preserving case",
			apiFormat:        ai.APIFormatOpenAIChat,
			reasoningInput:   " XHIGH ",
			wantAudit:        "XHIGH",
			maxTokens:        128,
			temperature:      0.7,
			wantPath:         "/v1/chat/completions",
			chatEffort:       "XHIGH",
			anthropicWantMax: 0,
		},
		{
			name:             "chat custom level raw",
			apiFormat:        ai.APIFormatOpenAIChat,
			reasoningInput:   "custom-level",
			wantAudit:        "custom-level",
			maxTokens:        128,
			temperature:      0.2,
			wantPath:         "/v1/chat/completions",
			chatEffort:       "custom-level",
			anthropicWantMax: 0,
		},
		{
			name:             "chat off sent raw",
			apiFormat:        ai.APIFormatOpenAIChat,
			reasoningInput:   "off",
			wantAudit:        "off",
			maxTokens:        128,
			temperature:      0.7,
			wantPath:         "/v1/chat/completions",
			chatEffort:       "off",
			anthropicWantMax: 0,
		},
		{
			name:             "responses default empty omits reasoning",
			apiFormat:        ai.APIFormatOpenAIResponses,
			reasoningInput:   "",
			wantAudit:        "",
			maxTokens:        512,
			temperature:      0.7,
			wantPath:         "/v1/responses",
			anthropicWantMax: 0,
		},
		{
			name:             "responses xhigh raw",
			apiFormat:        ai.APIFormatOpenAIResponses,
			reasoningInput:   " xhigh ",
			wantAudit:        "xhigh",
			maxTokens:        512,
			temperature:      0.7,
			wantPath:         "/v1/responses",
			responsesEffort:  "xhigh",
			anthropicWantMax: 0,
		},
		{
			name:             "responses custom level raw",
			apiFormat:        ai.APIFormatOpenAIResponses,
			reasoningInput:   "custom-level",
			wantAudit:        "custom-level",
			maxTokens:        512,
			temperature:      0.2,
			wantPath:         "/v1/responses",
			responsesEffort:  "custom-level",
			anthropicWantMax: 0,
		},
		{
			name:             "responses none sent raw",
			apiFormat:        ai.APIFormatOpenAIResponses,
			reasoningInput:   "none",
			wantAudit:        "none",
			maxTokens:        512,
			temperature:      0.7,
			wantPath:         "/v1/responses",
			responsesEffort:  "none",
			anthropicWantMax: 0,
		},
		{
			name:             "anthropic default empty keeps temperature",
			apiFormat:        ai.APIFormatAnthropic,
			reasoningInput:   "",
			wantAudit:        "",
			maxTokens:        512,
			temperature:      0.7,
			wantPath:         "/anthropic/v1/messages",
			anthropicWantMax: 512,
		},
		{
			name:             "anthropic uppercase OFF keeps temperature",
			apiFormat:        ai.APIFormatAnthropic,
			reasoningInput:   " OFF ",
			wantAudit:        "OFF",
			maxTokens:        512,
			temperature:      0.4,
			wantPath:         "/anthropic/v1/messages",
			anthropicWantMax: 512,
		},
		{
			name:             "anthropic none keeps temperature",
			apiFormat:        ai.APIFormatAnthropic,
			reasoningInput:   "none",
			wantAudit:        "none",
			maxTokens:        512,
			temperature:      0.7,
			wantPath:         "/anthropic/v1/messages",
			anthropicWantMax: 512,
		},
		{
			name:             "anthropic custom xhigh with default max tokens enables thinking",
			apiFormat:        ai.APIFormatAnthropic,
			reasoningInput:   "xhigh",
			wantAudit:        "xhigh",
			maxTokens:        0,
			temperature:      0.7,
			wantPath:         "/anthropic/v1/messages",
			wantThinking:     true,
			wantBudget:       1024,
			anthropicWantMax: 2048,
		},
		{
			name:             "anthropic custom level with large max tokens enables thinking",
			apiFormat:        ai.APIFormatAnthropic,
			reasoningInput:   " custom-level ",
			wantAudit:        "custom-level",
			maxTokens:        4096,
			temperature:      0.2,
			wantPath:         "/anthropic/v1/messages",
			wantThinking:     true,
			wantBudget:       1024,
			anthropicWantMax: 4096,
		},
		{
			name:             "anthropic custom level degrades below threshold",
			apiFormat:        ai.APIFormatAnthropic,
			reasoningInput:   "custom-level",
			wantAudit:        "custom-level",
			maxTokens:        2047,
			temperature:      0.6,
			wantPath:         "/anthropic/v1/messages",
			anthropicWantMax: 2047,
		},
		{
			name:             "anthropic custom level degrades with zero temperature",
			apiFormat:        ai.APIFormatAnthropic,
			reasoningInput:   "custom-level",
			wantAudit:        "custom-level",
			maxTokens:        1024,
			temperature:      0,
			wantPath:         "/anthropic/v1/messages",
			anthropicWantMax: 1024,
		},
		{
			name:             "anthropic numeric effort uses budget in range",
			apiFormat:        ai.APIFormatAnthropic,
			reasoningInput:   " 3000 ",
			wantAudit:        "3000",
			maxTokens:        4096,
			temperature:      0.7,
			wantPath:         "/anthropic/v1/messages",
			wantThinking:     true,
			wantBudget:       3000,
			anthropicWantMax: 4096,
		},
		{
			name:             "anthropic numeric budget equal max falls back to 1024",
			apiFormat:        ai.APIFormatAnthropic,
			reasoningInput:   "2048",
			wantAudit:        "2048",
			maxTokens:        2048,
			temperature:      0.7,
			wantPath:         "/anthropic/v1/messages",
			wantThinking:     true,
			wantBudget:       1024,
			anthropicWantMax: 2048,
		},
		{
			name:             "anthropic numeric effort with short max tokens degrades",
			apiFormat:        ai.APIFormatAnthropic,
			reasoningInput:   "2048",
			wantAudit:        "2048",
			maxTokens:        1500,
			temperature:      0.7,
			wantPath:         "/anthropic/v1/messages",
			anthropicWantMax: 1500,
		},
		{
			name:             "anthropic numeric effort in range below 2048 max tokens",
			apiFormat:        ai.APIFormatAnthropic,
			reasoningInput:   "1200",
			wantAudit:        "1200",
			maxTokens:        1500,
			temperature:      0.7,
			wantPath:         "/anthropic/v1/messages",
			wantThinking:     true,
			wantBudget:       1200,
			anthropicWantMax: 1500,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			type captured struct {
				path string
				raw  map[string]any
			}
			capturedCh := make(chan captured, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				payload, _ := io.ReadAll(r.Body)
				var raw map[string]any
				_ = json.Unmarshal(payload, &raw)
				capturedCh <- captured{path: r.URL.Path, raw: raw}
				switch ai.NormalizeAPIFormat(tc.apiFormat) {
				case ai.APIFormatOpenAIResponses:
					writeAppResponsesSuccess(w, "resp-model", "ok", 3, 2, 5)
				case ai.APIFormatAnthropic:
					writeAppAnthropicSuccess(w, "resp-model", "ok", 3, 2)
				default:
					writeAICompletion(w, "resp-model", "ok", 3, 2, 5)
				}
			}))
			defer server.Close()

			baseSuffix := "/v1"
			if ai.NormalizeAPIFormat(tc.apiFormat) == ai.APIFormatAnthropic {
				baseSuffix = "/anthropic/v1"
			}
			const secret = "sk-app-secret-effort-123"
			const systemPrompt = "系统提示-effort-勿审计"
			const userContent = "正文-effort-勿审计"
			result, err := (&App{}).AIChat(AIChatRequest{
				BaseURL:         server.URL + baseSuffix,
				APIKey:          secret,
				Model:           "m",
				APIFormat:       tc.apiFormat,
				ReasoningEffort: tc.reasoningInput,
				SystemPrompt:    systemPrompt,
				Temperature:     tc.temperature,
				MaxTokens:       tc.maxTokens,
				Messages:        []AIChatMessage{{Role: "user", Content: userContent}},
			})
			if err != nil {
				t.Fatalf("AIChat returned error: %v", err)
			}
			got := <-capturedCh
			if got.path != tc.wantPath {
				t.Fatalf("path = %q, want %q", got.path, tc.wantPath)
			}

			switch ai.NormalizeAPIFormat(tc.apiFormat) {
			case ai.APIFormatOpenAIChat:
				wantKeys := 5
				if tc.chatEffort == "" {
					if _, ok := got.raw["reasoning_effort"]; ok {
						t.Fatalf("empty effort chat must omit reasoning_effort: %v", got.raw)
					}
				} else {
					wantKeys = 6
					if got.raw["reasoning_effort"] != tc.chatEffort {
						t.Fatalf("reasoning_effort = %v, want %q", got.raw["reasoning_effort"], tc.chatEffort)
					}
				}
				if got.raw["temperature"] != tc.temperature {
					t.Fatalf("temperature = %v, want %v", got.raw["temperature"], tc.temperature)
				}
				if got.raw["max_tokens"] != float64(tc.maxTokens) {
					t.Fatalf("max_tokens = %v, want %d", got.raw["max_tokens"], tc.maxTokens)
				}
				if len(got.raw) != wantKeys {
					t.Fatalf("chat request body keys = %v, want %d keys", got.raw, wantKeys)
				}
			case ai.APIFormatOpenAIResponses:
				wantKeys := 5
				if tc.responsesEffort == "" {
					if _, ok := got.raw["reasoning"]; ok {
						t.Fatalf("empty effort responses must omit reasoning: %v", got.raw)
					}
				} else {
					wantKeys = 6
					reasoning, ok := got.raw["reasoning"].(map[string]any)
					if !ok || len(reasoning) != 2 || reasoning["effort"] != tc.responsesEffort || reasoning["summary"] != "auto" {
						t.Fatalf("reasoning = %v, want {effort:%q,summary:auto}", got.raw["reasoning"], tc.responsesEffort)
					}
				}
				if _, ok := got.raw["temperature"]; ok {
					t.Fatalf("responses must never send temperature: %v", got.raw)
				}
				if got.raw["max_output_tokens"] != float64(tc.maxTokens) {
					t.Fatalf("max_output_tokens = %v, want %d", got.raw["max_output_tokens"], tc.maxTokens)
				}
				if len(got.raw) != wantKeys {
					t.Fatalf("responses request body keys = %v, want %d keys", got.raw, wantKeys)
				}
			case ai.APIFormatAnthropic:
				if got.raw["max_tokens"] != float64(tc.anthropicWantMax) {
					t.Fatalf("max_tokens = %v, want %d", got.raw["max_tokens"], tc.anthropicWantMax)
				}
				if tc.wantThinking {
					thinking, ok := got.raw["thinking"].(map[string]any)
					if !ok || len(thinking) != 2 || thinking["type"] != "enabled" || thinking["budget_tokens"] != float64(tc.wantBudget) {
						t.Fatalf("thinking = %v, want {type:enabled,budget_tokens:%d}", got.raw["thinking"], tc.wantBudget)
					}
					if _, ok := got.raw["temperature"]; ok {
						t.Fatalf("thinking request must omit temperature: %v", got.raw)
					}
				} else {
					if _, ok := got.raw["thinking"]; ok {
						t.Fatalf("non-thinking request must omit thinking: %v", got.raw)
					}
					if got.raw["temperature"] != tc.temperature {
						t.Fatalf("temperature = %v, want %v present", got.raw["temperature"], tc.temperature)
					}
				}
				if len(got.raw) != 5 {
					t.Fatalf("anthropic request body keys = %v, want exactly 5 keys", got.raw)
				}
			}
			if result.Content != "ok" || result.Model != "resp-model" {
				t.Fatalf("result content/model = %q / %q", result.Content, result.Model)
			}
			if result.DurationMs < 0 || result.PromptTokens != 3 || result.CompletionTokens != 2 || result.TotalTokens != 5 {
				t.Fatalf("unexpected result: %+v", result)
			}

			rawAudit := readAIAuditRaw(t, root)
			events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_chat")
			if len(events) != 1 {
				t.Fatalf("ai_chat audit events = %d, want 1; raw=%s", len(events), rawAudit)
			}
			event := events[0]
			if event["result"] != "success" || event["label"] != "AI 对话" {
				t.Fatalf("unexpected audit result/label: %#v", event)
			}
			operation := aiEventOperation(t, event)
			if operation["apiFormat"] != ai.NormalizeAPIFormat(tc.apiFormat) {
				t.Fatalf("operation apiFormat = %v, want %q", operation["apiFormat"], ai.NormalizeAPIFormat(tc.apiFormat))
			}
			if operation["reasoningEffort"] != tc.wantAudit {
				t.Fatalf("operation reasoningEffort = %v, want %q", operation["reasoningEffort"], tc.wantAudit)
			}
			if operation["totalTokens"] != float64(5) {
				t.Fatalf("operation totalTokens = %v, want 5", operation["totalTokens"])
			}
			for _, banned := range []string{secret, systemPrompt, userContent, "不要写入审计", server.URL, tc.wantPath, "Bearer", "reasoning_effort", "budget_tokens", "thinking"} {
				if strings.Contains(rawAudit, banned) {
					t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
				}
			}
		})
	}
}

func TestAIChatInvalidReasoningEffortRejectedWithoutNetwork(t *testing.T) {
	const secret = "sk-app-secret-invalid-effort"
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		writeAICompletion(w, "m", "unexpected", 1, 1, 2)
	}))
	defer server.Close()

	cases := []struct {
		name         string
		value        string
		bannedMarker string
	}{
		{name: "too long", value: strings.Repeat("x", ai.MaxReasoningEffortLength+1), bannedMarker: strings.Repeat("x", 8)},
		{name: "newline inside", value: "high\nmedium", bannedMarker: "high"},
		{name: "nul inside", value: "high\x00medium", bannedMarker: "high"},
		{name: "carriage return inside", value: "high\rover", bannedMarker: "high"},
		{name: "tab inside", value: "high\tmedium", bannedMarker: "high"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			before := hits.Load()
			result, err := (&App{}).AIChat(AIChatRequest{
				BaseURL:         server.URL + "/v1?token=" + secret,
				APIKey:          secret,
				Model:           "m",
				ReasoningEffort: tc.value,
				Messages:        []AIChatMessage{{Role: "user", Content: "正文-勿审计-effort"}},
			})
			if err == nil || !strings.Contains(err.Error(), "reasoningEffort") {
				t.Fatalf("error = %v, want explicit reasoningEffort validation error", err)
			}
			for _, banned := range []string{secret, "token=", tc.bannedMarker} {
				if strings.Contains(err.Error(), banned) {
					t.Fatalf("error leaked %q: %v", banned, err)
				}
			}
			if strings.ContainsAny(err.Error(), "\x00\r\t\n") {
				t.Fatalf("error echoed control characters: %q", err.Error())
			}
			if !isZeroAIChatResult(result) || hits.Load() != before {
				t.Fatalf("invalid effort must not reach network: result=%+v hits=%d", result, hits.Load())
			}

			rawAudit := readAIAuditRaw(t, root)
			events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_chat")
			if len(events) != 1 || events[0]["result"] != "failure" || events[0]["label"] != "AI 对话失败" {
				t.Fatalf("unexpected audit events: %#v", events)
			}
			operation := aiEventOperation(t, events[0])
			if operation["reasoningEffort"] != "invalid" {
				t.Fatalf("reasoningEffort audit = %v, want invalid", operation["reasoningEffort"])
			}
			for _, banned := range []string{secret, "token=", tc.bannedMarker, "正文-勿审计-effort", server.URL, "Bearer"} {
				if strings.Contains(rawAudit, banned) {
					t.Fatalf("audit leaked %q: %s", banned, rawAudit)
				}
			}
		})
	}
}

func TestAITestConnectionIgnoresReasoningEffort(t *testing.T) {
	cases := []struct {
		name       string
		format     string
		input      string
		baseSuffix string
		wantPath   string
	}{
		{
			name:       "openai-chat ignores effort",
			format:     "",
			input:      " XHIGH ",
			baseSuffix: "/v1",
			wantPath:   "/v1/chat/completions",
		},
		{
			name:       "openai-responses ignores effort",
			format:     ai.APIFormatOpenAIResponses,
			input:      "custom-level",
			baseSuffix: "/v1",
			wantPath:   "/v1/responses",
		},
		{
			name:       "anthropic ignores numeric effort",
			format:     ai.APIFormatAnthropic,
			input:      " 4096 ",
			baseSuffix: "/anthropic/v1",
			wantPath:   "/anthropic/v1/messages",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			type captured struct {
				path string
				raw  map[string]any
			}
			capturedCh := make(chan captured, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				payload, _ := io.ReadAll(r.Body)
				var raw map[string]any
				_ = json.Unmarshal(payload, &raw)
				capturedCh <- captured{path: r.URL.Path, raw: raw}
				switch ai.NormalizeAPIFormat(tc.format) {
				case ai.APIFormatOpenAIResponses:
					writeAppResponsesSuccess(w, "probe-model-2026", "pong", 5, 1, 6)
				case ai.APIFormatAnthropic:
					writeAppAnthropicSuccess(w, "probe-model-2026", "pong", 5, 1)
				default:
					writeAICompletion(w, "probe-model-2026", "pong", 5, 1, 6)
				}
			}))
			defer server.Close()

			const secret = "sk-app-secret-probe-effort"
			const systemPrompt = "只回复 pong-effort-系统提示-勿审计"
			result, err := (&App{}).AITestConnection(AIChatRequest{
				BaseURL:         server.URL + tc.baseSuffix,
				APIKey:          secret,
				Model:           "probe-model",
				APIFormat:       tc.format,
				ReasoningEffort: tc.input,
				SystemPrompt:    systemPrompt,
				Temperature:     0.3,
				MaxTokens:       8192,
				Messages:        []AIChatMessage{{Role: "user", Content: "不应发送-忽略"}},
			})
			if err != nil {
				t.Fatalf("AITestConnection returned error: %v", err)
			}
			got := <-capturedCh
			if got.path != tc.wantPath {
				t.Fatalf("path = %q, want %q", got.path, tc.wantPath)
			}
			switch ai.NormalizeAPIFormat(tc.format) {
			case ai.APIFormatOpenAIChat:
				if _, ok := got.raw["reasoning_effort"]; ok {
					t.Fatalf("probe chat must omit reasoning_effort: %v", got.raw)
				}
				if got.raw["temperature"] != float64(0.3) {
					t.Fatalf("probe chat temperature = %v, want 0.3", got.raw["temperature"])
				}
				if got.raw["max_tokens"] != float64(16) {
					t.Fatalf("probe chat max_tokens = %v, want 16", got.raw["max_tokens"])
				}
			case ai.APIFormatOpenAIResponses:
				if _, ok := got.raw["reasoning"]; ok {
					t.Fatalf("probe responses must omit reasoning: %v", got.raw)
				}
				if _, ok := got.raw["temperature"]; ok {
					t.Fatalf("probe responses must omit temperature: %v", got.raw)
				}
				if got.raw["max_output_tokens"] != float64(16) {
					t.Fatalf("probe responses max_output_tokens = %v, want 16", got.raw["max_output_tokens"])
				}
			case ai.APIFormatAnthropic:
				if _, ok := got.raw["thinking"]; ok {
					t.Fatalf("probe anthropic must omit thinking: %v", got.raw)
				}
				if got.raw["temperature"] != float64(0.3) {
					t.Fatalf("probe anthropic temperature = %v, want 0.3", got.raw["temperature"])
				}
				if got.raw["max_tokens"] != float64(16) {
					t.Fatalf("probe anthropic max_tokens = %v, want 16", got.raw["max_tokens"])
				}
			}
			if result.Content != "pong" || result.Model != "probe-model-2026" || result.TotalTokens != 6 {
				t.Fatalf("unexpected result: %+v", result)
			}

			rawAudit := readAIAuditRaw(t, root)
			events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_test")
			if len(events) != 1 {
				t.Fatalf("ai_test audit events = %d, want 1; raw=%s", len(events), rawAudit)
			}
			event := events[0]
			if event["result"] != "success" || event["label"] != "AI 连接测试" {
				t.Fatalf("unexpected audit result/label: %#v", event)
			}
			operation := aiEventOperation(t, event)
			if operation["apiFormat"] != ai.NormalizeAPIFormat(tc.format) {
				t.Fatalf("operation apiFormat = %v, want %q", operation["apiFormat"], ai.NormalizeAPIFormat(tc.format))
			}
			if operation["reasoningEffort"] != "" {
				t.Fatalf("probe operation reasoningEffort = %v, want empty string", operation["reasoningEffort"])
			}
			if operation["totalTokens"] != float64(6) {
				t.Fatalf("probe operation totalTokens = %v, want 6", operation["totalTokens"])
			}
			for _, banned := range []string{secret, systemPrompt, "ping", "不应发送-忽略", server.URL, tc.baseSuffix, "Bearer", "reasoning_effort", "budget_tokens", "thinking", tc.input} {
				if banned != "" && strings.Contains(rawAudit, banned) {
					t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
				}
			}
		})
	}
}

func TestAITestConnectionIgnoresPurpose(t *testing.T) {
	const secret = "sk-probe-purpose-secret"
	cases := []struct {
		name    string
		purpose string
		fail    bool
	}{
		{name: "empty purpose", purpose: ""},
		{name: "title purpose", purpose: "title"},
		{name: "unknown purpose", purpose: "unknown-purpose"},
		{name: "title purpose on failure", purpose: "title", fail: true},
		{name: "unknown purpose on failure", purpose: "summary", fail: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			server, capturedCh := newAICaptureServer(t, func(w http.ResponseWriter) {
				if tc.fail {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusUnauthorized)
					_ = json.NewEncoder(w).Encode(map[string]any{
						"error": map[string]any{"message": "Incorrect API key provided: " + secret},
					})
					return
				}
				writeAICompletion(w, "probe-model-2026", "pong", 5, 1, 6)
			})

			result, err := (&App{}).AITestConnection(AIChatRequest{
				BaseURL:  server.URL + "/v1",
				APIKey:   secret,
				Model:    "probe-model",
				Purpose:  tc.purpose,
				Messages: []AIChatMessage{{Role: "user", Content: "不应发送-忽略"}},
			})
			got := <-capturedCh
			if got.Method != http.MethodPost || got.Path != "/v1/chat/completions" {
				t.Fatalf("method/path = %s %s, want POST /v1/chat/completions", got.Method, got.Path)
			}
			if got.Body.Model != "probe-model" {
				t.Fatalf("model = %q, want probe-model", got.Body.Model)
			}
			if got.Body.MaxTokens == nil || *got.Body.MaxTokens != 16 {
				t.Fatalf("max_tokens = %v, want fixed probe value 16", got.Body.MaxTokens)
			}
			wantMessages := []aiWireMessage{{Role: "user", Content: "ping"}}
			if !reflect.DeepEqual(got.Body.Messages, wantMessages) {
				t.Fatalf("probe messages = %#v, want %#v", got.Body.Messages, wantMessages)
			}

			if tc.fail {
				if err == nil || !strings.Contains(err.Error(), "401") {
					t.Fatalf("error = %v, want 401", err)
				}
				if strings.Contains(err.Error(), secret) {
					t.Fatalf("error leaked API key: %v", err)
				}
				if !isZeroAIChatResult(result) {
					t.Fatalf("failed probe must return zero result, got %+v", result)
				}
			} else {
				if err != nil {
					t.Fatalf("AITestConnection returned error: %v", err)
				}
				if result.Content != "pong" || result.Model != "probe-model-2026" || result.TotalTokens != 6 {
					t.Fatalf("unexpected result: %+v", result)
				}
			}

			rawAudit := readAIAuditRaw(t, root)
			events := parseAIAuditEvents(t, rawAudit)
			if len(aiAuditEventsOfKind(events, "ai_chat")) != 0 {
				t.Fatalf("AITestConnection must not write ai_chat audit: %s", rawAudit)
			}
			testEvents := aiAuditEventsOfKind(events, "ai_test")
			if len(testEvents) != 1 {
				t.Fatalf("ai_test audit events = %d, want 1; raw=%s", len(testEvents), rawAudit)
			}
			event := testEvents[0]
			if tc.fail {
				if event["result"] != "failure" || event["label"] != "AI 连接测试失败" {
					t.Fatalf("unexpected audit result/label: %#v", event)
				}
			} else if event["result"] != "success" || event["label"] != "AI 连接测试" {
				t.Fatalf("unexpected audit result/label: %#v", event)
			}
			operation := aiEventOperation(t, event)
			if operation["model"] != "probe-model" || operation["baseHost"] != "127.0.0.1" {
				t.Fatalf("unexpected operation model/baseHost: %#v", operation)
			}
			for _, banned := range []string{secret, "不应发送-忽略", "ping", server.URL, "/v1", "Bearer"} {
				if strings.Contains(rawAudit, banned) {
					t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
				}
			}
		})
	}
}

func aiListModelsOperation(t *testing.T, event map[string]any) map[string]any {
	t.Helper()
	operation, ok := event["operation"].(map[string]any)
	if !ok {
		t.Fatalf("audit event missing operation object: %#v", event)
	}
	if len(operation) != 4 {
		t.Fatalf("operation must contain only apiFormat/baseHost/count/durationMs, got %#v", operation)
	}
	for _, key := range []string{"apiFormat", "baseHost", "count", "durationMs"} {
		if _, ok := operation[key]; !ok {
			t.Fatalf("operation missing %q: %#v", key, operation)
		}
	}
	return operation
}

func TestAIListModelsSuccessAudits(t *testing.T) {
	cases := []struct {
		name        string
		inputFormat string
		wantFormat  string
		suffix      string
		wantPath    string
	}{
		{
			name:        "default format is openai-chat",
			inputFormat: "",
			wantFormat:  ai.APIFormatOpenAIChat,
			suffix:      "/v1",
			wantPath:    "/v1/models",
		},
		{
			name:        "responses format normalized",
			inputFormat: " OpenAI-Responses ",
			wantFormat:  ai.APIFormatOpenAIResponses,
			suffix:      "/v1",
			wantPath:    "/v1/models",
		},
		{
			name:        "anthropic format normalized",
			inputFormat: " Anthropic ",
			wantFormat:  ai.APIFormatAnthropic,
			suffix:      "/anthropic",
			wantPath:    "/anthropic/v1/models",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			type captured struct {
				method           string
				path             string
				auth             string
				xAPIKey          string
				anthropicVersion string
				accept           string
				bodyLen          int
			}
			capturedCh := make(chan captured, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				payload, _ := io.ReadAll(r.Body)
				capturedCh <- captured{
					method:           r.Method,
					path:             r.URL.Path,
					auth:             r.Header.Get("Authorization"),
					xAPIKey:          r.Header.Get("x-api-key"),
					anthropicVersion: r.Header.Get("anthropic-version"),
					accept:           r.Header.Get("Accept"),
					bodyLen:          len(payload),
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"data":[{"id":"model-a","name":"Model A"},{"id":"model-b"}]}`)
			}))
			defer server.Close()

			const secret = "sk-app-models-success-secret"
			result, err := (&App{}).AIListModels(AIListModelsRequest{
				BaseURL:   server.URL + tc.suffix,
				APIKey:    " " + secret + " ",
				APIFormat: tc.inputFormat,
			})
			if err != nil {
				t.Fatalf("AIListModels returned error: %v", err)
			}
			if result.Count != 2 || len(result.Models) != 2 {
				t.Fatalf("result = %+v, want 2 models", result)
			}
			wantModels := []AIModelOption{{ID: "model-a", Name: "Model A"}, {ID: "model-b", Name: "model-b"}}
			if !reflect.DeepEqual(result.Models, wantModels) {
				t.Fatalf("models = %#v, want %#v", result.Models, wantModels)
			}

			got := <-capturedCh
			if got.method != http.MethodGet || got.path != tc.wantPath {
				t.Fatalf("method/path = %s %s, want GET %s", got.method, got.path, tc.wantPath)
			}
			if got.bodyLen != 0 {
				t.Fatalf("GET models request must have no body, got %d bytes", got.bodyLen)
			}
			if got.accept != "application/json" {
				t.Fatalf("Accept = %q, want application/json", got.accept)
			}
			if got.auth != "Bearer "+secret {
				t.Fatalf("Authorization = %q, want Bearer key", got.auth)
			}
			if tc.wantFormat == ai.APIFormatAnthropic {
				if got.xAPIKey != secret {
					t.Fatalf("x-api-key = %q, want key", got.xAPIKey)
				}
				if got.anthropicVersion != "2023-06-01" {
					t.Fatalf("anthropic-version = %q, want 2023-06-01", got.anthropicVersion)
				}
			} else {
				if got.xAPIKey != "" || got.anthropicVersion != "" {
					t.Fatalf("non-anthropic request must not send anthropic headers: x-api-key=%q anthropic-version=%q", got.xAPIKey, got.anthropicVersion)
				}
			}

			rawAudit := readAIAuditRaw(t, root)
			events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_list_models")
			if len(events) != 1 {
				t.Fatalf("ai_list_models audit events = %d, want 1; raw=%s", len(events), rawAudit)
			}
			event := events[0]
			if event["result"] != "success" || event["label"] != "AI 获取模型列表" {
				t.Fatalf("unexpected audit result/label: %#v", event)
			}
			if _, hasError := event["error"]; hasError {
				t.Fatalf("success audit must not carry error: %#v", event)
			}
			operation := aiListModelsOperation(t, event)
			if operation["apiFormat"] != tc.wantFormat {
				t.Fatalf("operation apiFormat = %v, want %q", operation["apiFormat"], tc.wantFormat)
			}
			if operation["baseHost"] != "127.0.0.1" {
				t.Fatalf("operation baseHost = %v, want 127.0.0.1", operation["baseHost"])
			}
			if operation["count"] != float64(2) {
				t.Fatalf("operation count = %v, want 2", operation["count"])
			}
			if duration, ok := operation["durationMs"].(float64); !ok || duration < 0 {
				t.Fatalf("operation durationMs = %v, want >= 0", operation["durationMs"])
			}
			for _, banned := range []string{secret, server.URL, tc.suffix, "/models", "model-a", "Model A", "model-b", "Bearer", "x-api-key", "anthropic-version"} {
				if banned != "" && strings.Contains(rawAudit, banned) {
					t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
				}
			}
		})
	}
}

func TestAIListModelsEmptyListSuccessKeepsNonNilSlice(t *testing.T) {
	root := setupAIAuditDir(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"data":[]}`)
	}))
	defer server.Close()

	result, err := (&App{}).AIListModels(AIListModelsRequest{
		BaseURL: server.URL + "/v1",
		APIKey:  "sk-app-models-empty",
	})
	if err != nil {
		t.Fatalf("AIListModels returned error: %v", err)
	}
	if result.Models == nil || len(result.Models) != 0 || result.Count != 0 {
		t.Fatalf("empty list must return non-nil empty Models and count 0, got %+v", result)
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		t.Fatalf("marshal result: %v", err)
	}
	if string(encoded) != `{"models":[],"count":0}` {
		t.Fatalf("encoded empty result = %s, want models:[] and count:0", encoded)
	}

	rawAudit := readAIAuditRaw(t, root)
	events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_list_models")
	if len(events) != 1 || events[0]["result"] != "success" {
		t.Fatalf("unexpected audit events: %#v", events)
	}
	operation := aiListModelsOperation(t, events[0])
	if operation["count"] != float64(0) || operation["apiFormat"] != ai.APIFormatOpenAIChat || operation["baseHost"] != "127.0.0.1" {
		t.Fatalf("unexpected operation: %#v", operation)
	}
}

func TestAIListModelsFailureAuditsWithoutSecrets(t *testing.T) {
	root := setupAIAuditDir(t)
	const secret = "sk-app-models-failure-secret"
	const querySecret = "app-query-secret-xyz"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		message := "invalid key " + secret + " for /relay/v1/models?token=" + querySecret
		_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"message": message}})
	}))
	defer server.Close()

	result, err := (&App{}).AIListModels(AIListModelsRequest{
		BaseURL:   server.URL + "/relay/v1?token=" + querySecret + "&mode=debug",
		APIKey:    secret,
		APIFormat: "",
	})
	if err == nil || !strings.Contains(err.Error(), "401") || !strings.Contains(err.Error(), "invalid key") {
		t.Fatalf("error = %v, want readable 401 error", err)
	}
	if !strings.Contains(err.Error(), "***") {
		t.Fatalf("error = %v, want redaction marker", err)
	}
	for _, banned := range []string{secret, querySecret, "token=", "mode=debug", "/relay/v1", "/models", server.URL} {
		if strings.Contains(err.Error(), banned) {
			t.Fatalf("error leaked %q: %v", banned, err)
		}
	}
	if result.Count != 0 || result.Models != nil {
		t.Fatalf("failed call must return zero result, got %+v", result)
	}

	rawAudit := readAIAuditRaw(t, root)
	events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_list_models")
	if len(events) != 1 {
		t.Fatalf("ai_list_models audit events = %d, want 1; raw=%s", len(events), rawAudit)
	}
	event := events[0]
	if event["result"] != "failure" || event["label"] != "AI 获取模型列表" {
		t.Fatalf("unexpected audit result/label: %#v", event)
	}
	errText, _ := event["error"].(string)
	if !strings.Contains(errText, "401") || !strings.Contains(errText, "invalid key") || !strings.Contains(errText, "***") {
		t.Fatalf("unexpected audit error: %q", errText)
	}
	for _, banned := range []string{secret, querySecret, "token=", "mode=debug", "/relay/v1", "/models", server.URL, "Bearer"} {
		if strings.Contains(rawAudit, banned) {
			t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
		}
	}
	operation := aiListModelsOperation(t, event)
	if operation["apiFormat"] != ai.APIFormatOpenAIChat || operation["baseHost"] != "127.0.0.1" || operation["count"] != float64(0) {
		t.Fatalf("unexpected operation: %#v", operation)
	}
	if duration, ok := operation["durationMs"].(float64); !ok || duration < 0 {
		t.Fatalf("operation durationMs = %v, want >= 0", operation["durationMs"])
	}
}

func TestAIListModelsRejectsUnknownFormatAndEmptyURL(t *testing.T) {
	const secret = "sk-app-models-invalid-secret"
	const querySecret = "invalid-query-secret"
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = io.WriteString(w, `{"data":[]}`)
	}))
	defer server.Close()

	cases := []struct {
		name              string
		baseURL           string
		apiFormat         string
		wantErrSubstr     string
		wantAuditFormat   string
		wantAuditBaseHost string
	}{
		{
			name:              "unknown format",
			baseURL:           server.URL + "/relay/v1?token=" + querySecret + "&mode=debug",
			apiFormat:         " Gemini ",
			wantErrSubstr:     "不支持",
			wantAuditFormat:   "gemini",
			wantAuditBaseHost: "127.0.0.1",
		},
		{
			name:              "empty base url",
			baseURL:           "   ",
			apiFormat:         " Anthropic ",
			wantErrSubstr:     "Base URL",
			wantAuditFormat:   "anthropic",
			wantAuditBaseHost: "",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			before := hits.Load()
			result, err := (&App{}).AIListModels(AIListModelsRequest{
				BaseURL:   tc.baseURL,
				APIKey:    secret,
				APIFormat: tc.apiFormat,
			})
			if err == nil || !strings.Contains(err.Error(), tc.wantErrSubstr) {
				t.Fatalf("error = %v, want substring %q", err, tc.wantErrSubstr)
			}
			for _, banned := range []string{secret, querySecret, "token=", "mode=debug", "/relay/v1", "/models", server.URL} {
				if strings.Contains(err.Error(), banned) {
					t.Fatalf("error leaked %q: %v", banned, err)
				}
			}
			if result.Count != 0 || result.Models != nil {
				t.Fatalf("invalid call must return zero result, got %+v", result)
			}
			if hits.Load() != before {
				t.Fatalf("invalid request must not reach network")
			}

			rawAudit := readAIAuditRaw(t, root)
			events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_list_models")
			if len(events) != 1 || events[0]["result"] != "failure" || events[0]["label"] != "AI 获取模型列表" {
				t.Fatalf("unexpected audit events: %#v", events)
			}
			operation := aiListModelsOperation(t, events[0])
			if operation["apiFormat"] != tc.wantAuditFormat || operation["baseHost"] != tc.wantAuditBaseHost || operation["count"] != float64(0) {
				t.Fatalf("unexpected operation: %#v", operation)
			}
			for _, banned := range []string{secret, querySecret, "token=", "mode=debug", "/relay/v1", "/models", server.URL, "Bearer"} {
				if strings.Contains(rawAudit, banned) {
					t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
				}
			}
		})
	}
}

func TestAIListModelsJSONContract(t *testing.T) {
	raw := `{"baseUrl":"https://relay.example.com/v1","apiKey":"sk-list-contract","apiFormat":"anthropic"}`
	var req AIListModelsRequest
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		t.Fatalf("unmarshal AIListModelsRequest: %v", err)
	}
	if req.BaseURL != "https://relay.example.com/v1" || req.APIKey != "sk-list-contract" || req.APIFormat != "anthropic" {
		t.Fatalf("unexpected decoded request fields: %+v", req)
	}
	encodedReq, err := json.Marshal(AIListModelsRequest{
		BaseURL:   "https://relay.example.com/v1",
		APIKey:    "sk-list-contract",
		APIFormat: "anthropic",
	})
	if err != nil {
		t.Fatalf("marshal AIListModelsRequest: %v", err)
	}
	var reqObject map[string]any
	if err := json.Unmarshal(encodedReq, &reqObject); err != nil {
		t.Fatalf("unmarshal encoded request: %v", err)
	}
	wantReqKeys := []string{"baseUrl", "apiKey", "apiFormat"}
	if len(reqObject) != len(wantReqKeys) {
		t.Fatalf("request JSON keys = %v, want exactly %v", reqObject, wantReqKeys)
	}
	for _, key := range wantReqKeys {
		if _, ok := reqObject[key]; !ok {
			t.Fatalf("request JSON missing %q: %v", key, reqObject)
		}
	}

	encodedResult, err := json.Marshal(AIListModelsResult{
		Models: []AIModelOption{{ID: "m1", Name: "Model 1"}, {ID: "m2"}},
		Count:  2,
	})
	if err != nil {
		t.Fatalf("marshal AIListModelsResult: %v", err)
	}
	var resultObject map[string]any
	if err := json.Unmarshal(encodedResult, &resultObject); err != nil {
		t.Fatalf("unmarshal encoded result: %v", err)
	}
	wantResultKeys := []string{"models", "count"}
	if len(resultObject) != len(wantResultKeys) {
		t.Fatalf("result JSON keys = %v, want exactly %v", resultObject, wantResultKeys)
	}
	for _, key := range wantResultKeys {
		if _, ok := resultObject[key]; !ok {
			t.Fatalf("result JSON missing %q: %v", key, resultObject)
		}
	}
	models, ok := resultObject["models"].([]any)
	if !ok || len(models) != 2 {
		t.Fatalf("result models = %#v, want 2 items", resultObject["models"])
	}
	first, ok := models[0].(map[string]any)
	if !ok || len(first) != 2 || first["id"] != "m1" || first["name"] != "Model 1" {
		t.Fatalf("first model JSON = %#v, want id/name", models[0])
	}
	second, ok := models[1].(map[string]any)
	if !ok || len(second) != 1 || second["id"] != "m2" {
		t.Fatalf("second model JSON = %#v, want id only (name omitempty)", models[1])
	}
	if resultObject["count"] != float64(2) {
		t.Fatalf("result count = %v, want 2", resultObject["count"])
	}
}

func TestAIListModelsHonorsAppContext(t *testing.T) {
	root := setupAIAuditDir(t)
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = io.WriteString(w, `{"data":[]}`)
	}))
	defer server.Close()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	const secret = "sk-app-models-cancel-secret"
	started := time.Now()
	result, err := (&App{ctx: ctx}).AIListModels(AIListModelsRequest{
		BaseURL: server.URL + "/v1",
		APIKey:  secret,
	})
	elapsed := time.Since(started)
	if err == nil || !strings.Contains(err.Error(), "取消") {
		t.Fatalf("error = %v, want cancellation message", err)
	}
	if strings.Contains(err.Error(), secret) {
		t.Fatalf("error leaked API key: %v", err)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("canceled call took too long: %s", elapsed)
	}
	if result.Count != 0 || result.Models != nil {
		t.Fatalf("failed call must return zero result, got %+v", result)
	}
	if hits.Load() != 0 {
		t.Fatalf("canceled call must not reach network, hits=%d", hits.Load())
	}

	rawAudit := readAIAuditRaw(t, root)
	events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_list_models")
	if len(events) != 1 || events[0]["result"] != "failure" || events[0]["label"] != "AI 获取模型列表" {
		t.Fatalf("unexpected audit events: %#v", events)
	}
	operation := aiListModelsOperation(t, events[0])
	if operation["count"] != float64(0) || operation["baseHost"] != "127.0.0.1" || operation["apiFormat"] != ai.APIFormatOpenAIChat {
		t.Fatalf("unexpected operation: %#v", operation)
	}
	if strings.Contains(rawAudit, secret) {
		t.Fatalf("audit leaked API key: %s", rawAudit)
	}
}

func TestAIChatReturnsReasoningContentWithoutAuditing(t *testing.T) {
	cases := []struct {
		name          string
		apiFormat     string
		suffix        string
		body          string
		wantContent   string
		wantReasoning string
		wantModel     string
	}{
		{
			name:          "openai-chat reasoning_content",
			apiFormat:     "",
			suffix:        "/v1",
			body:          `{"model":"m-chat","choices":[{"message":{"role":"assistant","content":"正文-chat-勿审计","reasoning_content":"思考-chat-勿审计"}}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}`,
			wantContent:   "正文-chat-勿审计",
			wantReasoning: "思考-chat-勿审计",
			wantModel:     "m-chat",
		},
		{
			name:      "openai-responses reasoning summary",
			apiFormat: ai.APIFormatOpenAIResponses,
			suffix:    "/v1",
			body: `{"model":"m-responses","output":[
				{"type":"reasoning","summary":[{"type":"summary_text","text":"思考-responses-勿审计"}]},
				{"type":"message","role":"assistant","content":[{"type":"output_text","text":"正文-responses-勿审计"}]}
			],"usage":{"input_tokens":2,"output_tokens":3,"total_tokens":5}}`,
			wantContent:   "正文-responses-勿审计",
			wantReasoning: "思考-responses-勿审计",
			wantModel:     "m-responses",
		},
		{
			name:      "anthropic thinking blocks",
			apiFormat: ai.APIFormatAnthropic,
			suffix:    "/anthropic",
			body: `{"model":"m-anthropic","content":[
				{"type":"thinking","thinking":"思考-anthropic-勿审计"},
				{"type":"redacted_thinking","data":"encrypted-勿审计"},
				{"type":"text","text":"正文-anthropic-勿审计"}
			],"usage":{"input_tokens":2,"output_tokens":3}}`,
			wantContent:   "正文-anthropic-勿审计",
			wantReasoning: "思考-anthropic-勿审计",
			wantModel:     "m-anthropic",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			capturedCh := make(chan string, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				capturedCh <- r.URL.Path
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, tc.body)
			}))
			defer server.Close()

			const secret = "sk-app-secret-reasoning-content"
			result, err := (&App{}).AIChat(AIChatRequest{
				BaseURL:         server.URL + tc.suffix,
				APIKey:          secret,
				Model:           "m",
				APIFormat:       tc.apiFormat,
				ReasoningEffort: "xhigh",
				Temperature:     0.7,
				MaxTokens:       2048,
				Messages:        []AIChatMessage{{Role: "user", Content: "用户正文-勿审计-reasoning-content"}},
			})
			if err != nil {
				t.Fatalf("AIChat returned error: %v", err)
			}
			<-capturedCh
			if result.Content != tc.wantContent {
				t.Fatalf("content = %q, want %q", result.Content, tc.wantContent)
			}
			if result.ReasoningContent != tc.wantReasoning {
				t.Fatalf("reasoningContent = %q, want %q", result.ReasoningContent, tc.wantReasoning)
			}
			if result.Model != tc.wantModel {
				t.Fatalf("model = %q, want %q", result.Model, tc.wantModel)
			}
			if result.DurationMs < 0 || result.PromptTokens != 2 || result.CompletionTokens != 3 || result.TotalTokens != 5 {
				t.Fatalf("unexpected result: %+v", result)
			}

			rawAudit := readAIAuditRaw(t, root)
			events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_chat")
			if len(events) != 1 {
				t.Fatalf("ai_chat audit events = %d, want 1; raw=%s", len(events), rawAudit)
			}
			event := events[0]
			if event["result"] != "success" || event["label"] != "AI 对话" {
				t.Fatalf("unexpected audit result/label: %#v", event)
			}
			if _, hasError := event["error"]; hasError {
				t.Fatalf("success audit must not carry error: %#v", event)
			}
			operation := aiEventOperation(t, event)
			if operation["reasoningEffort"] != "xhigh" || operation["totalTokens"] != float64(5) {
				t.Fatalf("unexpected operation: %#v", operation)
			}
			for _, banned := range []string{secret, tc.wantReasoning, tc.wantContent, "redacted", "encrypted", "reasoningContent", "用户正文-勿审计", server.URL, "/v1", "/anthropic", "Bearer"} {
				if strings.Contains(rawAudit, banned) {
					t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
				}
			}
		})
	}
}

func appAsObject(t *testing.T, label string, value any) map[string]any {
	t.Helper()
	object, ok := value.(map[string]any)
	if !ok {
		t.Fatalf("%s = %#v, want JSON object", label, value)
	}
	return object
}

func appAsArray(t *testing.T, label string, value any) []any {
	t.Helper()
	array, ok := value.([]any)
	if !ok {
		t.Fatalf("%s = %#v, want JSON array", label, value)
	}
	return array
}

func TestAIChatForwardsToolsMapsToolCallsAndAuditsWithoutToolData(t *testing.T) {
	weatherSchema := json.RawMessage(`{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}`)
	cases := []struct {
		name      string
		apiFormat string
		suffix    string
		wantPath  string
		body      string
	}{
		{
			name:      "openai-chat",
			apiFormat: "",
			suffix:    "/v1",
			wantPath:  "/v1/chat/completions",
			body:      `{"model":"m-chat","choices":[{"message":{"role":"assistant","content":"","tool_calls":[{"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"上海\"}"}}]}}],"usage":{"prompt_tokens":4,"completion_tokens":1,"total_tokens":5}}`,
		},
		{
			name:      "openai-responses",
			apiFormat: ai.APIFormatOpenAIResponses,
			suffix:    "/v1",
			wantPath:  "/v1/responses",
			body:      `{"model":"m-responses","output":[{"type":"function_call","call_id":"call_1","name":"get_weather","arguments":"{\"city\":\"上海\"}"}],"usage":{"input_tokens":4,"output_tokens":1,"total_tokens":5}}`,
		},
		{
			name:      "anthropic",
			apiFormat: ai.APIFormatAnthropic,
			suffix:    "/anthropic",
			wantPath:  "/anthropic/v1/messages",
			body:      `{"model":"m-anthropic","content":[{"type":"tool_use","id":"call_1","name":"get_weather","input":{"city":"上海"}}],"usage":{"input_tokens":4,"output_tokens":1}}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			type captured struct {
				path string
				raw  map[string]any
			}
			capturedCh := make(chan captured, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				payload, _ := io.ReadAll(r.Body)
				var raw map[string]any
				_ = json.Unmarshal(payload, &raw)
				capturedCh <- captured{path: r.URL.Path, raw: raw}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, tc.body)
			}))
			defer server.Close()

			const secret = "sk-app-secret-tools"
			result, err := (&App{}).AIChat(AIChatRequest{
				BaseURL:         server.URL + tc.suffix,
				APIKey:          secret,
				Model:           "m",
				APIFormat:       tc.apiFormat,
				ReasoningEffort: "xhigh",
				Temperature:     0.7,
				MaxTokens:       2048,
				Tools: []AIChatTool{{
					Name:        "get_weather",
					Description: "查询天气",
					InputSchema: weatherSchema,
				}},
				Messages: []AIChatMessage{
					{Role: "user", Content: "用户问题-查天气-勿审计"},
					{Role: "assistant", Content: "", ToolCalls: []AIToolCall{{ID: "call_1", Name: "get_weather", Arguments: `{"city":"上海"}`}}},
					{Role: "tool", ToolCallID: "call_1", Name: "get_weather", Content: `{"temp":22}`},
				},
			})
			if err != nil {
				t.Fatalf("AIChat returned error: %v", err)
			}
			got := <-capturedCh
			if got.path != tc.wantPath {
				t.Fatalf("path = %q, want %q", got.path, tc.wantPath)
			}

			tools := appAsArray(t, "tools", got.raw["tools"])
			if len(tools) != 1 {
				t.Fatalf("tools length = %d, want 1", len(tools))
			}
			tool := appAsObject(t, "tools[0]", tools[0])
			switch ai.NormalizeAPIFormat(tc.apiFormat) {
			case ai.APIFormatOpenAIChat:
				if tool["type"] != "function" {
					t.Fatalf("chat tool type = %v, want function", tool["type"])
				}
				fn := appAsObject(t, "tools[0].function", tool["function"])
				if fn["name"] != "get_weather" || fn["description"] != "查询天气" {
					t.Fatalf("unexpected chat tool function: %#v", fn)
				}
				if appAsObject(t, "parameters", fn["parameters"])["type"] != "object" {
					t.Fatalf("chat tool parameters = %#v, want object schema", fn["parameters"])
				}
				msgs := appAsArray(t, "messages", got.raw["messages"])
				var sawAssistantCalls, sawToolResult bool
				for _, item := range msgs {
					msg := appAsObject(t, "message", item)
					if msg["role"] == "assistant" {
						calls := appAsArray(t, "assistant.tool_calls", msg["tool_calls"])
						call := appAsObject(t, "tool_calls[0]", calls[0])
						fn := appAsObject(t, "tool_calls[0].function", call["function"])
						if call["id"] != "call_1" || fn["name"] != "get_weather" || fn["arguments"] != `{"city":"上海"}` {
							t.Fatalf("unexpected chat assistant tool call: %#v", call)
						}
						sawAssistantCalls = true
					}
					if msg["role"] == "tool" {
						if msg["tool_call_id"] != "call_1" || msg["content"] != `{"temp":22}` {
							t.Fatalf("unexpected chat tool result message: %#v", msg)
						}
						sawToolResult = true
					}
				}
				if !sawAssistantCalls || !sawToolResult {
					t.Fatalf("chat request missing tool history: %#v", msgs)
				}
			case ai.APIFormatOpenAIResponses:
				if tool["type"] != "function" || tool["name"] != "get_weather" || tool["description"] != "查询天气" {
					t.Fatalf("unexpected responses tool: %#v", tool)
				}
				if appAsObject(t, "parameters", tool["parameters"])["type"] != "object" {
					t.Fatalf("responses tool parameters = %#v, want object schema", tool["parameters"])
				}
				input := appAsArray(t, "input", got.raw["input"])
				var sawFunctionCall, sawFunctionOutput bool
				for _, item := range input {
					entry := appAsObject(t, "input item", item)
					switch entry["type"] {
					case "function_call":
						if entry["call_id"] != "call_1" || entry["name"] != "get_weather" || entry["arguments"] != `{"city":"上海"}` {
							t.Fatalf("unexpected responses function_call: %#v", entry)
						}
						sawFunctionCall = true
					case "function_call_output":
						if entry["call_id"] != "call_1" || entry["output"] != `{"temp":22}` {
							t.Fatalf("unexpected responses function_call_output: %#v", entry)
						}
						sawFunctionOutput = true
					}
				}
				if !sawFunctionCall || !sawFunctionOutput {
					t.Fatalf("responses input missing tool history: %#v", input)
				}
			case ai.APIFormatAnthropic:
				if tool["name"] != "get_weather" || tool["description"] != "查询天气" {
					t.Fatalf("unexpected anthropic tool: %#v", tool)
				}
				schema := appAsObject(t, "input_schema", tool["input_schema"])
				if schema["type"] != "object" {
					t.Fatalf("anthropic input_schema = %#v, want object schema", schema)
				}
				msgs := appAsArray(t, "messages", got.raw["messages"])
				var sawToolUse, sawToolResult bool
				for _, item := range msgs {
					msg := appAsObject(t, "message", item)
					content, ok := msg["content"].([]any)
					if !ok {
						continue
					}
					for _, rawBlock := range content {
						block := appAsObject(t, "block", rawBlock)
						switch block["type"] {
						case "tool_use":
							input := appAsObject(t, "tool_use.input", block["input"])
							if block["id"] != "call_1" || block["name"] != "get_weather" || input["city"] != "上海" {
								t.Fatalf("unexpected anthropic tool_use: %#v", block)
							}
							sawToolUse = true
						case "tool_result":
							if block["tool_use_id"] != "call_1" || block["content"] != `{"temp":22}` {
								t.Fatalf("unexpected anthropic tool_result: %#v", block)
							}
							sawToolResult = true
						}
					}
				}
				if !sawToolUse || !sawToolResult {
					t.Fatalf("anthropic messages missing tool history: %#v", msgs)
				}
			}

			if result.Content != "" || len(result.ToolCalls) != 1 {
				t.Fatalf("unexpected result content/toolCalls: %+v", result)
			}
			wantCalls := []AIToolCall{{ID: "call_1", Name: "get_weather", Arguments: `{"city":"上海"}`}}
			if !reflect.DeepEqual(result.ToolCalls, wantCalls) {
				t.Fatalf("result toolCalls = %#v, want %#v", result.ToolCalls, wantCalls)
			}
			if result.DurationMs < 0 || result.PromptTokens != 4 || result.CompletionTokens != 1 || result.TotalTokens != 5 {
				t.Fatalf("unexpected usage: %+v", result)
			}

			rawAudit := readAIAuditRaw(t, root)
			events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_chat")
			if len(events) != 1 {
				t.Fatalf("ai_chat audit events = %d, want 1; raw=%s", len(events), rawAudit)
			}
			event := events[0]
			if event["result"] != "success" || event["label"] != "AI 对话" {
				t.Fatalf("unexpected audit result/label: %#v", event)
			}
			operation := aiEventOperation(t, event)
			if operation["apiFormat"] != ai.NormalizeAPIFormat(tc.apiFormat) || operation["reasoningEffort"] != "xhigh" || operation["totalTokens"] != float64(5) {
				t.Fatalf("unexpected operation: %#v", operation)
			}
			for _, banned := range []string{secret, "get_weather", "call_1", "上海", "temp", "tools", "toolCalls", "用户问题-查天气", "查询天气", server.URL, "/v1", "/anthropic", "Bearer"} {
				if strings.Contains(rawAudit, banned) {
					t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
				}
			}
		})
	}
}

func TestAIChatRejectsInvalidToolsAndToolMessagesWithoutNetwork(t *testing.T) {
	validSchema := json.RawMessage(`{"type":"object","properties":{"city":{"type":"string"}}}`)
	validTool := func(name string) AIChatTool {
		return AIChatTool{Name: name, Description: "desc", InputSchema: validSchema}
	}
	var tooMany []AIChatTool
	for i := 0; i < ai.MaxTools+1; i++ {
		tooMany = append(tooMany, validTool(fmt.Sprintf("tool_%d", i)))
	}
	cases := []struct {
		name       string
		tools      []AIChatTool
		messages   []AIChatMessage
		wantSubstr string
	}{
		{
			name:       "invalid tool name",
			tools:      []AIChatTool{{Name: "Get_Weather", Description: "desc", InputSchema: validSchema}},
			messages:   []AIChatMessage{{Role: "user", Content: "hi"}},
			wantSubstr: "name",
		},
		{
			name:       "duplicate tool names",
			tools:      []AIChatTool{validTool("get_weather"), validTool("get_weather")},
			messages:   []AIChatMessage{{Role: "user", Content: "hi"}},
			wantSubstr: "重复",
		},
		{
			name:       "invalid input schema array",
			tools:      []AIChatTool{{Name: "get_weather", InputSchema: json.RawMessage(`[]`)}},
			messages:   []AIChatMessage{{Role: "user", Content: "hi"}},
			wantSubstr: "inputSchema",
		},
		{
			name:       "missing input schema",
			tools:      []AIChatTool{{Name: "get_weather"}},
			messages:   []AIChatMessage{{Role: "user", Content: "hi"}},
			wantSubstr: "inputSchema",
		},
		{
			name:       "too many tools",
			tools:      tooMany,
			messages:   []AIChatMessage{{Role: "user", Content: "hi"}},
			wantSubstr: "上限",
		},
		{
			name:  "tool message missing toolCallId",
			tools: nil,
			messages: []AIChatMessage{
				{Role: "user", Content: "hi"},
				{Role: "tool", Content: "工具结果-勿审计", Name: "get_weather"},
			},
			wantSubstr: "toolCallId",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			var hits atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				writeAICompletion(w, "m", "unexpected", 1, 1, 2)
			}))
			defer server.Close()

			const secret = "sk-app-secret-invalid-tools"
			const querySecret = "tools-query-secret"
			result, err := (&App{}).AIChat(AIChatRequest{
				BaseURL:         server.URL + "/v1?token=" + querySecret + "&mode=debug",
				APIKey:          secret,
				Model:           "m",
				ReasoningEffort: "xhigh",
				Tools:           tc.tools,
				Messages:        tc.messages,
			})
			if err == nil || !strings.Contains(err.Error(), tc.wantSubstr) {
				t.Fatalf("error = %v, want substring %q", err, tc.wantSubstr)
			}
			for _, banned := range []string{secret, querySecret, "token=", "mode=debug", "properties", "工具结果-勿审计", server.URL} {
				if strings.Contains(err.Error(), banned) {
					t.Fatalf("error leaked %q: %v", banned, err)
				}
			}
			if !isZeroAIChatResult(result) || hits.Load() != 0 {
				t.Fatalf("invalid tools must not reach network: result=%+v hits=%d", result, hits.Load())
			}

			rawAudit := readAIAuditRaw(t, root)
			events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_chat")
			if len(events) != 1 || events[0]["result"] != "failure" || events[0]["label"] != "AI 对话失败" {
				t.Fatalf("unexpected audit events: %#v", events)
			}
			_ = aiEventOperation(t, events[0])
			for _, banned := range []string{secret, querySecret, "token=", "mode=debug", "properties", "工具结果-勿审计", server.URL, "Bearer", "toolCalls"} {
				if strings.Contains(rawAudit, banned) {
					t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
				}
			}
		})
	}
}

func TestAITestConnectionIgnoresToolsAndToolMessages(t *testing.T) {
	cases := []struct {
		name       string
		format     string
		baseSuffix string
		wantPath   string
	}{
		{
			name:       "openai-chat",
			format:     "",
			baseSuffix: "/v1",
			wantPath:   "/v1/chat/completions",
		},
		{
			name:       "openai-responses",
			format:     ai.APIFormatOpenAIResponses,
			baseSuffix: "/v1",
			wantPath:   "/v1/responses",
		},
		{
			name:       "anthropic",
			format:     ai.APIFormatAnthropic,
			baseSuffix: "/anthropic",
			wantPath:   "/anthropic/v1/messages",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := setupAIAuditDir(t)
			type captured struct {
				path   string
				raw    map[string]any
				rawStr string
			}
			capturedCh := make(chan captured, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				payload, _ := io.ReadAll(r.Body)
				var raw map[string]any
				_ = json.Unmarshal(payload, &raw)
				capturedCh <- captured{path: r.URL.Path, raw: raw, rawStr: string(payload)}
				switch ai.NormalizeAPIFormat(tc.format) {
				case ai.APIFormatOpenAIResponses:
					writeAppResponsesSuccess(w, "probe-model-2026", "pong", 5, 1, 6)
				case ai.APIFormatAnthropic:
					writeAppAnthropicSuccess(w, "probe-model-2026", "pong", 5, 1)
				default:
					writeAICompletion(w, "probe-model-2026", "pong", 5, 1, 6)
				}
			}))
			defer server.Close()

			const secret = "sk-app-secret-probe-tools"
			const systemPrompt = "只回复 pong-tools-系统提示-勿审计"
			result, err := (&App{}).AITestConnection(AIChatRequest{
				BaseURL:         server.URL + tc.baseSuffix,
				APIKey:          secret,
				Model:           "probe-model",
				APIFormat:       tc.format,
				ReasoningEffort: "xhigh",
				SystemPrompt:    systemPrompt,
				Temperature:     0.3,
				MaxTokens:       8192,
				Tools: []AIChatTool{{
					Name:        "Bad-Name",
					Description: "不应发送-工具定义",
					InputSchema: json.RawMessage(`[]`),
				}},
				Messages: []AIChatMessage{
					{Role: "assistant", Content: "不应发送-历史", ToolCalls: []AIToolCall{{ID: "call_x", Name: "bad_tool", Arguments: "{}"}}},
					{Role: "tool", Content: "不应发送-工具结果"},
				},
			})
			if err != nil {
				t.Fatalf("AITestConnection returned error: %v", err)
			}
			got := <-capturedCh
			if got.path != tc.wantPath {
				t.Fatalf("path = %q, want %q", got.path, tc.wantPath)
			}
			for _, banned := range []string{`"tools"`, `"tool_calls"`, `"tool_call_id"`, `"toolCalls"`, `"function_call"`, `"function_call_output"`, `"tool_use"`, `"tool_result"`, "Bad-Name", "call_x", "bad_tool", "不应发送"} {
				if strings.Contains(got.rawStr, banned) {
					t.Fatalf("probe request must ignore tools/tool history, leaked %q: %s", banned, got.rawStr)
				}
			}
			if result.Content != "pong" || result.Model != "probe-model-2026" || len(result.ToolCalls) != 0 || result.ReasoningContent != "" {
				t.Fatalf("unexpected probe result: %+v", result)
			}
			if result.PromptTokens != 5 || result.CompletionTokens != 1 || result.TotalTokens != 6 {
				t.Fatalf("unexpected probe usage: %+v", result)
			}

			rawAudit := readAIAuditRaw(t, root)
			events := aiAuditEventsOfKind(parseAIAuditEvents(t, rawAudit), "ai_test")
			if len(events) != 1 || events[0]["result"] != "success" || events[0]["label"] != "AI 连接测试" {
				t.Fatalf("unexpected audit events: %#v", events)
			}
			operation := aiEventOperation(t, events[0])
			if operation["reasoningEffort"] != "" || operation["apiFormat"] != ai.NormalizeAPIFormat(tc.format) || operation["totalTokens"] != float64(6) {
				t.Fatalf("unexpected operation: %#v", operation)
			}
			for _, banned := range []string{secret, "Bad-Name", "bad_tool", "call_x", "不应发送", "不应发送-工具定义", server.URL, tc.baseSuffix, "Bearer", "toolCalls"} {
				if banned != "" && strings.Contains(rawAudit, banned) {
					t.Fatalf("audit trail leaked %q: %s", banned, rawAudit)
				}
			}
		})
	}
}

func TestAIChatToolJSONContract(t *testing.T) {
	raw := `{
		"baseUrl":"https://relay.example.com/v1",
		"apiKey":"sk-tools-contract",
		"model":"m",
		"apiFormat":"openai-responses",
		"reasoningEffort":"xhigh",
		"tools":[{"name":"get_weather","description":"查询天气","inputSchema":{"type":"object","properties":{"city":{"type":"string"}}}}],
		"messages":[
			{"role":"user","content":"hi"},
			{"role":"assistant","content":"","toolCalls":[{"id":"call_1","name":"get_weather","arguments":"{\"city\":\"上海\"}"}],"toolCallId":"call_1","name":"get_weather"},
			{"role":"tool","content":"{\"temp\":22}","toolCallId":"call_1","name":"get_weather"}
		]
	}`
	var req AIChatRequest
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		t.Fatalf("unmarshal AIChatRequest with tools: %v", err)
	}
	if len(req.Tools) != 1 || req.Tools[0].Name != "get_weather" || req.Tools[0].Description != "查询天气" {
		t.Fatalf("unexpected decoded tools: %+v", req.Tools)
	}
	var schema map[string]any
	if err := json.Unmarshal(req.Tools[0].InputSchema, &schema); err != nil || schema["type"] != "object" {
		t.Fatalf("unexpected decoded inputSchema: %s (%v)", req.Tools[0].InputSchema, err)
	}
	if len(req.Messages) != 3 {
		t.Fatalf("decoded messages = %d, want 3", len(req.Messages))
	}
	assistant := req.Messages[1]
	if assistant.Role != "assistant" || assistant.ToolCallID != "call_1" || assistant.Name != "get_weather" || len(assistant.ToolCalls) != 1 {
		t.Fatalf("unexpected decoded assistant message: %+v", assistant)
	}
	if assistant.ToolCalls[0] != (AIToolCall{ID: "call_1", Name: "get_weather", Arguments: `{"city":"上海"}`}) {
		t.Fatalf("unexpected decoded tool call: %+v", assistant.ToolCalls[0])
	}
	toolMsg := req.Messages[2]
	if toolMsg.Role != "tool" || toolMsg.ToolCallID != "call_1" || toolMsg.Name != "get_weather" || toolMsg.Content != `{"temp":22}` {
		t.Fatalf("unexpected decoded tool message: %+v", toolMsg)
	}

	encoded, err := json.Marshal(AIChatRequest{
		BaseURL:   "https://relay.example.com/v1",
		APIKey:    "sk-tools-contract",
		Model:     "m",
		APIFormat: "openai-responses",
		Tools: []AIChatTool{{
			Name:        "get_weather",
			Description: "查询天气",
			InputSchema: json.RawMessage(`{"type":"object","properties":{"city":{"type":"string"}}}`),
		}},
		Messages: []AIChatMessage{
			{Role: "assistant", Content: "", ToolCalls: []AIToolCall{{ID: "call_1", Name: "get_weather", Arguments: `{"city":"上海"}`}}},
			{Role: "tool", Content: "结果", ToolCallID: "call_1", Name: "get_weather"},
			{Role: "user", Content: "继续"},
		},
	})
	if err != nil {
		t.Fatalf("marshal AIChatRequest with tools: %v", err)
	}
	var requestObject map[string]any
	if err := json.Unmarshal(encoded, &requestObject); err != nil {
		t.Fatalf("unmarshal encoded request: %v", err)
	}
	if _, ok := requestObject["tools"]; !ok {
		t.Fatalf("request JSON missing tools key: %v", requestObject)
	}
	if _, ok := requestObject["reasoningEffort"]; !ok {
		t.Fatalf("request JSON missing reasoningEffort key: %v", requestObject)
	}
	tools := appAsArray(t, "tools", requestObject["tools"])
	tool := appAsObject(t, "tools[0]", tools[0])
	if len(tool) != 3 || tool["name"] != "get_weather" || tool["description"] != "查询天气" {
		t.Fatalf("unexpected tool JSON keys/values: %#v", tool)
	}
	if _, ok := tool["inputSchema"]; !ok {
		t.Fatalf("tool JSON missing inputSchema: %#v", tool)
	}
	messages := appAsArray(t, "messages", requestObject["messages"])
	assistantObject := appAsObject(t, "messages[0]", messages[0])
	if len(assistantObject) != 3 {
		t.Fatalf("assistant message JSON keys = %v, want role/content/toolCalls", assistantObject)
	}
	calls := appAsArray(t, "toolCalls", assistantObject["toolCalls"])
	call := appAsObject(t, "toolCalls[0]", calls[0])
	if len(call) != 3 || call["id"] != "call_1" || call["name"] != "get_weather" || call["arguments"] != `{"city":"上海"}` {
		t.Fatalf("unexpected tool call JSON: %#v", call)
	}
	toolObject := appAsObject(t, "messages[1]", messages[1])
	if len(toolObject) != 4 || toolObject["role"] != "tool" || toolObject["content"] != "结果" || toolObject["toolCallId"] != "call_1" || toolObject["name"] != "get_weather" {
		t.Fatalf("unexpected tool message JSON: %#v", toolObject)
	}
	userObject := appAsObject(t, "messages[2]", messages[2])
	if len(userObject) != 2 || userObject["role"] != "user" || userObject["content"] != "继续" {
		t.Fatalf("optional message fields must be omitted, got %#v", userObject)
	}

	resultEncoded, err := json.Marshal(AIChatResult{
		Content:          "正文",
		ReasoningContent: "思考",
		ToolCalls:        []AIToolCall{{ID: "call_1", Name: "get_weather", Arguments: `{"city":"上海"}`}},
		Model:            "m",
		DurationMs:       12,
		PromptTokens:     1,
		CompletionTokens: 2,
		TotalTokens:      3,
	})
	if err != nil {
		t.Fatalf("marshal AIChatResult with toolCalls: %v", err)
	}
	var resultObject map[string]any
	if err := json.Unmarshal(resultEncoded, &resultObject); err != nil {
		t.Fatalf("unmarshal encoded result: %v", err)
	}
	wantResultKeys := []string{"content", "reasoningContent", "toolCalls", "model", "durationMs", "promptTokens", "completionTokens", "totalTokens"}
	if len(resultObject) != len(wantResultKeys) {
		t.Fatalf("result JSON keys = %v, want exactly %v", resultObject, wantResultKeys)
	}
	for _, key := range wantResultKeys {
		if _, ok := resultObject[key]; !ok {
			t.Fatalf("result JSON missing %q: %v", key, resultObject)
		}
	}
	resultCalls := appAsArray(t, "result.toolCalls", resultObject["toolCalls"])
	resultCall := appAsObject(t, "result.toolCalls[0]", resultCalls[0])
	if len(resultCall) != 3 || resultCall["id"] != "call_1" || resultCall["name"] != "get_weather" || resultCall["arguments"] != `{"city":"上海"}` {
		t.Fatalf("unexpected result toolCalls JSON: %#v", resultCall)
	}
}
