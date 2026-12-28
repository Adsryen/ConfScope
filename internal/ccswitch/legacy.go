package ccswitch

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
)

func loadLegacyJSON(path string) ([]Provider, error) {
	rawFile, err := os.ReadFile(path)
	if err != nil {
		return []Provider{}, fmt.Errorf("读取 CC Switch 旧版配置失败：%w", err)
	}
	data := bytes.TrimPrefix(rawFile, []byte{0xEF, 0xBB, 0xBF})
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return []Provider{}, errors.New("解析 CC Switch 旧版配置失败：JSON 格式无效")
	}

	var inputs []providerInput
	switch trimmed[0] {
	case '{':
		var root map[string]json.RawMessage
		if err := json.Unmarshal(trimmed, &root); err != nil {
			return []Provider{}, errors.New("解析 CC Switch 旧版配置失败：JSON 格式无效")
		}
		if rawProviders, exists := root["providers"]; exists && !isJSONNull(rawProviders) {
			inputs = extractLegacyProvidersContainer(rawProviders, "")
		} else {
			foundSection := false
			for _, appType := range []string{"claude", "codex", "dsh"} {
				rawSection, exists := root[appType]
				if !exists || isJSONNull(rawSection) {
					continue
				}
				foundSection = true
				inputs = append(inputs, extractLegacyAppSection(appType, rawSection, "")...)
			}
			if !foundSection {
				if input, ok := extractLegacyProvider("", trimmed, "", "", 1); ok {
					inputs = append(inputs, input)
				}
			}
		}
	case '[':
		inputs = extractLegacyProviderCollection("", trimmed, "")
	default:
		return []Provider{}, errors.New("解析 CC Switch 旧版配置失败：JSON 格式无效")
	}
	return finalizeProviders(inputs), nil
}

// extractLegacyProvidersContainer 处理根 providers 的数组、按 appType 分组对象或平铺对象。
func extractLegacyProvidersContainer(raw json.RawMessage, inheritedCurrent string) []providerInput {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || isJSONNull(trimmed) {
		return nil
	}
	if trimmed[0] == '[' {
		return extractLegacyProviderCollection("", trimmed, inheritedCurrent)
	}
	if trimmed[0] != '{' {
		return nil
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &object); err != nil {
		return nil
	}
	hint := decodeStringField(object, "current")
	if hint == "" {
		hint = inheritedCurrent
	}
	if nested, exists := object["providers"]; exists && !isJSONNull(nested) {
		return extractLegacyProvidersContainer(nested, hint)
	}

	inputs := make([]providerInput, 0)
	keys := sortedLegacyKeys(object)
	for index, key := range keys {
		value := object[key]
		if isJSONNull(value) {
			continue
		}
		if isLegacyAppContainerValue(key, value) {
			inputs = append(inputs, extractLegacyAppSection(key, value, hint)...)
			continue
		}
		if input, ok := extractLegacyProvider("", value, key, hint, index+1); ok {
			inputs = append(inputs, input)
		}
	}
	return inputs
}

func isLegacyAppContainerValue(key string, raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || isJSONNull(trimmed) {
		return false
	}
	if trimmed[0] == '[' {
		return true
	}
	if trimmed[0] != '{' {
		return false
	}
	appType := normalizeAppType(key)
	if appType == "claude" || appType == "codex" || appType == "dsh" {
		return true
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &object); err != nil {
		return false
	}
	if _, exists := object["providers"]; exists {
		return true
	}
	if legacyLooksLikeProviderEntry(object) {
		return false
	}
	for _, field := range []string{"env", "auth", "config", "api", "models", "options", "modelCatalog"} {
		if _, exists := object[field]; exists {
			return true
		}
	}
	return false
}

