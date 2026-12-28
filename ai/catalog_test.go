package aibuiltin

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestValidateAssets(t *testing.T) {
	if err := ValidateAssets(); err != nil {
		t.Fatalf("内置 AI 资产校验失败: %v", err)
	}
}

func TestPromptsAndSkills(t *testing.T) {
	prompts := ListPrompts()
	if len(prompts) < 4 {
		t.Fatalf("prompts = %d, want >= 4", len(prompts))
	}
	names := map[string]bool{}
	for _, prompt := range prompts {
		if names[prompt.Name] {
			t.Fatalf("duplicate prompt name %q", prompt.Name)
		}
		names[prompt.Name] = true
		if strings.TrimSpace(prompt.Content) == "" {
			t.Fatalf("empty prompt %q", prompt.Name)
		}
	}
	for _, required := range []string{"system", "permission-readonly", "permission-full", "tools-usage"} {
		if !names[required] {
			t.Fatalf("missing prompt %q", required)
		}
	}
	skills := ListSkills()
	if len(skills) < 8 {
		t.Fatalf("skills = %d, want >= 8", len(skills))
	}
	for _, name := range []string{
		"connection-management", "global-variables", "config-compare", "audit-matrix", "change-safety",
		"ssh-tunnels", "bulk-variable-application", "app-settings",
	} {
		skill, ok := GetSkill(name)
		if !ok {
			t.Fatalf("missing skill %q", name)
		}
		if skill.Title == "" || skill.Description == "" || skill.WhenToUse == "" || len(skill.Permissions) == 0 {
			t.Fatalf("skill %q missing metadata: %+v", name, skill)
		}
		if !strings.Contains(skill.Content, "## ") {
			t.Fatalf("skill %q content does not look like markdown playbook", name)
		}
		if strings.Contains(skill.Content, "---\nname:") {
			t.Fatalf("skill %q frontmatter leaked into body", name)
		}
	}
}

