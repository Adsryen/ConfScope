package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"confscope/internal/securestore"
)

// stubLegacyProviders 替换旧平台凭据库工厂（vault 兼容读取/删除用），测试结束恢复。
func stubLegacyProviders(
	t *testing.T,
	small func() (securestore.Store, error),
	large func() (securestore.LargeStore, error),
) {
	t.Helper()
	oldSmall, oldLarge := openLegacySmallStore, openLegacyLargeStore
	if small != nil {
		openLegacySmallStore = small
	}
	if large != nil {
		openLegacyLargeStore = large
	}
	t.Cleanup(func() {
		openLegacySmallStore, openLegacyLargeStore = oldSmall, oldLarge
	})
}

func appVaultSmallRef() SecureSecretRef {
	return SecureSecretRef{Namespace: "connection", OwnerID: "conn-vault-1", Field: "password"}
}

func appVaultLargeRef() LargeSecretRef {
	return LargeSecretRef{Namespace: "connection-ssh", OwnerID: "conn-vault-1", Field: "privateKey"}
}

func TestAppVaultRoundTripSmallAndLargeUnderDataRoot(t *testing.T) {
	dataRoot := t.TempDir()
	t.Setenv("CONFSCOPE_DATA_DIR", dataRoot)

	legacyCalls := 0
	stubLegacyProviders(t,
		func() (securestore.Store, error) {
			legacyCalls++
			return nil, errors.New("legacy small store must not be used")
		},
		func() (securestore.LargeStore, error) {
			legacyCalls++
			return nil, errors.New("legacy large store must not be used")
		},
	)

	app := NewApp()
	smallRef := appVaultSmallRef()
	smallValue := "nacos-密码-中文-🔐"
	smallResult, err := app.WriteSecureSecret(smallRef, smallValue)
	if err != nil {
		t.Fatalf("WriteSecureSecret returned error: %v", err)
	}
	if !smallResult.Verified || smallResult.ValueSize != len(smallValue) || smallResult.Ref != smallRef {
		t.Fatalf("small result = %+v, want verified/size/ref", smallResult)
	}
	if got, want := smallResult.TargetName, "ConfScope/connection/conn-vault-1/password"; got != want {
		t.Fatalf("small TargetName = %q, want logical ref %q", got, want)
	}

	largeRef := appVaultLargeRef()
	largeValue := "-----BEGIN OPENSSH PRIVATE KEY-----\n应用凭据库-私钥\n-----END OPENSSH PRIVATE KEY-----"
	largeResult, err := app.WriteLargeSecret(largeRef, largeValue)
	if err != nil {
		t.Fatalf("WriteLargeSecret returned error: %v", err)
	}
	if !largeResult.Verified || largeResult.ValueSize != len(largeValue) || largeResult.Ref != largeRef {
		t.Fatalf("large result = %+v, want verified/size/ref", largeResult)
	}
	if got, want := largeResult.Storage, "app-vault"; got != want {
		t.Fatalf("large Storage = %q, want %q", got, want)
	}
	if legacyCalls != 0 {
		t.Fatalf("writes consulted legacy stores %d times, want 0", legacyCalls)
	}

	vaultPath := filepath.Join(dataRoot, "app-data", "credentials.vault")
	keyPath := filepath.Join(dataRoot, "app-data", "credentials.key")
	rawVault, err := os.ReadFile(vaultPath)
	if err != nil {
		t.Fatalf("ReadFile vault returned error: %v", err)
	}
	if _, err := os.Stat(keyPath); err != nil {
		t.Fatalf("Stat vault key returned error: %v", err)
	}
	for _, plaintext := range []string{smallValue, largeValue, "应用凭据库-私钥"} {
		if strings.Contains(string(rawVault), plaintext) {
			t.Fatalf("vault file leaked plaintext %q", plaintext)
		}
	}
	rootEntries, err := os.ReadDir(dataRoot)
	if err != nil {
		t.Fatalf("ReadDir dataRoot returned error: %v", err)
	}
	for _, entry := range rootEntries {
		switch entry.Name() {
		case "app-data", "audit-trail.jsonl":
		default:
			t.Fatalf("unexpected entry %q under temporary data root", entry.Name())
		}
	}

	// 跨新 App 实例可读，且读取路径不触达旧平台库。
	app2 := NewApp()
	gotSmall, err := app2.ReadSecureSecret(smallRef)
	if err != nil || gotSmall != smallValue {
		t.Fatalf("ReadSecureSecret on new App = (%q, %v), want original value", gotSmall, err)
	}
	gotLarge, err := app2.ReadLargeSecret(largeRef)
	if err != nil || gotLarge != largeValue {
		t.Fatalf("ReadLargeSecret on new App = (%q, %v), want original value", gotLarge, err)
	}
	if legacyCalls != 0 {
		t.Fatalf("vault hit consulted legacy stores %d times, want 0", legacyCalls)
	}

	// 审计保留既有 operation 字段且不泄露明文。
	auditText := strings.Join(app.ReadAuditLogLines(0), "\n")
	for _, kind := range []string{`"kind":"secret_write"`, `"kind":"secret_write_large"`} {
		if !strings.Contains(auditText, kind) {
			t.Fatalf("audit log missing %s", kind)
		}
	}
	if strings.Contains(auditText, smallValue) || strings.Contains(auditText, "BEGIN OPENSSH PRIVATE KEY") {
		t.Fatal("audit log leaks secret material")
	}

	// 删除后读回落 ErrSecretNotFound；审计字段保持 secret_delete / secret_delete_large。
	if err := app2.DeleteSecureSecret(smallRef); err != nil {
		t.Fatalf("DeleteSecureSecret returned error: %v", err)
	}
	if _, err := NewApp().ReadSecureSecret(smallRef); !errors.Is(err, securestore.ErrSecretNotFound) {
		t.Fatalf("ReadSecureSecret after delete error = %v, want ErrSecretNotFound", err)
	}
	if err := app2.DeleteLargeSecret(largeRef); err != nil {
		t.Fatalf("DeleteLargeSecret returned error: %v", err)
	}
	if _, err := NewApp().ReadLargeSecret(largeRef); !errors.Is(err, securestore.ErrSecretNotFound) {
		t.Fatalf("ReadLargeSecret after delete error = %v, want ErrSecretNotFound", err)
	}
	auditText = strings.Join(app.ReadAuditLogLines(0), "\n")
	for _, kind := range []string{`"kind":"secret_delete"`, `"kind":"secret_delete_large"`} {
		if !strings.Contains(auditText, kind) {
			t.Fatalf("audit log missing %s", kind)
		}
	}
}