func extractLegacyAppSection(appType string, raw json.RawMessage, inheritedCurrent string) []providerInput {
	appType = normalizeAppType(appType)
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || isJSONNull(trimmed) {
		return nil
	}
	switch trimmed[0] {
	case '[':
		return extractLegacyProviderCollection(appType, trimmed, inheritedCurrent)
	case '{':
		var object map[string]json.RawMessage
		if err := json.Unmarshal(trimmed, &object); err != nil {
			return nil
		}
		hint := decodeStringField(object, "current")
		if hint == "" {
			hint = inheritedCurrent
		}
		if rawProviders, exists := object["providers"]; exists && !isJSONNull(rawProviders) {
			return extractLegacyProviderCollection(appType, rawProviders, hint)
		}
		if legacyLooksLikeProviderEntry(object) {
			if input, ok := extractLegacyProvider(appType, trimmed, "", inheritedCurrent, 1); ok {
				return []providerInput{input}
			}
			return nil
		}
		if legacyHasDirectSettings(appType, object) {
			if input, ok := extractLegacyProvider(appType, trimmed, "", inheritedCurrent, 1); ok {
				return []providerInput{input}
			}
			return nil
		}

		inputs := make([]providerInput, 0)
		keys := sortedLegacyKeys(object)
		for index, key := range keys {
			value := object[key]
			if len(bytes.TrimSpace(value)) == 0 || bytes.TrimSpace(value)[0] != '{' {
				continue
			}
			if input, ok := extractLegacyProvider(appType, value, key, hint, index+1); ok {
				inputs = append(inputs, input)
			}
		}
		return inputs
	default:
		return nil
	}
}

// extractLegacyProviderCollection 在已知 appType 上下文中读取 providers 数组或对象映射。
func extractLegacyProviderCollection(appType string, raw json.RawMessage, currentHint string) []providerInput {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || isJSONNull(trimmed) {
		return nil
	}
	switch trimmed[0] {
	case '[':
		var items []json.RawMessage
		if err := json.Unmarshal(trimmed, &items); err != nil {
			return nil
		}
		inputs := make([]providerInput, 0, len(items))
		for index, item := range items {
			if input, ok := extractLegacyProvider(appType, item, "", currentHint, index+1); ok {
				inputs = append(inputs, input)
			}
		}
		return inputs
	case '{':
		var object map[string]json.RawMessage
		if err := json.Unmarshal(trimmed, &object); err != nil {
			return nil
		}
		hint := decodeStringField(object, "current")
		if hint == "" {
			hint = currentHint
		}
		if nested, exists := object["providers"]; exists && !isJSONNull(nested) {
			return extractLegacyProviderCollection(appType, nested, hint)
		}
		inputs := make([]providerInput, 0, len(object))
		keys := sortedLegacyKeys(object)
		for index, key := range keys {
			if input, ok := extractLegacyProvider(appType, object[key], key, hint, index+1); ok {
				inputs = append(inputs, input)
			}
		}
		return inputs
	default:
		return nil
	}
}

func extractLegacyProvider(appType string, raw json.RawMessage, fallbackID, currentHint string, ordinal int) (providerInput, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return providerInput{}, false
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &object); err != nil {
		return providerInput{}, false
	}

	finalAppType := normalizeAppType(appType)
	if finalAppType == "" {
		finalAppType = normalizeAppType(legacyStringField(object, "appType", "app_type"))
	}
	if finalAppType == "" {
		return providerInput{}, false
	}

	name := legacyStringField(object, "name", "displayName")
	id := legacyStringField(object, "id")
	if id == "" {
		id = strings.TrimSpace(fallbackID)
	}
	if id == "" {
		id = name
	}
	if id == "" {
		if ordinal > 0 {
			id = fmt.Sprintf("%s-%d", finalAppType, ordinal)
		} else {
			id = finalAppType + "-default"
		}
	}

	var settings []byte
	if rawSettings, exists := legacyRawField(object, "settingsConfig", "settings_config", "settings"); exists {
		settings = normalizeLegacyJSONField(rawSettings)
	} else if legacyHasDirectSettings(finalAppType, object) {
		settings = append([]byte(nil), trimmed...)
	}
	var meta []byte
	if rawMeta, exists := legacyRawField(object, "meta"); exists {
		meta = normalizeLegacyJSONField(rawMeta)
	}

	isCurrent := false
	if rawCurrent, exists := legacyRawField(object, "isCurrent", "is_current"); exists {
		isCurrent = legacyBool(rawCurrent)
	}
	if !isCurrent && currentHint != "" {
		if id == currentHint || fallbackID == currentHint || name == currentHint {
			isCurrent = true
		}
	}
	var sortIndex int64
	if rawSort, exists := legacyRawField(object, "sortIndex", "sort_index"); exists {
		sortIndex = legacyInt64(rawSort)
	}

	return providerInput{
		appType:    finalAppType,
		id:         id,
		name:       name,
		settings:   settings,
		meta:       meta,
		websiteURL: legacyStringField(object, "websiteUrl", "website_url"),
		category:   legacyStringField(object, "category"),
		notes:      legacyStringField(object, "notes"),
		isCurrent:  isCurrent,
		sortIndex:  sortIndex,
	}, true
}

