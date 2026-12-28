package ccswitch

import (
	"bytes"
	"encoding/json"
	"strconv"
	"strings"
)

const (
	protocolOpenAIChat      = "openai-chat"
	protocolOpenAIResponses = "openai-responses"
	protocolAnthropic       = "anthropic"
)

type providerInput struct {
	appType    string
	id         string
	name       string
	settings   []byte
	meta       []byte
	websiteURL string
	category   string
	notes      string
	isCurrent  bool
	sortIndex  int64
}

type parsedSettings struct {
	protocol      string
	baseURL       string
	model         string
	models        []string
	apiKey        string
	secrets       []string
	suggestedName string
	parseFailed   bool
}

func buildProvider(in providerInput) loadedProvider {
	appType := normalizeAppType(in.appType)
	category := strings.TrimSpace(in.category)
	notes := strings.TrimSpace(in.notes)
	provider := Provider{
		AppType:    appType,
		ID:         strings.TrimSpace(in.id),
		Name:       strings.TrimSpace(in.name),
		Category:   category,
		WebsiteURL: strings.TrimSpace(in.websiteURL),
		IsCurrent:  in.isCurrent,
	}

	var parsed parsedSettings
	switch appType {
	case "claude":
		parsed = parseClaudeSettings(in.settings, in.meta)
	case "codex":
		parsed = parseCodexSettings(in.settings)
	case "dsh":
		parsed = parseDSHSettings(in.settings)
	default:
		provider.SkipReason = unsupportedAppTypeReason(appType)
	}

	if appType == "claude" || appType == "codex" || appType == "dsh" {
		provider.Protocol = parsed.protocol
		provider.BaseURL = parsed.baseURL
		provider.Model = parsed.model
		provider.Models = parsed.models
		provider.HasAPIKey = parsed.apiKey != ""
		provider.APIKey = parsed.apiKey

		official := appType == "claude" || appType == "codex"
		switch {
		case official && strings.EqualFold(category, "official"):
			provider.SkipReason = "官方登录态没有可导入的 API 地址"
		case parsed.parseFailed:
			provider.SkipReason = "配置内容解析失败"
		case official && provider.BaseURL == "":
			provider.SkipReason = "官方登录态没有可导入的 API 地址"
		case provider.BaseURL == "":
			provider.SkipReason = "缺少 API 地址"
		case provider.Model == "":
			provider.SkipReason = "缺少模型名"
		default:
			provider.Importable = true
		}
	}

	if provider.ID == "" {
		switch {
		case provider.Name != "":
			provider.ID = provider.Name
		case appType != "":
			provider.ID = appType + "-default"
		default:
			provider.ID = "unknown"
		}
	}
	if provider.Name == "" {
		switch {
		case parsed.suggestedName != "":
			provider.Name = parsed.suggestedName
		case provider.ID != "":
			provider.Name = provider.ID
		case appType != "":
			provider.Name = appDisplayName(appType)
		default:
			provider.Name = "未知提供方"
		}
	}
	provider.Key = appType + ":" + provider.ID
	provider.Description = buildDescription(appType, category, notes, parsed.secrets)
	return loadedProvider{provider: provider, sortIndex: in.sortIndex}
}

func normalizeAppType(raw string) string {
	return strings.ToLower(strings.TrimSpace(raw))
}

func unsupportedAppTypeReason(appType string) string {
	label := strings.TrimSpace(appType)
	if label == "" {
		label = "未知"
	}
	return "暂不支持该 CC Switch 应用类型：" + label
}

func appDisplayName(appType string) string {
	switch appType {
	case "claude":
		return "Claude"
	case "codex":
		return "Codex"
	case "dsh":
		return "DSH"
	case "":
		return "未知应用"
	default:
		return appType
	}
}

func buildDescription(appType, category, notes string, secrets []string) string {
	parts := []string{"CC Switch", appDisplayName(appType)}
	if value := sanitizeDescriptionPart(category, secrets, 40); value != "" {
		parts = append(parts, value)
	}
	if value := sanitizeDescriptionPart(notes, secrets, 120); value != "" {
		parts = append(parts, value)
	}
	return strings.Join(parts, " · ")
}

