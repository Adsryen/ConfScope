package ai

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestAIReasoningContentOpenAIChat(t *testing.T) {
	cases := []struct {
		name          string
		body          string
		wantContent   string
		wantReasoning string
		wantErr       string
	}{
		{
			name:          "reasoning_content string",
			body:          `{"model":"m","choices":[{"message":{"role":"assistant","content":"正文-chat","reasoning_content":"思考-chat"}}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`,
			wantContent:   "正文-chat",
			wantReasoning: "思考-chat",
		},
		{
			name:          "reasoning string",
			body:          `{"model":"m","choices":[{"message":{"role":"assistant","content":"正文","reasoning":"思考字符串"}}]}`,
			wantContent:   "正文",
			wantReasoning: "思考字符串",
		},
		{
			name:          "reasoning array with text summary content",
			body:          `{"model":"m","choices":[{"message":{"role":"assistant","content":"正文","reasoning":[{"type":"reasoning.text","text":"思考一"},{"summary":"思考二"},{"content":[{"text":"思考三"}]}]}}]}`,
			wantContent:   "正文",
			wantReasoning: "思考一\n\n思考二\n\n思考三",
		},
		{
			name:          "reasoning object extracts text summary content in order",
			body:          `{"model":"m","choices":[{"message":{"role":"assistant","content":"正文","reasoning":{"text":"T","summary":"S","content":"C"}}}]}`,
			wantContent:   "正文",
			wantReasoning: "T\n\nS\n\nC",
		},
		{
			name:          "reasoning_details array text and summary",
			body:          `{"model":"m","choices":[{"message":{"role":"assistant","content":"正文","reasoning_details":[{"type":"reasoning.text","text":"细节一"},{"type":"reasoning.summary","summary":"细节二"}]}}]}`,
			wantContent:   "正文",
			wantReasoning: "细节一\n\n细节二",
		},
		{
			name:          "all reasoning fields collected in order",
			body:          `{"model":"m","choices":[{"message":{"role":"assistant","content":"正文","reasoning_content":"RC","reasoning":"R","reasoning_details":[{"text":"D"}]}}]}`,
			wantContent:   "正文",
			wantReasoning: "RC\n\nR\n\nD",
		},
		{
			name:          "no reasoning fields",
			body:          `{"model":"m","choices":[{"message":{"role":"assistant","content":"只有正文"}}]}`,
			wantContent:   "只有正文",
			wantReasoning: "",
		},
		{
			name:          "malformed reasoning field ignored",
			body:          `{"model":"m","choices":[{"message":{"role":"assistant","content":"正文","reasoning":123,"reasoning_details":123}}]}`,
			wantContent:   "正文",
			wantReasoning: "",
		},
		{
			name:          "content array text parts extracted without reasoning",
			body:          `{"model":"m","choices":[{"message":{"role":"assistant","content":[{"type":"text","text":"正文片段一"},{"type":"output_text","text":"正文片段二"},{"type":"reasoning","text":"不应入正文"}]}}]}`,
			wantContent:   "正文片段一正文片段二",
			wantReasoning: "",
		},
		{
			name:    "only reasoning without content still errors",
			body:    `{"model":"m","choices":[{"message":{"role":"assistant","reasoning_content":"只有思考"}}]}`,
			wantErr: "内容为空",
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
				BaseURL:   server.URL + "/v1",
				APIKey:    "sk-chat-reasoning-content-secret",
				Model:     "m",
				APIFormat: APIFormatOpenAIChat,
				Timeout:   2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("error = %v, want substring %q", err, tc.wantErr)
				}
				if !isZeroAIResult(result) {
					t.Fatalf("failed call must return zero Result, got %+v", result)
				}
				return
			}
			if err != nil {
				t.Fatalf("Chat returned error: %v", err)
			}
			if result.Content != tc.wantContent {
				t.Fatalf("content = %q, want %q", result.Content, tc.wantContent)
			}
			if result.ReasoningContent != tc.wantReasoning {
				t.Fatalf("reasoningContent = %q, want %q", result.ReasoningContent, tc.wantReasoning)
			}
			if strings.Contains(result.Content, "思考") || strings.Contains(result.Content, "不应入正文") {
				t.Fatalf("reasoning leaked into content: %q", result.Content)
			}
		})
	}
}

