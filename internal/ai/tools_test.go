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

func asObject(t *testing.T, label string, value any) map[string]any {
	t.Helper()
	object, ok := value.(map[string]any)
	if !ok {
		t.Fatalf("%s = %#v, want JSON object", label, value)
	}
	return object
}

func asArray(t *testing.T, label string, value any) []any {
	t.Helper()
	array, ok := value.([]any)
	if !ok {
		t.Fatalf("%s = %#v, want JSON array", label, value)
	}
	return array
}

func assertMapKeys(t *testing.T, label string, object map[string]any, want ...string) {
	t.Helper()
	if len(object) != len(want) {
		t.Fatalf("%s keys = %v, want exactly %v", label, object, want)
	}
	for _, key := range want {
		if _, ok := object[key]; !ok {
			t.Fatalf("%s missing key %q: %v", label, key, object)
		}
	}
}

func TestAIToolsValidationRejectsInvalidDefinitionsAndToolMessages(t *testing.T) {
	const secret = "sk-tools-validation-secret"
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		writeSuccess(w, "m", "unexpected", 0, 0, 0)
	}))
	defer server.Close()

	validSchema := json.RawMessage(`{"type":"object","properties":{"q":{"type":"string"}}}`)
	validTool := func(name string) Tool {
		return Tool{Name: name, Description: "desc", Parameters: validSchema}
	}
	var tooMany []Tool
	for i := 0; i < MaxTools+1; i++ {
		tooMany = append(tooMany, validTool(fmt.Sprintf("tool_%d", i)))
	}
	cases := []struct {
		name       string
		tools      []Tool
		wantSubstr string
	}{
		{name: "too many tools", tools: tooMany, wantSubstr: "上限"},
		{name: "uppercase name", tools: []Tool{{Name: "Get_Weather", Parameters: validSchema}}, wantSubstr: "name"},
		{name: "leading digit name", tools: []Tool{{Name: "1weather", Parameters: validSchema}}, wantSubstr: "name"},
		{name: "hyphen name", tools: []Tool{{Name: "get-weather", Parameters: validSchema}}, wantSubstr: "name"},
		{name: "space name", tools: []Tool{{Name: "get weather", Parameters: validSchema}}, wantSubstr: "name"},
		{name: "empty name", tools: []Tool{{Name: "", Parameters: validSchema}}, wantSubstr: "name"},
		{name: "duplicate name", tools: []Tool{validTool("get_weather"), validTool("get_weather")}, wantSubstr: "重复"},
		{name: "nil schema", tools: []Tool{{Name: "get_weather", Parameters: nil}}, wantSubstr: "inputSchema"},
		{name: "empty object schema missing type", tools: []Tool{{Name: "get_weather", Parameters: json.RawMessage(`{}`)}}, wantSubstr: "inputSchema"},
		{name: "invalid json schema", tools: []Tool{{Name: "get_weather", Parameters: json.RawMessage(`{"type":`)}}, wantSubstr: "inputSchema"},
		{name: "array schema", tools: []Tool{{Name: "get_weather", Parameters: json.RawMessage(`[]`)}}, wantSubstr: "inputSchema"},
		{name: "string schema", tools: []Tool{{Name: "get_weather", Parameters: json.RawMessage(`"object"`)}}, wantSubstr: "inputSchema"},
		{name: "type string schema", tools: []Tool{{Name: "get_weather", Parameters: json.RawMessage(`{"type":"string"}`)}}, wantSubstr: "inputSchema"},
		{name: "null schema", tools: []Tool{{Name: "get_weather", Parameters: json.RawMessage(`null`)}}, wantSubstr: "inputSchema"},
	}
	formats := []string{APIFormatOpenAIChat, APIFormatOpenAIResponses, APIFormatAnthropic}
	for _, format := range formats {
		for _, tc := range cases {
			t.Run(format+"/"+tc.name, func(t *testing.T) {
				before := hits.Load()
				result, err := Chat(context.Background(), Config{
					BaseURL:   server.URL + "/v1?token=" + secret,
					APIKey:    secret,
					Model:     "m",
					APIFormat: format,
					Tools:     tc.tools,
					Timeout:   2 * time.Second,
				}, []Message{{Role: "user", Content: "hi"}})
				if err == nil {
					t.Fatalf("expected validation error for %s/%s", format, tc.name)
				}
				if !strings.Contains(err.Error(), tc.wantSubstr) {
					t.Fatalf("error = %q, want substring %q", err.Error(), tc.wantSubstr)
				}
				for _, banned := range []string{secret, "token=", "properties"} {
					if strings.Contains(err.Error(), banned) {
						t.Fatalf("error leaked %q: %v", banned, err)
					}
				}
				if !isZeroAIResult(result) {
					t.Fatalf("invalid call must return zero Result, got %+v", result)
				}
				if hits.Load() != before {
					t.Fatalf("invalid tools must not reach network")
				}
			})
		}

		t.Run(format+"/tool message missing toolCallId", func(t *testing.T) {
			before := hits.Load()
			result, err := Chat(context.Background(), Config{
				BaseURL:   server.URL + "/v1",
				APIKey:    secret,
				Model:     "m",
				APIFormat: format,
				Timeout:   2 * time.Second,
			}, []Message{
				{Role: "user", Content: "hi"},
				{Role: "tool", Content: "result"},
			})
			if err == nil || !strings.Contains(err.Error(), "toolCallId") {
				t.Fatalf("error = %v, want missing toolCallId validation error", err)
			}
			if strings.Contains(err.Error(), secret) || !isZeroAIResult(result) || hits.Load() != before {
				t.Fatalf("invalid tool message must be rejected without network: result=%+v err=%v hits=%d", result, err, hits.Load())
			}
		})
	}
}

