package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"strings"
	"time"

	"confscope/internal/ai"
)

const (
	aiAuditKindChat       = "ai_chat"
	aiAuditKindTest       = "ai_test"
	aiAuditKindListModels = "ai_list_models"
	aiProbeMaxTokens      = 16
	aiProbeUserMessage    = "ping"
	aiChatLabel           = "AI 对话"
	aiConnectionTestLabel = "AI 连接测试"
	aiListModelsLabel     = "AI 获取模型列表"
	aiPermissionReadonly  = "readonly"
	aiPermissionFull      = "full"
	aiPurposeTitle        = "title"
)

// AIToolCall 是模型返回的一次工具调用；Arguments 为 JSON 字符串。
type AIToolCall struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// AIChatTool 是可供模型调用的工具定义。
type AIChatTool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"inputSchema"`
}

// AIChatMessage 是 AI 对话中的一条消息（role 支持 user/assistant/system/tool）。
type AIChatMessage struct {
	Role       string       `json:"role"`
	Content    string       `json:"content"`
	ToolCalls  []AIToolCall `json:"toolCalls,omitempty"`
	ToolCallID string       `json:"toolCallId,omitempty"`
	Name       string       `json:"name,omitempty"`
}

// AIChatRequest 是前端发起的 AI 调用参数（JSON 字段名与前端约定严格一致）。
type AIChatRequest struct {
	BaseURL         string          `json:"baseUrl"`
	APIKey          string          `json:"apiKey"`
	Model           string          `json:"model"`
	APIFormat       string          `json:"apiFormat"`
	SystemPrompt    string          `json:"systemPrompt"`
	Temperature     float64         `json:"temperature"`
	MaxTokens       int             `json:"maxTokens"`
	PermissionMode  string          `json:"permissionMode"`
	ReasoningEffort string          `json:"reasoningEffort"`
	Tools           []AIChatTool    `json:"tools,omitempty"`
	Messages        []AIChatMessage `json:"messages"`
	// Purpose 为可选调用用途：空值是普通聊天；仅 "title" 额外允许（内部会话标题生成，
	// 不写 operation 审计）。AITestConnection 忽略该字段。
	Purpose string `json:"purpose,omitempty"`
}

// AIChatResult 是 AI 调用的返回结果（JSON 字段名与前端约定严格一致）。
type AIChatResult struct {
	Content          string       `json:"content"`
	ReasoningContent string       `json:"reasoningContent"`
	ToolCalls        []AIToolCall `json:"toolCalls,omitempty"`
	Model            string       `json:"model"`
	DurationMs       int64        `json:"durationMs"`
	PromptTokens     int          `json:"promptTokens"`
	CompletionTokens int          `json:"completionTokens"`
	TotalTokens      int          `json:"totalTokens"`
}

// AIModelOption 是一个可选择的模型条目。
type AIModelOption struct {
	ID   string `json:"id"`
	Name string `json:"name,omitempty"`
}

// AIListModelsRequest 是获取上游模型列表的请求参数（JSON 字段名与前端约定严格一致）。
type AIListModelsRequest struct {
	BaseURL   string `json:"baseUrl"`
	APIKey    string `json:"apiKey"`
	APIFormat string `json:"apiFormat"`
}

// AIListModelsResult 是获取上游模型列表的结果（JSON 字段名与前端约定严格一致）。
type AIListModelsResult struct {
	Models []AIModelOption `json:"models"`
	Count  int             `json:"count"`
}

// AIChat 按 APIFormat 调用用户配置的 AI 端点（默认 OpenAI 兼容 Chat Completions，
// 也支持 openai-responses 与 anthropic）。
//
// 若提供 SystemPrompt 会作为 system 消息放在最前。temperature 合法区间 0..2（0 合法，
// 原样下发）；maxTokens <=0 默认 2048，合法上限 8192。超时 90 秒，继承 App 生命周期上下文。
// ReasoningEffort 是模型配置传入的 API 参数值：trim 后长度不超过 64 且不含控制字符，
// 空值为默认行为（不附加推理参数），不限制为枚举；非法值在请求前报错。
// Purpose 只接受空值（普通聊天，默认）与 "title"（内部会话标题生成）；其它取值在请求前
// 拒绝且不触网。"title" 仍走与普通聊天相同的校验、AI 客户端与返回结构，但成功与失败都
// 跳过 operation 审计，避免标题总结在操作历史里产生“AI 对话”噪声；未知取值同样不写审计。
// 普通聊天的审计只记录 model、apiFormat、reasoningEffort、permissionMode、baseHost（仅主机名）、
// durationMs、totalTokens 与脱敏错误，不记录 URL 路径、key、工具参数/结果或消息正文。
func (a *App) AIChat(req AIChatRequest) (AIChatResult, error) {
	return a.runAIChat(aiAuditKindChat, req, false)
}

// AITestConnection 发送极短的探测请求（可选 system 消息 + user "ping"，maxTokens 16），
// 用于验证 BaseURL/APIKey/Model 是否可用；返回结构与 AIChat 相同，审计 kind 为 ai_test。
// 探测忽略前端传入的 reasoningEffort（强制为空，不发送协议级推理参数）与 Purpose
// （不论取值都按连接测试处理并写 ai_test 审计）。
func (a *App) AITestConnection(req AIChatRequest) (AIChatResult, error) {
	return a.runAIChat(aiAuditKindTest, req, true)
}

// AIListModels 获取上游模型列表（GET），超时 30 秒并继承 App 生命周期上下文。
//
// BaseURL 必填；APIFormat 为空默认 openai-chat，未知格式在请求前拒绝；APIKey 可空。
// 响应限读 4MB、最多返回 1000 项并去重；审计只记录 apiFormat、baseHost、count、durationMs，
// 不记录 key、响应正文或 URL 路径。
func (a *App) AIListModels(req AIListModelsRequest) (AIListModelsResult, error) {
	started := time.Now()
	apiFormat := ai.NormalizeAPIFormat(req.APIFormat)
	baseHost := aiBaseHost(req.BaseURL)
	apiKey := strings.TrimSpace(req.APIKey)

	result, err := runAIListModelsRequest(appContext(a), req)
	durationMs := time.Since(started).Milliseconds()
	auditResult := "success"
	errText := ""
	count := result.Count
	if err != nil {
		result = AIListModelsResult{}
		count = 0
		safeMessage := redactAIListModelsError(err.Error(), apiKey, req.BaseURL)
		err = errors.New(safeMessage)
		auditResult = "failure"
		errText = safeMessage
	}

	appendOperationalAudit(aiAuditKindListModels, aiListModelsLabel, auditResult, errText, map[string]any{
		"apiFormat":  apiFormat,
		"baseHost":   baseHost,
		"count":      count,
		"durationMs": durationMs,
	})
	return result, err
}

func runAIListModelsRequest(ctx context.Context, req AIListModelsRequest) (AIListModelsResult, error) {
	baseURL := strings.TrimSpace(req.BaseURL)
	apiKey := strings.TrimSpace(req.APIKey)
	apiFormat := ai.NormalizeAPIFormat(req.APIFormat)
	if baseURL == "" {
		return AIListModelsResult{}, errors.New("AI Base URL 不能为空")
	}
	if !ai.IsSupportedAPIFormat(apiFormat) {
		return AIListModelsResult{}, fmt.Errorf("不支持的 AI API 格式 %q（支持 %s、%s、%s）", apiFormat, ai.APIFormatOpenAIChat, ai.APIFormatOpenAIResponses, ai.APIFormatAnthropic)
	}

	result, err := ai.ListModels(ctx, ai.Config{
		BaseURL:   baseURL,
		APIKey:    apiKey,
		APIFormat: apiFormat,
		Timeout:   ai.DefaultModelsTimeout,
	})
	if err != nil {
		return AIListModelsResult{}, err
	}
	models := make([]AIModelOption, len(result.Models))
	for i, option := range result.Models {
		models[i] = AIModelOption{ID: option.ID, Name: option.Name}
	}
	return AIListModelsResult{Models: models, Count: len(models)}, nil
}

func (a *App) runAIChat(kind string, req AIChatRequest, probe bool) (AIChatResult, error) {
	started := time.Now()
	model := strings.TrimSpace(req.Model)
	baseHost := aiBaseHost(req.BaseURL)
	apiKey := strings.TrimSpace(req.APIKey)
	apiFormat := ai.NormalizeAPIFormat(req.APIFormat)
	permissionMode, _ := normalizeAIPermissionMode(req.PermissionMode)
	reasoningEffort, _ := normalizeAIReasoningEffort(req.ReasoningEffort)
	if probe {
		reasoningEffort = ""
	}
	// Purpose 只影响 AIChat（kind=ai_chat）的 operation 审计：标题生成与未知用途
	// （后者在 runAIChatRequest 请求前被拒绝）都不写审计；AITestConnection 忽略 Purpose。
	purpose, purposeOK := normalizeAIPurpose(req.Purpose)
	skipOperationalAudit := kind == aiAuditKindChat && !probe && (purpose == aiPurposeTitle || !purposeOK)

	result, err := runAIChatRequest(appContext(a), req, probe)
	durationMs := time.Since(started).Milliseconds()

	label := aiChatLabel
	if kind == aiAuditKindTest {
		label = aiConnectionTestLabel
	}
	auditResult := "success"
	errText := ""
	if err != nil {
		result = AIChatResult{}
		safeMessage := redactAIError(err.Error(), apiKey)
		err = errors.New(safeMessage)
		auditResult = "failure"
		errText = safeMessage
		label += "失败"
	} else {
		durationMs = result.DurationMs
	}

	if !skipOperationalAudit {
		appendOperationalAudit(kind, label, auditResult, errText, map[string]any{
			"model":           model,
			"apiFormat":       apiFormat,
			"reasoningEffort": reasoningEffort,
			"permissionMode":  permissionMode,
			"baseHost":        baseHost,
			"durationMs":      durationMs,
			"totalTokens":     result.TotalTokens,
		})
	}
	return result, err
}

func runAIChatRequest(ctx context.Context, req AIChatRequest, probe bool) (AIChatResult, error) {
	baseURL := strings.TrimSpace(req.BaseURL)
	model := strings.TrimSpace(req.Model)
	apiKey := strings.TrimSpace(req.APIKey)
	apiFormat := ai.NormalizeAPIFormat(req.APIFormat)
	if !probe {
		if _, ok := normalizeAIPurpose(req.Purpose); !ok {
			return AIChatResult{}, errors.New(`purpose 只支持空值或 "title"`)
		}
	}
	if _, ok := normalizeAIPermissionMode(req.PermissionMode); !ok {
		return AIChatResult{}, errors.New("permissionMode 必须是 readonly 或 full")
	}
	reasoningEffort := ""
	if !probe {
		var ok bool
		reasoningEffort, ok = normalizeAIReasoningEffort(req.ReasoningEffort)
		if !ok {
			return AIChatResult{}, fmt.Errorf("reasoningEffort 不合法：长度不能超过 %d 且不能包含控制字符", ai.MaxReasoningEffortLength)
		}
	}
	if baseURL == "" {
		return AIChatResult{}, errors.New("AI Base URL 不能为空")
	}
	if model == "" {
		return AIChatResult{}, errors.New("AI 模型不能为空")
	}

	temperature := req.Temperature
	if math.IsNaN(temperature) || math.IsInf(temperature, 0) || temperature < 0 || temperature > ai.MaxTemperature {
		return AIChatResult{}, fmt.Errorf("temperature 必须介于 0 和 %.0f 之间", ai.MaxTemperature)
	}

	maxTokens := req.MaxTokens
	if probe {
		maxTokens = aiProbeMaxTokens
	} else if maxTokens <= 0 {
		maxTokens = ai.DefaultMaxTokens
	} else if maxTokens > ai.MaxOutputTokens {
		return AIChatResult{}, fmt.Errorf("maxTokens 必须介于 1 和 %d 之间", ai.MaxOutputTokens)
	}

	var aiTools []ai.Tool
	if !probe {
		if len(req.Tools) > 0 {
			aiTools = make([]ai.Tool, 0, len(req.Tools))
			for _, tool := range req.Tools {
				aiTools = append(aiTools, ai.Tool{
					Name:        tool.Name,
					Description: tool.Description,
					Parameters:  tool.InputSchema,
				})
			}
		}
		if err := ai.ValidateTools(aiTools); err != nil {
			return AIChatResult{}, err
		}
	}

	messages := make([]ai.Message, 0, len(req.Messages)+1)
	if systemPrompt := strings.TrimSpace(req.SystemPrompt); systemPrompt != "" {
		messages = append(messages, ai.Message{Role: "system", Content: systemPrompt})
	}
	if probe {
		messages = append(messages, ai.Message{Role: "user", Content: aiProbeUserMessage})
	} else {
		for i, message := range req.Messages {
			role := strings.TrimSpace(message.Role)
			if strings.EqualFold(role, "tool") && strings.TrimSpace(message.ToolCallID) == "" {
				return AIChatResult{}, fmt.Errorf("messages[%d] 缺少 toolCallId", i)
			}
			var toolCalls []ai.ToolCall
			if len(message.ToolCalls) > 0 {
				toolCalls = make([]ai.ToolCall, len(message.ToolCalls))
				for j, call := range message.ToolCalls {
					toolCalls[j] = ai.ToolCall{
						ID:        call.ID,
						Name:      call.Name,
						Arguments: call.Arguments,
					}
				}
			}
			messages = append(messages, ai.Message{
				Role:       role,
				Content:    message.Content,
				ToolCalls:  toolCalls,
				ToolCallID: strings.TrimSpace(message.ToolCallID),
				Name:       strings.TrimSpace(message.Name),
			})
		}
	}

	result, err := ai.Chat(ctx, ai.Config{
		BaseURL:         baseURL,
		APIKey:          apiKey,
		Model:           model,
		Timeout:         ai.DefaultTimeout,
		Temperature:     temperature,
		MaxTokens:       maxTokens,
		APIFormat:       apiFormat,
		ReasoningEffort: reasoningEffort,
		Tools:           aiTools,
	}, messages)
	if err != nil {
		return AIChatResult{}, err
	}
	var toolCalls []AIToolCall
	if len(result.ToolCalls) > 0 {
		toolCalls = make([]AIToolCall, len(result.ToolCalls))
		for i, call := range result.ToolCalls {
			toolCalls[i] = AIToolCall{
				ID:        call.ID,
				Name:      call.Name,
				Arguments: call.Arguments,
			}
		}
	}
	return AIChatResult{
		Content:          result.Content,
		ReasoningContent: result.ReasoningContent,
		ToolCalls:        toolCalls,
		Model:            result.Model,
		DurationMs:       result.DurationMs,
		PromptTokens:     result.PromptTokens,
		CompletionTokens: result.CompletionTokens,
		TotalTokens:      result.TotalTokens,
	}, nil
}

// normalizeAIPermissionMode 把请求里的权限规整为 readonly/full；空值默认只读。
// 该权限会随每次 AI 调用进入审计；后续接入工具执行时也必须先经过此闸门。
func normalizeAIPermissionMode(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", aiPermissionReadonly:
		return aiPermissionReadonly, true
	case aiPermissionFull:
		return aiPermissionFull, true
	default:
		return "invalid", false
	}
}

// normalizeAIPurpose 校验可选调用用途：只接受空值（普通聊天）与 "title"（内部会话标题生成）。
// 原样精确匹配，不做 trim 或大小写折叠，避免未知用途被静默当成普通聊天写入审计。
func normalizeAIPurpose(raw string) (string, bool) {
	switch raw {
	case "", aiPurposeTitle:
		return raw, true
	default:
		return "", false
	}
}

// normalizeAIReasoningEffort 规整并校验 reasoningEffort：trim 后原样保留；
// 空值为 ""，超长或含控制字符时返回 invalid。
func normalizeAIReasoningEffort(raw string) (string, bool) {
	effort, ok := ai.NormalizeReasoningEffort(raw)
	if !ok {
		return "invalid", false
	}
	return effort, true
}

// aiBaseHost 只取 BaseURL 的主机名（不含协议、端口、路径、query、userinfo），用于审计。
func aiBaseHost(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	return parsed.Hostname()
}

// redactAIError 防御性脱敏：无论错误来自哪一层，返回给前端和写入审计前都不包含 API Key。
func redactAIError(message, apiKey string) string {
	key := strings.TrimSpace(apiKey)
	if key == "" {
		return message
	}
	message = strings.ReplaceAll(message, key, "***")
	if escaped := url.QueryEscape(key); escaped != key {
		message = strings.ReplaceAll(message, escaped, "***")
	}
	return message
}

// redactAIListModelsError 在 key 脱敏基础上额外清除 BaseURL 的 query 与 userinfo。
func redactAIListModelsError(message, apiKey, rawBaseURL string) string {
	redacted := redactAIError(message, apiKey)
	if parsed, err := url.Parse(strings.TrimSpace(rawBaseURL)); err == nil {
		if parsed.RawQuery != "" {
			redacted = strings.ReplaceAll(redacted, "?"+parsed.RawQuery, "?***")
		}
		if parsed.User != nil {
			if userInfo := parsed.User.String(); userInfo != "" {
				redacted = strings.ReplaceAll(redacted, userInfo+"@", "***@")
			}
		}
	}
	return redacted
}