func TestAIReasoningContentResponses(t *testing.T) {
	cases := []struct {
		name          string
		body          string
		wantContent   string
		wantReasoning string
		wantErr       string
	}{
		{
			name: "summary preferred content fallback and message kept separate",
			body: `{
				"model":"resp-model",
				"output":[
					{"type":"reasoning","summary":[{"type":"summary_text","text":"摘要一"},{"type":"text","text":"摘要二"}],"content":[{"type":"reasoning_text","text":"内容忽略"}]},
					{"type":"reasoning","content":[{"type":"reasoning_text","text":"内容三"},{"type":"text","text":"内容四"}]},
					{"type":"message","role":"assistant","content":[{"type":"output_text","text":"正文一"},{"type":"refusal","refusal":"ignored"},{"type":"output_text","text":"正文二"}]},
					{"type":"reasoning","reasoning_content":"兼容RC","thinking":"兼容思考"}
				],
				"usage":{"input_tokens":2,"output_tokens":3,"total_tokens":5}
			}`,
			wantContent:   "正文一正文二",
			wantReasoning: "摘要一\n\n摘要二\n\n内容三\n\n内容四\n\n兼容RC\n\n兼容思考",
		},
		{
			name: "summary takes precedence over content",
			body: `{"model":"m","output":[
				{"type":"reasoning","summary":[{"type":"summary_text","text":"摘要优先"}],"content":[{"type":"reasoning_text","text":"内容忽略"}]},
				{"type":"message","content":[{"type":"output_text","text":"正文"}]}
			]}`,
			wantContent:   "正文",
			wantReasoning: "摘要优先",
		},
		{
			name: "thinking string only fallback",
			body: `{"model":"m","output":[
				{"type":"reasoning","thinking":"兼容思考"},
				{"type":"message","content":[{"type":"output_text","text":"正文"}]}
			]}`,
			wantContent:   "正文",
			wantReasoning: "兼容思考",
		},
		{
			name: "no reasoning fields",
			body: `{"model":"m","output":[
				{"type":"message","content":[{"type":"output_text","text":"只有正文"}]}
			]}`,
			wantContent:   "只有正文",
			wantReasoning: "",
		},
		{
			name: "only reasoning without message text still errors",
			body: `{"model":"m","output":[
				{"type":"reasoning","summary":[{"type":"summary_text","text":"只有思考"}]}
			]}`,
			wantErr: "内容为空",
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
				BaseURL:   server.URL + "/v1",
				APIKey:    "sk-responses-reasoning-content-secret",
				Model:     "m",
				APIFormat: APIFormatOpenAIResponses,
				Timeout:   2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("error = %v, want substring %q", err, tc.wantErr)
				}
				if !isZeroAIResult(result) {
					t.Fatalf("failed call must return zero Result, got %+v", result)
				}
				return
			}
			if err != nil {
				t.Fatalf("Chat returned error: %v", err)
			}
			if result.Content != tc.wantContent {
				t.Fatalf("content = %q, want %q", result.Content, tc.wantContent)
			}
			if result.ReasoningContent != tc.wantReasoning {
				t.Fatalf("reasoningContent = %q, want %q", result.ReasoningContent, tc.wantReasoning)
			}
			if strings.Contains(result.Content, "思考") || strings.Contains(result.Content, "摘要") || strings.Contains(result.Content, "内容") {
				t.Fatalf("reasoning leaked into content: %q", result.Content)
			}
		})
	}
}