func sanitizeDescriptionPart(raw string, secrets []string, maxRunes int) string {
	value := strings.TrimSpace(raw)
	for _, secret := range secrets {
		secret = strings.TrimSpace(secret)
		if secret != "" {
			value = strings.ReplaceAll(value, secret, "***")
		}
	}
	value = strings.Join(strings.Fields(value), " ")
	if value == "" {
		return ""
	}
	runes := []rune(value)
	if len(runes) > maxRunes {
		return string(runes[:maxRunes]) + "…"
	}
	return value
}

func parseClaudeSettings(settings, meta []byte) parsedSettings {
	out := parsedSettings{protocol: protocolAnthropic}
	root, ok := decodeLooseObject(settings)
	if !ok {
		out.parseFailed = true
		return out
	}

	env := map[string]json.RawMessage{}
	if rawEnv, exists := root["env"]; exists && !isJSONNull(rawEnv) {
		if err := json.Unmarshal(rawEnv, &env); err != nil {
			out.parseFailed = true
			return out
		}
	}
	envValue := func(key string) string {
		return decodeStringValue(env[key])
	}

	out.baseURL = envValue("ANTHROPIC_BASE_URL")
	authToken := envValue("ANTHROPIC_AUTH_TOKEN")
	apiKey := envValue("ANTHROPIC_API_KEY")
	if authToken != "" {
		out.apiKey = authToken
		out.secrets = append(out.secrets, authToken)
	} else {
		out.apiKey = apiKey
	}
	if apiKey != "" && apiKey != authToken {
		out.secrets = append(out.secrets, apiKey)
	}

	modelKeys := []string{
		"ANTHROPIC_MODEL",
		"ANTHROPIC_DEFAULT_SONNET_MODEL",
		"ANTHROPIC_DEFAULT_OPUS_MODEL",
		"ANTHROPIC_DEFAULT_HAIKU_MODEL",
		"ANTHROPIC_DEFAULT_FABLE_MODEL",
	}
	models := make([]string, 0, len(modelKeys))
	for _, key := range modelKeys {
		models = append(models, envValue(key))
	}
	out.models = dedupeNonEmptyStrings(models)
	if len(out.models) > 0 {
		out.model = out.models[0]
	}
	out.protocol = parseClaudeProtocol(meta)
	return out
}

func parseClaudeProtocol(meta []byte) string {
	root, ok := decodeLooseObject(meta)
	if !ok {
		return protocolAnthropic
	}
	format := strings.ToLower(strings.TrimSpace(decodeStringField(root, "apiFormat")))
	if format == "openai_chat" || format == "openai-chat" {
		return protocolOpenAIChat
	}
	return protocolAnthropic
}

func parseCodexSettings(settings []byte) parsedSettings {
	out := parsedSettings{protocol: protocolOpenAIResponses}
	root, ok := decodeLooseObject(settings)
	if !ok {
		out.parseFailed = true
		return out
	}

	if rawAuth, exists := root["auth"]; exists && !isJSONNull(rawAuth) {
		auth := map[string]json.RawMessage{}
		if err := json.Unmarshal(rawAuth, &auth); err == nil {
			out.apiKey = decodeStringField(auth, "OPENAI_API_KEY")
			if out.apiKey != "" {
				out.secrets = append(out.secrets, out.apiKey)
			}
		}
	}

	configText := decodeStringValue(root["config"])
	toml := parseCodexTOML(configText)
	out.baseURL = toml.baseURL
	if strings.EqualFold(strings.TrimSpace(toml.wireAPI), "chat") {
		out.protocol = protocolOpenAIChat
	} else {
		out.protocol = protocolOpenAIResponses
	}

	candidates := make([]string, 0, 8)
	if toml.model != "" {
		candidates = append(candidates, toml.model)
	}
	candidates = append(candidates, parseCodexModelCatalog(root["modelCatalog"])...)
	out.models = dedupeNonEmptyStrings(candidates)
	if len(out.models) > 0 {
		out.model = out.models[0]
	}
	return out
}

