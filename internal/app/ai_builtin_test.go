package app

import (
	"testing"

	aibuiltin "confscope/ai"
)

func TestAIGetBuiltinCatalogPermissions(t *testing.T) {
	readonly, err := (&App{}).AIGetBuiltinCatalog("")
	if err != nil {
		t.Fatalf("AIGetBuiltinCatalog(default): %v", err)
	}
	if readonly.Permission != aibuiltin.PermissionReadonly {
		t.Fatalf("default permission = %q, want readonly", readonly.Permission)
	}
	if len(readonly.Skills) < 5 || len(readonly.Prompts) < 4 || len(readonly.Tools) < 4 {
		t.Fatalf("unexpected readonly catalog sizes: prompts=%d skills=%d tools=%d", len(readonly.Prompts), len(readonly.Skills), len(readonly.Tools))
	}
	for _, tool := range readonly.Tools {
		if tool.Permission != aibuiltin.PermissionReadonly {
			t.Fatalf("readonly catalog leaked full tool %q", tool.Name)
		}
	}
	if readonly.SystemPrompt == "" {
		t.Fatal("system prompt is empty")
	}
	full, err := (&App{}).AIGetBuiltinCatalog("full")
	if err != nil {
		t.Fatalf("AIGetBuiltinCatalog(full): %v", err)
	}
	if len(full.Tools) <= len(readonly.Tools) {
		t.Fatalf("full tools=%d, readonly tools=%d; expected full to include write tools", len(full.Tools), len(readonly.Tools))
	}
	foundConfirmWrite := false
	for _, tool := range full.Tools {
		if tool.Permission == aibuiltin.PermissionFull && tool.RequiresConfirmation {
			foundConfirmWrite = true
		}
	}
	if !foundConfirmWrite {
		t.Fatal("full catalog has no confirmation-gated write tool")
	}
	if _, err := (&App{}).AIGetBuiltinCatalog("admin"); err == nil {
		t.Fatal("unknown permission must be rejected")
	}
}
