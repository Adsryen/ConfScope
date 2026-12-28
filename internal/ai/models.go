package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const (
	// DefaultModelsTimeout 是获取模型列表未显式配置超时时的默认请求超时（含读取响应体）。
	DefaultModelsTimeout = 30 * time.Second
	// MaxModelsResponseBytes 是获取模型列表响应体允许读取的最大字节数（4MB）。
	MaxModelsResponseBytes int64 = 4 << 20
	// MaxModelsCount 是单次模型列表最多保留的模型数量。
	MaxModelsCount = 1000
)

// AIModelOption 是一个可选择的模型条目。
type AIModelOption struct {
	ID   string `json:"id"`
	Name string `json:"name,omitempty"`
}

// AIListModelsRequest 是获取上游模型列表的请求参数。
type AIListModelsRequest struct {
	BaseURL   string `json:"baseUrl"`
	APIKey    string `json:"apiKey"`
	APIFormat string `json:"apiFormat"`
}

// AIListModelsResult 是获取上游模型列表的结果。
type AIListModelsResult struct {
	Models []AIModelOption `json:"models"`
	Count  int             `json:"count"`
}

var errModelsResponseTooLarge = fmt.Errorf("AI 响应体超过上限 %d 字节", MaxModelsResponseBytes)

var urlQueryPattern = regexp.MustCompile(`\?[^\s"'<>]+`)

// IsSupportedAPIFormat 判断 API 格式是否为受支持的 openai-chat/openai-responses/anthropic。
func IsSupportedAPIFormat(raw string) bool {
	return isSupportedAPIFormat(NormalizeAPIFormat(raw))
}

// ListModels 获取上游模型列表（GET）。
//
// cfg 使用 BaseURL、APIKey、APIFormat、Timeout 字段；APIFormat 为空时默认 openai-chat，
// Timeout <= 0 时使用 DefaultModelsTimeout。响应体限读 4MB，最多返回 MaxModelsCount 项，
// Models 始终为非 nil 切片。返回的错误不会包含 API Key、URL query 或 URL path。
func ListModels(ctx context.Context, cfg Config) (AIListModelsResult, error) {
	format := NormalizeAPIFormat(cfg.APIFormat)
	if !isSupportedAPIFormat(format) {
		return AIListModelsResult{}, sanitizeModelsError(
			fmt.Errorf("不支持的 AI API 格式 %q（支持 %s、%s、%s）", format, APIFormatOpenAIChat, APIFormatOpenAIResponses, APIFormatAnthropic),
			cfg.APIKey, cfg.BaseURL, "",
		)
	}
	endpoint, err := normalizeModelsEndpoint(cfg.BaseURL, format)
	if err != nil {
		return AIListModelsResult{}, sanitizeModelsError(err, cfg.APIKey, cfg.BaseURL, "")
	}
	result, err := listModels(ctx, cfg, format, endpoint)
	if err != nil {
		return AIListModelsResult{}, sanitizeModelsError(err, cfg.APIKey, cfg.BaseURL, endpoint)
	}
	return result, nil
}

// normalizeModelsEndpoint 按协议从 BaseURL 推导 models 端点。
func normalizeModelsEndpoint(raw, format string) (string, error) {
	parsed, err := parseBaseURL(raw)
	if err != nil {
		return "", err
	}
	path := strings.TrimRight(parsed.Path, "/")
	switch format {
	case APIFormatOpenAIChat, APIFormatOpenAIResponses:
		path = strings.TrimSuffix(path, "/chat/completions")
		path = strings.TrimSuffix(path, "/responses")
		path += "/models"
	case APIFormatAnthropic:
		if strings.HasSuffix(path, "/v1/messages") || strings.HasSuffix(path, "/messages") {
			path = strings.TrimSuffix(path, "/messages")
		}
		if strings.HasSuffix(path, "/v1") {
			path += "/models"
		} else {
			path += "/v1/models"
		}
	default:
		return "", fmt.Errorf("不支持的 AI API 格式 %q", format)
	}
	parsed.Path = path
	parsed.RawPath = ""
	parsed.Fragment = ""
	return parsed.String(), nil
}

func listModels(ctx context.Context, cfg Config, format, endpoint string) (AIListModelsResult, error) {
	body, err := getModelsJSON(ctx, cfg, format, endpoint)
	if err != nil {
		return AIListModelsResult{}, err
	}
	models, err := parseModelsResponse(body, cfg.APIKey)
	if err != nil {
		return AIListModelsResult{}, err
	}
	return AIListModelsResult{Models: models, Count: len(models)}, nil
}

func getModelsJSON(ctx context.Context, cfg Config, format, endpoint string) ([]byte, error) {
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = DefaultModelsTimeout
	}
	if ctx == nil {
		ctx = context.Background()
	}
	requestCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(requestCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("创建 AI 模型列表请求失败: %s", stripURLFromError(err))
	}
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

	body, readErr := readModelsLimited(resp.Body, MaxModelsResponseBytes)
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		if readErr == nil {
			if apiMessage := extractModelsErrorMessage(body, cfg.APIKey); apiMessage != "" {
				return nil, fmt.Errorf("AI 服务返回错误（%s）：%s", statusLabel(resp.StatusCode), apiMessage)
			}
		}
		return nil, fmt.Errorf("AI 服务返回错误（%s）", statusLabel(resp.StatusCode))
	}
	if readErr != nil {
		if errors.Is(readErr, errModelsResponseTooLarge) {
			return nil, errModelsResponseTooLarge
		}
		return nil, contextError(readErr, timeout)
	}
	return body, nil
}

func readModelsLimited(reader io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, errModelsResponseTooLarge
	}
	return data, nil
}

