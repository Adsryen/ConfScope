package ccswitch

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const (
	ccswitchTestClaudeAuth    = "sk-test-ccswitch-claude-auth-0001"
	ccswitchTestClaudeAPI     = "sk-test-ccswitch-claude-api-0002"
	ccswitchTestClaudeChat    = "sk-test-ccswitch-claude-chat-0003"
	ccswitchTestCodexResp     = "sk-test-ccswitch-codex-responses-0004"
	ccswitchTestCodexChat     = "sk-test-ccswitch-codex-chat-0005"
	ccswitchTestDSHOptions    = "sk-test-ccswitch-dsh-options-0006"
	ccswitchTestDSHTop        = "sk-test-ccswitch-dsh-top-0007"
	ccswitchTestDSHWrongTop   = "sk-test-ccswitch-dsh-top-should-not-win-0008"
	ccswitchTestDSHHeader     = "Bearer sk-test-ccswitch-header-should-not-import-0009"
	ccswitchTestUnsupported   = "sk-test-ccswitch-gemini-secret-0010"
	ccswitchTestMissingModel  = "sk-test-ccswitch-missing-model-0011"
	ccswitchTestCodexOfficial = "sk-test-ccswitch-codex-official-0012"
	ccswitchTestLegacyClaude  = "sk-test-ccswitch-legacy-claude-0013"
	ccswitchTestLegacyCodex   = "sk-test-ccswitch-legacy-codex-0014"
	ccswitchTestLegacyDSH     = "sk-test-ccswitch-legacy-dsh-0015"
)

func isolateCCSwitchEnv(t *testing.T) {
	t.Helper()
	t.Setenv(envCCSwitchDB, "")
	t.Setenv(envCCSwitchDir, "")
}

func marshalCCSwitchTestJSON(t *testing.T, value any) string {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("marshal test JSON: %v", err)
	}
	return string(raw)
}

