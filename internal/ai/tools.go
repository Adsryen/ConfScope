package ai

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

// MaxTools 是单次请求允许的最大工具定义数量。
const MaxTools = 64

var toolNamePattern = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)

// Tool 是一个可供模型调用的工具定义。
type Tool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
}

// ToolCall 是模型返回的一次工具调用。
type ToolCall struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// ValidateTools 校验工具定义：最多 MaxTools 个；name 匹配 ^[a-z][a-z0-9_]*$ 且唯一；
// Parameters 必须是 {"type":"object",...} 形式的合法 JSON object。错误不回显 schema 内容。
func ValidateTools(tools []Tool) error {
	if len(tools) > MaxTools {
		return fmt.Errorf("tools 数量超过上限 %d", MaxTools)
	}
	seen := make(map[string]struct{}, len(tools))
	for i, tool := range tools {
		if !toolNamePattern.MatchString(tool.Name) {
			return fmt.Errorf("tools[%d].name 不合法：必须匹配 ^[a-z][a-z0-9_]*$", i)
		}
		if _, exists := seen[tool.Name]; exists {
			return fmt.Errorf("tools[%d].name 重复：%s", i, tool.Name)
		}
		seen[tool.Name] = struct{}{}
		if !validToolParameters(tool.Parameters) {
			return fmt.Errorf("tools[%d].inputSchema 必须是 type 为 object 的合法 JSON object", i)
		}
	}
	return nil
}

func validToolParameters(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &object); err != nil || object == nil {
		return false
	}
	typeRaw, ok := object["type"]
	if !ok {
		return false
	}
	var schemaType string
	if err := json.Unmarshal(typeRaw, &schemaType); err != nil || schemaType != "object" {
		return false
	}
	return true
}

// toolArgumentsOrEmpty 用于把历史 assistant 工具调用的 Arguments 映射到 OpenAI 协议：
// 空/纯空白按 "{}" 发送，其余保持原样（不深度校验参数 JSON）。
func toolArgumentsOrEmpty(arguments string) string {
	if strings.TrimSpace(arguments) == "" {
		return "{}"
	}
	return arguments
}

// toolArgumentsFromRaw 把上游响应中的 arguments（字符串或对象）统一成字符串。
func toolArgumentsFromRaw(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return "{}"
	}
	if trimmed[0] == '"' {
		var text string
		if err := json.Unmarshal(trimmed, &text); err != nil {
			return "{}"
		}
		if strings.TrimSpace(text) == "" {
			return "{}"
		}
		return text
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, trimmed); err != nil || compact.Len() == 0 {
		return "{}"
	}
	return compact.String()
}

// anthropicToolInput 把历史 assistant 工具调用的 Arguments 解析为 Anthropic 要求的 input object；
// 空、非法 JSON 或非 object 一律降级为 {}。
func anthropicToolInput(arguments string) json.RawMessage {
	trimmed := strings.TrimSpace(arguments)
	if trimmed == "" {
		return json.RawMessage(`{}`)
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal([]byte(trimmed), &object); err != nil || object == nil {
		return json.RawMessage(`{}`)
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, []byte(trimmed)); err != nil {
		return json.RawMessage(`{}`)
	}
	return json.RawMessage(compact.Bytes())
}

// anthropicToolArguments 把 Anthropic 响应中的 input 规整为 JSON 字符串。
func anthropicToolArguments(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return "{}"
	}
	var value any
	if err := json.Unmarshal(trimmed, &value); err != nil {
		return "{}"
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return "{}"
	}
	return string(encoded)
}
