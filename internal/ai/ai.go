// Package ai 提供内置 AI 后端的最小 HTTP 客户端。
//
// 支持 OpenAI 兼容 Chat Completions、OpenAI Responses API 与 Anthropic Messages API。
// 只依赖标准库：支持官方 API 与任意兼容的中转站 Base URL，不写死域名。
// 该包不读取配置、不落盘密钥；调用方负责传入 API Key 并在审计中脱敏。
package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	// DefaultTimeout 是未显式配置超时时的默认请求超时（含读取响应体）。
	DefaultTimeout = 90 * time.Second
	// DefaultMaxTokens 是 max_tokens 未提供（<=0）时的默认值。
	DefaultMaxTokens = 2048
	// MaxOutputTokens 是单次请求允许的最大 max_tokens。
	MaxOutputTokens = 8192
	// MaxTemperature 是允许的最大 temperature（合法区间 0..2，0 合法）。
	MaxTemperature = 2.0
	// MaxMessages 是一次请求允许的最大消息条数（含 system 消息）。
	MaxMessages = 128
	// MaxTotalMessageBytes 是所有消息 content 的字节总量上限。
	MaxTotalMessageBytes = 256 * 1024
	// MaxResponseBytes 是单次响应体允许读取的最大字节数（8MB）。
	MaxResponseBytes int64 = 8 << 20

	// APIFormatOpenAIChat 是 OpenAI 兼容 Chat Completions 格式（默认，空值等价于此）。
	APIFormatOpenAIChat = "openai-chat"
	// APIFormatOpenAIResponses 是 OpenAI Responses API 格式。
	APIFormatOpenAIResponses = "openai-responses"
	// APIFormatAnthropic 是 Anthropic Messages API 格式。
	APIFormatAnthropic = "anthropic"

	// MaxReasoningEffortLength 是 reasoningEffort 允许的最大字符数。
	MaxReasoningEffortLength = 64

	anthropicThinkingMinMaxTokens = 2048
	anthropicThinkingBudgetTokens = 1024
)

// Message 是一条对话消息。
type Message struct {
	Role       string     `json:"role"`
	Content    string     `json:"content"`
	ToolCalls  []ToolCall `json:"toolCalls,omitempty"`
	ToolCallID string     `json:"toolCallId,omitempty"`
	Name       string     `json:"name,omitempty"`
}

// Config 是调用 Chat 所需的配置。
//
// APIFormat 为空时使用 openai-chat；可选 openai-responses、anthropic。
// ReasoningEffort 是模型配置传入的 API 参数值：空值/纯空白不附加协议级推理参数；
// 长度不超过 MaxReasoningEffortLength 且不含控制字符，否则会在发起请求前报错。
// Temperature 为 0 是合法值（表示确定性输出），会原样发送（Responses 协议不发送该字段）；
// MaxTokens <= 0 时使用 DefaultMaxTokens；Timeout <= 0 时使用 DefaultTimeout。
// Tools 是本次请求可用的工具定义（最多 MaxTools 个）。
type Config struct {
	BaseURL         string
	APIKey          string
	Model           string
	Timeout         time.Duration
	Temperature     float64
	MaxTokens       int
	APIFormat       string
	ReasoningEffort string
	Tools           []Tool
}

// Usage 是调用返回的 token 用量。
type Usage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
	TotalTokens      int `json:"total_tokens"`
}

// Result 是一次成功调用的结果。Usage 内嵌，可直接访问 PromptTokens 等字段。
type Result struct {
	Content          string     `json:"content"`
	ReasoningContent string     `json:"reasoningContent"`
	ToolCalls        []ToolCall `json:"toolCalls,omitempty"`
	Model            string     `json:"model"`
	DurationMs       int64      `json:"durationMs"`
	Usage
}

var (
	// httpClient 不设置 Client.Timeout：每次调用用 context.WithTimeout 控制，
	// 这样默认超时与调用方传入的 ctx 截止时间能自然合并。
	httpClient = &http.Client{}

	errResponseTooLarge = fmt.Errorf("AI 响应体超过上限 %d 字节", MaxResponseBytes)
)

// NormalizeAPIFormat 规整 API 格式：去掉首尾空白并转小写，空值视为 openai-chat。
// 未知格式原样返回（规整后），由 Chat 在发起请求前明确报错。
func NormalizeAPIFormat(raw string) string {
	format := strings.ToLower(strings.TrimSpace(raw))
	if format == "" {
		return APIFormatOpenAIChat
	}
	return format
}

