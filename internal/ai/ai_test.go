package ai

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type wireRequest struct {
	Model           string    `json:"model"`
	Messages        []Message `json:"messages"`
	Temperature     *float64  `json:"temperature"`
	MaxTokens       *int      `json:"max_tokens"`
	Stream          *bool     `json:"stream"`
	ReasoningEffort *string   `json:"reasoning_effort"`
}

func writeSuccess(w http.ResponseWriter, model, content string, promptTokens, completionTokens, totalTokens int) {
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

func isZeroAIResult(result Result) bool {
	return result.Content == "" &&
		result.ReasoningContent == "" &&
		len(result.ToolCalls) == 0 &&
		result.Model == "" &&
		result.DurationMs == 0 &&
		result.Usage == (Usage{})
}

func TestAIChatSendsExpectedRequestAndParsesResponse(t *testing.T) {
	type captured struct {
		method      string
		path        string
		contentType string
		auth        string
		raw         map[string]any
		body        wireRequest
	}
	capturedCh := make(chan captured, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		var raw map[string]any
		var body wireRequest
		_ = json.Unmarshal(payload, &raw)
		_ = json.Unmarshal(payload, &body)
		capturedCh <- captured{
			method:      r.Method,
			path:        r.URL.Path,
			contentType: r.Header.Get("Content-Type"),
			auth:        r.Header.Get("Authorization"),
			raw:         raw,
			body:        body,
		}
		writeSuccess(w, "gpt-test-2026", "你好，我是 AI 助手。", 11, 7, 18)
	}))
	defer server.Close()

	result, err := Chat(context.Background(), Config{
		BaseURL:     "  " + server.URL + "/v1/  ",
		APIKey:      " sk-unit-secret ",
		Model:       " gpt-test ",
		Timeout:     2 * time.Second,
		Temperature: 0.2,
		MaxTokens:   256,
	}, []Message{
		{Role: "system", Content: "你是配置助手"},
		{Role: "user", Content: "你好"},
	})
	if err != nil {
		t.Fatalf("Chat returned error: %v", err)
	}

	got := <-capturedCh
	if got.method != http.MethodPost {
		t.Fatalf("method = %q, want POST", got.method)
	}
	if got.path != "/v1/chat/completions" {
		t.Fatalf("path = %q, want /v1/chat/completions", got.path)
	}
	if !strings.HasPrefix(got.contentType, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", got.contentType)
	}
	if got.auth != "Bearer sk-unit-secret" {
		t.Fatalf("Authorization = %q, want Bearer sk-unit-secret", got.auth)
	}
	if got.body.Model != "gpt-test" {
		t.Fatalf("model = %q, want gpt-test", got.body.Model)
	}
	if len(got.body.Messages) != 2 ||
		got.body.Messages[0].Role != "system" || got.body.Messages[0].Content != "你是配置助手" ||
		got.body.Messages[1].Role != "user" || got.body.Messages[1].Content != "你好" {
		t.Fatalf("messages = %#v", got.body.Messages)
	}
	if got.body.Temperature == nil || *got.body.Temperature != 0.2 {
		t.Fatalf("temperature = %v, want 0.2 present", got.body.Temperature)
	}
	if got.body.MaxTokens == nil || *got.body.MaxTokens != 256 {
		t.Fatalf("max_tokens = %v, want 256 present", got.body.MaxTokens)
	}
	if got.body.Stream == nil || *got.body.Stream {
		t.Fatalf("stream = %v, want false present", got.body.Stream)
	}
	wantKeys := []string{"model", "messages", "temperature", "max_tokens", "stream"}
	if len(got.raw) != len(wantKeys) {
		t.Fatalf("request body keys = %v, want exactly %v", got.raw, wantKeys)
	}
	for _, key := range wantKeys {
		if _, ok := got.raw[key]; !ok {
			t.Fatalf("request body missing key %q: %v", key, got.raw)
		}
	}

	if result.Content != "你好，我是 AI 助手。" {
		t.Fatalf("content = %q", result.Content)
	}
	if result.Model != "gpt-test-2026" {
		t.Fatalf("result model = %q, want response model", result.Model)
	}
	if result.PromptTokens != 11 || result.CompletionTokens != 7 || result.TotalTokens != 18 {
		t.Fatalf("usage = %+v, want 11/7/18", result.Usage)
	}
	if result.Usage.PromptTokens != 11 || result.Usage.CompletionTokens != 7 || result.Usage.TotalTokens != 18 {
		t.Fatalf("embedded usage = %+v", result.Usage)
	}
	if result.DurationMs < 0 {
		t.Fatalf("DurationMs = %d, want >= 0", result.DurationMs)
	}
}

func TestAIChatEndpointNormalization(t *testing.T) {
	cases := []struct {
		name       string
		baseSuffix string
		wantPath   string
	}{
		{name: "bare host", baseSuffix: "", wantPath: "/chat/completions"},
		{name: "version path with trailing slash", baseSuffix: "/v1/", wantPath: "/v1/chat/completions"},
		{name: "nested relay path", baseSuffix: "/relay/openai/v1", wantPath: "/relay/openai/v1/chat/completions"},
		{name: "already complete", baseSuffix: "/v1/chat/completions", wantPath: "/v1/chat/completions"},
		{name: "already complete with trailing slash", baseSuffix: "/v1/chat/completions/", wantPath: "/v1/chat/completions"},
		{name: "similar suffix is not complete", baseSuffix: "/v1/mychat/completions", wantPath: "/v1/mychat/completions/chat/completions"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			paths := make(chan string, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				paths <- r.URL.Path
				writeSuccess(w, "m", "ok", 1, 1, 2)
			}))
			defer server.Close()

			result, err := Chat(context.Background(), Config{
				BaseURL: server.URL + tc.baseSuffix,
				Model:   "m",
				Timeout: 2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err != nil {
				t.Fatalf("Chat returned error: %v", err)
			}
			if got := <-paths; got != tc.wantPath {
				t.Fatalf("path = %q, want %q", got, tc.wantPath)
			}
			if result.Content != "ok" {
				t.Fatalf("content = %q, want ok", result.Content)
			}
		})
	}
}

func TestAIChatOmitsAuthorizationWithoutKey(t *testing.T) {
	for _, apiKey := range []string{"", "   "} {
		t.Run(fmt.Sprintf("key=%q", apiKey), func(t *testing.T) {
			type headerSnapshot struct {
				authValues  []string
				contentType string
			}
			headers := make(chan headerSnapshot, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				headers <- headerSnapshot{
					authValues:  r.Header.Values("Authorization"),
					contentType: r.Header.Get("Content-Type"),
				}
				writeSuccess(w, "m", "ok", 1, 1, 2)
			}))
			defer server.Close()

			_, err := Chat(context.Background(), Config{
				BaseURL: server.URL,
				APIKey:  apiKey,
				Model:   "m",
				Timeout: 2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err != nil {
				t.Fatalf("Chat returned error: %v", err)
			}
			got := <-headers
			if len(got.authValues) != 0 {
				t.Fatalf("Authorization header must be absent, got %v", got.authValues)
			}
			if got.contentType != "application/json" {
				t.Fatalf("Content-Type = %q, want application/json", got.contentType)
			}
		})
	}
}

func TestAIChatHTTPErrorMessagesAndKeyRedaction(t *testing.T) {
	const secret = "sk-unit-secret-123"
	cases := []struct {
		name             string
		status           int
		body             string
		wantSubstrings   []string
		rejectSubstrings []string
	}{
		{
			name:           "rate limit error.message",
			status:         http.StatusTooManyRequests,
			body:           `{"error":{"message":"rate limit exceeded for model m","type":"rate_limit_error"}}`,
			wantSubstrings: []string{"429", "rate limit exceeded for model m"},
		},
		{
			name:           "error.message echoing key is redacted",
			status:         http.StatusUnauthorized,
			body:           fmt.Sprintf(`{"error":{"message":"Incorrect API key provided: %s"}}`, secret),
			wantSubstrings: []string{"401", "Incorrect API key provided", "***"},
		},
		{
			name:             "non-json error body is not echoed",
			status:           http.StatusInternalServerError,
			body:             "internal failure with " + secret,
			wantSubstrings:   []string{"500", "Internal Server Error"},
			rejectSubstrings: []string{"internal failure"},
		},
		{
			name:           "empty error.message falls back to status",
			status:         http.StatusBadRequest,
			body:           `{"error":{"message":""}}`,
			wantSubstrings: []string{"400", "Bad Request"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer server.Close()

			result, err := Chat(context.Background(), Config{
				BaseURL: server.URL + "/v1",
				APIKey:  secret,
				Model:   "m",
				Timeout: 2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err == nil {
				t.Fatalf("expected error for HTTP %d", tc.status)
			}
			if strings.Contains(err.Error(), secret) {
				t.Fatalf("error leaked API key: %v", err)
			}
			for _, want := range tc.wantSubstrings {
				if !strings.Contains(err.Error(), want) {
					t.Fatalf("error = %q, want substring %q", err.Error(), want)
				}
			}
			for _, reject := range tc.rejectSubstrings {
				if strings.Contains(err.Error(), reject) {
					t.Fatalf("error = %q, must not contain %q", err.Error(), reject)
				}
			}
			if result.Content != "" || result.TotalTokens != 0 || result.DurationMs != 0 {
				t.Fatalf("failed call must return zero Result, got %+v", result)
			}
		})
	}
}

func TestAIChatTimeout(t *testing.T) {
	const secret = "sk-unit-secret-timeout"
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-release:
		case <-time.After(2 * time.Second):
		}
	}))
	defer func() {
		close(release)
		server.Close()
	}()

	started := time.Now()
	result, err := Chat(context.Background(), Config{
		BaseURL: server.URL,
		APIKey:  secret,
		Model:   "m",
		Timeout: 80 * time.Millisecond,
	}, []Message{{Role: "user", Content: "hi"}})
	elapsed := time.Since(started)
	if err == nil {
		t.Fatal("expected timeout error")
	}
	if !strings.Contains(err.Error(), "超时") {
		t.Fatalf("error = %q, want timeout message", err.Error())
	}
	if strings.Contains(err.Error(), secret) {
		t.Fatalf("timeout error leaked API key: %v", err)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("timeout took too long: %s", elapsed)
	}
	if result.Content != "" || result.TotalTokens != 0 || result.DurationMs != 0 {
		t.Fatalf("timed out call must return zero Result, got %+v", result)
	}
}