func TestAIOpenAIChatToolsRequestAndToolHistoryMapping(t *testing.T) {
	capturedCh := make(chan map[string]any, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		var raw map[string]any
		_ = json.Unmarshal(payload, &raw)
		capturedCh <- raw
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"model":"m","choices":[{"message":{"role":"assistant","content":"ok"}}]}`)
	}))
	defer server.Close()

	weatherSchema := json.RawMessage(`{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}`)
	emptySchema := json.RawMessage(`{"type":"object","properties":{}}`)
	tools := []Tool{
		{Name: "get_weather", Description: "查询天气", Parameters: weatherSchema},
		{Name: "search_docs", Description: "", Parameters: emptySchema},
	}
	messages := []Message{
		{Role: "system", Content: "sys"},
		{Role: "user", Content: "查天气"},
		{
			Role:    "assistant",
			Content: "我来查询",
			ToolCalls: []ToolCall{
				{ID: "call_1", Name: "get_weather", Arguments: `{"city":"上海"}`},
				{ID: "call_2", Name: "search_docs", Arguments: "   "},
			},
		},
		{Role: "tool", ToolCallID: "call_1", Content: `{"temp":22}`},
		{Role: "tool", ToolCallID: "call_2", Content: "no result"},
		{
			Role:      "assistant",
			Content:   "",
			ToolCalls: []ToolCall{{ID: "call_3", Name: "search_docs", Arguments: ""}},
		},
		{Role: "tool", ToolCallID: "call_3", Content: "done"},
		{Role: "user", Content: "继续"},
	}

	result, err := Chat(context.Background(), Config{
		BaseURL:         server.URL + "/v1",
		APIKey:          "sk-chat-tools-secret",
		Model:           "m",
		APIFormat:       APIFormatOpenAIChat,
		Temperature:     0.2,
		MaxTokens:       256,
		Tools:           tools,
		ReasoningEffort: "xhigh",
		Timeout:         2 * time.Second,
	}, messages)
	if err != nil {
		t.Fatalf("Chat returned error: %v", err)
	}
	if result.Content != "ok" || len(result.ToolCalls) != 0 {
		t.Fatalf("unexpected result: %+v", result)
	}
	raw := <-capturedCh
	assertMapKeys(t, "chat request", raw, "model", "messages", "tools", "temperature", "max_tokens", "stream", "reasoning_effort")

	toolsArray := asArray(t, "tools", raw["tools"])
	if len(toolsArray) != 2 {
		t.Fatalf("tools length = %d, want 2", len(toolsArray))
	}
	tool0 := asObject(t, "tools[0]", toolsArray[0])
	assertMapKeys(t, "tools[0]", tool0, "type", "function")
	if tool0["type"] != "function" {
		t.Fatalf("tools[0].type = %v, want function", tool0["type"])
	}
	fn0 := asObject(t, "tools[0].function", tool0["function"])
	assertMapKeys(t, "tools[0].function", fn0, "name", "description", "parameters")
	if fn0["name"] != "get_weather" || fn0["description"] != "查询天气" {
		t.Fatalf("unexpected tools[0].function: %#v", fn0)
	}
	params0 := asObject(t, "tools[0].function.parameters", fn0["parameters"])
	if params0["type"] != "object" {
		t.Fatalf("parameters.type = %v, want object", params0["type"])
	}
	required := asArray(t, "parameters.required", params0["required"])
	if len(required) != 1 || required[0] != "city" {
		t.Fatalf("parameters.required = %#v, want [city]", required)
	}
	tool1 := asObject(t, "tools[1]", toolsArray[1])
	fn1 := asObject(t, "tools[1].function", tool1["function"])
	assertMapKeys(t, "tools[1].function", fn1, "name", "description", "parameters")
	if fn1["name"] != "search_docs" || fn1["description"] != "" {
		t.Fatalf("unexpected tools[1].function: %#v", fn1)
	}
	params1 := asObject(t, "tools[1].function.parameters", fn1["parameters"])
	if params1["type"] != "object" {
		t.Fatalf("parameters.type = %v, want object", params1["type"])
	}

	wireMessages := asArray(t, "messages", raw["messages"])
	if len(wireMessages) != 8 {
		t.Fatalf("messages length = %d, want 8", len(wireMessages))
	}
	m0 := asObject(t, "messages[0]", wireMessages[0])
	assertMapKeys(t, "messages[0]", m0, "role", "content")
	if m0["role"] != "system" || m0["content"] != "sys" {
		t.Fatalf("unexpected messages[0]: %#v", m0)
	}
	m1 := asObject(t, "messages[1]", wireMessages[1])
	assertMapKeys(t, "messages[1]", m1, "role", "content")
	if m1["role"] != "user" || m1["content"] != "查天气" {
		t.Fatalf("unexpected messages[1]: %#v", m1)
	}
	m2 := asObject(t, "messages[2]", wireMessages[2])
	assertMapKeys(t, "messages[2]", m2, "role", "content", "tool_calls")
	if m2["role"] != "assistant" || m2["content"] != "我来查询" {
		t.Fatalf("unexpected messages[2]: %#v", m2)
	}
	calls := asArray(t, "messages[2].tool_calls", m2["tool_calls"])
	if len(calls) != 2 {
		t.Fatalf("assistant tool_calls length = %d, want 2", len(calls))
	}
	call0 := asObject(t, "tool_calls[0]", calls[0])
	assertMapKeys(t, "tool_calls[0]", call0, "id", "type", "function")
	if call0["id"] != "call_1" || call0["type"] != "function" {
		t.Fatalf("unexpected tool_calls[0]: %#v", call0)
	}
	fnCall0 := asObject(t, "tool_calls[0].function", call0["function"])
	assertMapKeys(t, "tool_calls[0].function", fnCall0, "name", "arguments")
	if fnCall0["name"] != "get_weather" || fnCall0["arguments"] != `{"city":"上海"}` {
		t.Fatalf("unexpected tool_calls[0].function: %#v", fnCall0)
	}
	call1 := asObject(t, "tool_calls[1]", calls[1])
	fnCall1 := asObject(t, "tool_calls[1].function", call1["function"])
	if fnCall1["name"] != "search_docs" || fnCall1["arguments"] != "{}" {
		t.Fatalf("empty arguments must normalize to {}, got %#v", fnCall1)
	}
	m3 := asObject(t, "messages[3]", wireMessages[3])
	assertMapKeys(t, "messages[3]", m3, "role", "tool_call_id", "content")
	if m3["role"] != "tool" || m3["tool_call_id"] != "call_1" || m3["content"] != `{"temp":22}` {
		t.Fatalf("unexpected tool message: %#v", m3)
	}
	m4 := asObject(t, "messages[4]", wireMessages[4])
	assertMapKeys(t, "messages[4]", m4, "role", "tool_call_id", "content")
	if m4["tool_call_id"] != "call_2" || m4["content"] != "no result" {
		t.Fatalf("unexpected tool message: %#v", m4)
	}
	m5 := asObject(t, "messages[5]", wireMessages[5])
	assertMapKeys(t, "messages[5]", m5, "role", "content", "tool_calls")
	if m5["role"] != "assistant" || m5["content"] != "" {
		t.Fatalf("assistant with empty content must keep content \"\": %#v", m5)
	}
	emptyCalls := asArray(t, "messages[5].tool_calls", m5["tool_calls"])
	if len(emptyCalls) != 1 {
		t.Fatalf("messages[5].tool_calls length = %d, want 1", len(emptyCalls))
	}
	emptyCall := asObject(t, "messages[5].tool_calls[0]", emptyCalls[0])
	emptyFn := asObject(t, "messages[5].tool_calls[0].function", emptyCall["function"])
	if emptyCall["id"] != "call_3" || emptyFn["arguments"] != "{}" {
		t.Fatalf("unexpected empty-content assistant tool call: %#v", emptyCall)
	}
	m6 := asObject(t, "messages[6]", wireMessages[6])
	assertMapKeys(t, "messages[6]", m6, "role", "tool_call_id", "content")
	if m6["tool_call_id"] != "call_3" || m6["content"] != "done" {
		t.Fatalf("unexpected messages[6]: %#v", m6)
	}
	m7 := asObject(t, "messages[7]", wireMessages[7])
	assertMapKeys(t, "messages[7]", m7, "role", "content")
	if m7["role"] != "user" || m7["content"] != "继续" {
		t.Fatalf("unexpected messages[7]: %#v", m7)
	}
}

func TestAIOpenAIChatToolCallsResponseParsing(t *testing.T) {
	cases := []struct {
		name          string
		body          string
		wantContent   string
		wantReasoning string
		wantToolCalls []ToolCall
	}{
		{
			name:          "text reasoning and tool calls",
			body:          `{"model":"m","choices":[{"message":{"role":"assistant","content":"先查天气","reasoning_content":"思考","tool_calls":[{"id":"call_abc","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"上海\"}"}},{"id":"","type":"function","function":{"name":"search_docs","arguments":""}}]}}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}`,
			wantContent:   "先查天气",
			wantReasoning: "思考",
			wantToolCalls: []ToolCall{
				{ID: "call_abc", Name: "get_weather", Arguments: `{"city":"上海"}`},
				{ID: "call_1", Name: "search_docs", Arguments: "{}"},
			},
		},
		{
			name:        "only tool calls with empty content allowed",
			body:        `{"model":"m","choices":[{"message":{"role":"assistant","content":"","tool_calls":[{"id":"call_only","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"北京\"}"}}]}}]}`,
			wantContent: "",
			wantToolCalls: []ToolCall{
				{ID: "call_only", Name: "get_weather", Arguments: `{"city":"北京"}`},
			},
		},
		{
			name:        "missing content with generated call id",
			body:        `{"model":"m","choices":[{"message":{"role":"assistant","tool_calls":[{"type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"广州\"}"}}]}}]}`,
			wantContent: "",
			wantToolCalls: []ToolCall{
				{ID: "call_0", Name: "get_weather", Arguments: `{"city":"广州"}`},
			},
		},
		{
			name:        "object arguments compacted and null content allowed",
			body:        `{"model":"m","choices":[{"message":{"role":"assistant","content":null,"tool_calls":[{"id":"call_obj","type":"function","function":{"name":"get_weather","arguments":{"city":"深圳","days":2}}}]}}]}`,
			wantContent: "",
			wantToolCalls: []ToolCall{
				{ID: "call_obj", Name: "get_weather", Arguments: `{"city":"深圳","days":2}`},
			},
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
				Model:     "m",
				APIFormat: APIFormatOpenAIChat,
				Timeout:   2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err != nil {
				t.Fatalf("Chat returned error: %v", err)
			}
			if result.Content != tc.wantContent {
				t.Fatalf("content = %q, want %q", result.Content, tc.wantContent)
			}
			if result.ReasoningContent != tc.wantReasoning {
				t.Fatalf("reasoning = %q, want %q", result.ReasoningContent, tc.wantReasoning)
			}
			if !reflect.DeepEqual(result.ToolCalls, tc.wantToolCalls) {
				t.Fatalf("toolCalls = %#v, want %#v", result.ToolCalls, tc.wantToolCalls)
			}
		})
	}
}

func TestAIOpenAIResponsesToolsRequestAndToolHistoryMapping(t *testing.T) {
	capturedCh := make(chan map[string]any, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		var raw map[string]any
		_ = json.Unmarshal(payload, &raw)
		capturedCh <- raw
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"model":"m","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}]}`)
	}))
	defer server.Close()

	weatherSchema := json.RawMessage(`{"type":"object","properties":{"city":{"type":"string"}}}`)
	emptySchema := json.RawMessage(`{"type":"object","properties":{}}`)
	tools := []Tool{
		{Name: "get_weather", Description: "查询天气", Parameters: weatherSchema},
		{Name: "search_docs", Description: "", Parameters: emptySchema},
	}
	messages := []Message{
		{Role: "system", Content: "sys"},
		{Role: "user", Content: "查天气"},
		{
			Role:    "assistant",
			Content: "我来查询",
			ToolCalls: []ToolCall{
				{ID: "call_1", Name: "get_weather", Arguments: `{"city":"上海"}`},
				{ID: "call_2", Name: "search_docs", Arguments: "   "},
			},
		},
		{Role: "tool", ToolCallID: "call_1", Content: `{"temp":22}`},
		{Role: "tool", ToolCallID: "call_2", Content: ""},
		{
			Role:      "assistant",
			Content:   "",
			ToolCalls: []ToolCall{{ID: "call_3", Name: "search_docs", Arguments: ""}},
		},
		{Role: "tool", ToolCallID: "call_3", Content: "done"},
		{Role: "user", Content: "继续"},
	}

	result, err := Chat(context.Background(), Config{
		BaseURL:         server.URL + "/v1",
		APIKey:          "sk-responses-tools-secret",
		Model:           "m",
		APIFormat:       APIFormatOpenAIResponses,
		Temperature:     0.7,
		MaxTokens:       512,
		Tools:           tools,
		ReasoningEffort: "",
		Timeout:         2 * time.Second,
	}, messages)
	if err != nil {
		t.Fatalf("Chat returned error: %v", err)
	}
	if result.Content != "ok" || len(result.ToolCalls) != 0 {
		t.Fatalf("unexpected result: %+v", result)
	}
	raw := <-capturedCh
	assertMapKeys(t, "responses request", raw, "model", "input", "tools", "instructions", "max_output_tokens", "stream")
	if _, ok := raw["temperature"]; ok {
		t.Fatalf("responses request must not send temperature: %v", raw)
	}
	if _, ok := raw["reasoning"]; ok {
		t.Fatalf("empty reasoningEffort must omit reasoning: %v", raw)
	}
	if raw["instructions"] != "sys" {
		t.Fatalf("instructions = %v, want sys", raw["instructions"])
	}

	toolsArray := asArray(t, "tools", raw["tools"])
	if len(toolsArray) != 2 {
		t.Fatalf("tools length = %d, want 2", len(toolsArray))
	}
	tool0 := asObject(t, "tools[0]", toolsArray[0])
	assertMapKeys(t, "tools[0]", tool0, "type", "name", "description", "parameters")
	if tool0["type"] != "function" || tool0["name"] != "get_weather" || tool0["description"] != "查询天气" {
		t.Fatalf("unexpected tools[0]: %#v", tool0)
	}
	params0 := asObject(t, "tools[0].parameters", tool0["parameters"])
	if params0["type"] != "object" {
		t.Fatalf("tools[0].parameters.type = %v, want object", params0["type"])
	}
	tool1 := asObject(t, "tools[1]", toolsArray[1])
	assertMapKeys(t, "tools[1]", tool1, "type", "name", "description", "parameters")
	if tool1["name"] != "search_docs" || tool1["description"] != "" {
		t.Fatalf("unexpected tools[1]: %#v", tool1)
	}

	input := asArray(t, "input", raw["input"])
	if len(input) != 9 {
		t.Fatalf("input length = %d, want 9: %#v", len(input), input)
	}
	m0 := asObject(t, "input[0]", input[0])
	assertMapKeys(t, "input[0]", m0, "role", "content")
	if m0["role"] != "user" {
		t.Fatalf("unexpected input[0]: %#v", m0)
	}
	m1 := asObject(t, "input[1]", input[1])
	assertMapKeys(t, "input[1]", m1, "role", "content")
	if m1["role"] != "assistant" {
		t.Fatalf("unexpected input[1]: %#v", m1)
	}
	parts1 := asArray(t, "input[1].content", m1["content"])
	p1 := asObject(t, "input[1].content[0]", parts1[0])
	if p1["type"] != "output_text" || p1["text"] != "我来查询" {
		t.Fatalf("unexpected assistant message item: %#v", m1)
	}
	fc0 := asObject(t, "input[2]", input[2])
	assertMapKeys(t, "input[2]", fc0, "type", "call_id", "name", "arguments")
	if fc0["type"] != "function_call" || fc0["call_id"] != "call_1" || fc0["name"] != "get_weather" || fc0["arguments"] != `{"city":"上海"}` {
		t.Fatalf("unexpected input[2]: %#v", fc0)
	}
	fc1 := asObject(t, "input[3]", input[3])
	assertMapKeys(t, "input[3]", fc1, "type", "call_id", "name", "arguments")
	if fc1["call_id"] != "call_2" || fc1["arguments"] != "{}" {
		t.Fatalf("unexpected input[3]: %#v", fc1)
	}
	out0 := asObject(t, "input[4]", input[4])
	assertMapKeys(t, "input[4]", out0, "type", "call_id", "output")
	if out0["type"] != "function_call_output" || out0["call_id"] != "call_1" || out0["output"] != `{"temp":22}` {
		t.Fatalf("unexpected input[4]: %#v", out0)
	}
	out1 := asObject(t, "input[5]", input[5])
	assertMapKeys(t, "input[5]", out1, "type", "call_id", "output")
	if out1["call_id"] != "call_2" || out1["output"] != "" {
		t.Fatalf("unexpected input[5]: %#v", out1)
	}
	fc2 := asObject(t, "input[6]", input[6])
	assertMapKeys(t, "input[6]", fc2, "type", "call_id", "name", "arguments")
	if fc2["type"] != "function_call" || fc2["call_id"] != "call_3" || fc2["arguments"] != "{}" {
		t.Fatalf("empty-content assistant with tool calls must emit only function_call: %#v", fc2)
	}
	out2 := asObject(t, "input[7]", input[7])
	assertMapKeys(t, "input[7]", out2, "type", "call_id", "output")
	if out2["call_id"] != "call_3" || out2["output"] != "done" {
		t.Fatalf("unexpected input[7]: %#v", out2)
	}
	m2 := asObject(t, "input[8]", input[8])
	assertMapKeys(t, "input[8]", m2, "role", "content")
	if m2["role"] != "user" {
		t.Fatalf("unexpected input[8]: %#v", m2)
	}
}