// NormalizeReasoningEffort 去掉首尾空白并校验 reasoningEffort：
// 长度不超过 MaxReasoningEffortLength 且不含控制字符（换行、NUL 等）。
// 空值/纯空白返回 ("", true)，表示不附加任何协议级推理参数；非法值返回 ok=false。
func NormalizeReasoningEffort(raw string) (string, bool) {
	effort := strings.TrimSpace(raw)
	if utf8.RuneCountInString(effort) > MaxReasoningEffortLength {
		return effort, false
	}
	for _, r := range effort {
		if unicode.IsControl(r) {
			return effort, false
		}
	}
	return effort, true
}

func isSupportedAPIFormat(format string) bool {
	switch format {
	case APIFormatOpenAIChat, APIFormatOpenAIResponses, APIFormatAnthropic:
		return true
	default:
		return false
	}
}

type chatFunctionWire struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type chatToolCallWire struct {
	ID       string           `json:"id"`
	Type     string           `json:"type"`
	Function chatFunctionWire `json:"function"`
}

type chatFunctionDefinitionWire struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
}

type chatToolWire struct {
	Type     string                     `json:"type"`
	Function chatFunctionDefinitionWire `json:"function"`
}

type chatRequestMessage struct {
	Role       string             `json:"role"`
	Content    string             `json:"content"`
	ToolCalls  []chatToolCallWire `json:"tool_calls,omitempty"`
	ToolCallID string             `json:"tool_call_id,omitempty"`
}

type chatRequest struct {
	Model           string               `json:"model"`
	Messages        []chatRequestMessage `json:"messages"`
	Tools           []chatToolWire       `json:"tools,omitempty"`
	Temperature     float64              `json:"temperature"`
	MaxTokens       int                  `json:"max_tokens"`
	Stream          bool                 `json:"stream"`
	ReasoningEffort string               `json:"reasoning_effort,omitempty"`
}

type chatResponseFunction struct {
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
}

type chatResponseToolCall struct {
	ID       string               `json:"id"`
	Type     string               `json:"type"`
	Function chatResponseFunction `json:"function"`
}

type chatMessage struct {
	Role             string                 `json:"role"`
	Content          json.RawMessage        `json:"content"`
	ReasoningContent json.RawMessage        `json:"reasoning_content"`
	Reasoning        json.RawMessage        `json:"reasoning"`
	ReasoningDetails json.RawMessage        `json:"reasoning_details"`
	ToolCalls        []chatResponseToolCall `json:"tool_calls"`
}

type chatResponse struct {
	Model   string `json:"model"`
	Choices []struct {
		Message chatMessage `json:"message"`
	} `json:"choices"`
	Usage Usage     `json:"usage"`
	Error *apiError `json:"error"`
}

type apiError struct {
	Message string `json:"message"`
}

type responsesContentPart struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type responsesInputItem struct {
	Role    string                 `json:"role"`
	Content []responsesContentPart `json:"content"`
}

type responsesFunctionCallInput struct {
	Type      string `json:"type"`
	CallID    string `json:"call_id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type responsesFunctionCallOutputInput struct {
	Type   string `json:"type"`
	CallID string `json:"call_id"`
	Output string `json:"output"`
}

type responsesFunctionToolWire struct {
	Type        string          `json:"type"`
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
}

type responsesRequest struct {
	Model           string                      `json:"model"`
	Input           []any                       `json:"input"`
	Tools           []responsesFunctionToolWire `json:"tools,omitempty"`
	Instructions    string                      `json:"instructions,omitempty"`
	MaxOutputTokens int                         `json:"max_output_tokens"`
	Stream          bool                        `json:"stream"`
	Reasoning       *responsesReasoning         `json:"reasoning,omitempty"`
}

type responsesReasoning struct {
	Effort  string `json:"effort"`
	Summary string `json:"summary,omitempty"`
}

type responsesUsage struct {
	InputTokens  int `json:"input_tokens"`
	OutputTokens int `json:"output_tokens"`
	TotalTokens  int `json:"total_tokens"`
}

type responsesOutputItem struct {
	Type             string          `json:"type"`
	ID               string          `json:"id"`
	CallID           string          `json:"call_id"`
	Name             string          `json:"name"`
	Arguments        json.RawMessage `json:"arguments"`
	Summary          json.RawMessage `json:"summary"`
	Content          json.RawMessage `json:"content"`
	ReasoningContent json.RawMessage `json:"reasoning_content"`
	Thinking         json.RawMessage `json:"thinking"`
}

type responsesResponse struct {
	Model      string                `json:"model"`
	Output     []responsesOutputItem `json:"output"`
	OutputText string                `json:"output_text"`
	Usage      responsesUsage        `json:"usage"`
	Error      *apiError             `json:"error"`
}

type anthropicMessage struct {
	Role    string `json:"role"`
	Content any    `json:"content"`
}

type anthropicTextBlock struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type anthropicToolUseBlock struct {
	Type  string          `json:"type"`
	ID    string          `json:"id"`
	Name  string          `json:"name"`
	Input json.RawMessage `json:"input"`
}

type anthropicToolResultBlock struct {
	Type      string `json:"type"`
	ToolUseID string `json:"tool_use_id"`
	Content   string `json:"content"`
}

type anthropicToolWire struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"input_schema"`
}