func TestAppCredentialStorePoCUsesVaultOnly(t *testing.T) {
	dataRoot := t.TempDir()
	t.Setenv("CONFSCOPE_DATA_DIR", dataRoot)

	legacyCalls := 0
	stubLegacyProviders(t,
		func() (securestore.Store, error) {
			legacyCalls++
			return nil, errors.New("legacy small store must not be used by PoC")
		},
		func() (securestore.LargeStore, error) {
			legacyCalls++
			return nil, errors.New("legacy large store must not be used by PoC")
		},
	)

	runID := "app-vault-poc-1"
	result, err := NewApp().RunCredentialStorePoC(runID)
	if err != nil {
		t.Fatalf("RunCredentialStorePoC returned error: %v", err)
	}
	if !result.OK || !result.ReadBackOK || !result.Deleted {
		t.Fatalf("result = %+v, want ok/readBack/deleted", result)
	}
	if got, want := result.TargetName, "ConfScope/poc/"+runID; got != want {
		t.Fatalf("TargetName = %q, want %q", got, want)
	}
	if legacyCalls != 0 {
		t.Fatalf("PoC consulted legacy stores %d times, want 0", legacyCalls)
	}

	vaultPath := filepath.Join(dataRoot, "app-data", "credentials.vault")
	raw, err := os.ReadFile(vaultPath)
	if err != nil {
		t.Fatalf("ReadFile vault returned error: %v", err)
	}
	if strings.Contains(string(raw), runID) {
		t.Fatalf("PoC entry %q was not cleaned up from vault", runID)
	}
	if _, err := os.Stat(filepath.Join(dataRoot, "app-data", "credentials.key")); err != nil {
		t.Fatalf("Stat vault key returned error: %v", err)
	}
	if _, err := NewApp().ReadSecureSecret(SecureSecretRef{Namespace: "poc", OwnerID: runID}); !errors.Is(err, securestore.ErrSecretNotFound) {
		t.Fatalf("ReadSecureSecret for PoC ref after cleanup error = %v, want ErrSecretNotFound", err)
	}
}