func TestAIChatEmptyChoicesAndEmptyContent(t *testing.T) {
	const secret = "sk-unit-secret-empty"
	cases := []struct {
		name       string
		body       string
		wantSubstr string
	}{
		{name: "empty choices array", body: `{"model":"m","choices":[]}`, wantSubstr: "choices"},
		{name: "missing choices", body: `{"model":"m"}`, wantSubstr: "choices"},
		{name: "null choices", body: `{"model":"m","choices":null}`, wantSubstr: "choices"},
		{name: "empty content", body: `{"model":"m","choices":[{"message":{"role":"assistant","content":""}}]}`, wantSubstr: "内容为空"},
		{name: "whitespace content", body: `{"model":"m","choices":[{"message":{"role":"assistant","content":"   \n"}}]}`, wantSubstr: "内容为空"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, tc.body)
			}))
			defer server.Close()

			_, err := Chat(context.Background(), Config{
				BaseURL: server.URL,
				APIKey:  secret,
				Model:   "m",
				Timeout: 2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
			if !strings.Contains(err.Error(), tc.wantSubstr) {
				t.Fatalf("error = %q, want substring %q", err.Error(), tc.wantSubstr)
			}
			if strings.Contains(err.Error(), secret) {
				t.Fatalf("error leaked API key: %v", err)
			}
		})
	}
}

func TestAIChatMalformedJSON(t *testing.T) {
	const secret = "sk-unit-secret-malformed"
	bodies := []string{
		`{"choices": [`,
		`not json at all ` + secret,
		`[]`,
	}
	for i, body := range bodies {
		t.Run(fmt.Sprintf("body-%d", i), func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, body)
			}))
			defer server.Close()

			_, err := Chat(context.Background(), Config{
				BaseURL: server.URL,
				APIKey:  secret,
				Model:   "m",
				Timeout: 2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err == nil {
				t.Fatal("expected malformed JSON error")
			}
			if !strings.Contains(err.Error(), "解析 AI 响应失败") {
				t.Fatalf("error = %q, want parse failure message", err.Error())
			}
			if strings.Contains(err.Error(), secret) {
				t.Fatalf("parse error leaked API key: %v", err)
			}
		})
	}
}

func TestAIChatResponseBodyLimit(t *testing.T) {
	const secret = "sk-unit-secret-oversize"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		chunk := []byte(strings.Repeat("a", 64*1024))
		for remaining := MaxResponseBytes + 1; remaining > 0; remaining -= int64(len(chunk)) {
			if _, err := w.Write(chunk); err != nil {
				return
			}
		}
	}))
	defer server.Close()

	_, err := Chat(context.Background(), Config{
		BaseURL: server.URL,
		APIKey:  secret,
		Model:   "m",
		Timeout: 5 * time.Second,
	}, []Message{{Role: "user", Content: "hi"}})
	if err == nil {
		t.Fatal("expected response body limit error")
	}
	if !strings.Contains(err.Error(), "超过上限") {
		t.Fatalf("error = %q, want body limit message", err.Error())
	}
	if strings.Contains(err.Error(), secret) {
		t.Fatalf("body limit error leaked API key: %v", err)
	}
	if _, smallErr := readLimited(strings.NewReader("123456789"), 8); smallErr == nil {
		t.Fatal("readLimited must reject content over the limit")
	}
	if data, readErr := readLimited(strings.NewReader("12345678"), 8); readErr != nil || string(data) != "12345678" {
		t.Fatalf("readLimited at exact limit = %q, %v", data, readErr)
	}
}

func TestAIChatValidatesInputs(t *testing.T) {
	const secret = "sk-unit-secret-123"
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		writeSuccess(w, "m", "unexpected", 0, 0, 0)
	}))
	defer server.Close()

	validConfig := func() Config {
		return Config{
			BaseURL:     server.URL + "/v1",
			APIKey:      secret,
			Model:       "m",
			Timeout:     2 * time.Second,
			Temperature: 0.2,
			MaxTokens:   128,
		}
	}

	cases := []struct {
		name   string
		mutate func(cfg *Config, messages *[]Message)
	}{
		{name: "empty base url", mutate: func(cfg *Config, _ *[]Message) { cfg.BaseURL = "  " }},
		{name: "unsupported scheme ftp", mutate: func(cfg *Config, _ *[]Message) { cfg.BaseURL = "ftp://example.com/v1" }},
		{name: "unsupported scheme file", mutate: func(cfg *Config, _ *[]Message) { cfg.BaseURL = "file:///etc/passwd" }},
		{name: "missing scheme", mutate: func(cfg *Config, _ *[]Message) { cfg.BaseURL = "api.openai.com/v1" }},
		{name: "empty model", mutate: func(cfg *Config, _ *[]Message) { cfg.Model = "  " }},
		{name: "empty messages", mutate: func(_ *Config, messages *[]Message) { *messages = nil }},
		{name: "too many messages", mutate: func(_ *Config, messages *[]Message) {
			list := make([]Message, MaxMessages+1)
			for i := range list {
				list[i] = Message{Role: "user", Content: "x"}
			}
			*messages = list
		}},
		{name: "messages too long", mutate: func(_ *Config, messages *[]Message) {
			*messages = []Message{{Role: "user", Content: strings.Repeat("x", MaxTotalMessageBytes+1)}}
		}},
		{name: "message missing role", mutate: func(_ *Config, messages *[]Message) {
			*messages = []Message{{Role: "  ", Content: "hi"}}
		}},
		{name: "temperature below zero", mutate: func(cfg *Config, _ *[]Message) { cfg.Temperature = -0.01 }},
		{name: "temperature above two", mutate: func(cfg *Config, _ *[]Message) { cfg.Temperature = 2.01 }},
		{name: "temperature NaN", mutate: func(cfg *Config, _ *[]Message) { cfg.Temperature = math.NaN() }},
		{name: "temperature infinity", mutate: func(cfg *Config, _ *[]Message) { cfg.Temperature = math.Inf(1) }},
		{name: "max tokens above limit", mutate: func(cfg *Config, _ *[]Message) { cfg.MaxTokens = MaxOutputTokens + 1 }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			before := hits.Load()
			cfg := validConfig()
			messages := []Message{{Role: "user", Content: "hi"}}
			tc.mutate(&cfg, &messages)

			result, err := Chat(context.Background(), cfg, messages)
			if err == nil {
				t.Fatalf("expected validation error for %s", tc.name)
			}
			if strings.Contains(err.Error(), secret) {
				t.Fatalf("validation error leaked API key: %v", err)
			}
			if result.Content != "" || result.TotalTokens != 0 || result.DurationMs != 0 {
				t.Fatalf("invalid call must return zero Result, got %+v", result)
			}
			if hits.Load() != before {
				t.Fatalf("invalid request must not reach network")
			}
		})
	}
}

func TestAIChatDefaultsAndZeroTemperature(t *testing.T) {
	if DefaultTimeout != 90*time.Second {
		t.Fatalf("DefaultTimeout = %s, want 90s", DefaultTimeout)
	}
	bodies := make(chan wireRequest, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		var body wireRequest
		_ = json.Unmarshal(payload, &body)
		bodies <- body
		writeSuccess(w, "m", "ok", 1, 1, 2)
	}))
	defer server.Close()

	_, err := Chat(context.Background(), Config{
		BaseURL: server.URL,
		Model:   "default-model",
	}, []Message{{Role: "user", Content: "hi"}})
	if err != nil {
		t.Fatalf("Chat returned error: %v", err)
	}
	body := <-bodies
	if body.Temperature == nil || *body.Temperature != 0 {
		t.Fatalf("temperature = %v, want explicit 0", body.Temperature)
	}
	if body.MaxTokens == nil || *body.MaxTokens != DefaultMaxTokens {
		t.Fatalf("max_tokens = %v, want default %d", body.MaxTokens, DefaultMaxTokens)
	}
	if body.Stream == nil || *body.Stream {
		t.Fatalf("stream = %v, want explicit false", body.Stream)
	}
	if body.Model != "default-model" || len(body.Messages) != 1 {
		t.Fatalf("unexpected body: %+v", body)
	}
}

type responsesWireContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type responsesWireItem struct {
	Role    string                 `json:"role"`
	Content []responsesWireContent `json:"content"`
}

type responsesWireRequest struct {
	Model           string                  `json:"model"`
	Input           []responsesWireItem     `json:"input"`
	Instructions    *string                 `json:"instructions"`
	MaxOutputTokens *int                    `json:"max_output_tokens"`
	Stream          *bool                   `json:"stream"`
	Reasoning       *responsesWireReasoning `json:"reasoning"`
}

type responsesWireReasoning struct {
	Effort  string `json:"effort"`
	Summary string `json:"summary"`
}

type anthropicWireMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type anthropicWireRequest struct {
	Model       string                 `json:"model"`
	MaxTokens   *int                   `json:"max_tokens"`
	Temperature *float64               `json:"temperature"`
	System      *string                `json:"system"`
	Messages    []anthropicWireMessage `json:"messages"`
	Thinking    *anthropicWireThinking `json:"thinking"`
}

type anthropicWireThinking struct {
	Type         string `json:"type"`
	BudgetTokens int    `json:"budget_tokens"`
}

func writeResponsesSuccess(w http.ResponseWriter, model, content string, inputTokens, outputTokens, totalTokens int) {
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

func writeAnthropicSuccess(w http.ResponseWriter, model, content string, inputTokens, outputTokens int) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"id":    "msg_test",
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

func TestAIResponsesEndpointNormalization(t *testing.T) {
	cases := []struct {
		name       string
		baseSuffix string
		wantPath   string
	}{
		{name: "bare host", baseSuffix: "", wantPath: "/responses"},
		{name: "version path with trailing slash", baseSuffix: "/v1/", wantPath: "/v1/responses"},
		{name: "anthropic style path", baseSuffix: "/anthropic", wantPath: "/anthropic/responses"},
		{name: "chat completions replaced", baseSuffix: "/v1/chat/completions", wantPath: "/v1/responses"},
		{name: "nested chat completions replaced", baseSuffix: "/relay/openai/v1/chat/completions/", wantPath: "/relay/openai/v1/responses"},
		{name: "already complete", baseSuffix: "/v1/responses", wantPath: "/v1/responses"},
		{name: "already complete with trailing slash", baseSuffix: "/v1/responses/", wantPath: "/v1/responses"},
		{name: "similar suffix is not complete", baseSuffix: "/v1/myresponses", wantPath: "/v1/myresponses/responses"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			paths := make(chan string, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				paths <- r.URL.Path
				writeResponsesSuccess(w, "m", "ok", 1, 1, 2)
			}))
			defer server.Close()

			result, err := Chat(context.Background(), Config{
				BaseURL:   server.URL + tc.baseSuffix,
				Model:     "m",
				Timeout:   2 * time.Second,
				APIFormat: APIFormatOpenAIResponses,
			}, []Message{{Role: "user", Content: "hi"}})
			if err != nil {
				t.Fatalf("Chat returned error: %v", err)
			}
			if got := <-paths; got != tc.wantPath {
				t.Fatalf("path = %q, want %q", got, tc.wantPath)
			}
			if result.Content != "ok" {
				t.Fatalf("content = %q, want ok", result.Content)
			}
		})
	}
}

func TestAIResponsesRequestResponseAndHeaders(t *testing.T) {
	type captured struct {
		method           string
		path             string
		contentType      string
		accept           string
		auth             string
		xAPIKey          string
		anthropicVersion string
		raw              map[string]any
		body             responsesWireRequest
	}
	capturedCh := make(chan captured, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		var raw map[string]any
		var body responsesWireRequest
		_ = json.Unmarshal(payload, &raw)
		_ = json.Unmarshal(payload, &body)
		capturedCh <- captured{
			method:           r.Method,
			path:             r.URL.Path,
			contentType:      r.Header.Get("Content-Type"),
			accept:           r.Header.Get("Accept"),
			auth:             r.Header.Get("Authorization"),
			xAPIKey:          r.Header.Get("x-api-key"),
			anthropicVersion: r.Header.Get("anthropic-version"),
			raw:              raw,
			body:             body,
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"model": "gpt-responses-2026",
			"output": []any{
				map[string]any{"type": "reasoning", "summary": []any{}},
				map[string]any{
					"type": "message",
					"role": "assistant",
					"content": []any{
						map[string]any{"type": "output_text", "text": "第一段"},
						map[string]any{"type": "refusal", "refusal": "ignored"},
						map[string]any{"type": "output_text", "text": "第二段"},
					},
				},
				map[string]any{
					"type": "message",
					"role": "assistant",
					"content": []any{
						map[string]any{"type": "output_text", "text": "第三段"},
					},
				},
			},
			"usage": map[string]any{
				"input_tokens":  13,
				"output_tokens": 8,
				"total_tokens":  21,
			},
		})
	}))
	defer server.Close()

	result, err := Chat(context.Background(), Config{
		BaseURL:     "  " + server.URL + "/v1/  ",
		APIKey:      " sk-responses-secret ",
		Model:       " gpt-resp ",
		APIFormat:   " OpenAI-Responses ",
		Timeout:     2 * time.Second,
		Temperature: 0.7,
		MaxTokens:   300,
	}, []Message{
		{Role: "system", Content: "规则一"},
		{Role: "user", Content: "你好"},
		{Role: "assistant", Content: "在"},
		{Role: "system", Content: "规则二"},
		{Role: "user", Content: "继续"},
	})
	if err != nil {
		t.Fatalf("Chat returned error: %v", err)
	}

	got := <-capturedCh
	if got.method != http.MethodPost || got.path != "/v1/responses" {
		t.Fatalf("method/path = %s %s, want POST /v1/responses", got.method, got.path)
	}
	if !strings.HasPrefix(got.contentType, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", got.contentType)
	}
	if got.accept != "application/json" {
		t.Fatalf("Accept = %q, want application/json", got.accept)
	}
	if got.auth != "Bearer sk-responses-secret" {
		t.Fatalf("Authorization = %q, want Bearer key", got.auth)
	}
	if got.xAPIKey != "" || got.anthropicVersion != "" {
		t.Fatalf("responses request must not send anthropic headers: x-api-key=%q anthropic-version=%q", got.xAPIKey, got.anthropicVersion)
	}
	if got.body.Model != "gpt-resp" {
		t.Fatalf("model = %q, want gpt-resp", got.body.Model)
	}
	if got.body.Instructions == nil || *got.body.Instructions != "规则一\n\n规则二" {
		t.Fatalf("instructions = %v, want merged system messages", got.body.Instructions)
	}
	wantInput := []responsesWireItem{
		{Role: "user", Content: []responsesWireContent{{Type: "input_text", Text: "你好"}}},
		{Role: "assistant", Content: []responsesWireContent{{Type: "output_text", Text: "在"}}},
		{Role: "user", Content: []responsesWireContent{{Type: "input_text", Text: "继续"}}},
	}
	if len(got.body.Input) != len(wantInput) {
		t.Fatalf("input = %#v, want %#v", got.body.Input, wantInput)
	}
	for i := range wantInput {
		if got.body.Input[i].Role != wantInput[i].Role || len(got.body.Input[i].Content) != 1 || got.body.Input[i].Content[0] != wantInput[i].Content[0] {
			t.Fatalf("input[%d] = %#v, want %#v", i, got.body.Input[i], wantInput[i])
		}
	}
	if got.body.MaxOutputTokens == nil || *got.body.MaxOutputTokens != 300 {
		t.Fatalf("max_output_tokens = %v, want 300 present", got.body.MaxOutputTokens)
	}
	if got.body.Stream == nil || *got.body.Stream {
		t.Fatalf("stream = %v, want false present", got.body.Stream)
	}
	if _, hasTemperature := got.raw["temperature"]; hasTemperature {
		t.Fatalf("responses request must not send temperature: %v", got.raw)
	}
	wantKeys := []string{"model", "input", "instructions", "max_output_tokens", "stream"}
	if len(got.raw) != len(wantKeys) {
		t.Fatalf("request body keys = %v, want exactly %v", got.raw, wantKeys)
	}
	for _, key := range wantKeys {
		if _, ok := got.raw[key]; !ok {
			t.Fatalf("request body missing key %q: %v", key, got.raw)
		}
	}

	if result.Content != "第一段第二段第三段" {
		t.Fatalf("content = %q, want concatenated output_text", result.Content)
	}
	if result.Model != "gpt-responses-2026" {
		t.Fatalf("result model = %q, want response model", result.Model)
	}
	if result.PromptTokens != 13 || result.CompletionTokens != 8 || result.TotalTokens != 21 {
		t.Fatalf("usage = %+v, want 13/8/21", result.Usage)
	}
	if result.DurationMs < 0 {
		t.Fatalf("DurationMs = %d, want >= 0", result.DurationMs)
	}
}