type anthropicThinking struct {
	Type         string `json:"type"`
	BudgetTokens int    `json:"budget_tokens"`
}

type anthropicRequest struct {
	Model       string              `json:"model"`
	MaxTokens   int                 `json:"max_tokens"`
	Tools       []anthropicToolWire `json:"tools,omitempty"`
	Temperature *float64            `json:"temperature,omitempty"`
	System      string              `json:"system,omitempty"`
	Messages    []anthropicMessage  `json:"messages"`
	Thinking    *anthropicThinking  `json:"thinking,omitempty"`
}

type anthropicUsage struct {
	InputTokens  int `json:"input_tokens"`
	OutputTokens int `json:"output_tokens"`
}

type anthropicContentBlock struct {
	Type     string          `json:"type"`
	Text     string          `json:"text"`
	Thinking string          `json:"thinking"`
	ID       string          `json:"id"`
	Name     string          `json:"name"`
	Input    json.RawMessage `json:"input"`
}

type anthropicResponse struct {
	Model   string                  `json:"model"`
	Content []anthropicContentBlock `json:"content"`
	Usage   anthropicUsage          `json:"usage"`
	Error   *apiError               `json:"error"`
}

// Chat 按 cfg.APIFormat 调用对应协议的端点（默认 OpenAI 兼容 Chat Completions）。
//
// BaseURL 只接受 http/https；各协议按自身规则规整端点路径（详见 normalizeEndpoint）。
// 所有协议共用输入校验、90 秒默认超时、8MB 响应上限与错误脱敏；返回的错误不会包含 API Key 或 URL query。
func Chat(ctx context.Context, cfg Config, messages []Message) (Result, error) {
	started := time.Now()
	result, err := chat(ctx, cfg, messages)
	if err != nil {
		return Result{}, sanitizeError(err, cfg.APIKey, cfg.BaseURL)
	}
	result.DurationMs = time.Since(started).Milliseconds()
	return result, nil
}

type preparedRequest struct {
	format          string
	baseURL         string
	model           string
	maxTokens       int
	reasoningEffort string
}

func prepareRequest(cfg Config, messages []Message) (preparedRequest, error) {
	baseURL := strings.TrimSpace(cfg.BaseURL)
	model := strings.TrimSpace(cfg.Model)
	format := NormalizeAPIFormat(cfg.APIFormat)
	reasoningEffort, reasoningOK := NormalizeReasoningEffort(cfg.ReasoningEffort)
	if baseURL == "" {
		return preparedRequest{}, errors.New("AI Base URL 不能为空")
	}
	if model == "" {
		return preparedRequest{}, errors.New("AI 模型不能为空")
	}
	if !isSupportedAPIFormat(format) {
		return preparedRequest{}, fmt.Errorf("不支持的 AI API 格式 %q（支持 %s、%s、%s）", format, APIFormatOpenAIChat, APIFormatOpenAIResponses, APIFormatAnthropic)
	}
	if !reasoningOK {
		return preparedRequest{}, fmt.Errorf("reasoningEffort 不合法：长度不能超过 %d 且不能包含控制字符", MaxReasoningEffortLength)
	}
	if err := ValidateTools(cfg.Tools); err != nil {
		return preparedRequest{}, err
	}
	if len(messages) == 0 {
		return preparedRequest{}, errors.New("messages 不能为空")
	}
	if len(messages) > MaxMessages {
		return preparedRequest{}, fmt.Errorf("messages 数量超过上限 %d", MaxMessages)
	}
	totalBytes := 0
	for i, message := range messages {
		if strings.TrimSpace(message.Role) == "" {
			return preparedRequest{}, fmt.Errorf("messages[%d] 缺少 role", i)
		}
		if strings.EqualFold(strings.TrimSpace(message.Role), "tool") && strings.TrimSpace(message.ToolCallID) == "" {
			return preparedRequest{}, fmt.Errorf("messages[%d] 缺少 toolCallId", i)
		}
		totalBytes += len(message.Content)
		if totalBytes > MaxTotalMessageBytes {
			return preparedRequest{}, fmt.Errorf("messages 总长度超过上限 %d 字节", MaxTotalMessageBytes)
		}
	}
	if cfg.MaxTokens > MaxOutputTokens {
		return preparedRequest{}, fmt.Errorf("max_tokens 超过上限 %d", MaxOutputTokens)
	}
	if math.IsNaN(cfg.Temperature) || math.IsInf(cfg.Temperature, 0) || cfg.Temperature < 0 || cfg.Temperature > MaxTemperature {
		return preparedRequest{}, fmt.Errorf("temperature 必须介于 0 和 %.0f 之间", MaxTemperature)
	}

	maxTokens := cfg.MaxTokens
	if maxTokens <= 0 {
		maxTokens = DefaultMaxTokens
	}
	return preparedRequest{
		format:          format,
		baseURL:         baseURL,
		model:           model,
		maxTokens:       maxTokens,
		reasoningEffort: reasoningEffort,
	}, nil
}

