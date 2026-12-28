package app

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"confscope/internal/audit"
	"confscope/internal/portabledata"
)

const (
	appCCSwitchEnvDB  = "CONFSCOPE_CC_SWITCH_DB"
	appCCSwitchEnvDir = "CONFSCOPE_CC_SWITCH_DIR"

	appCCSwitchKeyOne   = "sk-app-ccswitch-audit-one-1001"
	appCCSwitchKeyTwo   = "sk-app-ccswitch-audit-two-1002"
	appCCSwitchURLOne   = "https://app-ccswitch-one.example.test/v1"
	appCCSwitchURLTwo   = "https://app-ccswitch-two.example.test/v1"
	appCCSwitchURLThree = "http://127.0.0.1:11435/v1"
)

func setupCCSwitchAuditRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	t.Setenv(portabledata.DataDirEnvName, root)
	return root
}

func readCCSwitchAuditRaw(t *testing.T, root string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(root, audit.TrailFileName))
	if err != nil {
		t.Fatalf("read ccswitch audit trail: %v", err)
	}
	return string(raw)
}

func parseCCSwitchAuditEvents(t *testing.T, raw string) []map[string]any {
	t.Helper()
	events := make([]map[string]any, 0)
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var event map[string]any
		if err := json.Unmarshal([]byte(line), &event); err != nil {
			t.Fatalf("audit line is not JSON: %v", err)
		}
		events = append(events, event)
	}
	return events
}

func appCCSwitchSettings(t *testing.T, value any) string {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("marshal app ccswitch settings: %v", err)
	}
	return string(raw)
}