func TestAIOpenAIResponsesToolCallsResponseParsing(t *testing.T) {
	cases := []struct {
		name          string
		body          string
		wantContent   string
		wantReasoning string
		wantToolCalls []ToolCall
	}{
		{
			name: "reasoning function calls message and custom ignored",
			body: `{"model":"m","output":[
				{"type":"reasoning","summary":[{"type":"summary_text","text":"思考"}]},
				{"type":"function_call","id":"fc_1","call_id":"call_abc","name":"get_weather","arguments":"{\"city\":\"上海\"}"},
				{"type":"function_call","id":"fc_2","name":"search_docs","arguments":""},
				{"type":"custom","id":"cu_1","name":"custom_tool","input":"x"},
				{"type":"function_call","name":"get_weather","arguments":{"city":"北京","days":2}},
				{"type":"message","role":"assistant","content":[{"type":"output_text","text":"同时查询"}]}
			],"usage":{"input_tokens":1,"output_tokens":2,"total_tokens":3}}`,
			wantContent:   "同时查询",
			wantReasoning: "思考",
			wantToolCalls: []ToolCall{
				{ID: "call_abc", Name: "get_weather", Arguments: `{"city":"上海"}`},
				{ID: "fc_2", Name: "search_docs", Arguments: "{}"},
				{ID: "call_2", Name: "get_weather", Arguments: `{"city":"北京","days":2}`},
			},
		},
		{
			name:        "only function call with empty content allowed",
			body:        `{"model":"m","output":[{"type":"function_call","call_id":"call_only","name":"search_docs","arguments":""}],"usage":{"input_tokens":1,"output_tokens":2}}`,
			wantContent: "",
			wantToolCalls: []ToolCall{
				{ID: "call_only", Name: "search_docs", Arguments: "{}"},
			},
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
				Model:     "m",
				APIFormat: APIFormatOpenAIResponses,
				Timeout:   2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err != nil {
				t.Fatalf("Chat returned error: %v", err)
			}
			if result.Content != tc.wantContent {
				t.Fatalf("content = %q, want %q", result.Content, tc.wantContent)
			}
			if result.ReasoningContent != tc.wantReasoning {
				t.Fatalf("reasoning = %q, want %q", result.ReasoningContent, tc.wantReasoning)
			}
			if !reflect.DeepEqual(result.ToolCalls, tc.wantToolCalls) {
				t.Fatalf("toolCalls = %#v, want %#v", result.ToolCalls, tc.wantToolCalls)
			}
		})
	}
}