func openCCSwitchWriteDB(t *testing.T, path string) *sql.DB {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("create db dir: %v", err)
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatalf("open test sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	var journalMode string
	if err := db.QueryRow("PRAGMA journal_mode=WAL").Scan(&journalMode); err != nil {
		t.Fatalf("enable WAL: %v", err)
	}
	if !strings.EqualFold(journalMode, "wal") {
		t.Fatalf("journal_mode = %q, want wal", journalMode)
	}
	if _, err := db.Exec("PRAGMA wal_autocheckpoint=0"); err != nil {
		t.Fatalf("disable auto checkpoint: %v", err)
	}
	return db
}

const ccswitchFullSchema = `
CREATE TABLE providers (
	id TEXT PRIMARY KEY,
	app_type TEXT NOT NULL,
	name TEXT NOT NULL,
	settings_config TEXT,
	website_url TEXT,
	category TEXT,
	created_at INTEGER DEFAULT 0,
	sort_index INTEGER DEFAULT 0,
	notes TEXT,
	icon TEXT,
	icon_color TEXT,
	meta TEXT,
	is_current INTEGER DEFAULT 0,
	in_failover_queue INTEGER DEFAULT 0,
	cost_multiplier REAL DEFAULT 1,
	limit_daily_usd REAL,
	limit_monthly_usd REAL,
	provider_type TEXT
);`

type ccswitchTestRow struct {
	id         string
	appType    string
	name       string
	settings   string
	websiteURL string
	category   string
	notes      string
	meta       string
	isCurrent  int
	sortIndex  int
}

func insertCCSwitchTestRow(t *testing.T, db *sql.DB, row ccswitchTestRow) {
	t.Helper()
	_, err := db.Exec(
		`INSERT INTO providers (id, app_type, name, settings_config, website_url, category, notes, meta, is_current, sort_index)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		row.id,
		row.appType,
		row.name,
		row.settings,
		nullableTestString(row.websiteURL),
		nullableTestString(row.category),
		nullableTestString(row.notes),
		nullableTestString(row.meta),
		row.isCurrent,
		row.sortIndex,
	)
	if err != nil {
		t.Fatalf("insert test provider %q: %v", row.id, err)
	}
}

func nullableTestString(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func createMainCCSwitchTestDB(t *testing.T) (*sql.DB, string) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "cc switch data")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("create db directory: %v", err)
	}
	path := filepath.Join(dir, "cc-switch.db")
	db := openCCSwitchWriteDB(t, path)
	if _, err := db.Exec(ccswitchFullSchema); err != nil {
		t.Fatalf("create providers schema: %v", err)
	}

	claudeAnthropicSettings := marshalCCSwitchTestJSON(t, map[string]any{
		"env": map[string]string{
			"ANTHROPIC_BASE_URL":             "https://claude.example.test/api",
			"ANTHROPIC_AUTH_TOKEN":           ccswitchTestClaudeAuth,
			"ANTHROPIC_API_KEY":              ccswitchTestClaudeAPI,
			"ANTHROPIC_MODEL":                "claude-main-model",
			"ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-sonnet-model",
			"ANTHROPIC_DEFAULT_OPUS_MODEL":   "claude-opus-model",
			"ANTHROPIC_DEFAULT_HAIKU_MODEL":  "claude-haiku-model",
			"ANTHROPIC_DEFAULT_FABLE_MODEL":  "claude-opus-model",
		},
	})
	claudeChatSettings := marshalCCSwitchTestJSON(t, map[string]any{
		"env": map[string]string{
			"ANTHROPIC_BASE_URL":             "https://claude-chat.example.test/v1",
			"ANTHROPIC_API_KEY":              ccswitchTestClaudeChat,
			"ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-sonnet-only",
			"ANTHROPIC_DEFAULT_OPUS_MODEL":   "claude-sonnet-only",
		},
	})
	codexResponsesSettings := marshalCCSwitchTestJSON(t, map[string]any{
		"auth": map[string]string{"OPENAI_API_KEY": ccswitchTestCodexResp},
		"config": strings.Join([]string{
			`model_provider = "relay"`,
			`model = 'gpt-5-codex'`,
			`[model_providers.other]`,
			`base_url = "https://wrong-codex.example.test/v1"`,
			`wire_api = "chat"`,
			`[model_providers.relay]`,
			`base_url = "https://codex-responses.example.test/v1"`,
			`wire_api = "responses"`,
		}, "\r\n"),
		"modelCatalog": map[string]any{
			"models": []any{
				map[string]string{"model": "gpt-5-codex"},
				map[string]string{"model": "gpt-5-mini"},
				map[string]string{"model": "gpt-5-codex"},
			},
		},
	})
	codexChatSettings := marshalCCSwitchTestJSON(t, map[string]any{
		"auth": map[string]string{"OPENAI_API_KEY": ccswitchTestCodexChat},
		"config": strings.Join([]string{
			`model = "gpt-4o-mini"`,
			`[model_providers.first]`,
			`base_url = "https://codex-chat.example.test/v1"`,
			`wire_api = 'chat'`,
			`[model_providers.second]`,
			`base_url = "https://second-codex.example.test/v1"`,
			`wire_api = "responses"`,
		}, "\n"),
	})
	dshMainSettings := `{"api":"openai-responses","baseURL":"https://dsh.example.test/v1","name":"DSH Internal","displayName":"DSH Display","apiKeyEnv":"DSH_ENV_SHOULD_NOT_BE_RESOLVED","models":{"zeta-model":{},"alpha-model":{},"middle-model":{}},"options":{"apiKey":"` + ccswitchTestDSHOptions + `","baseURL":"https://dsh-options.example.test/v1","headers":{"Authorization":"` + ccswitchTestDSHHeader + `"}},"apiKey":"` + ccswitchTestDSHWrongTop + `"}`
	dshTopKeySettings := `{"api":"openai-chat","baseURL":"https://dsh-top.example.test/v1","models":{"top-model":{}},"apiKey":"` + ccswitchTestDSHTop + `","options":{"apiKey":"","headers":{"X-Test":"should-not-copy"}}}`
	officialSettings := `{"env":{}}`
	unsupportedSettings := `{"apiKey":"` + ccswitchTestUnsupported + `","baseUrl":"https://gemini.example.test/v1","model":"gemini-x"}`
	localKeylessSettings := marshalCCSwitchTestJSON(t, map[string]any{
		"env": map[string]string{
			"ANTHROPIC_BASE_URL": "http://127.0.0.1:11434/v1",
			"ANTHROPIC_MODEL":    "local-llama",
		},
	})
	missingModelSettings := marshalCCSwitchTestJSON(t, map[string]any{
		"env": map[string]string{
			"ANTHROPIC_BASE_URL":   "https://no-model.example.test/v1",
			"ANTHROPIC_AUTH_TOKEN": ccswitchTestMissingModel,
		},
	})
	codexOfficialSettings := marshalCCSwitchTestJSON(t, map[string]any{
		"auth": map[string]string{"OPENAI_API_KEY": ccswitchTestCodexOfficial},
		"config": strings.Join([]string{
			`model = "gpt-5-official"`,
			`[model_providers.official]`,
			`base_url = "https://official.example.test/v1"`,
			`wire_api = "responses"`,
		}, "\n"),
	})

	rows := []ccswitchTestRow{
		{
			id:         "claude-anthropic",
			appType:    "claude",
			name:       "Claude Anthropic Relay",
			settings:   claudeAnthropicSettings,
			websiteURL: "https://vendor.example.test/claude",
			category:   "custom",
			notes:      "Claude 主线路",
			meta:       `{"apiFormat":"anthropic"}`,
			isCurrent:  1,
			sortIndex:  2,
		},
		{
			id:        "claude-openai-chat",
			appType:   "claude",
			name:      "Claude Chat Relay",
			settings:  claudeChatSettings,
			category:  "custom",
			notes:     "Claude Chat 线路",
			meta:      `{"apiFormat":"openai_chat"}`,
			sortIndex: 1,
		},
		{
			id:        "codex-responses",
			appType:   "codex",
			name:      "Codex Responses",
			settings:  codexResponsesSettings,
			category:  "custom",
			notes:     "Codex 主线路",
			sortIndex: 2,
		},
		{
			id:        "codex-chat",
			appType:   "codex",
			name:      "Codex Chat",
			settings:  codexChatSettings,
			category:  "custom",
			sortIndex: 1,
		},
		{
			id:        "dsh-main",
			appType:   "dsh",
			name:      "DSH Main",
			settings:  dshMainSettings,
			category:  "custom",
			notes:     "DSH 测试线路",
			sortIndex: 2,
		},
		{
			id:         "claude-official",
			appType:    "claude",
			name:       "Claude Official",
			settings:   officialSettings,
			category:   "official",
			websiteURL: "https://claude.ai",
			meta:       `{"apiFormat":"anthropic"}`,
		},
		{
			id:       "gemini-unsupported",
			appType:  "gemini",
			name:     "Gemini Unsupported",
			settings: unsupportedSettings,
			category: "custom",
			notes:    "不应导入",
		},
		{
			id:        "claude-local-keyless",
			appType:   "claude",
			name:      "Local Keyless",
			settings:  localKeylessSettings,
			category:  "custom",
			sortIndex: 3,
		},
		{
			id:        "dsh-top-key",
			appType:   "dsh",
			name:      "DSH Top Key",
			settings:  dshTopKeySettings,
			category:  "custom",
			sortIndex: 1,
		},
		{
			id:        "claude-missing-model",
			appType:   "claude",
			name:      "Claude Missing Model",
			settings:  missingModelSettings,
			category:  "custom",
			sortIndex: 0,
		},
		{
			id:       "codex-official",
			appType:  "codex",
			name:     "Codex Official",
			settings: codexOfficialSettings,
			category: "official",
			meta:     `{"apiFormat":"openai_chat"}`,
		},
	}
	for _, row := range rows {
		insertCCSwitchTestRow(t, db, row)
	}
	return db, path
}

func providerByKey(t *testing.T, providers []Provider, key string) Provider {
	t.Helper()
	for _, provider := range providers {
		if provider.Key == key {
			return provider
		}
	}
	t.Fatalf("provider %q not found in %#v", key, providers)
	return Provider{}
}

func providerKeys(providers []Provider) []string {
	keys := make([]string, 0, len(providers))
	for _, provider := range providers {
		keys = append(keys, provider.Key)
	}
	return keys
}

func readFileSnapshot(t *testing.T, path string) []byte {
	t.Helper()
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatalf("read snapshot %s: %v", path, err)
	}
	return raw
}

func assertDoesNotContainAny(t *testing.T, text string, banned []string) {
	t.Helper()
	for _, value := range banned {
		if value != "" && strings.Contains(text, value) {
			t.Fatalf("text leaked %q", value)
		}
	}
}

func TestCCSwitchScanSQLiteMappingAndReadOnly(t *testing.T) {
	isolateCCSwitchEnv(t)
	writer, dbPath := createMainCCSwitchTestDB(t)
	t.Setenv(envCCSwitchDB, dbPath)

	walPath := dbPath + "-wal"
	dbBefore := readFileSnapshot(t, dbPath)
	walBefore := readFileSnapshot(t, walPath)
	if len(walBefore) == 0 {
		t.Fatal("expected committed rows to be present in WAL")
	}

	result, err := Scan()
	if err != nil {
		t.Fatalf("Scan returned error: %v", err)
	}
	if !result.Found || result.Format != "sqlite" || result.SourcePath != filepath.Clean(dbPath) {
		t.Fatalf("unexpected scan metadata: %+v", result)
	}
	if result.Providers == nil {
		t.Fatal("Providers must not be nil")
	}
	if len(result.Providers) != 11 {
		t.Fatalf("providers len = %d, want 11", len(result.Providers))
	}
	for _, provider := range result.Providers {
		if provider.APIKey != "" {
			t.Fatalf("Scan leaked APIKey for %q", provider.Key)
		}
	}
	encodedScan, err := json.Marshal(result)
	if err != nil {
		t.Fatalf("marshal scan result: %v", err)
	}
	assertDoesNotContainAny(t, string(encodedScan), []string{
		ccswitchTestClaudeAuth,
		ccswitchTestClaudeAPI,
		ccswitchTestClaudeChat,
		ccswitchTestCodexResp,
		ccswitchTestCodexChat,
		ccswitchTestDSHOptions,
		ccswitchTestDSHTop,
		ccswitchTestDSHWrongTop,
		ccswitchTestDSHHeader,
		ccswitchTestUnsupported,
		ccswitchTestMissingModel,
		ccswitchTestCodexOfficial,
		"should-not-copy",
	})

	claude := providerByKey(t, result.Providers, "claude:claude-anthropic")
	if claude.AppType != "claude" || claude.ID != "claude-anthropic" || claude.Name != "Claude Anthropic Relay" {
		t.Fatalf("unexpected claude identity: %+v", claude)
	}
	if claude.Protocol != "anthropic" || claude.BaseURL != "https://claude.example.test/api" {
		t.Fatalf("unexpected claude protocol/baseUrl: %+v", claude)
	}
	if claude.Model != "claude-main-model" {
		t.Fatalf("claude model = %q", claude.Model)
	}
	wantClaudeModels := []string{"claude-main-model", "claude-sonnet-model", "claude-opus-model", "claude-haiku-model"}
	if !reflect.DeepEqual(claude.Models, wantClaudeModels) {
		t.Fatalf("claude models = %#v, want %#v", claude.Models, wantClaudeModels)
	}
	if !claude.IsCurrent || !claude.HasAPIKey || !claude.Importable || claude.SkipReason != "" {
		t.Fatalf("unexpected claude state: %+v", claude)
	}
	if claude.Category != "custom" || claude.WebsiteURL != "https://vendor.example.test/claude" {
		t.Fatalf("unexpected claude metadata: %+v", claude)
	}
	if !strings.Contains(claude.Description, "CC Switch · Claude") || !strings.Contains(claude.Description, "Claude 主线路") {
		t.Fatalf("unexpected claude description: %q", claude.Description)
	}
	assertDoesNotContainAny(t, claude.Description, []string{ccswitchTestClaudeAuth, ccswitchTestClaudeAPI, ccswitchTestClaudeAPI})

	claudeChat := providerByKey(t, result.Providers, "claude:claude-openai-chat")
	if claudeChat.Protocol != "openai-chat" || claudeChat.Model != "claude-sonnet-only" ||
		!reflect.DeepEqual(claudeChat.Models, []string{"claude-sonnet-only"}) ||
		!claudeChat.Importable || !claudeChat.HasAPIKey {
		t.Fatalf("unexpected claude openai_chat mapping: %+v", claudeChat)
	}

	codexResponses := providerByKey(t, result.Providers, "codex:codex-responses")
	if codexResponses.Protocol != "openai-responses" ||
		codexResponses.BaseURL != "https://codex-responses.example.test/v1" ||
		codexResponses.Model != "gpt-5-codex" ||
		!reflect.DeepEqual(codexResponses.Models, []string{"gpt-5-codex", "gpt-5-mini"}) ||
		!codexResponses.Importable || !codexResponses.HasAPIKey {
		t.Fatalf("unexpected codex responses mapping: %+v", codexResponses)
	}

	codexChat := providerByKey(t, result.Providers, "codex:codex-chat")
	if codexChat.Protocol != "openai-chat" ||
		codexChat.BaseURL != "https://codex-chat.example.test/v1" ||
		codexChat.Model != "gpt-4o-mini" ||
		!reflect.DeepEqual(codexChat.Models, []string{"gpt-4o-mini"}) ||
		!codexChat.Importable || !codexChat.HasAPIKey {
		t.Fatalf("unexpected codex chat mapping: %+v", codexChat)
	}

	dshMain := providerByKey(t, result.Providers, "dsh:dsh-main")
	if dshMain.Protocol != "openai-responses" ||
		dshMain.BaseURL != "https://dsh.example.test/v1" ||
		dshMain.Model != "zeta-model" ||
		!reflect.DeepEqual(dshMain.Models, []string{"zeta-model", "alpha-model", "middle-model"}) ||
		!dshMain.Importable || !dshMain.HasAPIKey {
		t.Fatalf("unexpected dsh mapping: %+v", dshMain)
	}
	assertDoesNotContainAny(t, dshMain.Description, []string{
		ccswitchTestDSHOptions, ccswitchTestDSHTop, ccswitchTestDSHWrongTop, ccswitchTestDSHHeader, "should-not-copy",
	})

	official := providerByKey(t, result.Providers, "claude:claude-official")
	if official.Importable || official.SkipReason != "官方登录态没有可导入的 API 地址" ||
		official.BaseURL != "" || official.Model != "" || official.HasAPIKey || official.Protocol != "anthropic" {
		t.Fatalf("unexpected claude official mapping: %+v", official)
	}

	unsupported := providerByKey(t, result.Providers, "gemini:gemini-unsupported")
	if unsupported.Importable || unsupported.SkipReason != "暂不支持该 CC Switch 应用类型：gemini" ||
		unsupported.BaseURL != "" || unsupported.Model != "" || unsupported.Protocol != "" || unsupported.HasAPIKey {
		t.Fatalf("unexpected unsupported mapping: %+v", unsupported)
	}
	assertDoesNotContainAny(t, unsupported.Description, []string{ccswitchTestUnsupported, "gemini.example.test"})

	local := providerByKey(t, result.Providers, "claude:claude-local-keyless")
	if !local.Importable || local.HasAPIKey || local.BaseURL != "http://127.0.0.1:11434/v1" ||
		local.Model != "local-llama" || local.Protocol != "anthropic" {
		t.Fatalf("unexpected keyless local mapping: %+v", local)
	}

	dshTop := providerByKey(t, result.Providers, "dsh:dsh-top-key")
	if dshTop.Protocol != "openai-chat" || dshTop.Model != "top-model" ||
		!reflect.DeepEqual(dshTop.Models, []string{"top-model"}) || !dshTop.HasAPIKey || !dshTop.Importable {
		t.Fatalf("unexpected dsh top-level key mapping: %+v", dshTop)
	}

	missingModel := providerByKey(t, result.Providers, "claude:claude-missing-model")
	if missingModel.Importable || missingModel.SkipReason != "缺少模型名" || !missingModel.HasAPIKey ||
		missingModel.BaseURL != "https://no-model.example.test/v1" {
		t.Fatalf("unexpected missing-model mapping: %+v", missingModel)
	}

	codexOfficial := providerByKey(t, result.Providers, "codex:codex-official")
	if codexOfficial.Importable || codexOfficial.SkipReason != "官方登录态没有可导入的 API 地址" ||
		codexOfficial.Protocol != "openai-responses" {
		t.Fatalf("unexpected codex official mapping: %+v", codexOfficial)
	}

	imported, err := Import([]string{
		"gemini:gemini-unsupported",
		"claude:claude-official",
		"dsh:dsh-main",
		"unknown:missing",
		"claude:claude-anthropic",
		"claude:claude-anthropic",
		"claude:claude-openai-chat",
		"claude:claude-local-keyless",
		"claude:claude-missing-model",
		"dsh:dsh-top-key",
		"   ",
	})
	if err != nil {
		t.Fatalf("Import returned error: %v", err)
	}
	wantImportKeys := []string{
		"dsh:dsh-main",
		"claude:claude-anthropic",
		"claude:claude-openai-chat",
		"claude:claude-local-keyless",
		"dsh:dsh-top-key",
	}
	if got := providerKeys(imported); !reflect.DeepEqual(got, wantImportKeys) {
		t.Fatalf("imported keys = %#v, want %#v", got, wantImportKeys)
	}
	wantAPIKeys := map[string]string{
		"dsh:dsh-main":                ccswitchTestDSHOptions,
		"claude:claude-anthropic":     ccswitchTestClaudeAuth,
		"claude:claude-openai-chat":   ccswitchTestClaudeChat,
		"claude:claude-local-keyless": "",
		"dsh:dsh-top-key":             ccswitchTestDSHTop,
	}
	for _, provider := range imported {
		if provider.APIKey != wantAPIKeys[provider.Key] {
			t.Fatalf("imported APIKey mismatch for %q", provider.Key)
		}
	}
	if imported[3].HasAPIKey {
		t.Fatalf("keyless local provider should keep HasAPIKey=false: %+v", imported[3])
	}
	for _, provider := range imported {
		if provider.APIKey == ccswitchTestClaudeAPI || provider.APIKey == ccswitchTestDSHWrongTop {
			t.Fatalf("wrong credential selected for %q", provider.Key)
		}
	}

	var rowCount int
	if err := writer.QueryRow("SELECT COUNT(*) FROM providers").Scan(&rowCount); err != nil {
		t.Fatalf("count providers after reads: %v", err)
	}
	if rowCount != 11 {
		t.Fatalf("provider count after reads = %d, want 11", rowCount)
	}
	if after := readFileSnapshot(t, dbPath); !bytes.Equal(after, dbBefore) {
		t.Fatal("main sqlite file changed after Scan/Import")
	}
	if after := readFileSnapshot(t, walPath); !bytes.Equal(after, walBefore) {
		t.Fatal("sqlite WAL changed after Scan/Import")
	}
}

func TestCCSwitchMissingFileAndEmptyKeys(t *testing.T) {
	t.Run("missing explicit db", func(t *testing.T) {
		isolateCCSwitchEnv(t)
		t.Setenv(envCCSwitchDB, filepath.Join(t.TempDir(), "not-there.db"))

		result, err := Scan()
		if err != nil {
			t.Fatalf("Scan missing file returned error: %v", err)
		}
		if result.Found || result.Format != "" || result.SourcePath != "" {
			t.Fatalf("unexpected missing result: %+v", result)
		}
		if result.Providers == nil || len(result.Providers) != 0 {
			t.Fatalf("Providers = %#v, want non-nil empty slice", result.Providers)
		}

		empty, err := Import(nil)
		if err != nil {
			t.Fatalf("Import(nil) returned error: %v", err)
		}
		if empty == nil || len(empty) != 0 {
			t.Fatalf("Import(nil) = %#v, want non-nil empty slice", empty)
		}
		unknown, err := Import([]string{"claude:missing"})
		if err != nil {
			t.Fatalf("Import on missing file returned error: %v", err)
		}
		if unknown == nil || len(unknown) != 0 {
			t.Fatalf("Import on missing file = %#v, want non-nil empty slice", unknown)
		}
	})

	t.Run("empty dir", func(t *testing.T) {
		isolateCCSwitchEnv(t)
		t.Setenv(envCCSwitchDir, t.TempDir())
		result, err := Scan()
		if err != nil {
			t.Fatalf("Scan empty dir returned error: %v", err)
		}
		if result.Found || result.Providers == nil || len(result.Providers) != 0 {
			t.Fatalf("unexpected empty-dir result: %+v", result)
		}
	})

	t.Run("empty keys with valid data", func(t *testing.T) {
		isolateCCSwitchEnv(t)
		dir := t.TempDir()
		configPath := filepath.Join(dir, "config.json")
		config := `{"claude":{"env":{"ANTHROPIC_BASE_URL":"https://empty-keys.example.test","ANTHROPIC_AUTH_TOKEN":"` + ccswitchTestLegacyClaude + `","ANTHROPIC_MODEL":"m"}}}`
		if err := os.WriteFile(configPath, []byte(config), 0o600); err != nil {
			t.Fatalf("write config: %v", err)
		}
		t.Setenv(envCCSwitchDir, dir)
		imported, err := Import([]string{})
		if err != nil {
			t.Fatalf("Import(empty) returned error: %v", err)
		}
		if imported == nil || len(imported) != 0 {
			t.Fatalf("Import(empty) = %#v, want non-nil empty slice", imported)
		}
	})
}

func TestCCSwitchLegacyConfigJSON(t *testing.T) {
	isolateCCSwitchEnv(t)
	dir := t.TempDir()
	configPath := filepath.Join(dir, "config.json")

	codexSettingsString := marshalCCSwitchTestJSON(t, map[string]any{
		"auth": map[string]string{"OPENAI_API_KEY": ccswitchTestLegacyCodex},
		"config": strings.Join([]string{
			`model_provider = 'legacy'`,
			`model = "gpt-5-legacy"`,
			`[model_providers.legacy]`,
			`base_url = 'https://legacy-codex.example.test/v1'`,
			`wire_api = 'responses'`,
		}, "\n"),
	})

	legacyRoot := map[string]any{
		"claude": map[string]any{
			"current": "legacy-claude",
			"providers": map[string]any{
				"legacy-claude": map[string]any{
					"id":         "legacy-claude",
					"name":       "Legacy Claude",
					"category":   "custom",
					"websiteUrl": "https://legacy-claude.example.test",
					"isCurrent":  true,
					"meta":       map[string]any{"apiFormat": "openai_chat"},
					"settingsConfig": map[string]any{
						"env": map[string]string{
							"ANTHROPIC_BASE_URL":             "https://legacy-claude.example.test/v1",
							"ANTHROPIC_AUTH_TOKEN":           ccswitchTestLegacyClaude,
							"ANTHROPIC_MODEL":                "legacy-claude-main",
							"ANTHROPIC_DEFAULT_SONNET_MODEL": "legacy-claude-sonnet",
						},
					},
				},
			},
		},
		"codex": map[string]any{
			"providers": []any{
				map[string]any{
					"id":             "legacy-codex",
					"name":           "Legacy Codex",
					"settingsConfig": codexSettingsString,
				},
			},
		},
		"dsh": map[string]any{
			"legacy-dsh": map[string]any{
				"name": "Legacy DSH",
				"settingsConfig": map[string]any{
					"api":     "openai-chat",
					"baseURL": "https://legacy-dsh.example.test/v1",
					"models": map[string]any{
						"legacy-model-a": map[string]any{},
						"legacy-model-b": map[string]any{},
					},
					"options": map[string]any{
						"apiKey":  ccswitchTestLegacyDSH,
						"headers": map[string]string{"X-Legacy": "must-not-import"},
					},
				},
			},
		},
	}
	rawConfig := marshalCCSwitchTestJSON(t, legacyRoot)
	if err := os.WriteFile(configPath, []byte(rawConfig), 0o600); err != nil {
		t.Fatalf("write legacy config: %v", err)
	}
	t.Setenv(envCCSwitchDir, dir)

	result, err := Scan()
	if err != nil {
		t.Fatalf("Scan legacy returned error: %v", err)
	}
	if !result.Found || result.Format != "json" || result.SourcePath != filepath.Clean(configPath) {
		t.Fatalf("unexpected legacy scan metadata: %+v", result)
	}
	if len(result.Providers) != 3 {
		t.Fatalf("legacy providers len = %d, want 3; %#v", len(result.Providers), result.Providers)
	}
	for _, provider := range result.Providers {
		if provider.APIKey != "" {
			t.Fatalf("legacy Scan leaked APIKey for %q", provider.Key)
		}
	}

	claude := providerByKey(t, result.Providers, "claude:legacy-claude")
	if !claude.Importable || !claude.IsCurrent || !claude.HasAPIKey || claude.Protocol != "openai-chat" ||
		claude.BaseURL != "https://legacy-claude.example.test/v1" || claude.Model != "legacy-claude-main" ||
		!reflect.DeepEqual(claude.Models, []string{"legacy-claude-main", "legacy-claude-sonnet"}) ||
		claude.WebsiteURL != "https://legacy-claude.example.test" {
		t.Fatalf("unexpected legacy claude mapping: %+v", claude)
	}
	codex := providerByKey(t, result.Providers, "codex:legacy-codex")
	if !codex.Importable || !codex.HasAPIKey || codex.Protocol != "openai-responses" ||
		codex.BaseURL != "https://legacy-codex.example.test/v1" || codex.Model != "gpt-5-legacy" {
		t.Fatalf("unexpected legacy codex mapping: %+v", codex)
	}
	dsh := providerByKey(t, result.Providers, "dsh:legacy-dsh")
	if !dsh.Importable || !dsh.HasAPIKey || dsh.Protocol != "openai-chat" ||
		dsh.BaseURL != "https://legacy-dsh.example.test/v1" || dsh.Model != "legacy-model-a" {
		t.Fatalf("unexpected legacy dsh mapping: %+v", dsh)
	}
	if len(dsh.Models) != 2 {
		t.Fatalf("legacy dsh models = %#v, want 2 models", dsh.Models)
	}
	assertDoesNotContainAny(t, marshalCCSwitchTestJSON(t, result), []string{
		ccswitchTestLegacyClaude, ccswitchTestLegacyCodex, ccswitchTestLegacyDSH, "must-not-import",
	})

	imported, err := Import([]string{"dsh:legacy-dsh", "codex:legacy-codex", "claude:legacy-claude"})
	if err != nil {
		t.Fatalf("Import legacy returned error: %v", err)
	}
	if got := providerKeys(imported); !reflect.DeepEqual(got, []string{"dsh:legacy-dsh", "codex:legacy-codex", "claude:legacy-claude"}) {
		t.Fatalf("legacy import order = %#v", got)
	}
	if imported[0].APIKey != ccswitchTestLegacyDSH || imported[1].APIKey != ccswitchTestLegacyCodex ||
		imported[2].APIKey != ccswitchTestLegacyClaude {
		t.Fatalf("legacy import returned wrong API keys")
	}
}

func TestCCSwitchLegacyRootProvidersArray(t *testing.T) {
	isolateCCSwitchEnv(t)
	dir := t.TempDir()
	config := map[string]any{
		"providers": []any{
			map[string]any{
				"id":       "flat-claude",
				"appType":  "claude",
				"name":     "Flat Claude",
				"category": "custom",
				"settingsConfig": map[string]any{
					"env": map[string]string{
						"ANTHROPIC_BASE_URL":   "https://flat-claude.example.test/v1",
						"ANTHROPIC_AUTH_TOKEN": ccswitchTestLegacyClaude,
						"ANTHROPIC_MODEL":      "flat-model",
					},
				},
			},
			map[string]any{
				"id":             "flat-gemini",
				"appType":        "gemini",
				"name":           "Flat Gemini",
				"settingsConfig": map[string]any{"apiKey": ccswitchTestUnsupported},
			},
		},
	}
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(marshalCCSwitchTestJSON(t, config)), 0o600); err != nil {
		t.Fatalf("write legacy providers array: %v", err)
	}
	t.Setenv(envCCSwitchDir, dir)

	result, err := Scan()
	if err != nil {
		t.Fatalf("Scan root providers array returned error: %v", err)
	}
	if len(result.Providers) != 2 {
		t.Fatalf("providers len = %d, want 2: %#v", len(result.Providers), result.Providers)
	}
	flatClaude := providerByKey(t, result.Providers, "claude:flat-claude")
	if !flatClaude.Importable || flatClaude.Model != "flat-model" || flatClaude.APIKey != "" {
		t.Fatalf("unexpected flat claude: %+v", flatClaude)
	}
	flatGemini := providerByKey(t, result.Providers, "gemini:flat-gemini")
	if flatGemini.Importable || !strings.Contains(flatGemini.SkipReason, "gemini") {
		t.Fatalf("unexpected flat gemini: %+v", flatGemini)
	}
}

func TestCCSwitchLegacyAndSQLiteParseErrorsAvoidSecrets(t *testing.T) {
	t.Run("invalid legacy json", func(t *testing.T) {
		isolateCCSwitchEnv(t)
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(`{"claude":"`+ccswitchTestLegacyClaude+`"`), 0o600); err != nil {
			t.Fatalf("write broken legacy config: %v", err)
		}
		t.Setenv(envCCSwitchDir, dir)
		result, err := Scan()
		if err == nil {
			t.Fatal("expected invalid legacy JSON error")
		}
		if result.Providers == nil {
			t.Fatal("Providers must be non-nil empty slice on error")
		}
		assertDoesNotContainAny(t, err.Error(), []string{ccswitchTestLegacyClaude, "claude"})
	})

	t.Run("invalid sqlite file", func(t *testing.T) {
		isolateCCSwitchEnv(t)
		path := filepath.Join(t.TempDir(), "cc-switch.db")
		if err := os.WriteFile(path, []byte("not a sqlite file "+ccswitchTestUnsupported), 0o600); err != nil {
			t.Fatalf("write invalid sqlite: %v", err)
		}
		t.Setenv(envCCSwitchDB, path)
		result, err := Scan()
		if err == nil {
			t.Fatal("expected invalid sqlite error")
		}
		if !result.Found || result.Format != "sqlite" || result.Providers == nil {
			t.Fatalf("unexpected invalid sqlite result: %+v", result)
		}
		assertDoesNotContainAny(t, err.Error(), []string{ccswitchTestUnsupported, "not a sqlite file"})
	})

	t.Run("invalid provider settings are marked non-importable", func(t *testing.T) {
		isolateCCSwitchEnv(t)
		dir := t.TempDir()
		path := filepath.Join(dir, "cc-switch.db")
		db := openCCSwitchWriteDB(t, path)
		if _, err := db.Exec(ccswitchFullSchema); err != nil {
			t.Fatalf("create schema: %v", err)
		}
		insertCCSwitchTestRow(t, db, ccswitchTestRow{
			id:       "broken-claude",
			appType:  "claude",
			name:     "Broken Claude",
			settings: `{"env":{"ANTHROPIC_AUTH_TOKEN":"` + ccswitchTestClaudeAPI + `"`,
		})
		t.Setenv(envCCSwitchDB, path)
		result, err := Scan()
		if err != nil {
			t.Fatalf("Scan broken provider settings returned error: %v", err)
		}
		if len(result.Providers) != 1 {
			t.Fatalf("providers len = %d, want 1", len(result.Providers))
		}
		broken := result.Providers[0]
		if broken.Importable || broken.SkipReason != "配置内容解析失败" || broken.APIKey != "" {
			t.Fatalf("unexpected broken provider mapping: %+v", broken)
		}
		encoded, _ := json.Marshal(result)
		assertDoesNotContainAny(t, string(encoded), []string{ccswitchTestClaudeAPI})
		imported, err := Import([]string{broken.Key})
		if err != nil {
			t.Fatalf("Import broken provider returned error: %v", err)
		}
		if len(imported) != 0 {
			t.Fatalf("broken provider must not be imported: %#v", imported)
		}
	})
}

func TestCCSwitchSQLiteMissingOptionalColumns(t *testing.T) {
	isolateCCSwitchEnv(t)
	path := filepath.Join(t.TempDir(), "cc-switch.db")
	db := openCCSwitchWriteDB(t, path)
	if _, err := db.Exec(`CREATE TABLE providers (id TEXT PRIMARY KEY, app_type TEXT, name TEXT, settings_config TEXT)`); err != nil {
		t.Fatalf("create old schema: %v", err)
	}
	settings := marshalCCSwitchTestJSON(t, map[string]any{
		"env": map[string]string{
			"ANTHROPIC_BASE_URL":   "https://old-schema.example.test/v1",
			"ANTHROPIC_AUTH_TOKEN": ccswitchTestClaudeAuth,
			"ANTHROPIC_MODEL":      "old-schema-model",
		},
	})
	if _, err := db.Exec(`INSERT INTO providers (id, app_type, name, settings_config) VALUES (?, ?, ?, ?)`,
		"old-claude", "claude", "Old Schema Claude", settings); err != nil {
		t.Fatalf("insert old schema provider: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO providers (id, app_type, name, settings_config) VALUES (?, ?, ?, NULL)`,
		"null-settings", "claude", "Null Settings"); err != nil {
		t.Fatalf("insert null settings provider: %v", err)
	}
	t.Setenv(envCCSwitchDB, path)

	result, err := Scan()
	if err != nil {
		t.Fatalf("Scan old schema returned error: %v", err)
	}
	if len(result.Providers) != 2 {
		t.Fatalf("providers len = %d, want 2: %#v", len(result.Providers), result.Providers)
	}
	valid := providerByKey(t, result.Providers, "claude:old-claude")
	if !valid.Importable || valid.Protocol != "anthropic" || valid.Model != "old-schema-model" ||
		valid.Category != "" || valid.WebsiteURL != "" || valid.IsCurrent {
		t.Fatalf("unexpected old-schema mapping: %+v", valid)
	}
	nullSettings := providerByKey(t, result.Providers, "claude:null-settings")
	if nullSettings.Importable || nullSettings.SkipReason != "官方登录态没有可导入的 API 地址" {
		t.Fatalf("unexpected NULL settings mapping: %+v", nullSettings)
	}
}

func createTinySQLiteProvider(t *testing.T, path, name string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir tiny db dir: %v", err)
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatalf("open tiny db: %v", err)
	}
	if _, err := db.Exec(`CREATE TABLE providers (id TEXT PRIMARY KEY, app_type TEXT, name TEXT, settings_config TEXT)`); err != nil {
		_ = db.Close()
		t.Fatalf("create tiny schema: %v", err)
	}
	settings := marshalCCSwitchTestJSON(t, map[string]any{
		"env": map[string]string{
			"ANTHROPIC_BASE_URL":   "https://tiny.example.test/v1",
			"ANTHROPIC_AUTH_TOKEN": ccswitchTestClaudeAuth,
			"ANTHROPIC_MODEL":      "tiny-model",
		},
	})
	if _, err := db.Exec(`INSERT INTO providers (id, app_type, name, settings_config) VALUES (?, ?, ?, ?)`,
		"tiny-id", "claude", name, settings); err != nil {
		_ = db.Close()
		t.Fatalf("insert tiny provider: %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatalf("close tiny db: %v", err)
	}
}

func TestCCSwitchDiscoveryDefaultDirs(t *testing.T) {
	t.Run("newest sqlite across default directories", func(t *testing.T) {
		isolateCCSwitchEnv(t)
		root := t.TempDir()
		home := filepath.Join(root, "home")
		appData := filepath.Join(root, "appdata")
		localAppData := filepath.Join(root, "localappdata")
		t.Setenv("HOME", home)
		t.Setenv("USERPROFILE", home)
		t.Setenv("APPDATA", appData)
		t.Setenv("LOCALAPPDATA", localAppData)

		homeDB := filepath.Join(home, ".cc-switch", "cc-switch.db")
		appDataDB := filepath.Join(appData, "cc-switch", "cc-switch.db")
		createTinySQLiteProvider(t, homeDB, "From Home")
		createTinySQLiteProvider(t, appDataDB, "From AppData")
		older := time.Now().Add(-2 * time.Hour)
		newer := time.Now().Add(-time.Hour)
		if err := os.Chtimes(homeDB, older, older); err != nil {
			t.Fatalf("set old db mtime: %v", err)
		}
		if err := os.Chtimes(appDataDB, newer, newer); err != nil {
			t.Fatalf("set new db mtime: %v", err)
		}
		legacyDir := filepath.Join(localAppData, "cc-switch")
		if err := os.MkdirAll(legacyDir, 0o755); err != nil {
			t.Fatalf("mkdir local legacy dir: %v", err)
		}
		legacy := `{"claude":{"env":{"ANTHROPIC_BASE_URL":"https://local.example.test/v1","ANTHROPIC_AUTH_TOKEN":"` + ccswitchTestLegacyClaude + `","ANTHROPIC_MODEL":"local-model"}}}`
		if err := os.WriteFile(filepath.Join(legacyDir, "config.json"), []byte(legacy), 0o600); err != nil {
			t.Fatalf("write local legacy config: %v", err)
		}

		result, err := Scan()
		if err != nil {
			t.Fatalf("Scan default discovery returned error: %v", err)
		}
		if !result.Found || result.Format != "sqlite" || result.SourcePath != filepath.Clean(appDataDB) {
			t.Fatalf("unexpected default discovery result: %+v", result)
		}
		if len(result.Providers) != 1 || result.Providers[0].Name != "From AppData" {
			t.Fatalf("unexpected selected provider: %#v", result.Providers)
		}
	})

	t.Run("legacy json fallback only when no db exists", func(t *testing.T) {
		isolateCCSwitchEnv(t)
		root := t.TempDir()
		home := filepath.Join(root, "home")
		appData := filepath.Join(root, "appdata")
		localAppData := filepath.Join(root, "localappdata")
		t.Setenv("HOME", home)
		t.Setenv("USERPROFILE", home)
		t.Setenv("APPDATA", appData)
		t.Setenv("LOCALAPPDATA", localAppData)
		configDir := filepath.Join(home, ".cc-switch")
		if err := os.MkdirAll(configDir, 0o755); err != nil {
			t.Fatalf("mkdir config dir: %v", err)
		}
		configPath := filepath.Join(configDir, "config.json")
		config := `{"claude":{"env":{"ANTHROPIC_BASE_URL":"https://fallback.example.test/v1","ANTHROPIC_AUTH_TOKEN":"` + ccswitchTestLegacyClaude + `","ANTHROPIC_MODEL":"fallback-model"}}}`
		if err := os.WriteFile(configPath, []byte(config), 0o600); err != nil {
			t.Fatalf("write fallback config: %v", err)
		}
		result, err := Scan()
		if err != nil {
			t.Fatalf("Scan fallback config returned error: %v", err)
		}
		if !result.Found || result.Format != "json" || result.SourcePath != filepath.Clean(configPath) {
			t.Fatalf("unexpected fallback metadata: %+v", result)
		}
		if len(result.Providers) != 1 || result.Providers[0].Model != "fallback-model" ||
			result.Providers[0].Key != "claude:claude-1" {
			t.Fatalf("unexpected fallback providers: %#v", result.Providers)
		}
	})
}

func TestCCSwitchProviderJSONContract(t *testing.T) {
	raw, err := json.Marshal(Provider{
		Key:         "claude:id",
		AppType:     "claude",
		ID:          "id",
		Name:        "name",
		Protocol:    "anthropic",
		BaseURL:     "https://json-contract.example.test",
		Model:       "m",
		Models:      []string{"m"},
		Description: "d",
		IsCurrent:   true,
		HasAPIKey:   true,
		Importable:  true,
		SkipReason:  "s",
		Category:    "c",
		WebsiteURL:  "https://website.example.test",
		APIKey:      "sk-json-contract",
	})
	if err != nil {
		t.Fatalf("marshal Provider: %v", err)
	}
	var object map[string]any
	if err := json.Unmarshal(raw, &object); err != nil {
		t.Fatalf("unmarshal Provider: %v", err)
	}
	wantKeys := []string{
		"key", "appType", "id", "name", "protocol", "baseUrl", "model", "models",
		"description", "isCurrent", "hasApiKey", "importable", "skipReason",
		"category", "websiteUrl", "apiKey",
	}
	if len(object) != len(wantKeys) {
		t.Fatalf("Provider JSON keys = %d, want %d: %v", len(object), len(wantKeys), object)
	}
	for _, key := range wantKeys {
		if _, exists := object[key]; !exists {
			t.Fatalf("Provider JSON missing %q: %v", key, object)
		}
	}

	scanRaw, err := json.Marshal(ScanResult{Found: true, SourcePath: "p", Format: "sqlite", Providers: []Provider{}})
	if err != nil {
		t.Fatalf("marshal ScanResult: %v", err)
	}
	if string(scanRaw) != `{"found":true,"sourcePath":"p","format":"sqlite","providers":[]}` {
		t.Fatalf("unexpected ScanResult JSON: %s", scanRaw)
	}
}