type codexTOMLConfig struct {
	model   string
	baseURL string
	wireAPI string
}

type codexProviderSection struct {
	baseURL string
	wireAPI string
}

func parseCodexTOML(configText string) codexTOMLConfig {
	out := codexTOMLConfig{}
	configText = strings.TrimPrefix(configText, "\uFEFF")
	topValues := map[string]string{}
	sections := map[string]*codexProviderSection{}
	order := make([]string, 0)
	var currentSection []string

	for _, rawLine := range strings.Split(configText, "\n") {
		line := strings.TrimSpace(strings.TrimSuffix(rawLine, "\r"))
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "[") {
			if strings.HasPrefix(line, "[[") {
				currentSection = nil
				continue
			}
			path, ok := parseTOMLSectionHeader(line)
			if !ok {
				currentSection = nil
				continue
			}
			currentSection = path
			if len(path) == 2 && path[0] == "model_providers" {
				name := path[1]
				if _, exists := sections[name]; !exists {
					sections[name] = &codexProviderSection{}
					order = append(order, name)
				}
			}
			continue
		}

		keyPath, valueToken, ok := splitTOMLKeyValue(line)
		if !ok || len(keyPath) != 1 {
			continue
		}
		key := keyPath[0]
		value, valueOK := parseTOMLString(valueToken)
		if !valueOK {
			continue
		}
		if len(currentSection) == 0 {
			switch key {
			case "model", "model_provider":
				topValues[key] = value
			}
			continue
		}
		if len(currentSection) == 2 && currentSection[0] == "model_providers" {
			section := sections[currentSection[1]]
			if section == nil {
				continue
			}
			switch key {
			case "base_url":
				section.baseURL = value
			case "wire_api":
				section.wireAPI = value
			}
		}
	}

	out.model = strings.TrimSpace(topValues["model"])
	selectedName := strings.TrimSpace(topValues["model_provider"])
	var selected *codexProviderSection
	if selectedName != "" {
		selected = sections[selectedName]
	}
	if selected == nil {
		for _, name := range order {
			candidate := sections[name]
			if candidate != nil && candidate.baseURL != "" {
				selected = candidate
				break
			}
		}
	}
	if selected == nil && len(order) > 0 {
		selected = sections[order[0]]
	}
	if selected != nil {
		out.baseURL = strings.TrimSpace(selected.baseURL)
		out.wireAPI = strings.TrimSpace(selected.wireAPI)
	}
	return out
}

func parseCodexModelCatalog(raw json.RawMessage) []string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || isJSONNull(trimmed) {
		return nil
	}
	var catalog struct {
		Models []json.RawMessage `json:"models"`
	}
	if err := json.Unmarshal(trimmed, &catalog); err != nil {
		return nil
	}
	models := make([]string, 0, len(catalog.Models))
	for _, item := range catalog.Models {
		var object map[string]json.RawMessage
		if err := json.Unmarshal(item, &object); err == nil {
			models = append(models, decodeStringField(object, "model"))
			continue
		}
		models = append(models, decodeStringValue(item))
	}
	return dedupeNonEmptyStrings(models)
}

func parseTOMLSectionHeader(line string) ([]string, bool) {
	if len(line) < 3 || line[0] != '[' {
		return nil, false
	}
	end := -1
	inDouble := false
	inSingle := false
	escaped := false
	for i := 1; i < len(line); i++ {
		ch := line[i]
		if inDouble {
			if escaped {
				escaped = false
			} else if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inDouble = false
			}
			continue
		}
		if inSingle {
			if ch == '\'' {
				inSingle = false
			}
			continue
		}
		switch ch {
		case '"':
			inDouble = true
		case '\'':
			inSingle = true
		case ']':
			end = i
		}
		if end >= 0 {
			break
		}
	}
	if end < 0 {
		return nil, false
	}
	rest := strings.TrimSpace(line[end+1:])
	if rest != "" && !strings.HasPrefix(rest, "#") {
		return nil, false
	}
	return parseTOMLPath(strings.TrimSpace(line[1:end]))
}