func TestAIResponsesOutputTextFallbackAndUsage(t *testing.T) {
	cases := []struct {
		name        string
		body        string
		wantContent string
		wantModel   string
		wantUsage   Usage
	}{
		{
			name:        "top level output_text fallback with summed total",
			body:        `{"model":"m-top","output":[],"output_text":"顶层文本","usage":{"input_tokens":4,"output_tokens":6}}`,
			wantContent: "顶层文本",
			wantModel:   "m-top",
			wantUsage:   Usage{PromptTokens: 4, CompletionTokens: 6, TotalTokens: 10},
		},
		{
			name:        "output message preferred over top level fallback",
			body:        `{"output":[{"type":"message","content":[{"type":"output_text","text":"来自 output"}]}],"output_text":"顶层文本","usage":{"input_tokens":2,"output_tokens":3,"total_tokens":9}}`,
			wantContent: "来自 output",
			wantModel:   "requested-model",
			wantUsage:   Usage{PromptTokens: 2, CompletionTokens: 3, TotalTokens: 9},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, tc.body)
			}))
			defer server.Close()

			result, err := Chat(context.Background(), Config{
				BaseURL:   server.URL,
				Model:     "requested-model",
				APIFormat: APIFormatOpenAIResponses,
				Timeout:   2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err != nil {
				t.Fatalf("Chat returned error: %v", err)
			}
			if result.Content != tc.wantContent {
				t.Fatalf("content = %q, want %q", result.Content, tc.wantContent)
			}
			if result.Model != tc.wantModel {
				t.Fatalf("model = %q, want %q", result.Model, tc.wantModel)
			}
			if result.Usage != tc.wantUsage {
				t.Fatalf("usage = %+v, want %+v", result.Usage, tc.wantUsage)
			}
		})
	}
}

func TestAIResponsesErrorsAndKeyRedaction(t *testing.T) {
	const secret = "sk-responses-secret-123"
	cases := []struct {
		name           string
		status         int
		body           string
		wantSubstrings []string
		reject         []string
	}{
		{
			name:           "http error.message",
			status:         http.StatusTooManyRequests,
			body:           `{"error":{"message":"rate limit exceeded for sk-responses-secret-123","type":"rate_limit_error"}}`,
			wantSubstrings: []string{"429", "rate limit exceeded", "***"},
		},
		{
			name:           "http error empty message falls back to status",
			status:         http.StatusBadRequest,
			body:           `{"error":{"message":""}}`,
			wantSubstrings: []string{"400", "Bad Request"},
		},
		{
			name:           "non json http error is not echoed",
			status:         http.StatusInternalServerError,
			body:           "internal failure with " + secret,
			wantSubstrings: []string{"500", "Internal Server Error"},
			reject:         []string{"internal failure"},
		},
		{
			name:           "success status error envelope",
			status:         http.StatusOK,
			body:           `{"error":{"message":"quota exceeded for sk-responses-secret-123"}}`,
			wantSubstrings: []string{"quota exceeded", "***"},
		},
		{
			name:           "empty output",
			status:         http.StatusOK,
			body:           `{"model":"m","output":[]}`,
			wantSubstrings: []string{"内容为空"},
		},
		{
			name:           "whitespace output_text",
			status:         http.StatusOK,
			body:           `{"model":"m","output":[],"output_text":"   \n"}`,
			wantSubstrings: []string{"内容为空"},
		},
		{
			name:           "message without output_text block",
			status:         http.StatusOK,
			body:           `{"model":"m","output":[{"type":"message","content":[{"type":"refusal","text":"x"}]}]}`,
			wantSubstrings: []string{"内容为空"},
		},
		{
			name:           "malformed json",
			status:         http.StatusOK,
			body:           `{"output": [`,
			wantSubstrings: []string{"解析 AI 响应失败"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer server.Close()

			result, err := Chat(context.Background(), Config{
				BaseURL:   server.URL + "/v1",
				APIKey:    secret,
				Model:     "m",
				APIFormat: APIFormatOpenAIResponses,
				Timeout:   2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
			if strings.Contains(err.Error(), secret) {
				t.Fatalf("error leaked API key: %v", err)
			}
			for _, want := range tc.wantSubstrings {
				if !strings.Contains(err.Error(), want) {
					t.Fatalf("error = %q, want substring %q", err.Error(), want)
				}
			}
			for _, reject := range tc.reject {
				if strings.Contains(err.Error(), reject) {
					t.Fatalf("error = %q, must not contain %q", err.Error(), reject)
				}
			}
			if !isZeroAIResult(result) {
				t.Fatalf("failed call must return zero Result, got %+v", result)
			}
		})
	}
}

func TestAIReasoningEffortHelpers(t *testing.T) {
	if MaxReasoningEffortLength != 64 {
		t.Fatalf("MaxReasoningEffortLength = %d, want 64", MaxReasoningEffortLength)
	}
	exact := strings.Repeat("x", MaxReasoningEffortLength)
	cases := []struct {
		name  string
		raw   string
		want  string
		valid bool
	}{
		{name: "empty", raw: "", want: "", valid: true},
		{name: "whitespace only", raw: "   \t  ", want: "", valid: true},
		{name: "trim lower", raw: " low ", want: "low", valid: true},
		{name: "preserve case", raw: " XHIGH ", want: "XHIGH", valid: true},
		{name: "custom level", raw: "custom-level", want: "custom-level", valid: true},
		{name: "off", raw: "off", want: "off", valid: true},
		{name: "none", raw: "none", want: "none", valid: true},
		{name: "numeric", raw: "2048", want: "2048", valid: true},
		{name: "exact max length", raw: exact, want: exact, valid: true},
		{name: "too long", raw: exact + "x", want: exact + "x", valid: false},
		{name: "newline inside", raw: "high\nmedium", want: "high\nmedium", valid: false},
		{name: "nul inside", raw: "high\x00medium", want: "high\x00medium", valid: false},
		{name: "carriage return inside", raw: "high\rover", want: "high\rover", valid: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := NormalizeReasoningEffort(tc.raw)
			if got != tc.want {
				t.Fatalf("NormalizeReasoningEffort(%q) = %q, want %q", tc.raw, got, tc.want)
			}
			if ok != tc.valid {
				t.Fatalf("NormalizeReasoningEffort(%q) valid = %v, want %v", tc.raw, ok, tc.valid)
			}
		})
	}
}

func TestAIChatReasoningEffortCustomValues(t *testing.T) {
	cases := []struct {
		name       string
		input      string
		wantEffort string
		wantKeys   int
	}{
		{name: "empty omits field", input: "", wantEffort: "", wantKeys: 5},
		{name: "whitespace omits field", input: "   \t ", wantEffort: "", wantKeys: 5},
		{name: "xhigh raw", input: "xhigh", wantEffort: "xhigh", wantKeys: 6},
		{name: "custom level raw", input: "custom-level", wantEffort: "custom-level", wantKeys: 6},
		{name: "trim preserves case", input: " XHIGH ", wantEffort: "XHIGH", wantKeys: 6},
		{name: "off sent raw", input: "off", wantEffort: "off", wantKeys: 6},
		{name: "none sent raw", input: "none", wantEffort: "none", wantKeys: 6},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			type captured struct {
				raw  map[string]any
				body wireRequest
			}
			capturedCh := make(chan captured, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				payload, _ := io.ReadAll(r.Body)
				var raw map[string]any
				var body wireRequest
				_ = json.Unmarshal(payload, &raw)
				_ = json.Unmarshal(payload, &body)
				capturedCh <- captured{raw: raw, body: body}
				writeSuccess(w, "m", "ok", 1, 1, 2)
			}))
			defer server.Close()

			result, err := Chat(context.Background(), Config{
				BaseURL:         server.URL + "/v1",
				APIKey:          "sk-chat-effort-secret",
				Model:           "m",
				APIFormat:       APIFormatOpenAIChat,
				ReasoningEffort: tc.input,
				Temperature:     0.2,
				MaxTokens:       128,
				Timeout:         2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err != nil {
				t.Fatalf("Chat returned error: %v", err)
			}
			got := <-capturedCh
			if tc.wantEffort == "" {
				if _, ok := got.raw["reasoning_effort"]; ok {
					t.Fatalf("empty effort must omit reasoning_effort: %v", got.raw)
				}
				if got.body.ReasoningEffort != nil {
					t.Fatalf("empty effort reasoning_effort = %q, want absent", *got.body.ReasoningEffort)
				}
			} else {
				if got.body.ReasoningEffort == nil || *got.body.ReasoningEffort != tc.wantEffort {
					t.Fatalf("reasoning_effort = %v, want %q", got.body.ReasoningEffort, tc.wantEffort)
				}
				if got.raw["reasoning_effort"] != tc.wantEffort {
					t.Fatalf("raw reasoning_effort = %v, want %q", got.raw["reasoning_effort"], tc.wantEffort)
				}
			}
			if len(got.raw) != tc.wantKeys {
				t.Fatalf("request body keys = %v, want %d keys", got.raw, tc.wantKeys)
			}
			if got.body.Temperature == nil || *got.body.Temperature != 0.2 {
				t.Fatalf("temperature = %v, want 0.2 preserved", got.body.Temperature)
			}
			if got.body.MaxTokens == nil || *got.body.MaxTokens != 128 || got.body.Stream == nil || *got.body.Stream {
				t.Fatalf("unexpected chat request body: %+v", got.body)
			}
			if result.Content != "ok" || result.TotalTokens != 2 {
				t.Fatalf("unexpected result: %+v", result)
			}
		})
	}
}