func legacyHasDirectSettings(appType string, object map[string]json.RawMessage) bool {
	switch appType {
	case "claude":
		_, exists := object["env"]
		return exists
	case "codex":
		_, hasAuth := object["auth"]
		_, hasConfig := object["config"]
		_, hasCatalog := object["modelCatalog"]
		return hasAuth || hasConfig || hasCatalog
	case "dsh":
		for _, field := range []string{"api", "baseURL", "models", "options", "apiKey", "model", "modelName"} {
			if _, exists := object[field]; exists {
				return true
			}
		}
	}
	return false
}

func legacyLooksLikeProviderEntry(object map[string]json.RawMessage) bool {
	for _, field := range []string{
		"settingsConfig", "settings_config", "settings", "id", "name", "appType", "app_type",
		"category", "websiteUrl", "website_url", "isCurrent", "is_current",
	} {
		if _, exists := object[field]; exists {
			return true
		}
	}
	return false
}

func legacyRawField(object map[string]json.RawMessage, keys ...string) (json.RawMessage, bool) {
	for _, key := range keys {
		raw, exists := object[key]
		if !exists || isJSONNull(raw) {
			continue
		}
		return raw, true
	}
	return nil, false
}

func legacyStringField(object map[string]json.RawMessage, keys ...string) string {
	for _, key := range keys {
		raw, exists := object[key]
		if !exists {
			continue
		}
		if value := decodeStringValue(raw); value != "" {
			return value
		}
	}
	return ""
}

func normalizeLegacyJSONField(raw json.RawMessage) []byte {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || isJSONNull(trimmed) {
		return nil
	}
	if trimmed[0] == '"' {
		var encoded string
		if err := json.Unmarshal(trimmed, &encoded); err == nil {
			return []byte(encoded)
		}
	}
	return append([]byte(nil), trimmed...)
}

func legacyBool(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || isJSONNull(trimmed) {
		return false
	}
	var boolean bool
	if err := json.Unmarshal(trimmed, &boolean); err == nil {
		return boolean
	}
	var number float64
	if err := json.Unmarshal(trimmed, &number); err == nil {
		return number != 0
	}
	var text string
	if err := json.Unmarshal(trimmed, &text); err == nil {
		text = strings.ToLower(strings.TrimSpace(text))
		if text == "true" || text == "yes" || text == "on" {
			return true
		}
		parsed, err := strconv.ParseFloat(text, 64)
		return err == nil && parsed != 0
	}
	return false
}

func legacyInt64(raw json.RawMessage) int64 {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || isJSONNull(trimmed) {
		return 0
	}
	var integer int64
	if err := json.Unmarshal(trimmed, &integer); err == nil {
		return integer
	}
	var number float64
	if err := json.Unmarshal(trimmed, &number); err == nil {
		return int64(number)
	}
	var text string
	if err := json.Unmarshal(trimmed, &text); err == nil {
		parsed, err := strconv.ParseInt(strings.TrimSpace(text), 10, 64)
		if err == nil {
			return parsed
		}
	}
	return 0
}

func sortedLegacyKeys(object map[string]json.RawMessage) []string {
	keys := make([]string, 0, len(object))
	for key := range object {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}