func parseTOMLPath(raw string) ([]string, bool) {
	var parts []string
	i := 0
	for i < len(raw) {
		for i < len(raw) && (raw[i] == ' ' || raw[i] == '\t') {
			i++
		}
		if i >= len(raw) {
			return nil, false
		}
		switch raw[i] {
		case '"':
			end, ok := scanTOMLQuoted(raw, i)
			if !ok {
				return nil, false
			}
			value, err := strconv.Unquote(raw[i:end])
			if err != nil {
				return nil, false
			}
			parts = append(parts, value)
			i = end
		case '\'':
			end, ok := scanTOMLQuoted(raw, i)
			if !ok {
				return nil, false
			}
			parts = append(parts, raw[i+1:end-1])
			i = end
		default:
			start := i
			for i < len(raw) && isTOMLBareKeyChar(raw[i]) {
				i++
			}
			if start == i {
				return nil, false
			}
			parts = append(parts, raw[start:i])
		}
		for i < len(raw) && (raw[i] == ' ' || raw[i] == '\t') {
			i++
		}
		if i >= len(raw) {
			break
		}
		if raw[i] != '.' {
			return nil, false
		}
		i++
		if i >= len(raw) {
			return nil, false
		}
	}
	if len(parts) == 0 {
		return nil, false
	}
	return parts, true
}

func isTOMLBareKeyChar(ch byte) bool {
	return ch >= 'a' && ch <= 'z' ||
		ch >= 'A' && ch <= 'Z' ||
		ch >= '0' && ch <= '9' ||
		ch == '_' || ch == '-'
}

func scanTOMLQuoted(raw string, start int) (int, bool) {
	if start >= len(raw) {
		return 0, false
	}
	quote := raw[start]
	if quote == '"' {
		escaped := false
		for i := start + 1; i < len(raw); i++ {
			ch := raw[i]
			if escaped {
				escaped = false
				continue
			}
			if ch == '\\' {
				escaped = true
				continue
			}
			if ch == '"' {
				return i + 1, true
			}
		}
		return 0, false
	}
	if quote == '\'' {
		for i := start + 1; i < len(raw); i++ {
			if raw[i] == '\'' {
				return i + 1, true
			}
		}
	}
	return 0, false
}

func splitTOMLKeyValue(line string) ([]string, string, bool) {
	eq := -1
	inDouble := false
	inSingle := false
	escaped := false
	for i := 0; i < len(line); i++ {
		ch := line[i]
		if inDouble {
			if escaped {
				escaped = false
			} else if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inDouble = false
			}
			continue
		}
		if inSingle {
			if ch == '\'' {
				inSingle = false
			}
			continue
		}
		switch ch {
		case '"':
			inDouble = true
		case '\'':
			inSingle = true
		case '=':
			eq = i
		}
		if eq >= 0 {
			break
		}
	}
	if eq < 0 {
		return nil, "", false
	}
	path, ok := parseTOMLPath(strings.TrimSpace(line[:eq]))
	if !ok {
		return nil, "", false
	}
	return path, strings.TrimSpace(line[eq+1:]), true
}

func parseTOMLString(token string) (string, bool) {
	token = strings.TrimSpace(token)
	if token == "" {
		return "", false
	}
	switch token[0] {
	case '"':
		if strings.HasPrefix(token, `"""`) {
			return "", false
		}
		end, ok := scanTOMLQuoted(token, 0)
		if !ok {
			return "", false
		}
		rest := strings.TrimSpace(token[end:])
		if rest != "" && !strings.HasPrefix(rest, "#") {
			return "", false
		}
		value, err := strconv.Unquote(token[:end])
		if err != nil {
			return "", false
		}
		return value, true
	case '\'':
		if strings.HasPrefix(token, "'''") {
			return "", false
		}
		end, ok := scanTOMLQuoted(token, 0)
		if !ok {
			return "", false
		}
		rest := strings.TrimSpace(token[end:])
		if rest != "" && !strings.HasPrefix(rest, "#") {
			return "", false
		}
		return token[1 : end-1], true
	default:
		if idx := strings.IndexByte(token, '#'); idx >= 0 {
			token = strings.TrimSpace(token[:idx])
		}
		if idx := strings.IndexAny(token, " \t"); idx >= 0 {
			token = token[:idx]
		}
		return token, token != ""
	}
}