func TestAIResponsesReasoningEffortCustomValues(t *testing.T) {
	cases := []struct {
		name       string
		input      string
		wantEffort string
		wantKeys   int
	}{
		{name: "empty omits reasoning", input: "", wantEffort: "", wantKeys: 4},
		{name: "whitespace omits reasoning", input: "  \t ", wantEffort: "", wantKeys: 4},
		{name: "xhigh raw", input: "xhigh", wantEffort: "xhigh", wantKeys: 5},
		{name: "custom level raw", input: "custom-level", wantEffort: "custom-level", wantKeys: 5},
		{name: "trim preserves case", input: " XHIGH ", wantEffort: "XHIGH", wantKeys: 5},
		{name: "off sent raw", input: "off", wantEffort: "off", wantKeys: 5},
		{name: "none sent raw", input: "none", wantEffort: "none", wantKeys: 5},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			type captured struct {
				raw  map[string]any
				body responsesWireRequest
			}
			capturedCh := make(chan captured, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				payload, _ := io.ReadAll(r.Body)
				var raw map[string]any
				var body responsesWireRequest
				_ = json.Unmarshal(payload, &raw)
				_ = json.Unmarshal(payload, &body)
				capturedCh <- captured{raw: raw, body: body}
				writeResponsesSuccess(w, "m", "ok", 1, 1, 2)
			}))
			defer server.Close()

			result, err := Chat(context.Background(), Config{
				BaseURL:         server.URL + "/v1",
				APIKey:          "sk-responses-effort-secret",
				Model:           "m",
				APIFormat:       APIFormatOpenAIResponses,
				ReasoningEffort: tc.input,
				Temperature:     0.7,
				MaxTokens:       512,
				Timeout:         2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err != nil {
				t.Fatalf("Chat returned error: %v", err)
			}
			got := <-capturedCh
			if tc.wantEffort == "" {
				if _, ok := got.raw["reasoning"]; ok {
					t.Fatalf("empty effort must omit reasoning: %v", got.raw)
				}
				if got.body.Reasoning != nil {
					t.Fatalf("empty effort reasoning = %+v, want absent", got.body.Reasoning)
				}
			} else {
				if got.body.Reasoning == nil || got.body.Reasoning.Effort != tc.wantEffort || got.body.Reasoning.Summary != "auto" {
					t.Fatalf("reasoning = %+v, want effort %q and summary auto", got.body.Reasoning, tc.wantEffort)
				}
				reasoning, ok := got.raw["reasoning"].(map[string]any)
				if !ok || len(reasoning) != 2 || reasoning["effort"] != tc.wantEffort || reasoning["summary"] != "auto" {
					t.Fatalf("raw reasoning = %v, want {effort:%q,summary:auto}", got.raw["reasoning"], tc.wantEffort)
				}
			}
			if _, ok := got.raw["temperature"]; ok {
				t.Fatalf("responses must never send temperature: %v", got.raw)
			}
			if len(got.raw) != tc.wantKeys {
				t.Fatalf("request body keys = %v, want %d keys", got.raw, tc.wantKeys)
			}
			if got.body.MaxOutputTokens == nil || *got.body.MaxOutputTokens != 512 || got.body.Stream == nil || *got.body.Stream {
				t.Fatalf("unexpected responses request body: %+v", got.body)
			}
			if result.Content != "ok" || result.TotalTokens != 2 {
				t.Fatalf("unexpected result: %+v", result)
			}
		})
	}
}

func TestAIAnthropicReasoningEffortThinking(t *testing.T) {
	cases := []struct {
		name         string
		input        string
		maxTokens    int
		wantMax      int
		temperature  float64
		wantThinking bool
		wantBudget   int
	}{
		{
			name:        "empty keeps temperature without thinking",
			input:       "",
			maxTokens:   2048,
			wantMax:     2048,
			temperature: 0.7,
		},
		{
			name:        "whitespace keeps temperature without thinking",
			input:       "   ",
			maxTokens:   4096,
			wantMax:     4096,
			temperature: 0.7,
		},
		{
			name:        "off keeps temperature without thinking",
			input:       "off",
			maxTokens:   4096,
			wantMax:     4096,
			temperature: 0.7,
		},
		{
			name:        "uppercase off with spaces keeps temperature",
			input:       " OFF ",
			maxTokens:   4096,
			wantMax:     4096,
			temperature: 0.4,
		},
		{
			name:        "none keeps temperature without thinking",
			input:       "none",
			maxTokens:   4096,
			wantMax:     4096,
			temperature: 0.7,
		},
		{
			name:        "mixed case None keeps temperature",
			input:       "None",
			maxTokens:   4096,
			wantMax:     4096,
			temperature: 0.7,
		},
		{
			name:         "custom string enables default budget at exact threshold",
			input:        "xhigh",
			maxTokens:    2048,
			wantMax:      2048,
			temperature:  0.7,
			wantThinking: true,
			wantBudget:   1024,
		},
		{
			name:         "custom level enables default budget above threshold",
			input:        "custom-level",
			maxTokens:    4096,
			wantMax:      4096,
			temperature:  0.3,
			wantThinking: true,
			wantBudget:   1024,
		},
		{
			name:         "custom level with default max tokens enables thinking",
			input:        "custom-level",
			maxTokens:    0,
			wantMax:      2048,
			temperature:  0.7,
			wantThinking: true,
			wantBudget:   1024,
		},
		{
			name:        "custom string degrades below threshold",
			input:       "xhigh",
			maxTokens:   2047,
			wantMax:     2047,
			temperature: 0.7,
		},
		{
			name:        "custom string degrades with zero temperature preserved",
			input:       "custom-level",
			maxTokens:   1024,
			wantMax:     1024,
			temperature: 0,
		},
		{
			name:         "numeric budget used when in range",
			input:        "2048",
			maxTokens:    4096,
			wantMax:      4096,
			temperature:  0.7,
			wantThinking: true,
			wantBudget:   2048,
		},
		{
			name:         "numeric minimum budget used",
			input:        "1024",
			maxTokens:    2048,
			wantMax:      2048,
			temperature:  0.7,
			wantThinking: true,
			wantBudget:   1024,
		},
		{
			name:         "numeric budget below minimum falls back to 1024",
			input:        "1023",
			maxTokens:    4096,
			wantMax:      4096,
			temperature:  0.7,
			wantThinking: true,
			wantBudget:   1024,
		},
		{
			name:         "numeric budget equal max tokens falls back to 1024",
			input:        "2048",
			maxTokens:    2048,
			wantMax:      2048,
			temperature:  0.7,
			wantThinking: true,
			wantBudget:   1024,
		},
		{
			name:         "numeric budget above max tokens falls back to 1024",
			input:        "4096",
			maxTokens:    2048,
			wantMax:      2048,
			temperature:  0.7,
			wantThinking: true,
			wantBudget:   1024,
		},
		{
			name:         "numeric budget in range below 2048 max tokens",
			input:        "1200",
			maxTokens:    1500,
			wantMax:      1500,
			temperature:  0.7,
			wantThinking: true,
			wantBudget:   1200,
		},
		{
			name:        "numeric budget with short max tokens degrades",
			input:       "2048",
			maxTokens:   1500,
			wantMax:     1500,
			temperature: 0.7,
		},
		{
			name:        "zero numeric effort with short max tokens degrades",
			input:       "0",
			maxTokens:   1500,
			wantMax:     1500,
			temperature: 0.7,
		},
		{
			name:        "negative numeric effort with short max tokens degrades",
			input:       "-2048",
			maxTokens:   1024,
			wantMax:     1024,
			temperature: 0.7,
		},
		{
			name:         "numeric overflow falls back to 1024",
			input:        "999999999999999999999999",
			maxTokens:    2048,
			wantMax:      2048,
			temperature:  0.7,
			wantThinking: true,
			wantBudget:   1024,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			type captured struct {
				raw  map[string]any
				body anthropicWireRequest
			}
			capturedCh := make(chan captured, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				payload, _ := io.ReadAll(r.Body)
				var raw map[string]any
				var body anthropicWireRequest
				_ = json.Unmarshal(payload, &raw)
				_ = json.Unmarshal(payload, &body)
				capturedCh <- captured{raw: raw, body: body}
				writeAnthropicSuccess(w, "m", "ok", 1, 1)
			}))
			defer server.Close()

			result, err := Chat(context.Background(), Config{
				BaseURL:         server.URL + "/anthropic",
				APIKey:          "sk-anthropic-effort-secret",
				Model:           "m",
				APIFormat:       APIFormatAnthropic,
				ReasoningEffort: tc.input,
				Temperature:     tc.temperature,
				MaxTokens:       tc.maxTokens,
				Timeout:         2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err != nil {
				t.Fatalf("Chat returned error: %v", err)
			}
			got := <-capturedCh
			if got.body.MaxTokens == nil || *got.body.MaxTokens != tc.wantMax {
				t.Fatalf("max_tokens = %v, want %d", got.body.MaxTokens, tc.wantMax)
			}
			if tc.wantThinking {
				if got.body.Thinking == nil || got.body.Thinking.Type != "enabled" || got.body.Thinking.BudgetTokens != tc.wantBudget {
					t.Fatalf("thinking = %+v, want enabled/%d", got.body.Thinking, tc.wantBudget)
				}
				thinking, ok := got.raw["thinking"].(map[string]any)
				if !ok || len(thinking) != 2 || thinking["type"] != "enabled" || thinking["budget_tokens"] != float64(tc.wantBudget) {
					t.Fatalf("raw thinking = %v, want {type:enabled,budget_tokens:%d}", got.raw["thinking"], tc.wantBudget)
				}
				if _, ok := got.raw["temperature"]; ok {
					t.Fatalf("thinking request must omit temperature: %v", got.raw)
				}
				if got.body.Temperature != nil {
					t.Fatalf("thinking request temperature = %v, want absent", *got.body.Temperature)
				}
			} else {
				if _, ok := got.raw["thinking"]; ok {
					t.Fatalf("non-thinking request must omit thinking: %v", got.raw)
				}
				if got.body.Thinking != nil {
					t.Fatalf("non-thinking request thinking = %+v, want absent", got.body.Thinking)
				}
				if got.body.Temperature == nil || *got.body.Temperature != tc.temperature {
					t.Fatalf("temperature = %v, want %v present", got.body.Temperature, tc.temperature)
				}
				if got.raw["temperature"] != tc.temperature {
					t.Fatalf("raw temperature = %v, want %v", got.raw["temperature"], tc.temperature)
				}
			}
			if len(got.raw) != 4 {
				t.Fatalf("request body keys = %v, want exactly model/max_tokens/messages plus temperature or thinking", got.raw)
			}
			if got.body.Model != "m" {
				t.Fatalf("model = %q, want m", got.body.Model)
			}
			if result.Content != "ok" || result.TotalTokens != 2 {
				t.Fatalf("unexpected result: %+v", result)
			}
		})
	}
}