func TestAppReadFallsBackToLegacyOnceAndMigratesToVault(t *testing.T) {
	dataRoot := t.TempDir()
	t.Setenv("CONFSCOPE_DATA_DIR", dataRoot)

	smallRef := SecureSecretRef{Namespace: "connection", OwnerID: "legacy-conn", Field: "password"}
	storeSmallRef, err := securestore.NewSecretRef(smallRef.Namespace, smallRef.OwnerID, smallRef.Field)
	if err != nil {
		t.Fatalf("NewSecretRef returned error: %v", err)
	}
	legacySmall := newFakeSecureStore()
	legacySmall.values[storeSmallRef.TargetName()] = []byte("legacy-small-secret")

	largeRef := LargeSecretRef{Namespace: "connection-ssh", OwnerID: "legacy-conn", Field: "privateKey"}
	storeLargeRef, err := securestore.NewLargeRef(largeRef.Namespace, largeRef.OwnerID, largeRef.Field)
	if err != nil {
		t.Fatalf("NewLargeRef returned error: %v", err)
	}
	legacyLarge := newFakeLargeStore("dpapi-file")
	legacyLarge.values[storeLargeRef.TargetName()] = []byte("legacy-large-secret")

	smallCalls, largeCalls := 0, 0
	stubLegacyProviders(t,
		func() (securestore.Store, error) {
			smallCalls++
			return legacySmall, nil
		},
		func() (securestore.LargeStore, error) {
			largeCalls++
			return legacyLarge, nil
		},
	)

	app := NewApp()
	gotSmall, err := app.ReadSecureSecret(smallRef)
	if err != nil || gotSmall != "legacy-small-secret" {
		t.Fatalf("ReadSecureSecret legacy fallback = (%q, %v), want legacy-small-secret", gotSmall, err)
	}
	if smallCalls != 1 {
		t.Fatalf("legacy small provider calls = %d, want 1", smallCalls)
	}
	gotLarge, err := app.ReadLargeSecret(largeRef)
	if err != nil || gotLarge != "legacy-large-secret" {
		t.Fatalf("ReadLargeSecret legacy fallback = (%q, %v), want legacy-large-secret", gotLarge, err)
	}
	if largeCalls != 1 {
		t.Fatalf("legacy large provider calls = %d, want 1", largeCalls)
	}

	// 迁移后从自管 vault 读取，新 App 实例不得再触达旧平台库。
	stubLegacyProviders(t,
		func() (securestore.Store, error) {
			t.Fatal("legacy small store consulted after migration")
			return nil, errors.New("unreachable")
		},
		func() (securestore.LargeStore, error) {
			t.Fatal("legacy large store consulted after migration")
			return nil, errors.New("unreachable")
		},
	)
	app2 := NewApp()
	if got, err := app2.ReadSecureSecret(smallRef); err != nil || got != "legacy-small-secret" {
		t.Fatalf("second ReadSecureSecret = (%q, %v), want migrated vault value", got, err)
	}
	if got, err := app2.ReadLargeSecret(largeRef); err != nil || got != "legacy-large-secret" {
		t.Fatalf("second ReadLargeSecret = (%q, %v), want migrated vault value", got, err)
	}
	if smallCalls != 1 || largeCalls != 1 {
		t.Fatalf("legacy provider calls after second read = (%d, %d), want (1, 1)", smallCalls, largeCalls)
	}

	rawVault, err := os.ReadFile(filepath.Join(dataRoot, "app-data", "credentials.vault"))
	if err != nil {
		t.Fatalf("ReadFile vault returned error: %v", err)
	}
	for _, secret := range []string{"legacy-small-secret", "legacy-large-secret"} {
		if strings.Contains(string(rawVault), secret) {
			t.Fatalf("migrated vault file leaked plaintext %q", secret)
		}
	}
}