func chat(ctx context.Context, cfg Config, messages []Message) (Result, error) {
	prepared, err := prepareRequest(cfg, messages)
	if err != nil {
		return Result{}, err
	}
	endpoint, err := normalizeEndpoint(prepared.baseURL, prepared.format)
	if err != nil {
		return Result{}, err
	}
	switch prepared.format {
	case APIFormatOpenAIResponses:
		return callOpenAIResponses(ctx, cfg, prepared, endpoint, messages)
	case APIFormatAnthropic:
		return callAnthropic(ctx, cfg, prepared, endpoint, messages)
	default:
		return callOpenAIChat(ctx, cfg, prepared, endpoint, messages)
	}
}

func callOpenAIChat(ctx context.Context, cfg Config, prepared preparedRequest, endpoint string, messages []Message) (Result, error) {
	payload, err := json.Marshal(buildChatRequest(cfg, prepared, messages))
	if err != nil {
		return Result{}, fmt.Errorf("编码 AI 请求失败: %w", err)
	}
	body, err := postJSON(ctx, cfg, prepared.format, endpoint, payload)
	if err != nil {
		return Result{}, err
	}
	var parsed chatResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return Result{}, fmt.Errorf("解析 AI 响应失败: %w", err)
	}
	if parsed.Error != nil {
		return Result{}, responseError(parsed.Error.Message, cfg.APIKey)
	}
	if len(parsed.Choices) == 0 {
		return Result{}, errors.New("AI 响应缺少 choices")
	}
	message := parsed.Choices[0].Message
	content := extractChatContent(message.Content)
	toolCalls := parseChatToolCalls(message.ToolCalls)
	if strings.TrimSpace(content) == "" && len(toolCalls) == 0 {
		return Result{}, errors.New("AI 响应内容为空")
	}
	return Result{
		Content:          content,
		ReasoningContent: chatReasoningText(message),
		ToolCalls:        toolCalls,
		Model:            responseModel(parsed.Model, prepared.model),
		Usage:            parsed.Usage,
	}, nil
}

func buildChatRequest(cfg Config, prepared preparedRequest, messages []Message) chatRequest {
	requestMessages := make([]chatRequestMessage, 0, len(messages))
	for _, message := range messages {
		role := strings.ToLower(strings.TrimSpace(message.Role))
		if role == "tool" {
			requestMessages = append(requestMessages, chatRequestMessage{
				Role:       "tool",
				Content:    message.Content,
				ToolCallID: message.ToolCallID,
			})
			continue
		}
		wire := chatRequestMessage{Role: message.Role, Content: message.Content}
		if role == "assistant" && len(message.ToolCalls) > 0 {
			wire.Role = "assistant"
			wire.ToolCalls = make([]chatToolCallWire, 0, len(message.ToolCalls))
			for _, call := range message.ToolCalls {
				wire.ToolCalls = append(wire.ToolCalls, chatToolCallWire{
					ID:   call.ID,
					Type: "function",
					Function: chatFunctionWire{
						Name:      call.Name,
						Arguments: toolArgumentsOrEmpty(call.Arguments),
					},
				})
			}
		}
		requestMessages = append(requestMessages, wire)
	}
	var tools []chatToolWire
	if len(cfg.Tools) > 0 {
		tools = make([]chatToolWire, 0, len(cfg.Tools))
		for _, tool := range cfg.Tools {
			tools = append(tools, chatToolWire{
				Type: "function",
				Function: chatFunctionDefinitionWire{
					Name:        tool.Name,
					Description: tool.Description,
					Parameters:  tool.Parameters,
				},
			})
		}
	}
	return chatRequest{
		Model:           prepared.model,
		Messages:        requestMessages,
		Tools:           tools,
		Temperature:     cfg.Temperature,
		MaxTokens:       prepared.maxTokens,
		Stream:          false,
		ReasoningEffort: prepared.reasoningEffort,
	}
}

