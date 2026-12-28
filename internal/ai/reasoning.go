package ai

import (
	"bytes"
	"encoding/json"
	"strings"
)

// collectReasoningStrings 从字符串、数组或对象中尽量提取思考文本。
// 对象按 text、summary、content 顺序递归提取；非字符串/不可识别结构忽略，不报错。
func collectReasoningStrings(raw json.RawMessage) []string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	switch trimmed[0] {
	case '"':
		var text string
		if err := json.Unmarshal(trimmed, &text); err != nil {
			return nil
		}
		text = strings.TrimSpace(text)
		if text == "" {
			return nil
		}
		return []string{text}
	case '[':
		var items []json.RawMessage
		if err := json.Unmarshal(trimmed, &items); err != nil {
			return nil
		}
		var out []string
		for _, item := range items {
			out = append(out, collectReasoningStrings(item)...)
		}
		return out
	case '{':
		var object map[string]json.RawMessage
		if err := json.Unmarshal(trimmed, &object); err != nil {
			return nil
		}
		var out []string
		for _, key := range []string{"text", "summary", "content"} {
			if value, ok := object[key]; ok {
				out = append(out, collectReasoningStrings(value)...)
			}
		}
		return out
	default:
		return nil
	}
}

func joinReasoningBlocks(blocks []string) string {
	filtered := make([]string, 0, len(blocks))
	for _, block := range blocks {
		if trimmed := strings.TrimSpace(block); trimmed != "" {
			filtered = append(filtered, trimmed)
		}
	}
	return strings.Join(filtered, "\n\n")
}

// extractChatContent 只提取 OpenAI Chat 消息的正文：
// 字符串原样返回；数组只拼接 text/output_text/input_text（或省略 type）片段，不混入 reasoning。
func extractChatContent(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	switch trimmed[0] {
	case '"':
		var content string
		if err := json.Unmarshal(trimmed, &content); err != nil {
			return ""
		}
		return content
	case '[':
		var parts []json.RawMessage
		if err := json.Unmarshal(trimmed, &parts); err != nil {
			return ""
		}
		var builder strings.Builder
		for _, part := range parts {
			builder.WriteString(chatContentPartText(part))
		}
		return builder.String()
	case '{':
		return chatContentPartText(trimmed)
	default:
		return ""
	}
}

func chatContentPartText(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	if trimmed[0] == '"' {
		var text string
		if err := json.Unmarshal(trimmed, &text); err != nil {
			return ""
		}
		return text
	}
	if trimmed[0] != '{' {
		return ""
	}
	var part struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(trimmed, &part); err != nil || part.Text == "" {
		return ""
	}
	switch part.Type {
	case "", "text", "output_text", "input_text":
		return part.Text
	default:
		return ""
	}
}

// chatReasoningText 按 reasoning_content、reasoning、reasoning_details 顺序收集思考内容。
func chatReasoningText(message chatMessage) string {
	var blocks []string
	blocks = append(blocks, collectReasoningStrings(message.ReasoningContent)...)
	blocks = append(blocks, collectReasoningStrings(message.Reasoning)...)
	blocks = append(blocks, collectReasoningStrings(message.ReasoningDetails)...)
	return joinReasoningBlocks(blocks)
}

// responsesPartTexts 从 Responses 的 content/summary 数组中提取指定 type 的 text 片段。
// 兼容中转站直接返回字符串、字符串数组或对象的情况。
func responsesPartTexts(raw json.RawMessage, allowedTypes ...string) []string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(trimmed, &parts); err == nil {
		allowed := make(map[string]struct{}, len(allowedTypes))
		for _, allowedType := range allowedTypes {
			allowed[allowedType] = struct{}{}
		}
		var out []string
		for _, part := range parts {
			if _, ok := allowed[part.Type]; !ok {
				continue
			}
			if text := strings.TrimSpace(part.Text); text != "" {
				out = append(out, text)
			}
		}
		if len(out) > 0 {
			return out
		}
	}
	// 非标准数组结构时尽可能从 text/summary/content 字段兜底提取。
	var blocks []string
	for _, block := range collectReasoningStrings(trimmed) {
		if trimmedBlock := strings.TrimSpace(block); trimmedBlock != "" {
			blocks = append(blocks, trimmedBlock)
		}
	}
	return blocks
}

// responsesReasoningTexts 提取单个 type=="reasoning" 输出项的思考文本：
// 优先 summary，其次 content，再兼容 reasoning_content/thinking。
func responsesReasoningTexts(item responsesOutputItem) []string {
	if texts := responsesPartTexts(item.Summary, "summary_text", "text"); len(texts) > 0 {
		return texts
	}
	if texts := responsesPartTexts(item.Content, "text", "reasoning_text"); len(texts) > 0 {
		return texts
	}
	reasoningContentTexts := collectReasoningStrings(item.ReasoningContent)
	thinkingTexts := collectReasoningStrings(item.Thinking)
	if len(reasoningContentTexts) > 0 || len(thinkingTexts) > 0 {
		return append(reasoningContentTexts, thinkingTexts...)
	}
	return nil
}

// responsesMessageContent 只提取 type=="message" 输出项里的 output_text 正文。
func responsesMessageContent(item responsesOutputItem) string {
	trimmed := bytes.TrimSpace(item.Content)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(trimmed, &parts); err == nil {
		var builder strings.Builder
		for _, part := range parts {
			if part.Type == "output_text" {
				builder.WriteString(part.Text)
			}
		}
		return builder.String()
	}
	// 兼容 content 直接为字符串的中转响应。
	var text string
	if err := json.Unmarshal(trimmed, &text); err == nil {
		return text
	}
	return ""
}

// anthropicReasoningText 只收集 Anthropic 的思考块：
// type=="thinking" 取 thinking（兼容 text 回退）；type=="reasoning" 取 text/thinking；
// redacted_thinking 跳过；不会把思考内容混入正文。
func anthropicReasoningText(blocks []anthropicContentBlock) string {
	var parts []string
	for _, block := range blocks {
		switch block.Type {
		case "thinking":
			text := strings.TrimSpace(block.Thinking)
			if text == "" {
				text = strings.TrimSpace(block.Text)
			}
			if text != "" {
				parts = append(parts, text)
			}
		case "reasoning":
			text := strings.TrimSpace(block.Text)
			if text == "" {
				text = strings.TrimSpace(block.Thinking)
			}
			if text != "" {
				parts = append(parts, text)
			}
		case "redacted_thinking":
			continue
		}
	}
	return joinReasoningBlocks(parts)
}