func parseDSHSettings(settings []byte) parsedSettings {
	out := parsedSettings{protocol: protocolOpenAIResponses}
	root, ok := decodeLooseObject(settings)
	if !ok {
		out.parseFailed = true
		return out
	}

	out.protocol = dshProtocol(decodeStringField(root, "api"))
	out.suggestedName = firstNonEmpty(
		decodeStringField(root, "displayName"),
		decodeStringField(root, "name"),
	)

	options := map[string]json.RawMessage{}
	if rawOptions, exists := root["options"]; exists && !isJSONNull(rawOptions) {
		if err := json.Unmarshal(rawOptions, &options); err != nil {
			options = map[string]json.RawMessage{}
		}
	}
	baseURL := firstNonEmpty(
		decodeStringField(root, "baseURL"),
		decodeStringField(root, "baseUrl"),
		decodeStringField(root, "base_url"),
		decodeStringField(options, "baseURL"),
		decodeStringField(options, "baseUrl"),
		decodeStringField(options, "base_url"),
	)
	out.baseURL = baseURL

	optionKey := decodeStringField(options, "apiKey")
	topKey := decodeStringField(root, "apiKey")
	if optionKey != "" {
		out.apiKey = optionKey
		out.secrets = append(out.secrets, optionKey)
	} else {
		out.apiKey = topKey
	}
	if topKey != "" && topKey != optionKey {
		out.secrets = append(out.secrets, topKey)
	}

	var orderedKeys []string
	if rawModels, exists := root["models"]; exists {
		orderedKeys = orderedJSONObjectKeys(rawModels)
	}
	models := dedupeNonEmptyStrings(orderedKeys)
	if len(models) == 0 {
		models = dedupeNonEmptyStrings([]string{
			decodeStringField(root, "model"),
			decodeStringField(root, "modelName"),
			decodeStringField(root, "model_name"),
		})
	}
	out.models = models
	if len(models) > 0 {
		out.model = models[0]
	}
	return out
}

func dshProtocol(api string) string {
	switch strings.ToLower(strings.TrimSpace(api)) {
	case "openai-chat", "openai_chat", "chat":
		return protocolOpenAIChat
	default:
		return protocolOpenAIResponses
	}
}

func orderedJSONObjectKeys(raw json.RawMessage) []string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil
	}
	decoder := json.NewDecoder(bytes.NewReader(trimmed))
	token, err := decoder.Token()
	if err != nil {
		return nil
	}
	if delim, ok := token.(json.Delim); !ok || delim != '{' {
		return nil
	}
	var keys []string
	for decoder.More() {
		keyToken, err := decoder.Token()
		if err != nil {
			return nil
		}
		key, ok := keyToken.(string)
		if !ok {
			return nil
		}
		var skip json.RawMessage
		if err := decoder.Decode(&skip); err != nil {
			return nil
		}
		keys = append(keys, key)
	}
	if _, err := decoder.Token(); err != nil {
		return nil
	}
	return keys
}

func decodeLooseObject(raw []byte) (map[string]json.RawMessage, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return map[string]json.RawMessage{}, true
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &object); err != nil {
		return nil, false
	}
	if object == nil {
		object = map[string]json.RawMessage{}
	}
	return object, true
}

func isJSONNull(raw []byte) bool {
	return bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
}

func decodeStringValue(raw json.RawMessage) string {
	if len(bytes.TrimSpace(raw)) == 0 {
		return ""
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return ""
	}
	return strings.TrimSpace(value)
}

func decodeStringField(object map[string]json.RawMessage, key string) string {
	raw, exists := object[key]
	if !exists {
		return ""
	}
	return decodeStringValue(raw)
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func dedupeNonEmptyStrings(values []string) []string {
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value == "" {
			continue
		}
		if _, exists := seen[value]; exists {
			continue
		}
		seen[value] = struct{}{}
		out = append(out, value)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}