func TestAIReasoningContentAnthropic(t *testing.T) {
	cases := []struct {
		name          string
		body          string
		wantContent   string
		wantReasoning string
		wantErr       string
	}{
		{
			name: "thinking blocks separated from text and redacted skipped",
			body: `{"model":"claude","content":[
				{"type":"thinking","thinking":"思考一"},
				{"type":"redacted_thinking","data":"encrypted-should-not-appear"},
				{"type":"text","text":"正文一"},
				{"type":"thinking","thinking":"思考二"},
				{"type":"reasoning","text":"兼容推理"},
				{"type":"reasoning","thinking":"兼容思考字段"},
				{"type":"text","text":"正文二"}
			],"usage":{"input_tokens":1,"output_tokens":2}}`,
			wantContent:   "正文一正文二",
			wantReasoning: "思考一\n\n思考二\n\n兼容推理\n\n兼容思考字段",
		},
		{
			name:          "no thinking blocks",
			body:          `{"model":"claude","content":[{"type":"text","text":"只有正文"}],"usage":{"input_tokens":1,"output_tokens":2}}`,
			wantContent:   "只有正文",
			wantReasoning: "",
		},
		{
			name:          "only thinking without text returns empty content and reasoning",
			body:          `{"model":"claude","content":[{"type":"thinking","thinking":"只有思考"}],"usage":{"input_tokens":1,"output_tokens":2}}`,
			wantContent:   "",
			wantReasoning: "只有思考",
		},
		{
			name:    "redacted thinking alone is skipped and still errors",
			body:    `{"model":"claude","content":[{"type":"redacted_thinking","data":"encrypted"}],"usage":{"input_tokens":1,"output_tokens":2}}`,
			wantErr: "内容为空",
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
				BaseURL:   server.URL + "/anthropic",
				APIKey:    "sk-anthropic-reasoning-content-secret",
				Model:     "claude",
				APIFormat: APIFormatAnthropic,
				Timeout:   2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("error = %v, want substring %q", err, tc.wantErr)
				}
				if !isZeroAIResult(result) {
					t.Fatalf("failed call must return zero Result, got %+v", result)
				}
				return
			}
			if err != nil {
				t.Fatalf("Chat returned error: %v", err)
			}
			if result.Content != tc.wantContent {
				t.Fatalf("content = %q, want %q", result.Content, tc.wantContent)
			}
			if result.ReasoningContent != tc.wantReasoning {
				t.Fatalf("reasoningContent = %q, want %q", result.ReasoningContent, tc.wantReasoning)
			}
			combined := result.Content + result.ReasoningContent
			if strings.Contains(combined, "encrypted") {
				t.Fatalf("redacted thinking leaked into result: %+v", result)
			}
			if strings.Contains(result.Content, "思考") || strings.Contains(result.Content, "兼容") {
				t.Fatalf("thinking leaked into content: %q", result.Content)
			}
		})
	}
}

func TestAIReasoningContentNotTruncated(t *testing.T) {
	longReasoning := strings.Repeat("思考内容-", 3000)
	body, err := json.Marshal(map[string]any{
		"model": "m",
		"choices": []any{
			map[string]any{
				"message": map[string]any{
					"role":              "assistant",
					"content":           "ok",
					"reasoning_content": longReasoning,
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("marshal response: %v", err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(body)
	}))
	defer server.Close()

	result, err := Chat(context.Background(), Config{
		BaseURL:   server.URL,
		Model:     "m",
		APIFormat: APIFormatOpenAIChat,
		Timeout:   2 * time.Second,
	}, []Message{{Role: "user", Content: "hi"}})
	if err != nil {
		t.Fatalf("Chat returned error: %v", err)
	}
	if result.ReasoningContent != longReasoning {
		t.Fatalf("reasoningContent length = %d, want full %d without truncation", len(result.ReasoningContent), len(longReasoning))
	}
}

func TestAIResultReasoningContentJSONContract(t *testing.T) {
	encoded, err := json.Marshal(Result{
		Content:          "正文",
		ReasoningContent: "思考",
		Model:            "m",
		DurationMs:       5,
		Usage:            Usage{PromptTokens: 1, CompletionTokens: 2, TotalTokens: 3},
	})
	if err != nil {
		t.Fatalf("marshal Result: %v", err)
	}
	var object map[string]any
	if err := json.Unmarshal(encoded, &object); err != nil {
		t.Fatalf("unmarshal Result JSON: %v", err)
	}
	if object["reasoningContent"] != "思考" || object["content"] != "正文" {
		t.Fatalf("Result JSON missing reasoningContent/content: %v", object)
	}
	if _, ok := object["reasoning_content"]; ok {
		t.Fatalf("Result JSON must use reasoningContent key, got %v", object)
	}
}