func parseChatToolCalls(rawCalls []chatResponseToolCall) []ToolCall {
	if len(rawCalls) == 0 {
		return nil
	}
	calls := make([]ToolCall, 0, len(rawCalls))
	for i, raw := range rawCalls {
		id := strings.TrimSpace(raw.ID)
		if id == "" {
			id = fmt.Sprintf("call_%d", i)
		}
		calls = append(calls, ToolCall{
			ID:        id,
			Name:      strings.TrimSpace(raw.Function.Name),
			Arguments: toolArgumentsFromRaw(raw.Function.Arguments),
		})
	}
	return calls
}

func callOpenAIResponses(ctx context.Context, cfg Config, prepared preparedRequest, endpoint string, messages []Message) (Result, error) {
	payload, err := json.Marshal(buildResponsesRequest(prepared.model, prepared.maxTokens, prepared.reasoningEffort, messages, cfg.Tools))
	if err != nil {
		return Result{}, fmt.Errorf("编码 AI 请求失败: %w", err)
	}
	body, err := postJSON(ctx, cfg, prepared.format, endpoint, payload)
	if err != nil {
		return Result{}, err
	}
	var parsed responsesResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return Result{}, fmt.Errorf("解析 AI 响应失败: %w", err)
	}
	if parsed.Error != nil {
		return Result{}, responseError(parsed.Error.Message, cfg.APIKey)
	}
	var contentBuilder strings.Builder
	var reasoningBlocks []string
	var toolCalls []ToolCall
	for _, item := range parsed.Output {
		switch item.Type {
		case "message":
			contentBuilder.WriteString(responsesMessageContent(item))
		case "reasoning":
			reasoningBlocks = append(reasoningBlocks, responsesReasoningTexts(item)...)
		case "function_call":
			id := strings.TrimSpace(item.CallID)
			if id == "" {
				id = strings.TrimSpace(item.ID)
			}
			if id == "" {
				id = fmt.Sprintf("call_%d", len(toolCalls))
			}
			toolCalls = append(toolCalls, ToolCall{
				ID:        id,
				Name:      strings.TrimSpace(item.Name),
				Arguments: toolArgumentsFromRaw(item.Arguments),
			})
		}
	}
	content := contentBuilder.String()
	if strings.TrimSpace(content) == "" {
		content = parsed.OutputText
	}
	if strings.TrimSpace(content) == "" && len(toolCalls) == 0 {
		return Result{}, errors.New("AI 响应内容为空")
	}
	usage := Usage{
		PromptTokens:     parsed.Usage.InputTokens,
		CompletionTokens: parsed.Usage.OutputTokens,
		TotalTokens:      parsed.Usage.TotalTokens,
	}
	if usage.TotalTokens == 0 {
		usage.TotalTokens = usage.PromptTokens + usage.CompletionTokens
	}
	return Result{
		Content:          content,
		ReasoningContent: joinReasoningBlocks(reasoningBlocks),
		ToolCalls:        toolCalls,
		Model:            responseModel(parsed.Model, prepared.model),
		Usage:            usage,
	}, nil
}

func callAnthropic(ctx context.Context, cfg Config, prepared preparedRequest, endpoint string, messages []Message) (Result, error) {
	payload, err := json.Marshal(buildAnthropicRequest(prepared.model, prepared.maxTokens, cfg.Temperature, prepared.reasoningEffort, messages, cfg.Tools))
	if err != nil {
		return Result{}, fmt.Errorf("编码 AI 请求失败: %w", err)
	}
	body, err := postJSON(ctx, cfg, prepared.format, endpoint, payload)
	if err != nil {
		return Result{}, err
	}
	var parsed anthropicResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return Result{}, fmt.Errorf("解析 AI 响应失败: %w", err)
	}
	if parsed.Error != nil {
		return Result{}, responseError(parsed.Error.Message, cfg.APIKey)
	}
	var builder strings.Builder
	var toolCalls []ToolCall
	for _, block := range parsed.Content {
		switch block.Type {
		case "text":
			builder.WriteString(block.Text)
		case "tool_use":
			id := strings.TrimSpace(block.ID)
			if id == "" {
				id = fmt.Sprintf("call_%d", len(toolCalls))
			}
			toolCalls = append(toolCalls, ToolCall{
				ID:        id,
				Name:      strings.TrimSpace(block.Name),
				Arguments: anthropicToolArguments(block.Input),
			})
		}
	}
	content := builder.String()
	reasoningContent := anthropicReasoningText(parsed.Content)
	if strings.TrimSpace(content) == "" && len(toolCalls) == 0 && strings.TrimSpace(reasoningContent) == "" {
		return Result{}, errors.New("AI 响应内容为空")
	}
	return Result{
		Content:          content,
		ReasoningContent: reasoningContent,
		ToolCalls:        toolCalls,
		Model:            responseModel(parsed.Model, prepared.model),
		Usage: Usage{
			PromptTokens:     parsed.Usage.InputTokens,
			CompletionTokens: parsed.Usage.OutputTokens,
			TotalTokens:      parsed.Usage.InputTokens + parsed.Usage.OutputTokens,
		},
	}, nil
}