func createAppCCSwitchTestDB(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cc-switch.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatalf("open app ccswitch sqlite: %v", err)
	}
	if _, err := db.Exec(`
CREATE TABLE providers (
	id TEXT PRIMARY KEY,
	app_type TEXT NOT NULL,
	name TEXT NOT NULL,
	settings_config TEXT,
	website_url TEXT,
	category TEXT,
	sort_index INTEGER DEFAULT 0,
	notes TEXT,
	meta TEXT,
	is_current INTEGER DEFAULT 0
)`); err != nil {
		_ = db.Close()
		t.Fatalf("create app ccswitch schema: %v", err)
	}

	claudeOne := appCCSwitchSettings(t, map[string]any{
		"env": map[string]string{
			"ANTHROPIC_BASE_URL":   appCCSwitchURLOne,
			"ANTHROPIC_AUTH_TOKEN": appCCSwitchKeyOne,
			"ANTHROPIC_MODEL":      "claude-audit-model",
		},
	})
	claudeThree := appCCSwitchSettings(t, map[string]any{
		"env": map[string]string{
			"ANTHROPIC_BASE_URL": appCCSwitchURLThree,
			"ANTHROPIC_MODEL":    "local-audit-model",
		},
	})
	codexTwo := appCCSwitchSettings(t, map[string]any{
		"auth": map[string]string{"OPENAI_API_KEY": appCCSwitchKeyTwo},
		"config": strings.Join([]string{
			`model = "gpt-audit-model"`,
			`[model_providers.audit]`,
			`base_url = "` + appCCSwitchURLTwo + `"`,
			`wire_api = "responses"`,
		}, "\n"),
	})
	official := `{"env":{}}`

	rows := []struct {
		id, appType, name, settings, category string
		sortIndex                             int
	}{
		{id: "one", appType: "claude", name: "第一个线路", settings: claudeOne, category: "custom", sortIndex: 2},
		{id: "two", appType: "codex", name: "Second Line", settings: codexTwo, category: "custom", sortIndex: 1},
		{id: "three", appType: "claude", name: "Claude Third", settings: claudeThree, category: "custom", sortIndex: 3},
		{id: "official", appType: "claude", name: "Claude Official", settings: official, category: "official", sortIndex: 0},
	}
	for _, row := range rows {
		if _, err := db.Exec(
			`INSERT INTO providers (id, app_type, name, settings_config, category, sort_index) VALUES (?, ?, ?, ?, ?, ?)`,
			row.id, row.appType, row.name, row.settings, row.category, row.sortIndex,
		); err != nil {
			_ = db.Close()
			t.Fatalf("insert app ccswitch provider %q: %v", row.id, err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatalf("close app ccswitch sqlite: %v", err)
	}
	return path
}

func TestCCSwitchAppBindingsExist(t *testing.T) {
	typ := reflect.TypeOf(&App{})
	for _, name := range []string{"CCSwitchScanProviders", "CCSwitchImportProviders"} {
		if _, exists := typ.MethodByName(name); !exists {
			t.Fatalf("App binding %s is missing", name)
		}
	}
}

func TestCCSwitchAppScanAndImportAuditWithoutSecrets(t *testing.T) {
	t.Setenv(appCCSwitchEnvDB, "")
	t.Setenv(appCCSwitchEnvDir, "")
	auditRoot := setupCCSwitchAuditRoot(t)
	dbPath := createAppCCSwitchTestDB(t)
	t.Setenv(appCCSwitchEnvDB, dbPath)

	app := &App{}
	scan, err := app.CCSwitchScanProviders()
	if err != nil {
		t.Fatalf("CCSwitchScanProviders returned error: %v", err)
	}
	if !scan.Found || scan.Format != "sqlite" || len(scan.Providers) != 4 {
		t.Fatalf("unexpected scan result: %+v", scan)
	}
	if scan.Providers == nil {
		t.Fatal("scan Providers must be non-nil")
	}
	for _, provider := range scan.Providers {
		if provider.APIKey != "" {
			t.Fatalf("CCSwitchScanProviders leaked APIKey for %q", provider.Key)
		}
	}

	imported, err := app.CCSwitchImportProviders([]string{
		"codex:two",
		"claude:three",
		"claude:official",
		"unknown:missing",
		"claude:one",
	})
	if err != nil {
		t.Fatalf("CCSwitchImportProviders returned error: %v", err)
	}
	if imported == nil || len(imported) != 3 {
		t.Fatalf("imported = %#v, want 3 providers", imported)
	}
	wantKeys := []string{"codex:two", "claude:three", "claude:one"}
	gotKeys := make([]string, 0, len(imported))
	for _, provider := range imported {
		gotKeys = append(gotKeys, provider.Key)
	}
	if !reflect.DeepEqual(gotKeys, wantKeys) {
		t.Fatalf("imported keys = %#v, want %#v", gotKeys, wantKeys)
	}
	if imported[0].APIKey != appCCSwitchKeyTwo || imported[1].APIKey != "" || imported[2].APIKey != appCCSwitchKeyOne {
		t.Fatalf("unexpected imported API keys")
	}

	rawAudit := readCCSwitchAuditRaw(t, auditRoot)
	events := parseCCSwitchAuditEvents(t, rawAudit)
	if len(events) != 1 {
		t.Fatalf("ccswitch audit events = %d, want 1; raw=%s", len(events), rawAudit)
	}
	event := events[0]
	if event["kind"] != "ccswitch_import" || event["label"] != "从本机 CC Switch 导入 AI 服务" ||
		event["result"] != "success" || event["scope"] != "operation" {
		t.Fatalf("unexpected success audit event: %#v", event)
	}
	if _, exists := event["error"]; exists {
		t.Fatalf("success audit must not carry error: %#v", event)
	}
	operation, ok := event["operation"].(map[string]any)
	if !ok || len(operation) != 4 {
		t.Fatalf("operation must contain exactly four fields: %#v", event["operation"])
	}
	for _, key := range []string{"count", "appTypes", "names", "keys"} {
		if _, exists := operation[key]; !exists {
			t.Fatalf("operation missing %q: %#v", key, operation)
		}
	}
	if operation["count"] != float64(3) {
		t.Fatalf("operation count = %#v, want 3", operation["count"])
	}
	if !reflect.DeepEqual(operation["appTypes"], []any{"codex", "claude"}) {
		t.Fatalf("operation appTypes = %#v", operation["appTypes"])
	}
	if !reflect.DeepEqual(operation["names"], []any{"Second Line", "Claude Third", "第一个线路"}) {
		t.Fatalf("operation names = %#v", operation["names"])
	}
	if !reflect.DeepEqual(operation["keys"], []any{"codex:two", "claude:three", "claude:one"}) {
		t.Fatalf("operation keys = %#v", operation["keys"])
	}
	for _, banned := range []string{
		appCCSwitchKeyOne,
		appCCSwitchKeyTwo,
		appCCSwitchURLOne,
		appCCSwitchURLTwo,
		appCCSwitchURLThree,
		"claude-audit-model",
		"gpt-audit-model",
		"local-audit-model",
		`"apiKey"`,
		`"baseUrl"`,
		"settings",
		"https://",
	} {
		if strings.Contains(rawAudit, banned) {
			t.Fatalf("audit leaked %q: %s", banned, rawAudit)
		}
	}
}

func TestCCSwitchAppImportFailureAuditWithoutSecrets(t *testing.T) {
	t.Setenv(appCCSwitchEnvDB, "")
	t.Setenv(appCCSwitchEnvDir, "")
	auditRoot := setupCCSwitchAuditRoot(t)
	const corruptSecret = "sk-app-ccswitch-corrupt-secret-2001"
	corruptPath := filepath.Join(t.TempDir(), "cc-switch.db")
	if err := os.WriteFile(corruptPath, []byte("not sqlite "+corruptSecret+" https://corrupt.example.test"), 0o600); err != nil {
		t.Fatalf("write corrupt ccswitch db: %v", err)
	}
	t.Setenv(appCCSwitchEnvDB, corruptPath)

	imported, err := (&App{}).CCSwitchImportProviders([]string{"claude:broken", "codex:broken"})
	if err == nil {
		t.Fatal("expected failure for corrupt ccswitch db")
	}
	if imported == nil || len(imported) != 0 {
		t.Fatalf("failed import must return non-nil empty providers, got %#v", imported)
	}
	if strings.Contains(err.Error(), corruptSecret) || strings.Contains(err.Error(), "not sqlite") {
		t.Fatalf("returned error leaked file content: %v", err)
	}

	rawAudit := readCCSwitchAuditRaw(t, auditRoot)
	events := parseCCSwitchAuditEvents(t, rawAudit)
	if len(events) != 1 {
		t.Fatalf("ccswitch audit events = %d, want 1; raw=%s", len(events), rawAudit)
	}
	event := events[0]
	if event["kind"] != "ccswitch_import" || event["label"] != "从本机 CC Switch 导入 AI 服务" ||
		event["result"] != "failure" {
		t.Fatalf("unexpected failure audit event: %#v", event)
	}
	errText, _ := event["error"].(string)
	if errText == "" || strings.Contains(errText, corruptSecret) || strings.Contains(errText, "not sqlite") {
		t.Fatalf("unexpected failure audit error: %q", errText)
	}
	operation, ok := event["operation"].(map[string]any)
	if !ok || len(operation) != 4 {
		t.Fatalf("failure operation must contain exactly four fields: %#v", event["operation"])
	}
	for _, key := range []string{"count", "appTypes", "names", "keys"} {
		if _, exists := operation[key]; !exists {
			t.Fatalf("failure operation missing %q: %#v", key, operation)
		}
	}
	if operation["count"] != float64(0) {
		t.Fatalf("failure operation count = %#v, want 0", operation["count"])
	}
	for _, field := range []string{"appTypes", "names", "keys"} {
		values, ok := operation[field].([]any)
		if !ok || len(values) != 0 {
			t.Fatalf("failure operation %s = %#v, want empty array", field, operation[field])
		}
	}
	for _, banned := range []string{corruptSecret, "not sqlite", "corrupt.example.test", "https://", `"apiKey"`, `"baseUrl"`} {
		if strings.Contains(rawAudit, banned) {
			t.Fatalf("failure audit leaked %q: %s", banned, rawAudit)
		}
	}
}

func TestCCSwitchAppScanMissingFileReturnsEmptySlice(t *testing.T) {
	t.Setenv(appCCSwitchEnvDB, "")
	t.Setenv(appCCSwitchEnvDir, "")
	t.Setenv(appCCSwitchEnvDB, filepath.Join(t.TempDir(), "missing.db"))
	result, err := (&App{}).CCSwitchScanProviders()
	if err != nil {
		t.Fatalf("CCSwitchScanProviders missing file returned error: %v", err)
	}
	if result.Found || result.Providers == nil || len(result.Providers) != 0 {
		t.Fatalf("unexpected missing-file binding result: %+v", result)
	}
	imported, err := (&App{}).CCSwitchImportProviders(nil)
	if err != nil {
		t.Fatalf("CCSwitchImportProviders(nil) returned error: %v", err)
	}
	if imported == nil || len(imported) != 0 {
		t.Fatalf("CCSwitchImportProviders(nil) = %#v, want non-nil empty slice", imported)
	}
}