func TestAIInvalidReasoningEffortRejectedWithoutNetwork(t *testing.T) {
	const secret = "sk-unit-secret-invalid-effort"
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		writeSuccess(w, "m", "unexpected", 0, 0, 0)
	}))
	defer server.Close()

	invalid := []struct {
		name  string
		value string
	}{
		{name: "too long", value: strings.Repeat("x", MaxReasoningEffortLength+1)},
		{name: "newline inside", value: "high\nmedium"},
		{name: "nul inside", value: "high\x00medium"},
		{name: "carriage return inside", value: "high\rover"},
		{name: "tab inside", value: "high\tmedium"},
	}
	formats := []string{APIFormatOpenAIChat, APIFormatOpenAIResponses, APIFormatAnthropic}
	for _, format := range formats {
		for _, tc := range invalid {
			t.Run(format+"/"+tc.name, func(t *testing.T) {
				before := hits.Load()
				result, err := Chat(context.Background(), Config{
					BaseURL:         server.URL + "/v1?token=" + secret,
					APIKey:          secret,
					Model:           "m",
					APIFormat:       format,
					ReasoningEffort: tc.value,
					Timeout:         2 * time.Second,
				}, []Message{{Role: "user", Content: "hi"}})
				if err == nil {
					t.Fatal("expected invalid reasoningEffort error")
				}
				if !strings.Contains(err.Error(), "reasoningEffort") {
					t.Fatalf("error = %q, want reasoningEffort validation message", err.Error())
				}
				if strings.Contains(err.Error(), secret) || strings.Contains(err.Error(), "token=") {
					t.Fatalf("error leaked URL secret/query: %q", err.Error())
				}
				if tc.name == "too long" && strings.Contains(err.Error(), strings.Repeat("x", 8)) {
					t.Fatalf("error echoed long effort value: %q", err.Error())
				}
				if strings.ContainsAny(err.Error(), "\x00\r\t") {
					t.Fatalf("error echoed control characters: %q", err.Error())
				}
				if !isZeroAIResult(result) {
					t.Fatalf("invalid call must return zero Result, got %+v", result)
				}
				if hits.Load() != before {
					t.Fatalf("invalid reasoningEffort must not reach network")
				}
			})
		}
	}
}

func TestAIAnthropicEndpointNormalization(t *testing.T) {
	cases := []struct {
		name       string
		baseSuffix string
		wantPath   string
	}{
		{name: "bare host", baseSuffix: "", wantPath: "/v1/messages"},
		{name: "version path with trailing slash", baseSuffix: "/v1/", wantPath: "/v1/messages"},
		{name: "anthropic path", baseSuffix: "/anthropic", wantPath: "/anthropic/v1/messages"},
		{name: "anthropic v1 path", baseSuffix: "/anthropic/v1", wantPath: "/anthropic/v1/messages"},
		{name: "anthropic v1 trailing slash", baseSuffix: "/anthropic/v1/", wantPath: "/anthropic/v1/messages"},
		{name: "already complete", baseSuffix: "/v1/messages", wantPath: "/v1/messages"},
		{name: "already complete trailing slash", baseSuffix: "/anthropic/v1/messages/", wantPath: "/anthropic/v1/messages"},
		{name: "custom messages suffix", baseSuffix: "/anthropic/messages", wantPath: "/anthropic/messages"},
		{name: "nested relay path", baseSuffix: "/relay/claude", wantPath: "/relay/claude/v1/messages"},
		{name: "similar suffix is not complete", baseSuffix: "/v1/mymessages", wantPath: "/v1/mymessages/v1/messages"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			paths := make(chan string, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				paths <- r.URL.Path
				writeAnthropicSuccess(w, "m", "ok", 1, 1)
			}))
			defer server.Close()

			result, err := Chat(context.Background(), Config{
				BaseURL:   server.URL + tc.baseSuffix,
				Model:     "m",
				Timeout:   2 * time.Second,
				APIFormat: APIFormatAnthropic,
			}, []Message{{Role: "user", Content: "hi"}})
			if err != nil {
				t.Fatalf("Chat returned error: %v", err)
			}
			if got := <-paths; got != tc.wantPath {
				t.Fatalf("path = %q, want %q", got, tc.wantPath)
			}
			if result.Content != "ok" {
				t.Fatalf("content = %q, want ok", result.Content)
			}
		})
	}
}