func responsesReasoningForEffort(effort string) *responsesReasoning {
	if effort == "" {
		return nil
	}
	return &responsesReasoning{Effort: effort, Summary: "auto"}
}

func buildResponsesRequest(model string, maxTokens int, reasoningEffort string, messages []Message, tools []Tool) responsesRequest {
	instructions := make([]string, 0, 1)
	input := make([]any, 0, len(messages))
	for _, message := range messages {
		role := strings.ToLower(strings.TrimSpace(message.Role))
		switch role {
		case "system":
			if strings.TrimSpace(message.Content) != "" {
				instructions = append(instructions, message.Content)
			}
		case "tool":
			input = append(input, responsesFunctionCallOutputInput{
				Type:   "function_call_output",
				CallID: message.ToolCallID,
				Output: message.Content,
			})
		case "assistant":
			if len(message.ToolCalls) == 0 {
				input = append(input, responsesInputItem{
					Role:    "assistant",
					Content: []responsesContentPart{{Type: "output_text", Text: message.Content}},
				})
				continue
			}
			if strings.TrimSpace(message.Content) != "" {
				input = append(input, responsesInputItem{
					Role:    "assistant",
					Content: []responsesContentPart{{Type: "output_text", Text: message.Content}},
				})
			}
			for _, call := range message.ToolCalls {
				input = append(input, responsesFunctionCallInput{
					Type:      "function_call",
					CallID:    call.ID,
					Name:      call.Name,
					Arguments: toolArgumentsOrEmpty(call.Arguments),
				})
			}
		case "user":
			input = append(input, responsesInputItem{
				Role:    "user",
				Content: []responsesContentPart{{Type: "input_text", Text: message.Content}},
			})
		default:
			// 非 user/assistant/system/tool 的角色保留原始 role（去掉首尾空白），内容按 input_text 发送。
			input = append(input, responsesInputItem{
				Role:    strings.TrimSpace(message.Role),
				Content: []responsesContentPart{{Type: "input_text", Text: message.Content}},
			})
		}
	}
	var requestTools []responsesFunctionToolWire
	if len(tools) > 0 {
		requestTools = make([]responsesFunctionToolWire, 0, len(tools))
		for _, tool := range tools {
			requestTools = append(requestTools, responsesFunctionToolWire{
				Type:        "function",
				Name:        tool.Name,
				Description: tool.Description,
				Parameters:  tool.Parameters,
			})
		}
	}
	return responsesRequest{
		Model:           model,
		Input:           input,
		Tools:           requestTools,
		Instructions:    strings.Join(instructions, "\n\n"),
		MaxOutputTokens: maxTokens,
		Stream:          false,
		Reasoning:       responsesReasoningForEffort(reasoningEffort),
	}
}

// anthropicThinkingBudget 按 reasoningEffort 计算 thinking budget：
// 可解析为正整数且 1024 <= budget < maxTokens 时使用该数值；
// 否则在 maxTokens >= 2048 时回退到 1024；都不满足时返回 ok=false（降级为普通请求）。
func anthropicThinkingBudget(effort string, maxTokens int) (int, bool) {
	if budget, err := strconv.Atoi(effort); err == nil && budget >= anthropicThinkingBudgetTokens && budget < maxTokens {
		return budget, true
	}
	if maxTokens >= anthropicThinkingMinMaxTokens {
		return anthropicThinkingBudgetTokens, true
	}
	return 0, false
}