// extractModelsErrorMessage 兼容 {error:{message}}、{error:"..."}、{message:"..."} 等错误体。
func extractModelsErrorMessage(body []byte, apiKey string) string {
	var envelope struct {
		Error   json.RawMessage `json:"error"`
		Message string          `json:"message"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return ""
	}
	message := ""
	if rawError := bytes.TrimSpace(envelope.Error); len(rawError) > 0 && !bytes.Equal(rawError, []byte("null")) {
		var text string
		if err := json.Unmarshal(rawError, &text); err == nil {
			message = text
		} else {
			var object struct {
				Message string `json:"message"`
				Msg     string `json:"msg"`
			}
			if err := json.Unmarshal(rawError, &object); err == nil {
				message = object.Message
				if strings.TrimSpace(message) == "" {
					message = object.Msg
				}
			}
		}
	}
	if strings.TrimSpace(message) == "" {
		message = envelope.Message
	}
	return safeAPIMessage(message, apiKey)
}

func parseModelsResponse(body []byte, apiKey string) ([]AIModelOption, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return nil, errors.New("解析 AI 模型列表响应失败: 响应为空")
	}
	var rawItems []json.RawMessage
	switch trimmed[0] {
	case '[':
		if err := json.Unmarshal(trimmed, &rawItems); err != nil {
			return nil, fmt.Errorf("解析 AI 模型列表响应失败: %w", err)
		}
	case '{':
		var envelope struct {
			Data   json.RawMessage `json:"data"`
			Models json.RawMessage `json:"models"`
			Error  json.RawMessage `json:"error"`
		}
		if err := json.Unmarshal(trimmed, &envelope); err != nil {
			return nil, fmt.Errorf("解析 AI 模型列表响应失败: %w", err)
		}
		rawError := bytes.TrimSpace(envelope.Error)
		if len(rawError) > 0 && !bytes.Equal(rawError, []byte("null")) {
			if apiMessage := extractModelsErrorMessage(trimmed, apiKey); apiMessage != "" {
				return nil, fmt.Errorf("AI 服务返回错误：%s", apiMessage)
			}
		}
		data := bytes.TrimSpace(envelope.Data)
		models := bytes.TrimSpace(envelope.Models)
		switch {
		case len(data) > 0 && !bytes.Equal(data, []byte("null")):
			if err := json.Unmarshal(data, &rawItems); err != nil {
				return nil, fmt.Errorf("解析 AI 模型列表响应失败: %w", err)
			}
		case len(models) > 0 && !bytes.Equal(models, []byte("null")):
			if err := json.Unmarshal(models, &rawItems); err != nil {
				return nil, fmt.Errorf("解析 AI 模型列表响应失败: %w", err)
			}
		default:
			rawItems = nil
		}
	default:
		return nil, errors.New("解析 AI 模型列表响应失败: 响应不是模型列表")
	}

	options := make([]AIModelOption, 0, len(rawItems))
	seen := make(map[string]struct{}, len(rawItems))
	for _, rawItem := range rawItems {
		option, ok := parseModelItem(rawItem)
		if !ok {
			continue
		}
		if _, exists := seen[option.ID]; exists {
			continue
		}
		seen[option.ID] = struct{}{}
		options = append(options, option)
		if len(options) >= MaxModelsCount {
			break
		}
	}
	return options, nil
}

func parseModelItem(raw json.RawMessage) (AIModelOption, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return AIModelOption{}, false
	}
	if trimmed[0] == '"' {
		var text string
		if err := json.Unmarshal(trimmed, &text); err != nil {
			return AIModelOption{}, false
		}
		text = strings.TrimSpace(text)
		if text == "" {
			return AIModelOption{}, false
		}
		return AIModelOption{ID: text, Name: text}, true
	}
	if trimmed[0] != '{' {
		return AIModelOption{}, false
	}
	var object map[string]any
	if err := json.Unmarshal(trimmed, &object); err != nil {
		return AIModelOption{}, false
	}
	idField := trimmedStringValue(object["id"])
	modelField := trimmedStringValue(object["model"])
	nameField := trimmedStringValue(object["name"])
	displaySnake := trimmedStringValue(object["display_name"])
	displayCamel := trimmedStringValue(object["displayName"])

	id := firstNonEmptyValue(idField, modelField, nameField)
	if id == "" {
		return AIModelOption{}, false
	}
	name := firstNonEmptyValue(displaySnake, displayCamel, nameField, idField)
	return AIModelOption{ID: id, Name: name}, true
}

func trimmedStringValue(value any) string {
	text, ok := value.(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(text)
}

func firstNonEmptyValue(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

// sanitizeModelsError 保证错误文本不包含 API Key、URL query/userinfo、端点 URL 或路径。
func sanitizeModelsError(err error, apiKey, rawBaseURL, endpoint string) error {
	if err == nil {
		return nil
	}
	original := err.Error()
	message := original
	if endpoint != "" {
		message = strings.ReplaceAll(message, endpoint, "AI 服务端点")
		if query := rawQueryOf(endpoint); query != "" {
			message = strings.ReplaceAll(message, "?"+query, "?***")
		}
		if parsed, parseErr := url.Parse(endpoint); parseErr == nil {
			for _, path := range []string{parsed.EscapedPath(), parsed.Path} {
				if len(path) > 1 {
					message = strings.ReplaceAll(message, path, "/***")
				}
			}
		}
	}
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
	message = urlQueryPattern.ReplaceAllString(message, "?***")
	message = sanitizeText(message, apiKey)
	if message == original {
		return err
	}
	return errors.New(message)
}

func rawQueryOf(endpoint string) string {
	parsed, err := url.Parse(endpoint)
	if err != nil {
		return ""
	}
	return parsed.RawQuery
}