func TestAIAnthropicToolsRequestAndToolHistoryMapping(t *testing.T) {
	capturedCh := make(chan map[string]any, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		var raw map[string]any
		_ = json.Unmarshal(payload, &raw)
		capturedCh <- raw
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"model":"claude","content":[{"type":"text","text":"ok"}],"usage":{"input_tokens":1,"output_tokens":1}}`)
	}))
	defer server.Close()

	weatherSchema := json.RawMessage(`{"type":"object","properties":{"city":{"type":"string"}}}`)
	emptySchema := json.RawMessage(`{"type":"object","properties":{}}`)
	tools := []Tool{
		{Name: "get_weather", Description: "查询天气", Parameters: weatherSchema},
		{Name: "search_docs", Description: "", Parameters: emptySchema},
	}
	messages := []Message{
		{Role: "system", Content: "sys"},
		{Role: "user", Content: "查天气"},
		{
			Role:    "assistant",
			Content: "我来查询",
			ToolCalls: []ToolCall{
				{ID: "call_1", Name: "get_weather", Arguments: `{"city":"上海"}`},
				{ID: "call_2", Name: "search_docs", Arguments: "   "},
				{ID: "call_3", Name: "get_weather", Arguments: "not json"},
				{ID: "call_4", Name: "get_weather", Arguments: `[1,2]`},
			},
		},
		{Role: "tool", ToolCallID: "call_1", Content: "结果1"},
		{Role: "tool", ToolCallID: "call_2", Content: "结果2"},
		{Role: "tool", ToolCallID: "call_3", Content: ""},
		{Role: "user", Content: "普通用户"},
		{Role: "tool", ToolCallID: "call_4", Content: "异常历史后的结果"},
		{
			Role:      "assistant",
			Content:   "   ",
			ToolCalls: []ToolCall{{ID: "call_5", Name: "get_weather", Arguments: ""}},
		},
		{Role: "tool", ToolCallID: "call_5", Content: "结果5"},
	}

	result, err := Chat(context.Background(), Config{
		BaseURL:     server.URL + "/anthropic",
		APIKey:      "sk-anthropic-tools-secret",
		Model:       "claude",
		APIFormat:   APIFormatAnthropic,
		Temperature: 0.7,
		MaxTokens:   1024,
		Tools:       tools,
		Timeout:     2 * time.Second,
	}, messages)
	if err != nil {
		t.Fatalf("Chat returned error: %v", err)
	}
	if result.Content != "ok" || len(result.ToolCalls) != 0 {
		t.Fatalf("unexpected result: %+v", result)
	}
	raw := <-capturedCh
	assertMapKeys(t, "anthropic request", raw, "model", "max_tokens", "tools", "temperature", "system", "messages")
	if raw["system"] != "sys" {
		t.Fatalf("system = %v, want sys", raw["system"])
	}

	toolsArray := asArray(t, "tools", raw["tools"])
	if len(toolsArray) != 2 {
		t.Fatalf("tools length = %d, want 2", len(toolsArray))
	}
	tool0 := asObject(t, "tools[0]", toolsArray[0])
	assertMapKeys(t, "tools[0]", tool0, "name", "description", "input_schema")
	if tool0["name"] != "get_weather" || tool0["description"] != "查询天气" {
		t.Fatalf("unexpected tools[0]: %#v", tool0)
	}
	schema0 := asObject(t, "tools[0].input_schema", tool0["input_schema"])
	if schema0["type"] != "object" {
		t.Fatalf("input_schema.type = %v, want object", schema0["type"])
	}
	tool1 := asObject(t, "tools[1]", toolsArray[1])
	assertMapKeys(t, "tools[1]", tool1, "name", "description", "input_schema")
	if tool1["name"] != "search_docs" || tool1["description"] != "" {
		t.Fatalf("unexpected tools[1]: %#v", tool1)
	}

	wireMessages := asArray(t, "messages", raw["messages"])
	if len(wireMessages) != 7 {
		t.Fatalf("messages length = %d, want 7: %#v", len(wireMessages), wireMessages)
	}
	m0 := asObject(t, "messages[0]", wireMessages[0])
	assertMapKeys(t, "messages[0]", m0, "role", "content")
	if m0["role"] != "user" || m0["content"] != "查天气" {
		t.Fatalf("unexpected messages[0]: %#v", m0)
	}
	m1 := asObject(t, "messages[1]", wireMessages[1])
	assertMapKeys(t, "messages[1]", m1, "role", "content")
	if m1["role"] != "assistant" {
		t.Fatalf("unexpected messages[1]: %#v", m1)
	}
	blocks1 := asArray(t, "messages[1].content", m1["content"])
	if len(blocks1) != 5 {
		t.Fatalf("assistant blocks length = %d, want text + 4 tool_use: %#v", len(blocks1), blocks1)
	}
	textBlock := asObject(t, "messages[1].content[0]", blocks1[0])
	assertMapKeys(t, "messages[1].content[0]", textBlock, "type", "text")
	if textBlock["type"] != "text" || textBlock["text"] != "我来查询" {
		t.Fatalf("unexpected text block: %#v", textBlock)
	}
	toolUse0 := asObject(t, "messages[1].content[1]", blocks1[1])
	assertMapKeys(t, "messages[1].content[1]", toolUse0, "type", "id", "name", "input")
	if toolUse0["type"] != "tool_use" || toolUse0["id"] != "call_1" || toolUse0["name"] != "get_weather" {
		t.Fatalf("unexpected tool_use block: %#v", toolUse0)
	}
	input0 := asObject(t, "messages[1].content[1].input", toolUse0["input"])
	if input0["city"] != "上海" {
		t.Fatalf("tool_use input = %#v, want city 上海", input0)
	}
	wantFallbackIDs := []struct {
		index int
		id    string
	}{{2, "call_2"}, {3, "call_3"}, {4, "call_4"}}
	for _, want := range wantFallbackIDs {
		block := asObject(t, fmt.Sprintf("messages[1].content[%d]", want.index), blocks1[want.index])
		assertMapKeys(t, fmt.Sprintf("messages[1].content[%d]", want.index), block, "type", "id", "name", "input")
		if block["type"] != "tool_use" || block["id"] != want.id {
			t.Fatalf("unexpected tool_use block: %#v", block)
		}
		input := asObject(t, fmt.Sprintf("messages[1].content[%d].input", want.index), block["input"])
		if len(input) != 0 {
			t.Fatalf("empty/invalid/non-object arguments must become {}, got %#v", input)
		}
	}

	m2 := asObject(t, "messages[2]", wireMessages[2])
	assertMapKeys(t, "messages[2]", m2, "role", "content")
	if m2["role"] != "user" {
		t.Fatalf("unexpected messages[2]: %#v", m2)
	}
	results := asArray(t, "messages[2].content", m2["content"])
	if len(results) != 3 {
		t.Fatalf("consecutive tool results must merge into one user content array, got %#v", results)
	}
	for i, want := range []struct{ id, content string }{{"call_1", "结果1"}, {"call_2", "结果2"}, {"call_3", ""}} {
		block := asObject(t, fmt.Sprintf("messages[2].content[%d]", i), results[i])
		assertMapKeys(t, fmt.Sprintf("messages[2].content[%d]", i), block, "type", "tool_use_id", "content")
		if block["type"] != "tool_result" || block["tool_use_id"] != want.id || block["content"] != want.content {
			t.Fatalf("unexpected tool_result block: %#v", block)
		}
	}

	m3 := asObject(t, "messages[3]", wireMessages[3])
	assertMapKeys(t, "messages[3]", m3, "role", "content")
	if m3["role"] != "user" || m3["content"] != "普通用户" {
		t.Fatalf("unexpected messages[3]: %#v", m3)
	}
	m4 := asObject(t, "messages[4]", wireMessages[4])
	assertMapKeys(t, "messages[4]", m4, "role", "content")
	if m4["role"] != "user" {
		t.Fatalf("tool result after plain user string must open a new user content array: %#v", wireMessages[4])
	}
	lateResults := asArray(t, "messages[4].content", m4["content"])
	if len(lateResults) != 1 {
		t.Fatalf("late tool result array length = %d, want 1", len(lateResults))
	}
	lateBlock := asObject(t, "messages[4].content[0]", lateResults[0])
	assertMapKeys(t, "messages[4].content[0]", lateBlock, "type", "tool_use_id", "content")
	if lateBlock["type"] != "tool_result" || lateBlock["tool_use_id"] != "call_4" || lateBlock["content"] != "异常历史后的结果" {
		t.Fatalf("unexpected late tool_result: %#v", lateBlock)
	}

	m5 := asObject(t, "messages[5]", wireMessages[5])
	assertMapKeys(t, "messages[5]", m5, "role", "content")
	if m5["role"] != "assistant" {
		t.Fatalf("unexpected messages[5]: %#v", m5)
	}
	emptyBlocks := asArray(t, "messages[5].content", m5["content"])
	if len(emptyBlocks) != 1 {
		t.Fatalf("whitespace assistant content must not add a text block, got %#v", emptyBlocks)
	}
	emptyToolUse := asObject(t, "messages[5].content[0]", emptyBlocks[0])
	assertMapKeys(t, "messages[5].content[0]", emptyToolUse, "type", "id", "name", "input")
	if emptyToolUse["type"] != "tool_use" || emptyToolUse["id"] != "call_5" {
		t.Fatalf("unexpected empty-content assistant tool_use: %#v", emptyToolUse)
	}
	emptyInput := asObject(t, "messages[5].content[0].input", emptyToolUse["input"])
	if len(emptyInput) != 0 {
		t.Fatalf("empty arguments input = %#v, want {}", emptyInput)
	}

	m6 := asObject(t, "messages[6]", wireMessages[6])
	assertMapKeys(t, "messages[6]", m6, "role", "content")
	if m6["role"] != "user" {
		t.Fatalf("unexpected messages[6]: %#v", m6)
	}
	lastResults := asArray(t, "messages[6].content", m6["content"])
	lastBlock := asObject(t, "messages[6].content[0]", lastResults[0])
	if lastBlock["type"] != "tool_result" || lastBlock["tool_use_id"] != "call_5" || lastBlock["content"] != "结果5" {
		t.Fatalf("unexpected last tool_result: %#v", lastBlock)
	}
}

func TestAIAnthropicToolCallsResponseParsing(t *testing.T) {
	cases := []struct {
		name          string
		body          string
		wantContent   string
		wantReasoning string
		wantToolCalls []ToolCall
	}{
		{
			name: "thinking text tool_use and redacted skipped",
			body: `{"model":"claude","content":[
				{"type":"thinking","thinking":"思考过程"},
				{"type":"text","text":"我来"},
				{"type":"tool_use","id":"toolu_1","name":"get_weather","input":{"unit": "c", "city":"上海"}},
				{"type":"redacted_thinking","data":"enc"},
				{"type":"tool_use","id":"toolu_2","name":"search_docs"},
				{"type":"text","text":"查询。"}
			],"usage":{"input_tokens":1,"output_tokens":2}}`,
			wantContent:   "我来查询。",
			wantReasoning: "思考过程",
			wantToolCalls: []ToolCall{
				{ID: "toolu_1", Name: "get_weather", Arguments: `{"city":"上海","unit":"c"}`},
				{ID: "toolu_2", Name: "search_docs", Arguments: "{}"},
			},
		},
		{
			name:        "only tool_use with empty content allowed",
			body:        `{"model":"claude","content":[{"type":"tool_use","id":"toolu_only","name":"list_items","input":{}}],"usage":{"input_tokens":1,"output_tokens":2}}`,
			wantContent: "",
			wantToolCalls: []ToolCall{
				{ID: "toolu_only", Name: "list_items", Arguments: "{}"},
			},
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
				Model:     "claude",
				APIFormat: APIFormatAnthropic,
				Timeout:   2 * time.Second,
			}, []Message{{Role: "user", Content: "hi"}})
			if err != nil {
				t.Fatalf("Chat returned error: %v", err)
			}
			if result.Content != tc.wantContent {
				t.Fatalf("content = %q, want %q", result.Content, tc.wantContent)
			}
			if result.ReasoningContent != tc.wantReasoning {
				t.Fatalf("reasoning = %q, want %q", result.ReasoningContent, tc.wantReasoning)
			}
			if !reflect.DeepEqual(result.ToolCalls, tc.wantToolCalls) {
				t.Fatalf("toolCalls = %#v, want %#v", result.ToolCalls, tc.wantToolCalls)
			}
		})
	}
}

func TestAIResultToolCallsJSONContract(t *testing.T) {
	encoded, err := json.Marshal(Result{
		Content: "正文",
		ToolCalls: []ToolCall{
			{ID: "call_1", Name: "get_weather", Arguments: `{"city":"上海"}`},
		},
		Model: "m",
	})
	if err != nil {
		t.Fatalf("marshal Result: %v", err)
	}
	var object map[string]any
	if err := json.Unmarshal(encoded, &object); err != nil {
		t.Fatalf("unmarshal Result JSON: %v", err)
	}
	calls := asArray(t, "toolCalls", object["toolCalls"])
	if len(calls) != 1 {
		t.Fatalf("toolCalls length = %d, want 1", len(calls))
	}
	call := asObject(t, "toolCalls[0]", calls[0])
	assertMapKeys(t, "toolCalls[0]", call, "id", "name", "arguments")
	if call["id"] != "call_1" || call["name"] != "get_weather" || call["arguments"] != `{"city":"上海"}` {
		t.Fatalf("unexpected toolCalls[0]: %#v", call)
	}

	withoutCalls, err := json.Marshal(Result{Content: "正文", Model: "m"})
	if err != nil {
		t.Fatalf("marshal Result without tool calls: %v", err)
	}
	var plain map[string]any
	if err := json.Unmarshal(withoutCalls, &plain); err != nil {
		t.Fatalf("unmarshal Result without tool calls: %v", err)
	}
	if _, ok := plain["toolCalls"]; ok {
		t.Fatalf("nil ToolCalls must be omitted by omitempty: %v", plain)
	}
}