func buildAnthropicRequest(model string, maxTokens int, temperature float64, reasoningEffort string, messages []Message, tools []Tool) anthropicRequest {
	systems := make([]string, 0, 1)
	converted := make([]anthropicMessage, 0, len(messages))
	for _, message := range messages {
		role := strings.ToLower(strings.TrimSpace(message.Role))
		switch role {
		case "system":
			if strings.TrimSpace(message.Content) != "" {
				systems = append(systems, message.Content)
			}
		case "user":
			converted = append(converted, anthropicMessage{Role: "user", Content: message.Content})
		case "assistant":
			if len(message.ToolCalls) == 0 {
				converted = append(converted, anthropicMessage{Role: "assistant", Content: message.Content})
				continue
			}
			blocks := make([]any, 0, len(message.ToolCalls)+1)
			if strings.TrimSpace(message.Content) != "" {
				blocks = append(blocks, anthropicTextBlock{Type: "text", Text: message.Content})
			}
			for _, call := range message.ToolCalls {
				blocks = append(blocks, anthropicToolUseBlock{
					Type:  "tool_use",
					ID:    call.ID,
					Name:  call.Name,
					Input: anthropicToolInput(call.Arguments),
				})
			}
			converted = append(converted, anthropicMessage{Role: "assistant", Content: blocks})
		case "tool":
			toolResult := anthropicToolResultBlock{
				Type:      "tool_result",
				ToolUseID: message.ToolCallID,
				Content:   message.Content,
			}
			if len(converted) > 0 {
				last := &converted[len(converted)-1]
				if last.Role == "user" {
					if blocks, ok := last.Content.([]any); ok {
						last.Content = append(blocks, toolResult)
						continue
					}
				}
			}
			converted = append(converted, anthropicMessage{Role: "user", Content: []any{toolResult}})
		}
	}
	var requestTools []anthropicToolWire
	if len(tools) > 0 {
		requestTools = make([]anthropicToolWire, 0, len(tools))
		for _, tool := range tools {
			requestTools = append(requestTools, anthropicToolWire{
				Name:        tool.Name,
				Description: tool.Description,
				InputSchema: tool.Parameters,
			})
		}
	}
	request := anthropicRequest{
		Model:     model,
		MaxTokens: maxTokens,
		Tools:     requestTools,
		System:    strings.Join(systems, "\n\n"),
		Messages:  converted,
	}
	effort := strings.TrimSpace(reasoningEffort)
	lowerEffort := strings.ToLower(effort)
	if lowerEffort != "" && lowerEffort != "off" && lowerEffort != "none" {
		if budget, ok := anthropicThinkingBudget(effort, maxTokens); ok {
			request.Thinking = &anthropicThinking{
				Type:         "enabled",
				BudgetTokens: budget,
			}
			// Anthropic 在启用 thinking 时要求不发送 temperature（非 1 温度会被拒绝）。
			return request
		}
	}
	request.Temperature = &temperature
	return request
}

func postJSON(ctx context.Context, cfg Config, format, endpoint string, payload []byte) ([]byte, error) {
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	if ctx == nil {
		ctx = context.Background()
	}
	requestCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(requestCtx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, fmt.Errorf("创建 AI 请求失败: %s", stripURLFromError(err))
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	if key := strings.TrimSpace(cfg.APIKey); key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
		if format == APIFormatAnthropic {
			req.Header.Set("x-api-key", key)
		}
	}
	if format == APIFormatAnthropic {
		req.Header.Set("anthropic-version", "2023-06-01")
	}

	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, contextError(err, timeout)
	}
	defer resp.Body.Close()

	body, readErr := readLimited(resp.Body, MaxResponseBytes)
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		if readErr == nil {
			if apiMessage := extractErrorMessage(body, cfg.APIKey); apiMessage != "" {
				return nil, fmt.Errorf("AI 服务返回错误（%s）：%s", statusLabel(resp.StatusCode), apiMessage)
			}
		}
		return nil, fmt.Errorf("AI 服务返回错误（%s）", statusLabel(resp.StatusCode))
	}
	if readErr != nil {
		if errors.Is(readErr, errResponseTooLarge) {
			return nil, errResponseTooLarge
		}
		return nil, contextError(readErr, timeout)
	}
	return body, nil
}

func responseModel(responseModelValue, requestedModel string) string {
	if trimmed := strings.TrimSpace(responseModelValue); trimmed != "" {
		return trimmed
	}
	return requestedModel
}

func responseError(message, apiKey string) error {
	if safe := safeAPIMessage(message, apiKey); safe != "" {
		return fmt.Errorf("AI 服务返回错误：%s", safe)
	}
	return errors.New("AI 服务返回未知错误")
}