func TestAIAnthropicRequestResponseAndHeaders(t *testing.T) {
	type captured struct {
		method           string
		path             string
		contentType      string
		accept           string
		auth             string
		xAPIKey          string
		anthropicVersion string
		raw              map[string]any
		body             anthropicWireRequest
	}
	capturedCh := make(chan captured, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		var raw map[string]any
		var body anthropicWireRequest
		_ = json.Unmarshal(payload, &raw)
		_ = json.Unmarshal(payload, &body)
		capturedCh <- captured{
			method:           r.Method,
			path:             r.URL.Path,
			contentType:      r.Header.Get("Content-Type"),
			accept:           r.Header.Get("Accept"),
			auth:             r.Header.Get("Authorization"),
			xAPIKey:          r.Header.Get("x-api-key"),
			anthropicVersion: r.Header.Get("anthropic-version"),
			raw:              raw,
			body:             body,
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"type":  "message",
			"role":  "assistant",
			"model": "claude-test-2026",
			"content": []any{
				map[string]any{"type": "thinking", "thinking": "ignored"},
				map[string]any{"type": "text", "text": "你好，"},
				map[string]any{"type": "tool_use", "id": "toolu_1", "name": "t", "input": map[string]any{}},
				map[string]any{"type": "text", "text": "世界"},
			},
			"usage": map[string]any{
				"input_tokens":  17,
				"output_tokens": 5,
			},
		})
	}))
	defer server.Close()

	result, err := Chat(context.Background(), Config{
		BaseURL:     "  " + server.URL + "/anthropic/v1/  ",
		APIKey:      " sk-claude-secret ",
		Model:       " claude-test ",
		APIFormat:   " Anthropic ",
		Timeout:     2 * time.Second,
		Temperature: 0.4,
		MaxTokens:   400,
	}, []Message{
		{Role: "system", Content: "系统一"},
		{Role: "user", Content: "u1"},
		{Role: "assistant", Content: "a1"},
		{Role: "system", Content: "系统二"},
		{Role: "developer", Content: "drop-me"},
		{Role: " user ", Content: "u2"},
	})
	if err != nil {
		t.Fatalf("Chat returned error: %v", err)
	}

	got := <-capturedCh
	if got.method != http.MethodPost || got.path != "/anthropic/v1/messages" {
		t.Fatalf("method/path = %s %s, want POST /anthropic/v1/messages", got.method, got.path)
	}
	if !strings.HasPrefix(got.contentType, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", got.contentType)
	}
	if got.accept != "application/json" {
		t.Fatalf("Accept = %q, want application/json", got.accept)
	}
	if got.auth != "Bearer sk-claude-secret" {
		t.Fatalf("Authorization = %q, want Bearer key", got.auth)
	}
	if got.xAPIKey != "sk-claude-secret" {
		t.Fatalf("x-api-key = %q, want key", got.xAPIKey)
	}
	if got.anthropicVersion != "2023-06-01" {
		t.Fatalf("anthropic-version = %q, want 2023-06-01", got.anthropicVersion)
	}
	if got.body.Model != "claude-test" {
		t.Fatalf("model = %q, want claude-test", got.body.Model)
	}
	if got.body.MaxTokens == nil || *got.body.MaxTokens != 400 {
		t.Fatalf("max_tokens = %v, want 400 present", got.body.MaxTokens)
	}
	if got.body.Temperature == nil || *got.body.Temperature != 0.4 {
		t.Fatalf("temperature = %v, want 0.4 present", got.body.Temperature)
	}
	if got.body.System == nil || *got.body.System != "系统一\n\n系统二" {
		t.Fatalf("system = %v, want merged system messages", got.body.System)
	}
	wantMessages := []anthropicWireMessage{
		{Role: "user", Content: "u1"},
		{Role: "assistant", Content: "a1"},
		{Role: "user", Content: "u2"},
	}
	if len(got.body.Messages) != len(wantMessages) {
		t.Fatalf("messages = %#v, want %#v", got.body.Messages, wantMessages)
	}
	for i := range wantMessages {
		if got.body.Messages[i] != wantMessages[i] {
			t.Fatalf("messages[%d] = %#v, want %#v", i, got.body.Messages[i], wantMessages[i])
		}
	}
	wantKeys := []string{"model", "max_tokens", "temperature", "system", "messages"}
	if len(got.raw) != len(wantKeys) {
		t.Fatalf("request body keys = %v, want exactly %v", got.raw, wantKeys)
	}
	for _, key := range wantKeys {
		if _, ok := got.raw[key]; !ok {
			t.Fatalf("request body missing key %q: %v", key, got.raw)
		}
	}
	if _, hasStream := got.raw["stream"]; hasStream {
		t.Fatalf("anthropic request must not send stream: %v", got.raw)
	}

	if result.Content != "你好，世界" {
		t.Fatalf("content = %q, want concatenated text blocks", result.Content)
	}
	if result.Model != "claude-test-2026" {
		t.Fatalf("result model = %q, want response model", result.Model)
	}
	if result.PromptTokens != 17 || result.CompletionTokens != 5 || result.TotalTokens != 22 {
		t.Fatalf("usage = %+v, want 17/5/22", result.Usage)
	}
	if result.DurationMs < 0 {
		t.Fatalf("DurationMs = %d, want >= 0", result.DurationMs)
	}
}

func TestAIAnthropicErrorsAndKeyRedaction(t *testing.T) {
	const secret = "sk-anthropic-secret-123"
	cases := []struct {
		name           string
		status         int
		body           string
		wantSubstrings []string
		reject         []string
	}{
		{
			name:           "typed error envelope",
			status:         http.StatusUnauthorized,
			body:           `{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key: sk-anthropic-secret-123"}}`,
			wantSubstrings: []string{"401", "invalid x-api-key", "***"},
		},
		{
			name:           "plain error envelope",
			status:         http.StatusBadRequest,
			body:           `{"error":{"message":"max_tokens too large for sk-anthropic-secret-123"}}`,
			wantSubstrings: []string{"400", "max_tokens too large", "***"},
		},
		{
			name:           "empty error message falls back to status",
			status:         http.StatusBadRequest,
			body:           `{"type":"error","error":{"type":"invalid_request_error","message":""}}`,
			wantSubstrings: []string{"400", "Bad Request"},
		},
		{
			name:           "non json http error is not echoed",
			status:         http.StatusInternalServerError,
			body:           "internal failure with " + secret,
			wantSubstrings: []string{"500", "Internal Server Error"},
			reject:         []string{"internal failure"},
		},
		{
			name:           "success status error envelope",
			status:         http.StatusOK,
			body:           `{"type":"error","error":{"type":"overloaded_error","message":"overloaded for sk-anthropic-secret-123"}}`,
			wantSubstrings: []string{"overloaded", "***"},
		},
		{
			name:           "empty content array",
			status:         http.StatusOK,
			body:           `{"type":"message","content":[]}`,
			wantSubstrings: []string{"内容为空"},
		},
		{
			name:           "whitespace text blocks",
			status:         http.StatusOK,
			body:           `{"type":"message","content":[{"type":"text","text":"  "},{"type":"text","text":"\n"}]}`,
			wantSubstrings: []string{"内容为空"},
		},
		{
			name:           "no content tool calls or reasoning",
			status:         http.StatusOK,
			body:           `{"type":"message","content":[{"type":"redacted_thinking","data":"ignored"}]}`,
			wantSubstrings: []string{"内容为空"},
		},
		{
			name:           "malformed json",
			status:         http.StatusOK,
			body:           `{"content": [`,
			wantSubstrings: []string{"解析 AI 响应失败"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer server.Close()

			result, err := Chat(context.Background(), Config{
				BaseURL:   server.URL + "/anthropic",
				APIKey:    secret,
				Model:     "m",
				APIFormat: APIFormatAnthropic,
				Timeout:   2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
			if strings.Contains(err.Error(), secret) {
				t.Fatalf("error leaked API key: %v", err)
			}
			for _, want := range tc.wantSubstrings {
				if !strings.Contains(err.Error(), want) {
					t.Fatalf("error = %q, want substring %q", err.Error(), want)
				}
			}
			for _, reject := range tc.reject {
				if strings.Contains(err.Error(), reject) {
					t.Fatalf("error = %q, must not contain %q", err.Error(), reject)
				}
			}
			if !isZeroAIResult(result) {
				t.Fatalf("failed call must return zero Result, got %+v", result)
			}
		})
	}
}

func TestAIProtocolDefaultsAndOptionalHeaders(t *testing.T) {
	t.Run("responses", func(t *testing.T) {
		bodies := make(chan responsesWireRequest, 1)
		raws := make(chan map[string]any, 1)
		headers := make(chan http.Header, 1)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			payload, _ := io.ReadAll(r.Body)
			var raw map[string]any
			var body responsesWireRequest
			_ = json.Unmarshal(payload, &raw)
			_ = json.Unmarshal(payload, &body)
			bodies <- body
			raws <- raw
			headers <- r.Header.Clone()
			writeResponsesSuccess(w, "m", "ok", 1, 1, 2)
		}))
		defer server.Close()

		_, err := Chat(context.Background(), Config{
			BaseURL:   server.URL,
			Model:     "default-model",
			APIFormat: APIFormatOpenAIResponses,
			Timeout:   2 * time.Second,
		}, []Message{{Role: "user", Content: "hi"}})
		if err != nil {
			t.Fatalf("Chat returned error: %v", err)
		}
		body := <-bodies
		raw := <-raws
		h := <-headers
		if body.MaxOutputTokens == nil || *body.MaxOutputTokens != DefaultMaxTokens {
			t.Fatalf("max_output_tokens = %v, want default %d", body.MaxOutputTokens, DefaultMaxTokens)
		}
		if body.Stream == nil || *body.Stream {
			t.Fatalf("stream = %v, want explicit false", body.Stream)
		}
		if body.Instructions != nil {
			t.Fatalf("instructions must be omitted without system messages, got %q", *body.Instructions)
		}
		if _, ok := raw["instructions"]; ok {
			t.Fatalf("instructions key must be omitted: %v", raw)
		}
		if _, ok := raw["temperature"]; ok {
			t.Fatalf("temperature key must be absent: %v", raw)
		}
		if h.Get("Authorization") != "" || h.Get("x-api-key") != "" {
			t.Fatalf("empty key must omit auth headers: %v", h)
		}
		if body.Model != "default-model" || len(body.Input) != 1 || body.Input[0].Role != "user" {
			t.Fatalf("unexpected body: %+v", body)
		}
	})

	t.Run("anthropic", func(t *testing.T) {
		bodies := make(chan anthropicWireRequest, 1)
		raws := make(chan map[string]any, 1)
		headers := make(chan http.Header, 1)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			payload, _ := io.ReadAll(r.Body)
			var raw map[string]any
			var body anthropicWireRequest
			_ = json.Unmarshal(payload, &raw)
			_ = json.Unmarshal(payload, &body)
			bodies <- body
			raws <- raw
			headers <- r.Header.Clone()
			writeAnthropicSuccess(w, "m", "ok", 1, 1)
		}))
		defer server.Close()

		_, err := Chat(context.Background(), Config{
			BaseURL:   server.URL,
			Model:     "default-model",
			APIFormat: APIFormatAnthropic,
			Timeout:   2 * time.Second,
		}, []Message{{Role: "user", Content: "hi"}})
		if err != nil {
			t.Fatalf("Chat returned error: %v", err)
		}
		body := <-bodies
		raw := <-raws
		h := <-headers
		if body.MaxTokens == nil || *body.MaxTokens != DefaultMaxTokens {
			t.Fatalf("max_tokens = %v, want default %d", body.MaxTokens, DefaultMaxTokens)
		}
		if body.Temperature == nil || *body.Temperature != 0 {
			t.Fatalf("temperature = %v, want explicit 0", body.Temperature)
		}
		if _, ok := raw["system"]; ok {
			t.Fatalf("system key must be omitted without system messages: %v", raw)
		}
		if h.Get("Authorization") != "" || h.Get("x-api-key") != "" {
			t.Fatalf("empty key must omit auth headers: %v", h)
		}
		if h.Get("anthropic-version") != "2023-06-01" {
			t.Fatalf("anthropic-version = %q, want 2023-06-01", h.Get("anthropic-version"))
		}
		if body.Model != "default-model" || len(body.Messages) != 1 || body.Messages[0] != (anthropicWireMessage{Role: "user", Content: "hi"}) {
			t.Fatalf("unexpected body: %+v", body)
		}
	})
}