func TestToolPermissionsAndSchemas(t *testing.T) {
	tools := ListTools()
	if len(tools) < 18 {
		t.Fatalf("tools = %d, want >= 18", len(tools))
	}
	var readonly, full []string
	for _, tool := range tools {
		if _, ok := GetTool(tool.Name); !ok {
			t.Fatalf("Tool(%q) lookup failed", tool.Name)
		}
		var schema map[string]any
		if err := json.Unmarshal(tool.InputSchema, &schema); err != nil {
			t.Fatalf("tool %s invalid inputSchema: %v", tool.Name, err)
		}
		if schema["type"] != "object" {
			t.Fatalf("tool %s inputSchema type = %v", tool.Name, schema["type"])
		}
		switch tool.Permission {
		case PermissionReadonly:
			if tool.RequiresConfirmation {
				t.Fatalf("readonly tool %s should not require write confirmation", tool.Name)
			}
			readonly = append(readonly, tool.Name)
		case PermissionFull:
			if !tool.RequiresConfirmation {
				t.Fatalf("full tool %s must require confirmation", tool.Name)
			}
			full = append(full, tool.Name)
		default:
			t.Fatalf("tool %s has invalid permission %q", tool.Name, tool.Permission)
		}
	}
	if len(readonly) < 7 || len(full) < 11 {
		t.Fatalf("tool split readonly=%v full=%v too small", readonly, full)
	}
	roTools, err := ToolsForPermission("readonly")
	if err != nil {
		t.Fatalf("ToolsForPermission(readonly): %v", err)
	}
	for _, tool := range roTools {
		if tool.Permission != PermissionReadonly {
			t.Fatalf("readonly permission leaked tool %q (%s)", tool.Name, tool.Permission)
		}
	}
	if len(roTools) != len(readonly) {
		t.Fatalf("readonly tools = %d, want %d", len(roTools), len(readonly))
	}
	fullTools, err := ToolsForPermission("full")
	if err != nil || len(fullTools) != len(tools) {
		t.Fatalf("full tools = %d err=%v, want all %d", len(fullTools), err, len(tools))
	}
	if _, err := ToolsForPermission("admin"); err == nil {
		t.Fatal("unknown permission must fail")
	}
	if _, ok := GetTool("create_connection"); !ok {
		t.Fatal("missing create_connection tool")
	}
	for _, writeName := range []string{
		"create_connection", "update_connection", "delete_connection", "upsert_connection_variable", "delete_connection_variable",
		"create_ssh_profile", "update_ssh_profile", "delete_ssh_profile", "bind_ssh_profile_to_connection",
		"bind_variable_to_connections", "batch_update_connections", "update_app_settings",
	} {
		tool, ok := GetTool(writeName)
		if !ok || tool.Permission != PermissionFull || !tool.RequiresConfirmation {
			t.Fatalf("write tool %s metadata wrong: %+v ok=%v", writeName, tool, ok)
		}
	}
	for _, readName := range []string{"list_ssh_profiles", "get_ssh_profile", "list_app_settings"} {
		tool, ok := GetTool(readName)
		if !ok || tool.Permission != PermissionReadonly || tool.RequiresConfirmation {
			t.Fatalf("readonly tool %s metadata wrong: %+v ok=%v", readName, tool, ok)
		}
	}
	for _, handler := range []string{
		"ssh_profiles.list", "ssh_profiles.get", "ssh_profiles.create", "ssh_profiles.update", "ssh_profiles.delete",
		"ssh_profiles.bind_to_connection", "connection_variables.bind_to_connections", "connections.batch_update",
		"app_settings.list", "app_settings.update",
	} {
		found := false
		for _, tool := range tools {
			if tool.Handler == handler {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("missing handler %q", handler)
		}
	}
}

func TestSystemPromptByPermission(t *testing.T) {
	readonly, err := SystemPrompt("")
	if err != nil {
		t.Fatalf("SystemPrompt(default): %v", err)
	}
	if !strings.Contains(readonly, "当前权限：只读") || !strings.Contains(readonly, "不得尝试新增、修改、删除") {
		t.Fatalf("readonly prompt missing policy:\n%s", readonly)
	}
	if strings.Contains(readonly, "当前权限：完全（full）") {
		t.Fatal("readonly prompt must not include full policy")
	}
	if !strings.Contains(readonly, "工具使用总则") || !strings.Contains(readonly, "ConfScope 内置 AI 助手") {
		t.Fatalf("readonly prompt missing base/usage:\n%s", readonly)
	}
	full, err := SystemPrompt(" FULL ")
	if err != nil {
		t.Fatalf("SystemPrompt(full): %v", err)
	}
	if !strings.Contains(full, "当前权限：完全（full）") || !strings.Contains(full, "等待用户确认") {
		t.Fatalf("full prompt missing policy:\n%s", full)
	}
	if _, err := SystemPrompt("admin"); err == nil {
		t.Fatal("unknown permission must fail")
	}
}

func TestCatalogForFiltersTools(t *testing.T) {
	readonly, err := CatalogFor("readonly")
	if err != nil {
		t.Fatalf("CatalogFor(readonly): %v", err)
	}
	if readonly.Permission != "readonly" || readonly.SystemPrompt == "" || len(readonly.Skills) < 8 || len(readonly.Prompts) < 4 {
		t.Fatalf("unexpected readonly catalog: %+v", readonly)
	}
	if len(readonly.Tools) == 0 {
		t.Fatal("readonly catalog has no tools")
	}
	for _, tool := range readonly.Tools {
		if tool.Permission != PermissionReadonly {
			t.Fatalf("readonly catalog leaked %s", tool.Name)
		}
	}
	full, err := CatalogFor("full")
	if err != nil {
		t.Fatalf("CatalogFor(full): %v", err)
	}
	if len(full.Tools) <= len(readonly.Tools) {
		t.Fatalf("full catalog tools = %d, readonly = %d; expected more", len(full.Tools), len(readonly.Tools))
	}
	encoded, err := json.Marshal(readonly)
	if err != nil {
		t.Fatalf("marshal catalog: %v", err)
	}
	if !strings.Contains(string(encoded), `"skills"`) || !strings.Contains(string(encoded), `"tools"`) || !strings.Contains(string(encoded), `"systemPrompt"`) {
		t.Fatalf("catalog JSON missing fields: %s", encoded)
	}
	if _, err := CatalogFor("admin"); err == nil {
		t.Fatal("unknown permission catalog must fail")
	}
}