// normalizeEndpoint 按协议规范化端点：
// 仅允许 http/https；去掉首尾空白与路径尾斜杠；保留 Base 路径（如 /v1、/relay/openai/v1）。
//
//   - openai-chat：已以 /chat/completions 结尾则直接使用，否则拼接 /chat/completions。
//   - openai-responses：已以 /responses 结尾则直接使用；以 /chat/completions 结尾则替换为 /responses；
//     否则拼接 /responses。
//   - anthropic：已以 /v1/messages 或 /messages 结尾则直接使用；path 以 /v1 结尾拼接 /messages；
//     否则拼接 /v1/messages。
func normalizeEndpoint(raw, format string) (string, error) {
	parsed, err := parseBaseURL(raw)
	if err != nil {
		return "", err
	}
	path := strings.TrimRight(parsed.Path, "/")
	switch format {
	case APIFormatOpenAIChat:
		if !strings.HasSuffix(path, "/chat/completions") {
			path += "/chat/completions"
		}
	case APIFormatOpenAIResponses:
		switch {
		case strings.HasSuffix(path, "/responses"):
		case strings.HasSuffix(path, "/chat/completions"):
			path = strings.TrimSuffix(path, "/chat/completions") + "/responses"
		default:
			path += "/responses"
		}
	case APIFormatAnthropic:
		switch {
		case strings.HasSuffix(path, "/v1/messages"), strings.HasSuffix(path, "/messages"):
		case strings.HasSuffix(path, "/v1"):
			path += "/messages"
		default:
			path += "/v1/messages"
		}
	default:
		return "", fmt.Errorf("不支持的 AI API 格式 %q", format)
	}
	parsed.Path = path
	parsed.RawPath = ""
	parsed.Fragment = ""
	return parsed.String(), nil
}

// parseBaseURL 校验 BaseURL 并返回解析结果。错误信息不含原始 URL，避免泄露 query/userinfo。
func parseBaseURL(raw string) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, errors.New("AI Base URL 不能为空")
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return nil, errors.New("AI Base URL 无效")
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, errors.New("AI Base URL 仅支持 http 或 https")
	}
	if parsed.Host == "" {
		return nil, errors.New("AI Base URL 缺少主机名")
	}
	parsed.Scheme = scheme
	return parsed, nil
}

func readLimited(reader io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, errResponseTooLarge
	}
	return data, nil
}

func extractErrorMessage(body []byte, apiKey string) string {
	var envelope struct {
		Error *apiError `json:"error"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil || envelope.Error == nil {
		return ""
	}
	return safeAPIMessage(envelope.Error.Message, apiKey)
}

// safeAPIMessage 先脱敏再截断：避免超长错误文本把密钥截成半段后逃过外层替换。
func safeAPIMessage(raw, apiKey string) string {
	message := strings.TrimSpace(raw)
	if message == "" {
		return ""
	}
	message = sanitizeText(message, apiKey)
	return truncateRunes(message, 500)
}

func truncateRunes(value string, limit int) string {
	runes := []rune(value)
	if len(runes) <= limit {
		return value
	}
	return string(runes[:limit]) + "…"
}

func statusLabel(code int) string {
	if text := strings.TrimSpace(http.StatusText(code)); text != "" {
		return fmt.Sprintf("HTTP %d %s", code, text)
	}
	return fmt.Sprintf("HTTP %d", code)
}

func contextError(err error, timeout time.Duration) error {
	if errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("AI 请求超时（超过 %s）", timeout)
	}
	if errors.Is(err, context.Canceled) {
		return errors.New("AI 请求已取消")
	}
	return fmt.Errorf("AI 请求失败: %s", stripURLFromError(err))
}

// stripURLFromError 去掉 *url.Error 携带的完整请求地址（可能含 query/userinfo），只保留底层原因。
func stripURLFromError(err error) string {
	var urlErr *url.Error
	if errors.As(err, &urlErr) && urlErr.Err != nil {
		return stripURLFromError(urlErr.Err)
	}
	return err.Error()
}

// sanitizeError 保证返回给调用方的错误文本中不出现 API Key（含 URL 转义形式）、URL query 或 userinfo。
func sanitizeError(err error, apiKey, rawBaseURL string) error {
	if err == nil {
		return nil
	}
	message := err.Error()
	if parsed, parseErr := url.Parse(strings.TrimSpace(rawBaseURL)); parseErr == nil {
		if parsed.RawQuery != "" {
			message = strings.ReplaceAll(message, "?"+parsed.RawQuery, "?***")
		}
		if parsed.User != nil {
			if userInfo := parsed.User.String(); userInfo != "" {
				message = strings.ReplaceAll(message, userInfo+"@", "***@")
			}
		}
	}
	sanitized := sanitizeText(message, apiKey)
	if sanitized == message {
		return err
	}
	return errors.New(sanitized)
}

func sanitizeText(text, apiKey string) string {
	key := strings.TrimSpace(apiKey)
	if key == "" {
		return text
	}
	text = strings.ReplaceAll(text, key, "***")
	if escaped := url.QueryEscape(key); escaped != key {
		text = strings.ReplaceAll(text, escaped, "***")
	}
	return text
}
