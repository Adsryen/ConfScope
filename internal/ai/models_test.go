package ai

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestAIListModelsEndpointAndHeaders(t *testing.T) {
	cases := []struct {
		format   string
		suffix   string
		wantPath string
	}{
		{format: APIFormatOpenAIChat, suffix: "", wantPath: "/models"},
		{format: APIFormatOpenAIChat, suffix: "/v1", wantPath: "/v1/models"},
		{format: APIFormatOpenAIChat, suffix: "/v1/", wantPath: "/v1/models"},
		{format: APIFormatOpenAIChat, suffix: "/v1/chat/completions", wantPath: "/v1/models"},
		{format: APIFormatOpenAIChat, suffix: "/relay/v1/chat/completions/", wantPath: "/relay/v1/models"},
		{format: APIFormatOpenAIChat, suffix: "/v1/responses", wantPath: "/v1/models"},
		{format: APIFormatOpenAIChat, suffix: "/v1/responses/", wantPath: "/v1/models"},
		{format: APIFormatOpenAIChat, suffix: "/relay/openai/v1", wantPath: "/relay/openai/v1/models"},
		{format: APIFormatOpenAIResponses, suffix: "", wantPath: "/models"},
		{format: APIFormatOpenAIResponses, suffix: "/v1/", wantPath: "/v1/models"},
		{format: APIFormatOpenAIResponses, suffix: "/v1/chat/completions", wantPath: "/v1/models"},
		{format: APIFormatOpenAIResponses, suffix: "/v1/responses", wantPath: "/v1/models"},
		{format: APIFormatOpenAIResponses, suffix: "/v1/responses/", wantPath: "/v1/models"},
		{format: APIFormatOpenAIResponses, suffix: "/relay/v1/", wantPath: "/relay/v1/models"},
		{format: APIFormatAnthropic, suffix: "", wantPath: "/v1/models"},
		{format: APIFormatAnthropic, suffix: "/", wantPath: "/v1/models"},
		{format: APIFormatAnthropic, suffix: "/v1", wantPath: "/v1/models"},
		{format: APIFormatAnthropic, suffix: "/v1/", wantPath: "/v1/models"},
		{format: APIFormatAnthropic, suffix: "/v1/messages", wantPath: "/v1/models"},
		{format: APIFormatAnthropic, suffix: "/v1/messages/", wantPath: "/v1/models"},
		{format: APIFormatAnthropic, suffix: "/anthropic", wantPath: "/anthropic/v1/models"},
		{format: APIFormatAnthropic, suffix: "/anthropic/", wantPath: "/anthropic/v1/models"},
		{format: APIFormatAnthropic, suffix: "/anthropic/v1", wantPath: "/anthropic/v1/models"},
		{format: APIFormatAnthropic, suffix: "/anthropic/v1/messages", wantPath: "/anthropic/v1/models"},
		{format: APIFormatAnthropic, suffix: "/anthropic/v1/messages/", wantPath: "/anthropic/v1/models"},
		{format: APIFormatAnthropic, suffix: "/anthropic/messages", wantPath: "/anthropic/v1/models"},
		{format: APIFormatAnthropic, suffix: "/anthropic/messages/", wantPath: "/anthropic/v1/models"},
		{format: APIFormatAnthropic, suffix: "/relay/v1/messages", wantPath: "/relay/v1/models"},
		{format: APIFormatAnthropic, suffix: "/relay/api", wantPath: "/relay/api/v1/models"},
	}
	for _, tc := range cases {
		t.Run(tc.format+"/suffix="+tc.suffix, func(t *testing.T) {
			type captured struct {
				method string
				path   string
				header http.Header
			}
			capturedCh := make(chan captured, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				capturedCh <- captured{method: r.Method, path: r.URL.Path, header: r.Header.Clone()}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"data":[{"id":"m"}]}`)
			}))
			defer server.Close()

			const secret = "sk-models-key-123"
			result, err := ListModels(context.Background(), Config{
				BaseURL:   server.URL + tc.suffix,
				APIKey:    " " + secret + " ",
				APIFormat: tc.format,
				Timeout:   2 * time.Second,
			})
			if err != nil {
				t.Fatalf("ListModels returned error: %v", err)
			}
			got := <-capturedCh
			if got.method != http.MethodGet {
				t.Fatalf("method = %q, want GET", got.method)
			}
			if got.path != tc.wantPath {
				t.Fatalf("path = %q, want %q", got.path, tc.wantPath)
			}
			if got.header.Get("Authorization") != "Bearer "+secret {
				t.Fatalf("Authorization = %q, want Bearer key", got.header.Get("Authorization"))
			}
			if got.header.Get("Accept") != "application/json" {
				t.Fatalf("Accept = %q, want application/json", got.header.Get("Accept"))
			}
			if tc.format == APIFormatAnthropic {
				if got.header.Get("x-api-key") != secret {
					t.Fatalf("x-api-key = %q, want key", got.header.Get("x-api-key"))
				}
				if got.header.Get("anthropic-version") != "2023-06-01" {
					t.Fatalf("anthropic-version = %q, want 2023-06-01", got.header.Get("anthropic-version"))
				}
			} else {
				if got.header.Get("x-api-key") != "" {
					t.Fatalf("non-anthropic request must not send x-api-key: %q", got.header.Get("x-api-key"))
				}
				if got.header.Get("anthropic-version") != "" {
					t.Fatalf("non-anthropic request must not send anthropic-version: %q", got.header.Get("anthropic-version"))
				}
			}
			if result.Count != 1 || len(result.Models) != 1 || result.Models[0].ID != "m" {
				t.Fatalf("unexpected result: %+v", result)
			}
		})
	}
}

func TestAIListModelsOmitsAuthorizationWithoutKey(t *testing.T) {
	for _, format := range []string{APIFormatOpenAIChat, APIFormatOpenAIResponses, APIFormatAnthropic} {
		for _, key := range []string{"", "   "} {
			t.Run(format+"/key="+fmt.Sprintf("%q", key), func(t *testing.T) {
				headers := make(chan http.Header, 1)
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					headers <- r.Header.Clone()
					_, _ = io.WriteString(w, `{"models":[]}`)
				}))
				defer server.Close()

				if _, err := ListModels(context.Background(), Config{
					BaseURL:   server.URL,
					APIKey:    key,
					APIFormat: format,
					Timeout:   2 * time.Second,
				}); err != nil {
					t.Fatalf("ListModels returned error: %v", err)
				}
				got := <-headers
				if values := got.Values("Authorization"); len(values) != 0 {
					t.Fatalf("Authorization must be absent without key, got %v", values)
				}
				if values := got.Values("x-api-key"); len(values) != 0 {
					t.Fatalf("x-api-key must be absent without key, got %v", values)
				}
				if format == APIFormatAnthropic {
					if got.Get("anthropic-version") != "2023-06-01" {
						t.Fatalf("anthropic-version = %q, want 2023-06-01", got.Get("anthropic-version"))
					}
				} else if got.Get("anthropic-version") != "" {
					t.Fatalf("non-anthropic request must not send anthropic-version")
				}
			})
		}
	}
}

func TestAIListModelsParsesResponseShapes(t *testing.T) {
	cases := []struct {
		name string
		body string
		want []AIModelOption
	}{
		{
			name: "data objects id and name",
			body: `{"data":[{"id":"gpt-4o","name":"GPT-4o"},{"id":"gpt-4o-mini"}]}`,
			want: []AIModelOption{
				{ID: "gpt-4o", Name: "GPT-4o"},
				{ID: "gpt-4o-mini", Name: "gpt-4o-mini"},
			},
		},
		{
			name: "models objects model display_name and name displayName",
			body: `{"models":[{"model":"claude-3","display_name":"Claude 3"},{"name":"gemini-pro","displayName":"Gemini Pro"}]}`,
			want: []AIModelOption{
				{ID: "claude-3", Name: "Claude 3"},
				{ID: "gemini-pro", Name: "Gemini Pro"},
			},
		},
		{
			name: "root array mixed strings objects empty ids duplicates",
			body: `["gpt-a", {"id":"gpt-b","display_name":" GPT B "}, "  ", {"id":"   "}, null, 123, "gpt-a", {"id":"gpt-b","name":"Duplicate ignored"}]`,
			want: []AIModelOption{
				{ID: "gpt-a", Name: "gpt-a"},
				{ID: "gpt-b", Name: "GPT B"},
			},
		},
		{
			name: "fallback precedence and trimming",
			body: `{"data":[
				{"id":"  ","model":"model-x","name":"Name X"},
				{"id":"id-y","model":"model-y","name":"Name Y"},
				{"model":"only-model"},
				{"name":"only-name"},
				{"id":"precedence","display_name":" Snake ","displayName":"Camel","name":"Name"}
			]}`,
			want: []AIModelOption{
				{ID: "model-x", Name: "Name X"},
				{ID: "id-y", Name: "Name Y"},
				{ID: "only-model", Name: ""},
				{ID: "only-name", Name: "only-name"},
				{ID: "precedence", Name: "Snake"},
			},
		},
		{
			name: "trimmed duplicate id keeps first",
			body: `{"data":[" m ",{"id":"m","name":"later"}]}`,
			want: []AIModelOption{{ID: "m", Name: "m"}},
		},
		{
			name: "empty data array",
			body: `{"data":[]}`,
			want: []AIModelOption{},
		},
		{
			name: "empty models array",
			body: `{"models":[]}`,
			want: []AIModelOption{},
		},
		{
			name: "empty root array",
			body: `[]`,
			want: []AIModelOption{},
		},
		{
			name: "empty object",
			body: `{}`,
			want: []AIModelOption{},
		},
		{
			name: "null data falls back to empty",
			body: `{"data":null}`,
			want: []AIModelOption{},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, tc.body)
			}))
			defer server.Close()

			result, err := ListModels(context.Background(), Config{
				BaseURL:   server.URL,
				APIKey:    "sk-models-parse-secret",
				APIFormat: APIFormatOpenAIResponses,
				Timeout:   2 * time.Second,
			})
			if err != nil {
				t.Fatalf("ListModels returned error: %v", err)
			}
			if result.Models == nil {
				t.Fatal("Models must never be nil")
			}
			if result.Count != len(tc.want) || len(result.Models) != len(tc.want) {
				t.Fatalf("count/models = %d/%d, want %d", result.Count, len(result.Models), len(tc.want))
			}
			if !reflect.DeepEqual(result.Models, tc.want) {
				t.Fatalf("models = %#v, want %#v", result.Models, tc.want)
			}
		})
	}
}

func TestAIListModelsLimitsTo1000(t *testing.T) {
	items := make([]string, 0, 1005)
	for i := 0; i < 1005; i++ {
		items = append(items, fmt.Sprintf("model-%04d", i))
	}
	body, err := json.Marshal(map[string]any{"data": items})
	if err != nil {
		t.Fatalf("marshal models: %v", err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(body)
	}))
	defer server.Close()

	result, err := ListModels(context.Background(), Config{
		BaseURL:   server.URL,
		Model:     "ignored",
		APIFormat: APIFormatOpenAIChat,
		Timeout:   2 * time.Second,
	})
	if err != nil {
		t.Fatalf("ListModels returned error: %v", err)
	}
	if result.Count != MaxModelsCount || len(result.Models) != MaxModelsCount {
		t.Fatalf("count/models = %d/%d, want %d", result.Count, len(result.Models), MaxModelsCount)
	}
	if result.Models[0].ID != "model-0000" || result.Models[MaxModelsCount-1].ID != "model-0999" {
		t.Fatalf("unexpected first/last model: %q / %q", result.Models[0].ID, result.Models[MaxModelsCount-1].ID)
	}
}

func TestAIListModelsHTTPErrorParsingAndRedaction(t *testing.T) {
	const secret = "sk-models-secret-123"
	cases := []struct {
		name           string
		format         string
		status         int
		body           string
		wantSubstrings []string
		reject         []string
	}{
		{
			name:           "401 error object message",
			format:         APIFormatOpenAIChat,
			status:         http.StatusUnauthorized,
			body:           `{"error":{"message":"Incorrect API key provided: sk-models-secret-123"}}`,
			wantSubstrings: []string{"401", "Incorrect API key provided", "***"},
		},
		{
			name:           "500 error string",
			format:         APIFormatOpenAIChat,
			status:         http.StatusInternalServerError,
			body:           `{"error":"upstream failure for sk-models-secret-123"}`,
			wantSubstrings: []string{"500", "upstream failure", "***"},
		},
		{
			name:           "400 top level message",
			format:         APIFormatOpenAIResponses,
			status:         http.StatusBadRequest,
			body:           `{"message":"bad request for sk-models-secret-123"}`,
			wantSubstrings: []string{"400", "bad request", "***"},
		},
		{
			name:           "anthropic typed error object",
			format:         APIFormatAnthropic,
			status:         http.StatusForbidden,
			body:           `{"type":"error","error":{"type":"permission_error","message":"invalid key sk-models-secret-123"}}`,
			wantSubstrings: []string{"403", "invalid key", "***"},
		},
		{
			name:           "error object msg fallback",
			format:         APIFormatOpenAIChat,
			status:         http.StatusNotFound,
			body:           `{"error":{"msg":"missing route"}}`,
			wantSubstrings: []string{"404", "missing route"},
		},
		{
			name:           "non json error body not echoed",
			format:         APIFormatOpenAIChat,
			status:         http.StatusInternalServerError,
			body:           "fatal failure with " + secret,
			wantSubstrings: []string{"500", "Internal Server Error"},
			reject:         []string{"fatal failure"},
		},
		{
			name:           "empty error message falls back to status",
			format:         APIFormatAnthropic,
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

			result, err := ListModels(context.Background(), Config{
				BaseURL:   server.URL + "/v1",
				APIKey:    secret,
				APIFormat: tc.format,
				Timeout:   2 * time.Second,
			})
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
			if result.Count != 0 || result.Models != nil {
				t.Fatalf("failed call must return zero result, got %+v", result)
			}
		})
	}
}

func TestAIListModelsErrorHidesURLPathQueryAndKey(t *testing.T) {
	const secret = "sk-models-url-secret-123"
	const querySecret = "query-secret-xyz"
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		message := fmt.Sprintf("failed at %s/relay/v1/models?token=%s for key %s", server.URL, querySecret, secret)
		_ = json.NewEncoder(w).Encode(map[string]any{"message": message})
	}))
	defer server.Close()

	result, err := ListModels(context.Background(), Config{
		BaseURL:   server.URL + "/relay/v1?token=" + querySecret + "&mode=debug",
		APIKey:    secret,
		APIFormat: APIFormatOpenAIChat,
		Timeout:   2 * time.Second,
	})
	if err == nil {
		t.Fatal("expected error")
	}
	if !strings.Contains(err.Error(), "failed at") || !strings.Contains(err.Error(), "***") {
		t.Fatalf("error = %q, want readable redacted message", err.Error())
	}
	for _, banned := range []string{secret, querySecret, "token=", "mode=debug", "/relay/v1", "/models"} {
		if strings.Contains(err.Error(), banned) {
			t.Fatalf("error leaked %q: %v", banned, err)
		}
	}
	if result.Count != 0 || result.Models != nil {
		t.Fatalf("failed call must return zero result, got %+v", result)
	}
}

func TestAIListModelsResponseBodyLimit(t *testing.T) {
	const secret = "sk-models-oversize-secret"
	if DefaultModelsTimeout != 30*time.Second {
		t.Fatalf("DefaultModelsTimeout = %s, want 30s", DefaultModelsTimeout)
	}
	if MaxModelsResponseBytes != 4<<20 {
		t.Fatalf("MaxModelsResponseBytes = %d, want 4MB", MaxModelsResponseBytes)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		chunk := []byte(strings.Repeat("a", 64*1024))
		for remaining := MaxModelsResponseBytes + 1; remaining > 0; remaining -= int64(len(chunk)) {
			if _, err := w.Write(chunk); err != nil {
				return
			}
		}
	}))
	defer server.Close()

	result, err := ListModels(context.Background(), Config{
		BaseURL:   server.URL,
		APIKey:    secret,
		APIFormat: APIFormatAnthropic,
		Timeout:   5 * time.Second,
	})
	if err == nil {
		t.Fatal("expected response body limit error")
	}
	if !strings.Contains(err.Error(), "超过上限") || !strings.Contains(err.Error(), "4194304") {
		t.Fatalf("error = %q, want 4MB limit message", err.Error())
	}
	if strings.Contains(err.Error(), secret) {
		t.Fatalf("error leaked API key: %v", err)
	}
	if result.Count != 0 || result.Models != nil {
		t.Fatalf("failed call must return zero result, got %+v", result)
	}
}

func TestAIListModelsTimeoutAndCanceledContext(t *testing.T) {
	const secret = "sk-models-timeout-secret"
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
	result, err := ListModels(context.Background(), Config{
		BaseURL:   server.URL + "/v1?token=" + secret,
		APIKey:    secret,
		APIFormat: APIFormatOpenAIResponses,
		Timeout:   80 * time.Millisecond,
	})
	elapsed := time.Since(started)
	if err == nil {
		t.Fatal("expected timeout error")
	}
	if !strings.Contains(err.Error(), "超时") {
		t.Fatalf("error = %q, want timeout message", err.Error())
	}
	if strings.Contains(err.Error(), secret) || strings.Contains(err.Error(), "token=") {
		t.Fatalf("timeout error leaked key/query: %v", err)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("timeout took too long: %s", elapsed)
	}
	if result.Count != 0 || result.Models != nil {
		t.Fatalf("timed out call must return zero result, got %+v", result)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err = ListModels(ctx, Config{
		BaseURL:   server.URL,
		APIKey:    secret,
		APIFormat: APIFormatAnthropic,
		Timeout:   time.Second,
	})
	if err == nil || !strings.Contains(err.Error(), "取消") {
		t.Fatalf("canceled context error = %v, want cancellation message", err)
	}
}

func TestAIListModelsMalformedJSON(t *testing.T) {
	const secret = "sk-models-malformed-secret"
	bodies := []string{
		`{"data":[`,
		`not json at all ` + secret,
		``,
		`{"data":"oops"}`,
		`"just a string"`,
	}
	for i, body := range bodies {
		t.Run(fmt.Sprintf("body-%d", i), func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, body)
			}))
			defer server.Close()

			result, err := ListModels(context.Background(), Config{
				BaseURL:   server.URL,
				APIKey:    secret,
				APIFormat: APIFormatOpenAIChat,
				Timeout:   2 * time.Second,
			})
			if err == nil {
				t.Fatalf("expected malformed JSON error for body %q", body)
			}
			if !strings.Contains(err.Error(), "解析 AI 模型列表响应失败") {
				t.Fatalf("error = %q, want parse failure message", err.Error())
			}
			if strings.Contains(err.Error(), secret) {
				t.Fatalf("parse error leaked API key: %v", err)
			}
			if result.Count != 0 || result.Models != nil {
				t.Fatalf("failed call must return zero result, got %+v", result)
			}
		})
	}
}

func TestAIListModelsRejectsInvalidFormatAndEmptyURL(t *testing.T) {
	const secret = "sk-models-invalid-secret"
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = io.WriteString(w, `{"data":[]}`)
	}))
	defer server.Close()

	cases := []struct {
		name     string
		baseURL  string
		format   string
		wantText string
	}{
		{
			name:     "empty base url",
			baseURL:  "   ",
			format:   APIFormatOpenAIChat,
			wantText: "Base URL",
		},
		{
			name:     "unknown format",
			baseURL:  server.URL + "/v1?token=" + secret,
			format:   " gemini ",
			wantText: "不支持",
		},
		{
			name:     "unsupported scheme",
			baseURL:  "ftp://relay.example.com/v1?token=" + secret,
			format:   APIFormatAnthropic,
			wantText: "http",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			before := hits.Load()
			result, err := ListModels(context.Background(), Config{
				BaseURL:   tc.baseURL,
				APIKey:    secret,
				APIFormat: tc.format,
				Timeout:   2 * time.Second,
			})
			if err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
			if !strings.Contains(err.Error(), tc.wantText) {
				t.Fatalf("error = %q, want substring %q", err.Error(), tc.wantText)
			}
			if strings.Contains(err.Error(), secret) || strings.Contains(err.Error(), "token=") {
				t.Fatalf("error leaked key/query: %v", err)
			}
			if result.Count != 0 || result.Models != nil {
				t.Fatalf("invalid call must return zero result, got %+v", result)
			}
			if hits.Load() != before {
				t.Fatalf("invalid request must not reach network")
			}
		})
	}
}

func TestAIListModelsTransportErrorHidesURL(t *testing.T) {
	const secret = "sk-models-transport-secret"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"data":[]}`)
	}))
	closedURL := server.URL
	server.Close()

	result, err := ListModels(context.Background(), Config{
		BaseURL:   closedURL + "/relay/v1?token=" + secret + "&mode=debug",
		APIKey:    secret,
		APIFormat: APIFormatOpenAIChat,
		Timeout:   2 * time.Second,
	})
	if err == nil {
		t.Fatal("expected transport error for closed server")
	}
	if !strings.Contains(err.Error(), "AI 请求失败") {
		t.Fatalf("error = %q, want transport failure message", err.Error())
	}
	for _, banned := range []string{secret, "token=", "mode=debug", "/relay/v1", "?", "http://"} {
		if strings.Contains(err.Error(), banned) {
			t.Fatalf("error leaked %q: %v", banned, err)
		}
	}
	if result.Count != 0 || result.Models != nil {
		t.Fatalf("failed call must return zero result, got %+v", result)
	}
}