func TestAppReadLegacyUnavailableOrFailingReturnsNotFound(t *testing.T) {
	cases := []struct {
		name         string
		smallFactory func() (securestore.Store, error)
		largeFactory func() (securestore.LargeStore, error)
	}{
		{
			name: "legacy store unavailable",
			smallFactory: func() (securestore.Store, error) {
				return nil, securestore.ErrUnsupportedPlatform
			},
			largeFactory: func() (securestore.LargeStore, error) {
				return nil, securestore.ErrSecretServiceUnavailable
			},
		},
		{
			name: "legacy factory panics",
			smallFactory: func() (securestore.Store, error) {
				panic("legacy small factory exploded")
			},
			largeFactory: func() (securestore.LargeStore, error) {
				panic("legacy large factory exploded")
			},
		},
		{
			name: "legacy get errors",
			smallFactory: func() (securestore.Store, error) {
				store := newFakeSecureStore()
				store.getErr = errors.New("legacy get failed")
				return store, nil
			},
			largeFactory: func() (securestore.LargeStore, error) {
				store := newFakeLargeStore("keychain")
				store.getErr = errors.New("legacy get failed")
				return store, nil
			},
		},
		{
			name: "legacy store panics on get",
			smallFactory: func() (securestore.Store, error) {
				return panicSecretStore{}, nil
			},
			largeFactory: func() (securestore.LargeStore, error) {
				return panicLargeStore{}, nil
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("CONFSCOPE_DATA_DIR", t.TempDir())
			stubLegacyProviders(t, tc.smallFactory, tc.largeFactory)
			app := NewApp()
			if _, err := app.ReadSecureSecret(appVaultSmallRef()); !errors.Is(err, securestore.ErrSecretNotFound) {
				t.Fatalf("ReadSecureSecret error = %v, want ErrSecretNotFound", err)
			}
			if _, err := app.ReadLargeSecret(appVaultLargeRef()); !errors.Is(err, securestore.ErrSecretNotFound) {
				t.Fatalf("ReadLargeSecret error = %v, want ErrSecretNotFound", err)
			}
		})
	}
}

type panicSecretStore struct{}

func (panicSecretStore) Put(context.Context, securestore.SecretRef, []byte) error {
	panic("legacy Put must not be called")
}
func (panicSecretStore) Get(context.Context, securestore.SecretRef) ([]byte, error) {
	panic("legacy Get exploded")
}
func (panicSecretStore) Delete(context.Context, securestore.SecretRef) error {
	panic("legacy Delete exploded")
}

type panicLargeStore struct{}

func (panicLargeStore) PutLarge(context.Context, securestore.LargeRef, []byte) error {
	panic("legacy PutLarge must not be called")
}
func (panicLargeStore) GetLarge(context.Context, securestore.LargeRef) ([]byte, error) {
	panic("legacy GetLarge exploded")
}
func (panicLargeStore) DeleteLarge(context.Context, securestore.LargeRef) error {
	panic("legacy DeleteLarge exploded")
}
func (panicLargeStore) StorageKind() string { return "panic-legacy" }

func TestAppWriteNeverTouchesLegacyAndDeleteCleansLegacyBestEffort(t *testing.T) {
	dataRoot := t.TempDir()
	t.Setenv("CONFSCOPE_DATA_DIR", dataRoot)

	smallRef := appVaultSmallRef()
	storeSmallRef, _ := securestore.NewSecretRef(smallRef.Namespace, smallRef.OwnerID, smallRef.Field)
	largeRef := appVaultLargeRef()
	storeLargeRef, _ := securestore.NewLargeRef(largeRef.Namespace, largeRef.OwnerID, largeRef.Field)

	legacySmall := newFakeSecureStore()
	legacySmall.values[storeSmallRef.TargetName()] = []byte("old-legacy-small")
	legacyLarge := newFakeLargeStore("dpapi-file")
	legacyLarge.values[storeLargeRef.TargetName()] = []byte("old-legacy-large")

	legacyCalls := 0
	stubLegacyProviders(t,
		func() (securestore.Store, error) {
			legacyCalls++
			return legacySmall, nil
		},
		func() (securestore.LargeStore, error) {
			legacyCalls++
			return legacyLarge, nil
		},
	)

	app := NewApp()
	if _, err := app.WriteSecureSecret(smallRef, "new-vault-small"); err != nil {
		t.Fatalf("WriteSecureSecret returned error: %v", err)
	}
	if _, err := app.WriteLargeSecret(largeRef, "new-vault-large"); err != nil {
		t.Fatalf("WriteLargeSecret returned error: %v", err)
	}
	if legacyCalls != 0 {
		t.Fatalf("Put consulted legacy stores %d times, want 0", legacyCalls)
	}
	if got := string(legacySmall.values[storeSmallRef.TargetName()]); got != "old-legacy-small" {
		t.Fatalf("legacy small entry was modified by Put: %q", got)
	}
	if got := string(legacyLarge.values[storeLargeRef.TargetName()]); got != "old-legacy-large" {
		t.Fatalf("legacy large entry was modified by Put: %q", got)
	}

	// Delete：即使旧平台删除报错，主删除仍成功且会尝试清理旧条目。
	legacySmall.deleteErr = errors.New("legacy small delete failed")
	legacyLarge.deleteErr = errors.New("legacy large delete failed")
	if err := app.DeleteSecureSecret(smallRef); err != nil {
		t.Fatalf("DeleteSecureSecret returned error despite best-effort legacy: %v", err)
	}
	if legacyCalls != 1 {
		t.Fatalf("legacy provider calls after DeleteSecureSecret = %d, want 1", legacyCalls)
	}
	if err := app.DeleteLargeSecret(largeRef); err != nil {
		t.Fatalf("DeleteLargeSecret returned error despite best-effort legacy: %v", err)
	}
	if legacyCalls != 2 {
		t.Fatalf("legacy provider calls after DeleteLargeSecret = %d, want 2", legacyCalls)
	}

	// 旧平台工厂不可用/panic 时，删除仍然成功（幂等）。
	stubLegacyProviders(t,
		func() (securestore.Store, error) { return nil, errors.New("legacy small unavailable") },
		func() (securestore.LargeStore, error) { panic("legacy large factory panicked") },
	)
	if err := app.DeleteSecureSecret(smallRef); err != nil {
		t.Fatalf("second DeleteSecureSecret returned error: %v", err)
	}
	if err := app.DeleteLargeSecret(largeRef); err != nil {
		t.Fatalf("second DeleteLargeSecret returned error: %v", err)
	}
}