func TestAIUnsupportedAPIFormat(t *testing.T) {
	const secret = "sk-unit-secret-format"
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		writeSuccess(w, "m", "unexpected", 0, 0, 0)
	}))
	defer server.Close()

	for _, format := range []string{"gemini", " openai-completions ", "bad-" + secret} {
		t.Run(fmt.Sprintf("format=%q", format), func(t *testing.T) {
			before := hits.Load()
			result, err := Chat(context.Background(), Config{
				BaseURL:   server.URL + "/v1?token=" + secret,
				APIKey:    secret,
				Model:     "m",
				APIFormat: format,
				Timeout:   2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err == nil {
				t.Fatal("expected unsupported APIFormat error")
			}
			if !strings.Contains(err.Error(), "不支持") || !strings.Contains(err.Error(), "API 格式") {
				t.Fatalf("error = %q, want explicit unsupported format message", err.Error())
			}
			if strings.Contains(err.Error(), secret) {
				t.Fatalf("error leaked API key: %v", err)
			}
			if strings.Contains(err.Error(), "token=") {
				t.Fatalf("error leaked URL query: %v", err)
			}
			if !isZeroAIResult(result) {
				t.Fatalf("invalid call must return zero Result, got %+v", result)
			}
			if hits.Load() != before {
				t.Fatalf("invalid request must not reach network")
			}
		})
	}
}

func TestAIAllProtocolsShareValidation(t *testing.T) {
	const secret = "sk-unit-secret-shared-validation"
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		writeSuccess(w, "m", "unexpected", 0, 0, 0)
	}))
	defer server.Close()

	formats := []string{APIFormatOpenAIChat, APIFormatOpenAIResponses, APIFormatAnthropic}
	cases := []struct {
		name   string
		mutate func(cfg *Config, messages *[]Message)
	}{
		{name: "empty base url", mutate: func(cfg *Config, _ *[]Message) { cfg.BaseURL = "  " }},
		{name: "unsupported scheme ftp", mutate: func(cfg *Config, _ *[]Message) { cfg.BaseURL = "ftp://example.com/v1" }},
		{name: "unsupported scheme file", mutate: func(cfg *Config, _ *[]Message) { cfg.BaseURL = "file:///etc/passwd" }},
		{name: "missing scheme", mutate: func(cfg *Config, _ *[]Message) { cfg.BaseURL = "api.openai.com/v1" }},
		{name: "empty model", mutate: func(cfg *Config, _ *[]Message) { cfg.Model = "  " }},
		{name: "empty messages", mutate: func(_ *Config, messages *[]Message) { *messages = nil }},
		{name: "too many messages", mutate: func(_ *Config, messages *[]Message) {
			list := make([]Message, MaxMessages+1)
			for i := range list {
				list[i] = Message{Role: "user", Content: "x"}
			}
			*messages = list
		}},
		{name: "messages too long", mutate: func(_ *Config, messages *[]Message) {
			*messages = []Message{{Role: "user", Content: strings.Repeat("x", MaxTotalMessageBytes+1)}}
		}},
		{name: "message missing role", mutate: func(_ *Config, messages *[]Message) {
			*messages = []Message{{Role: "  ", Content: "hi"}}
		}},
		{name: "temperature below zero", mutate: func(cfg *Config, _ *[]Message) { cfg.Temperature = -0.01 }},
		{name: "temperature above two", mutate: func(cfg *Config, _ *[]Message) { cfg.Temperature = 2.01 }},
		{name: "temperature NaN", mutate: func(cfg *Config, _ *[]Message) { cfg.Temperature = math.NaN() }},
		{name: "temperature infinity", mutate: func(cfg *Config, _ *[]Message) { cfg.Temperature = math.Inf(1) }},
		{name: "max tokens above limit", mutate: func(cfg *Config, _ *[]Message) { cfg.MaxTokens = MaxOutputTokens + 1 }},
	}
	for _, format := range formats {
		for _, tc := range cases {
			t.Run(format+"/"+tc.name, func(t *testing.T) {
				before := hits.Load()
				cfg := Config{
					BaseURL:     server.URL + "/v1",
					APIKey:      secret,
					Model:       "m",
					APIFormat:   format,
					Timeout:     2 * time.Second,
					Temperature: 0.2,
					MaxTokens:   128,
				}
				messages := []Message{{Role: "user", Content: "hi"}}
				tc.mutate(&cfg, &messages)

				result, err := Chat(context.Background(), cfg, messages)
				if err == nil {
					t.Fatalf("expected validation error for %s/%s", format, tc.name)
				}
				if strings.Contains(err.Error(), secret) {
					t.Fatalf("validation error leaked API key: %v", err)
				}
				if !isZeroAIResult(result) {
					t.Fatalf("invalid call must return zero Result, got %+v", result)
				}
				if hits.Load() != before {
					t.Fatalf("invalid request must not reach network")
				}
			})
		}
	}
}

func TestAIEndpointErrorsDoNotLeakQueryOrKey(t *testing.T) {
	const secret = "sk-unit-secret-url-leak"
	formats := []string{APIFormatOpenAIChat, APIFormatOpenAIResponses, APIFormatAnthropic}

	for _, format := range formats {
		t.Run(format+"/malformed base url", func(t *testing.T) {
			result, err := Chat(context.Background(), Config{
				BaseURL:   "http://relay.example.com/%zz?token=" + secret + "&mode=debug",
				APIKey:    secret,
				Model:     "m",
				APIFormat: format,
				Timeout:   2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err == nil {
				t.Fatal("expected malformed base URL error")
			}
			if !strings.Contains(err.Error(), "Base URL") {
				t.Fatalf("error = %q, want Base URL message", err.Error())
			}
			for _, banned := range []string{secret, "token=", "mode=debug", "%zz", "relay.example.com"} {
				if strings.Contains(err.Error(), banned) {
					t.Fatalf("error leaked %q: %v", banned, err)
				}
			}
			if !isZeroAIResult(result) {
				t.Fatalf("failed call must return zero Result, got %+v", result)
			}
		})

		t.Run(format+"/transport error hides query", func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				writeSuccess(w, "m", "unreachable", 1, 1, 2)
			}))
			closedURL := server.URL
			server.Close()

			result, err := Chat(context.Background(), Config{
				BaseURL:   closedURL + "/v1?token=" + secret + "&mode=debug",
				APIKey:    secret,
				Model:     "m",
				APIFormat: format,
				Timeout:   2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err == nil {
				t.Fatal("expected transport error for closed server")
			}
			if !strings.Contains(err.Error(), "AI 请求失败") {
				t.Fatalf("error = %q, want transport failure message", err.Error())
			}
			for _, banned := range []string{secret, "token=", "mode=debug", "?"} {
				if strings.Contains(err.Error(), banned) {
					t.Fatalf("error leaked %q: %v", banned, err)
				}
			}
			if !isZeroAIResult(result) {
				t.Fatalf("failed call must return zero Result, got %+v", result)
			}
		})
	}
}