func TestAppDamagedVaultReturnsHardErrorWithoutLegacyFallback(t *testing.T) {
	t.Run("corrupt vault file", func(t *testing.T) {
		dataRoot := t.TempDir()
		t.Setenv("CONFSCOPE_DATA_DIR", dataRoot)

		smallRef := appVaultSmallRef()
		largeRef := appVaultLargeRef()
		app := NewApp()
		if _, err := app.WriteSecureSecret(smallRef, "seed-small"); err != nil {
			t.Fatalf("seed WriteSecureSecret: %v", err)
		}
		if _, err := app.WriteLargeSecret(largeRef, "seed-large"); err != nil {
			t.Fatalf("seed WriteLargeSecret: %v", err)
		}

		vaultPath := filepath.Join(dataRoot, "app-data", "credentials.vault")
		corrupt := []byte(`{"version":1,"entries":{"broken":`)
		if err := os.WriteFile(vaultPath, corrupt, 0o600); err != nil {
			t.Fatalf("WriteFile corrupt vault: %v", err)
		}

		legacySmallCalls, legacyLargeCalls := 0, 0
		legacySmall := newFakeSecureStore()
		storeSmallRef, _ := securestore.NewSecretRef(smallRef.Namespace, smallRef.OwnerID, smallRef.Field)
		legacySmall.values[storeSmallRef.TargetName()] = []byte("legacy-should-not-be-read")
		legacyLarge := newFakeLargeStore("dpapi-file")
		storeLargeRef, _ := securestore.NewLargeRef(largeRef.Namespace, largeRef.OwnerID, largeRef.Field)
		legacyLarge.values[storeLargeRef.TargetName()] = []byte("legacy-should-not-be-read")
		stubLegacyProviders(t,
			func() (securestore.Store, error) {
				legacySmallCalls++
				return legacySmall, nil
			},
			func() (securestore.LargeStore, error) {
				legacyLargeCalls++
				return legacyLarge, nil
			},
		)

		if _, err := app.ReadSecureSecret(smallRef); err == nil || errors.Is(err, securestore.ErrSecretNotFound) {
			t.Fatalf("ReadSecureSecret on corrupt vault error = %v, want hard error", err)
		}
		if _, err := app.ReadLargeSecret(largeRef); err == nil || errors.Is(err, securestore.ErrSecretNotFound) {
			t.Fatalf("ReadLargeSecret on corrupt vault error = %v, want hard error", err)
		}
		if legacySmallCalls != 0 || legacyLargeCalls != 0 {
			t.Fatalf("corrupt vault triggered legacy fallback (%d, %d), want 0, 0", legacySmallCalls, legacyLargeCalls)
		}
		if _, err := app.WriteSecureSecret(smallRef, "overwrite-attempt"); err == nil {
			t.Fatal("WriteSecureSecret on corrupt vault returned nil error")
		}
		if _, err := app.WriteLargeSecret(largeRef, "overwrite-attempt"); err == nil {
			t.Fatal("WriteLargeSecret on corrupt vault returned nil error")
		}
		if err := app.DeleteSecureSecret(smallRef); err == nil {
			t.Fatal("DeleteSecureSecret on corrupt vault returned nil error")
		}
		if err := app.DeleteLargeSecret(largeRef); err == nil {
			t.Fatal("DeleteLargeSecret on corrupt vault returned nil error")
		}
		after, err := os.ReadFile(vaultPath)
		if err != nil {
			t.Fatalf("ReadFile vault after failed ops: %v", err)
		}
		if string(after) != string(corrupt) {
			t.Fatal("corrupt vault file was overwritten by failed operations")
		}
	})

	t.Run("missing key with existing vault", func(t *testing.T) {
		dataRoot := t.TempDir()
		t.Setenv("CONFSCOPE_DATA_DIR", dataRoot)

		smallRef := appVaultSmallRef()
		largeRef := appVaultLargeRef()
		app := NewApp()
		if _, err := app.WriteSecureSecret(smallRef, "precious-small"); err != nil {
			t.Fatalf("seed WriteSecureSecret: %v", err)
		}
		if _, err := app.WriteLargeSecret(largeRef, "precious-large"); err != nil {
			t.Fatalf("seed WriteLargeSecret: %v", err)
		}
		keyPath := filepath.Join(dataRoot, "app-data", "credentials.key")
		vaultPath := filepath.Join(dataRoot, "app-data", "credentials.vault")
		keyBefore, err := os.ReadFile(keyPath)
		if err != nil {
			t.Fatalf("ReadFile key: %v", err)
		}
		if err := os.Remove(keyPath); err != nil {
			t.Fatalf("Remove key: %v", err)
		}
		vaultBefore, err := os.ReadFile(vaultPath)
		if err != nil {
			t.Fatalf("ReadFile vault: %v", err)
		}

		legacyCalls := 0
		stubLegacyProviders(t,
			func() (securestore.Store, error) {
				legacyCalls++
				return nil, errors.New("must not fall back when key missing")
			},
			func() (securestore.LargeStore, error) {
				legacyCalls++
				return nil, errors.New("must not fall back when key missing")
			},
		)

		if _, err := app.ReadSecureSecret(smallRef); err == nil || errors.Is(err, securestore.ErrSecretNotFound) {
			t.Fatalf("ReadSecureSecret with missing key error = %v, want hard error", err)
		}
		if _, err := app.ReadLargeSecret(largeRef); err == nil || errors.Is(err, securestore.ErrSecretNotFound) {
			t.Fatalf("ReadLargeSecret with missing key error = %v, want hard error", err)
		}
		if legacyCalls != 0 {
			t.Fatalf("missing key triggered legacy fallback %d times, want 0", legacyCalls)
		}
		if _, err := app.WriteSecureSecret(smallRef, "overwrite-attempt"); err == nil {
			t.Fatal("WriteSecureSecret with missing key returned nil error")
		}
		if _, err := os.Stat(keyPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("key file was silently regenerated (stat err = %v)", err)
		}
		vaultAfter, err := os.ReadFile(vaultPath)
		if err != nil {
			t.Fatalf("ReadFile vault after: %v", err)
		}
		if string(vaultAfter) != string(vaultBefore) {
			t.Fatal("vault file changed while key was missing")
		}
		// 恢复原 key 后数据仍完整可读。
		if err := os.WriteFile(keyPath, keyBefore, 0o600); err != nil {
			t.Fatalf("restore key: %v", err)
		}
		if got, err := NewApp().ReadSecureSecret(smallRef); err != nil || got != "precious-small" {
			t.Fatalf("ReadSecureSecret after key restore = (%q, %v), want precious-small", got, err)
		}
		if got, err := NewApp().ReadLargeSecret(largeRef); err != nil || got != "precious-large" {
			t.Fatalf("ReadLargeSecret after key restore = (%q, %v), want precious-large", got, err)
		}
	})
}

func TestAppVaultRejectsOversizedLargeSecret(t *testing.T) {
	dataRoot := t.TempDir()
	t.Setenv("CONFSCOPE_DATA_DIR", dataRoot)

	tooLarge := strings.Repeat("x", securestore.MaxLargeSecretSize+1)
	_, err := NewApp().WriteLargeSecret(appVaultLargeRef(), tooLarge)
	if !errors.Is(err, securestore.ErrSecretTooLarge) {
		t.Fatalf("WriteLargeSecret oversized error = %v, want ErrSecretTooLarge", err)
	}
	if _, err := NewApp().ReadLargeSecret(appVaultLargeRef()); !errors.Is(err, securestore.ErrSecretNotFound) {
		t.Fatalf("ReadLargeSecret after rejected oversized write error = %v, want ErrSecretNotFound", err)
	}
}
