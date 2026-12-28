package securestore

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func vaultTestStore(t *testing.T, root string) *VaultStore {
	t.Helper()
	store, err := NewVaultStore(root)
	if err != nil {
		t.Fatalf("NewVaultStore(%q) returned error: %v", root, err)
	}
	return store
}

func vaultTestSmallRef(t *testing.T, namespace, ownerID, field string) SecretRef {
	t.Helper()
	ref, err := NewSecretRef(namespace, ownerID, field)
	if err != nil {
		t.Fatalf("NewSecretRef(%q, %q, %q) returned error: %v", namespace, ownerID, field, err)
	}
	return ref
}

func vaultTestLargeRef(t *testing.T, namespace, ownerID, field string) LargeRef {
	t.Helper()
	ref, err := NewLargeRef(namespace, ownerID, field)
	if err != nil {
		t.Fatalf("NewLargeRef(%q, %q, %q) returned error: %v", namespace, ownerID, field, err)
	}
	return ref
}

func readVaultFileForTest(t *testing.T, store *VaultStore) vaultFile {
	t.Helper()
	raw, err := os.ReadFile(store.VaultFilePath())
	if err != nil {
		t.Fatalf("ReadFile vault returned error: %v", err)
	}
	var vf vaultFile
	if err := json.Unmarshal(raw, &vf); err != nil {
		t.Fatalf("Unmarshal vault returned error: %v", err)
	}
	return vf
}

func writeVaultFileForTest(t *testing.T, store *VaultStore, vf vaultFile) {
	t.Helper()
	raw, err := json.MarshalIndent(vf, "", "  ")
	if err != nil {
		t.Fatalf("Marshal vault returned error: %v", err)
	}
	if err := os.WriteFile(store.VaultFilePath(), raw, 0o600); err != nil {
		t.Fatalf("WriteFile vault returned error: %v", err)
	}
}

func assertNoVaultTempFiles(t *testing.T, store *VaultStore) {
	t.Helper()
	entries, err := os.ReadDir(store.dir)
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	if err != nil {
		t.Fatalf("ReadDir vault dir returned error: %v", err)
	}
	for _, entry := range entries {
		if strings.Contains(entry.Name(), ".tmp") {
			t.Fatalf("vault dir still contains temp file %q", entry.Name())
		}
	}
}

func TestVaultPutGetDeleteRoundTripSmallAndLarge(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	store := vaultTestStore(t, root)

	if got := store.StorageKind(); got != "app-vault" {
		t.Fatalf("StorageKind() = %q, want app-vault", got)
	}
	if got, want := store.VaultFilePath(), filepath.Join(root, "app-data", "credentials.vault"); filepath.Clean(got) != filepath.Clean(want) {
		t.Fatalf("VaultFilePath() = %q, want %q", got, want)
	}
	if got, want := store.KeyFilePath(), filepath.Join(root, "app-data", "credentials.key"); filepath.Clean(got) != filepath.Clean(want) {
		t.Fatalf("KeyFilePath() = %q, want %q", got, want)
	}

	smallRef := vaultTestSmallRef(t, "connection", "conn-1", "password")
	smallValues := [][]byte{
		[]byte("nacos-密码-中文-🔐"),
		{0x00, 0x01, 0xfe, 0xff, 0x00, 0x7f},
		{},
	}
	for i, value := range smallValues {
		if err := store.Put(ctx, smallRef, value); err != nil {
			t.Fatalf("Put small #%d returned error: %v", i, err)
		}
		got, err := store.Get(ctx, smallRef)
		if err != nil {
			t.Fatalf("Get small #%d returned error: %v", i, err)
		}
		if !bytes.Equal(got, value) {
			t.Fatalf("Get small #%d = %q, want %q", i, got, value)
		}
	}
	// 第一次 Put 必须创建 key 与 vault。
	for _, path := range []string{store.VaultFilePath(), store.KeyFilePath()} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("Stat(%q) after first Put returned error: %v", path, err)
		}
	}

	largeRef := vaultTestLargeRef(t, "connection-ssh", "conn-1", "privateKey")
	big := make([]byte, MaxLargeSecretSize)
	for i := range big {
		big[i] = byte(i * 31)
	}
	if err := store.PutLarge(ctx, largeRef, big); err != nil {
		t.Fatalf("PutLarge at 1MiB limit returned error: %v", err)
	}
	gotLarge, err := store.GetLarge(ctx, largeRef)
	if err != nil {
		t.Fatalf("GetLarge at 1MiB limit returned error: %v", err)
	}
	if !bytes.Equal(gotLarge, big) {
		t.Fatalf("GetLarge at 1MiB limit returned %d equal bytes, want exact match", len(gotLarge))
	}

	emptyLargeRef := vaultTestLargeRef(t, "ssh-profile", "ssh_empty", "passphrase")
	if err := store.PutLarge(ctx, emptyLargeRef, []byte{}); err != nil {
		t.Fatalf("PutLarge empty value returned error: %v", err)
	}
	gotEmpty, err := store.GetLarge(ctx, emptyLargeRef)
	if err != nil {
		t.Fatalf("GetLarge empty value returned error: %v", err)
	}
	if len(gotEmpty) != 0 {
		t.Fatalf("GetLarge empty value len = %d, want 0", len(gotEmpty))
	}

	// 大小上限校验。
	tooLargeSmall := bytes.Repeat([]byte("x"), MaxCredentialBlobSize+1)
	if err := store.Put(ctx, smallRef, tooLargeSmall); !errors.Is(err, ErrSecretTooLarge) {
		t.Fatalf("Put oversized small error = %v, want ErrSecretTooLarge", err)
	}
	tooLargeLarge := make([]byte, MaxLargeSecretSize+1)
	if err := store.PutLarge(ctx, largeRef, tooLargeLarge); !errors.Is(err, ErrSecretTooLarge) {
		t.Fatalf("PutLarge oversized error = %v, want ErrSecretTooLarge", err)
	}
	// 超限 Put 不得覆盖已存值。
	gotLarge, err = store.GetLarge(ctx, largeRef)
	if err != nil || !bytes.Equal(gotLarge, big) {
		t.Fatalf("GetLarge after rejected oversized Put = (%d bytes, %v), want original 1MiB value", len(gotLarge), err)
	}

	// 非法 ref 拒绝。
	if err := store.Put(ctx, SecretRef{Namespace: "bad/ns", OwnerID: "o", Field: "password"}, []byte("x")); !errors.Is(err, ErrInvalidSecretRef) {
		t.Fatalf("Put invalid small ref error = %v, want ErrInvalidSecretRef", err)
	}
	if err := store.PutLarge(ctx, LargeRef{Namespace: "connection", OwnerID: "o", Field: "password"}, []byte("x")); !errors.Is(err, ErrInvalidSecretRef) {
		t.Fatalf("PutLarge invalid large ref error = %v, want ErrInvalidSecretRef", err)
	}

	// 更新值。
	updated := []byte("updated-新值")
	if err := store.Put(ctx, smallRef, updated); err != nil {
		t.Fatalf("Put update returned error: %v", err)
	}
	if got, err := store.Get(ctx, smallRef); err != nil || !bytes.Equal(got, updated) {
		t.Fatalf("Get after update = (%q, %v), want updated value", got, err)
	}

	// 删除幂等并落盘。
	if err := store.Delete(ctx, smallRef); err != nil {
		t.Fatalf("Delete small returned error: %v", err)
	}
	if _, err := store.Get(ctx, smallRef); !errors.Is(err, ErrSecretNotFound) {
		t.Fatalf("Get small after delete error = %v, want ErrSecretNotFound", err)
	}
	if err := store.Delete(ctx, smallRef); err != nil {
		t.Fatalf("second Delete small returned error: %v", err)
	}
	if err := store.DeleteLarge(ctx, emptyLargeRef); err != nil {
		t.Fatalf("DeleteLarge returned error: %v", err)
	}
	if _, err := store.GetLarge(ctx, emptyLargeRef); !errors.Is(err, ErrSecretNotFound) {
		t.Fatalf("GetLarge after delete error = %v, want ErrSecretNotFound", err)
	}
	if err := store.DeleteLarge(ctx, emptyLargeRef); err != nil {
		t.Fatalf("second DeleteLarge returned error: %v", err)
	}
	assertNoVaultTempFiles(t, store)
}

func TestVaultSeparatesSmallAndLargeForSameRefCoordinates(t *testing.T) {
	ctx := context.Background()
	store := vaultTestStore(t, t.TempDir())
	smallRef := vaultTestSmallRef(t, "connection-ssh", "conn-1", "password")
	largeRef := vaultTestLargeRef(t, "connection-ssh", "conn-1", "password")

	if err := store.Put(ctx, smallRef, []byte("small-value")); err != nil {
		t.Fatalf("Put small returned error: %v", err)
	}
	if err := store.PutLarge(ctx, largeRef, []byte("large-value")); err != nil {
		t.Fatalf("PutLarge returned error: %v", err)
	}
	if got, err := store.Get(ctx, smallRef); err != nil || string(got) != "small-value" {
		t.Fatalf("Get small = (%q, %v), want small-value", got, err)
	}
	if got, err := store.GetLarge(ctx, largeRef); err != nil || string(got) != "large-value" {
		t.Fatalf("GetLarge = (%q, %v), want large-value", got, err)
	}
	if err := store.Delete(ctx, smallRef); err != nil {
		t.Fatalf("Delete small returned error: %v", err)
	}
	if got, err := store.GetLarge(ctx, largeRef); err != nil || string(got) != "large-value" {
		t.Fatalf("GetLarge after small delete = (%q, %v), want large-value", got, err)
	}
}

func TestVaultCiphertextDoesNotLeakPlaintextAndUsesFreshNonce(t *testing.T) {
	ctx := context.Background()
	store := vaultTestStore(t, t.TempDir())
	ref := vaultTestSmallRef(t, "connection", "conn-canary", "password")
	secret := "CANARY-明文-secret-9f3a"
	if err := store.Put(ctx, ref, []byte(secret)); err != nil {
		t.Fatalf("Put returned error: %v", err)
	}

	rawVault, err := os.ReadFile(store.VaultFilePath())
	if err != nil {
		t.Fatalf("ReadFile vault returned error: %v", err)
	}
	if bytes.Contains(rawVault, []byte(secret)) {
		t.Fatal("vault file contains plaintext secret")
	}
	if bytes.Contains(rawVault, []byte(base64.StdEncoding.EncodeToString([]byte(secret)))) {
		t.Fatal("vault file contains base64 of plaintext secret")
	}
	rawKey, err := os.ReadFile(store.KeyFilePath())
	if err != nil {
		t.Fatalf("ReadFile key returned error: %v", err)
	}
	keyText := strings.TrimSpace(string(rawKey))
	decodedKey, err := base64.StdEncoding.DecodeString(keyText)
	if err != nil || len(decodedKey) != vaultKeySize {
		t.Fatalf("key file = %q (decoded %d bytes, err %v), want base64 of 32 bytes", keyText, len(decodedKey), err)
	}
	if bytes.Contains(rawVault, []byte(keyText)) {
		t.Fatal("vault file contains the base64 key")
	}

	var vf vaultFile
	if err := json.Unmarshal(rawVault, &vf); err != nil {
		t.Fatalf("Unmarshal vault returned error: %v", err)
	}
	if vf.Version != 1 {
		t.Fatalf("vault version = %d, want 1", vf.Version)
	}
	mapKey := vaultMapKey("small", ref.Namespace, ref.OwnerID, ref.Field)
	first, ok := vf.Entries[mapKey]
	if !ok {
		t.Fatalf("vault entries missing key %q", mapKey)
	}

	// 相同 ref、相同明文重复写入：随机 nonce 必须让 nonce 与密文都变化。
	if err := store.Put(ctx, ref, []byte(secret)); err != nil {
		t.Fatalf("second Put returned error: %v", err)
	}
	second := readVaultFileForTest(t, store).Entries[mapKey]
	if second.Nonce == first.Nonce {
		t.Fatal("nonce reused for repeated Put of same ref")
	}
	if second.Ciphertext == first.Ciphertext {
		t.Fatal("ciphertext unchanged for repeated Put of same ref")
	}

	// 不同 ref、相同明文：密文也必须不同。
	otherRef := vaultTestSmallRef(t, "connection", "conn-other", "password")
	if err := store.Put(ctx, otherRef, []byte(secret)); err != nil {
		t.Fatalf("Put other ref returned error: %v", err)
	}
	other := readVaultFileForTest(t, store).Entries[vaultMapKey("small", otherRef.Namespace, otherRef.OwnerID, otherRef.Field)]
	if other.Nonce == second.Nonce || other.Ciphertext == second.Ciphertext {
		t.Fatal("different refs produced identical nonce/ciphertext")
	}
}

func TestVaultPersistsAcrossInstancesAndIsolatesDirectories(t *testing.T) {
	ctx := context.Background()
	rootA := t.TempDir()
	rootB := t.TempDir()
	storeA := vaultTestStore(t, rootA)
	ref := vaultTestSmallRef(t, "connection", "conn-1", "password")
	largeRef := vaultTestLargeRef(t, "connection-ssh", "conn-1", "privateKey")

	if err := storeA.Put(ctx, ref, []byte("persisted-small")); err != nil {
		t.Fatalf("Put returned error: %v", err)
	}
	if err := storeA.PutLarge(ctx, largeRef, []byte("persisted-large")); err != nil {
		t.Fatalf("PutLarge returned error: %v", err)
	}

	reopened := vaultTestStore(t, rootA)
	if got, err := reopened.Get(ctx, ref); err != nil || string(got) != "persisted-small" {
		t.Fatalf("reopened Get = (%q, %v), want persisted-small", got, err)
	}
	if got, err := reopened.GetLarge(ctx, largeRef); err != nil || string(got) != "persisted-large" {
		t.Fatalf("reopened GetLarge = (%q, %v), want persisted-large", got, err)
	}

	otherDir := vaultTestStore(t, rootB)
	if _, err := otherDir.Get(ctx, ref); !errors.Is(err, ErrSecretNotFound) {
		t.Fatalf("other dir Get error = %v, want ErrSecretNotFound", err)
	}
	if _, err := otherDir.GetLarge(ctx, largeRef); !errors.Is(err, ErrSecretNotFound) {
		t.Fatalf("other dir GetLarge error = %v, want ErrSecretNotFound", err)
	}
	if err := otherDir.Put(ctx, ref, []byte("other-dir-small")); err != nil {
		t.Fatalf("other dir Put returned error: %v", err)
	}
	keyA, err := os.ReadFile(storeA.KeyFilePath())
	if err != nil {
		t.Fatalf("ReadFile keyA returned error: %v", err)
	}
	keyB, err := os.ReadFile(otherDir.KeyFilePath())
	if err != nil {
		t.Fatalf("ReadFile keyB returned error: %v", err)
	}
	if bytes.Equal(keyA, keyB) {
		t.Fatal("two independent data roots ended up with the same key")
	}
	if got, err := storeA.Get(ctx, ref); err != nil || string(got) != "persisted-small" {
		t.Fatalf("rootA Get after rootB Put = (%q, %v), want persisted-small", got, err)
	}

	for _, bad := range []string{"", "   ", "."} {
		if _, err := NewVaultStore(bad); err == nil {
			t.Fatalf("NewVaultStore(%q) returned nil error", bad)
		}
	}
}

func TestVaultTamperingAndCorruptionNeverOverwriteOriginal(t *testing.T) {
	ctx := context.Background()
	refA := vaultTestSmallRef(t, "connection", "conn-a", "password")
	refB := vaultTestSmallRef(t, "connection", "conn-b", "password")
	refC := vaultTestSmallRef(t, "connection", "conn-c", "password")
	mapKeyA := vaultMapKey("small", refA.Namespace, refA.OwnerID, refA.Field)
	mapKeyB := vaultMapKey("small", refB.Namespace, refB.OwnerID, refB.Field)

	setup := func(t *testing.T) *VaultStore {
		t.Helper()
		store := vaultTestStore(t, t.TempDir())
		if err := store.Put(ctx, refA, []byte("seed-value-a")); err != nil {
			t.Fatalf("seed Put A returned error: %v", err)
		}
		if err := store.Put(ctx, refB, []byte("seed-value-b")); err != nil {
			t.Fatalf("seed Put B returned error: %v", err)
		}
		return store
	}

	mutations := []struct {
		name   string
		mutate func(t *testing.T, store *VaultStore)
	}{
		{
			name: "ciphertext bit flip",
			mutate: func(t *testing.T, store *VaultStore) {
				vf := readVaultFileForTest(t, store)
				entry := vf.Entries[mapKeyA]
				ct, err := base64.StdEncoding.DecodeString(entry.Ciphertext)
				if err != nil {
					t.Fatalf("decode ciphertext: %v", err)
				}
				ct[0] ^= 0x01
				entry.Ciphertext = base64.StdEncoding.EncodeToString(ct)
				vf.Entries[mapKeyA] = entry
				writeVaultFileForTest(t, store, vf)
			},
		},
		{
			name: "authentication tag flip",
			mutate: func(t *testing.T, store *VaultStore) {
				vf := readVaultFileForTest(t, store)
				entry := vf.Entries[mapKeyA]
				ct, err := base64.StdEncoding.DecodeString(entry.Ciphertext)
				if err != nil {
					t.Fatalf("decode ciphertext: %v", err)
				}
				ct[len(ct)-1] ^= 0x80
				entry.Ciphertext = base64.StdEncoding.EncodeToString(ct)
				vf.Entries[mapKeyA] = entry
				writeVaultFileForTest(t, store, vf)
			},
		},
		{
			name: "nonce flip",
			mutate: func(t *testing.T, store *VaultStore) {
				vf := readVaultFileForTest(t, store)
				entry := vf.Entries[mapKeyA]
				nonce, err := base64.StdEncoding.DecodeString(entry.Nonce)
				if err != nil {
					t.Fatalf("decode nonce: %v", err)
				}
				nonce[0] ^= 0x01
				entry.Nonce = base64.StdEncoding.EncodeToString(nonce)
				vf.Entries[mapKeyA] = entry
				writeVaultFileForTest(t, store, vf)
			},
		},
		{
			name: "entry moved to another ref",
			mutate: func(t *testing.T, store *VaultStore) {
				vf := readVaultFileForTest(t, store)
				vf.Entries[mapKeyB] = vf.Entries[mapKeyA]
				delete(vf.Entries, mapKeyA)
				writeVaultFileForTest(t, store, vf)
			},
		},
		{
			name: "invalid base64",
			mutate: func(t *testing.T, store *VaultStore) {
				vf := readVaultFileForTest(t, store)
				entry := vf.Entries[mapKeyA]
				entry.Ciphertext = "!!!not-base64!!!"
				vf.Entries[mapKeyA] = entry
				writeVaultFileForTest(t, store, vf)
			},
		},
		{
			name: "truncated ciphertext",
			mutate: func(t *testing.T, store *VaultStore) {
				vf := readVaultFileForTest(t, store)
				entry := vf.Entries[mapKeyA]
				ct, err := base64.StdEncoding.DecodeString(entry.Ciphertext)
				if err != nil {
					t.Fatalf("decode ciphertext: %v", err)
				}
				entry.Ciphertext = base64.StdEncoding.EncodeToString(ct[:8])
				vf.Entries[mapKeyA] = entry
				writeVaultFileForTest(t, store, vf)
			},
		},
		{
			name: "corrupt JSON",
			mutate: func(t *testing.T, store *VaultStore) {
				if err := os.WriteFile(store.VaultFilePath(), []byte(`{"version":1,"entries":{`), 0o600); err != nil {
					t.Fatalf("WriteFile corrupt JSON: %v", err)
				}
			},
		},
		{
			name: "wrong version",
			mutate: func(t *testing.T, store *VaultStore) {
				vf := readVaultFileForTest(t, store)
				vf.Version = 2
				writeVaultFileForTest(t, store, vf)
			},
		},
		{
			name: "missing key with data",
			mutate: func(t *testing.T, store *VaultStore) {
				if err := os.Remove(store.KeyFilePath()); err != nil {
					t.Fatalf("Remove key: %v", err)
				}
			},
		},
		{
			name: "corrupt key",
			mutate: func(t *testing.T, store *VaultStore) {
				if err := os.WriteFile(store.KeyFilePath(), []byte("!!!not-a-key!!!"), 0o600); err != nil {
					t.Fatalf("WriteFile corrupt key: %v", err)
				}
			},
		},
		{
			name: "wrong but well-formed key",
			mutate: func(t *testing.T, store *VaultStore) {
				otherKey := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x42}, vaultKeySize)) + "\n"
				if err := os.WriteFile(store.KeyFilePath(), []byte(otherKey), 0o600); err != nil {
					t.Fatalf("WriteFile wrong key: %v", err)
				}
			},
		},
	}

	for _, tc := range mutations {
		t.Run(tc.name, func(t *testing.T) {
			store := setup(t)
			tc.mutate(t, store)
			before, err := os.ReadFile(store.VaultFilePath())
			if err != nil {
				t.Fatalf("ReadFile before: %v", err)
			}
			keyBefore, keyStatErr := os.ReadFile(store.KeyFilePath())

			if _, err := store.Get(ctx, refA); err == nil || errors.Is(err, ErrSecretNotFound) {
				t.Fatalf("Get on damaged vault error = %v, want hard error (not nil / not ErrSecretNotFound)", err)
			}
			if err := store.Put(ctx, refC, []byte("new-value")); err == nil {
				t.Fatal("Put on damaged vault returned nil error, must not overwrite")
			}
			if err := store.Delete(ctx, refA); err == nil {
				t.Fatal("Delete on damaged vault returned nil error")
			}
			if _, err := store.GetLarge(ctx, vaultTestLargeRef(t, "connection-ssh", "c", "password")); err == nil || errors.Is(err, ErrSecretNotFound) {
				t.Fatalf("GetLarge on damaged vault error = %v, want hard error", err)
			}

			after, err := os.ReadFile(store.VaultFilePath())
			if err != nil {
				t.Fatalf("ReadFile after: %v", err)
			}
			if !bytes.Equal(before, after) {
				t.Fatal("damaged vault file was modified by failed operations")
			}
			keyAfter, keyAfterErr := os.ReadFile(store.KeyFilePath())
			if (keyStatErr == nil) != (keyAfterErr == nil) || !bytes.Equal(keyBefore, keyAfter) {
				t.Fatal("key file changed during failed operations on damaged vault")
			}
			assertNoVaultTempFiles(t, store)
		})
	}
}

func TestVaultMissingOrCorruptKeyErrorKinds(t *testing.T) {
	ctx := context.Background()
	ref := vaultTestSmallRef(t, "connection", "conn-1", "password")

	t.Run("missing key keeps vault and does not regenerate", func(t *testing.T) {
		store := vaultTestStore(t, t.TempDir())
		if err := store.Put(ctx, ref, []byte("precious")); err != nil {
			t.Fatalf("Put: %v", err)
		}
		rawKey, err := os.ReadFile(store.KeyFilePath())
		if err != nil {
			t.Fatalf("ReadFile key: %v", err)
		}
		if err := os.Remove(store.KeyFilePath()); err != nil {
			t.Fatalf("Remove key: %v", err)
		}
		before, _ := os.ReadFile(store.VaultFilePath())
		if _, err := store.Get(ctx, ref); !errors.Is(err, ErrVaultKeyMissing) {
			t.Fatalf("Get error = %v, want ErrVaultKeyMissing", err)
		}
		if err := store.Put(ctx, ref, []byte("overwrite")); !errors.Is(err, ErrVaultKeyMissing) {
			t.Fatalf("Put error = %v, want ErrVaultKeyMissing", err)
		}
		if err := store.Delete(ctx, ref); !errors.Is(err, ErrVaultKeyMissing) {
			t.Fatalf("Delete error = %v, want ErrVaultKeyMissing", err)
		}
		if _, err := os.Stat(store.KeyFilePath()); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("key file was silently regenerated (stat err = %v)", err)
		}
		after, _ := os.ReadFile(store.VaultFilePath())
		if !bytes.Equal(before, after) {
			t.Fatal("vault file changed while key missing")
		}
		// 放回原 key 应恢复读取。
		if err := os.WriteFile(store.KeyFilePath(), rawKey, 0o600); err != nil {
			t.Fatalf("restore key: %v", err)
		}
		if got, err := store.Get(ctx, ref); err != nil || string(got) != "precious" {
			t.Fatalf("Get after restoring key = (%q, %v), want precious", got, err)
		}
	})

	t.Run("corrupt key errors without touching vault", func(t *testing.T) {
		store := vaultTestStore(t, t.TempDir())
		if err := store.Put(ctx, ref, []byte("precious")); err != nil {
			t.Fatalf("Put: %v", err)
		}
		before, _ := os.ReadFile(store.VaultFilePath())
		if err := os.WriteFile(store.KeyFilePath(), []byte("not-base64"), 0o600); err != nil {
			t.Fatalf("WriteFile key: %v", err)
		}
		if _, err := store.Get(ctx, ref); !errors.Is(err, ErrVaultKeyInvalid) {
			t.Fatalf("Get error = %v, want ErrVaultKeyInvalid", err)
		}
		if err := store.Put(ctx, ref, []byte("x")); !errors.Is(err, ErrVaultKeyInvalid) {
			t.Fatalf("Put error = %v, want ErrVaultKeyInvalid", err)
		}
		after, _ := os.ReadFile(store.VaultFilePath())
		if !bytes.Equal(before, after) {
			t.Fatal("vault file changed with corrupt key")
		}
	})
}

func TestVaultPermissionsAndDirectoryLayout(t *testing.T) {
	ctx := context.Background()
	store := vaultTestStore(t, t.TempDir())
	if err := store.Put(ctx, vaultTestSmallRef(t, "connection", "conn-1", "password"), []byte("perm-secret")); err != nil {
		t.Fatalf("Put returned error: %v", err)
	}
	dirInfo, err := os.Stat(store.dir)
	if err != nil {
		t.Fatalf("Stat dir: %v", err)
	}
	if !dirInfo.IsDir() {
		t.Fatalf("%q is not a directory", store.dir)
	}
	if filepath.Base(store.dir) != "app-data" {
		t.Fatalf("vault dir base = %q, want app-data", filepath.Base(store.dir))
	}
	keyInfo, err := os.Stat(store.KeyFilePath())
	if err != nil {
		t.Fatalf("Stat key: %v", err)
	}
	vaultInfo, err := os.Stat(store.VaultFilePath())
	if err != nil {
		t.Fatalf("Stat vault: %v", err)
	}
	if runtime.GOOS != "windows" {
		if got := dirInfo.Mode().Perm(); got != 0o700 {
			t.Fatalf("vault dir mode = %o, want 700", got)
		}
		if got := keyInfo.Mode().Perm(); got != 0o600 {
			t.Fatalf("key file mode = %o, want 600", got)
		}
		if got := vaultInfo.Mode().Perm(); got != 0o600 {
			t.Fatalf("vault file mode = %o, want 600", got)
		}
	} else {
		// Windows 无 POSIX 权限位：至少保证文件不是只读且目录存在。
		if keyInfo.Mode().Perm()&0o200 == 0 {
			t.Fatalf("key file unexpectedly read-only on Windows: %v", keyInfo.Mode())
		}
		if vaultInfo.Mode().Perm()&0o200 == 0 {
			t.Fatalf("vault file unexpectedly read-only on Windows: %v", vaultInfo.Mode())
		}
	}

	// vault 中不出现 key 文本，app-data 下只有 key 与 vault（无临时文件）。
	rawVault, _ := os.ReadFile(store.VaultFilePath())
	rawKey, _ := os.ReadFile(store.KeyFilePath())
	if bytes.Contains(rawVault, bytes.TrimSpace(rawKey)) {
		t.Fatal("vault file contains key material")
	}
	entries, err := os.ReadDir(store.dir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	if len(names) != 2 {
		t.Fatalf("app-data entries = %v, want exactly credentials.key and credentials.vault", names)
	}
}

func TestVaultDeleteMissingCreatesNothingAndLastDeletePersists(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	store := vaultTestStore(t, root)
	refA := vaultTestSmallRef(t, "connection", "conn-a", "password")
	refB := vaultTestSmallRef(t, "connection", "conn-b", "password")

	if err := store.Delete(ctx, refA); err != nil {
		t.Fatalf("Delete on fresh vault returned error: %v", err)
	}
	if _, err := os.Stat(store.dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Delete on fresh vault created %q (stat err = %v)", store.dir, err)
	}

	if err := store.Put(ctx, refA, []byte("a")); err != nil {
		t.Fatalf("Put A: %v", err)
	}
	if err := store.Put(ctx, refB, []byte("b")); err != nil {
		t.Fatalf("Put B: %v", err)
	}
	if err := store.Delete(ctx, refA); err != nil {
		t.Fatalf("Delete A: %v", err)
	}
	reopened := vaultTestStore(t, root)
	if _, err := reopened.Get(ctx, refA); !errors.Is(err, ErrSecretNotFound) {
		t.Fatalf("Get deleted A error = %v, want ErrSecretNotFound", err)
	}
	if got, err := reopened.Get(ctx, refB); err != nil || string(got) != "b" {
		t.Fatalf("Get B after deleting A = (%q, %v), want b", got, err)
	}
	if got := len(readVaultFileForTest(t, store).Entries); got != 1 {
		t.Fatalf("vault entries after deleting A = %d, want 1", got)
	}

	if err := reopened.Delete(ctx, refB); err != nil {
		t.Fatalf("Delete B: %v", err)
	}
	third := vaultTestStore(t, root)
	if _, err := third.Get(ctx, refB); !errors.Is(err, ErrSecretNotFound) {
		t.Fatalf("Get deleted B error = %v, want ErrSecretNotFound", err)
	}
	vf := readVaultFileForTest(t, third)
	if vf.Version != 1 || len(vf.Entries) != 0 {
		t.Fatalf("vault after deleting all = version %d, %d entries; want version 1, 0 entries", vf.Version, len(vf.Entries))
	}
	if err := third.Delete(ctx, refB); err != nil {
		t.Fatalf("repeated Delete B returned error: %v", err)
	}
}

func TestVaultEmptyVaultFileAndExistingKeyRecovery(t *testing.T) {
	ctx := context.Background()
	ref := vaultTestSmallRef(t, "connection", "conn-1", "password")

	t.Run("zero byte vault without key allows fresh start", func(t *testing.T) {
		store := vaultTestStore(t, t.TempDir())
		if err := os.MkdirAll(store.dir, 0o700); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		if err := os.WriteFile(store.VaultFilePath(), nil, 0o600); err != nil {
			t.Fatalf("WriteFile empty vault: %v", err)
		}
		if _, err := store.Get(ctx, ref); !errors.Is(err, ErrSecretNotFound) {
			t.Fatalf("Get on zero-byte vault error = %v, want ErrSecretNotFound", err)
		}
		if err := store.Put(ctx, ref, []byte("fresh")); err != nil {
			t.Fatalf("Put on zero-byte vault returned error: %v", err)
		}
		if got, err := store.Get(ctx, ref); err != nil || string(got) != "fresh" {
			t.Fatalf("Get after Put = (%q, %v), want fresh", got, err)
		}
	})

	t.Run("valid empty vault without key generates key on Put", func(t *testing.T) {
		store := vaultTestStore(t, t.TempDir())
		if err := os.MkdirAll(store.dir, 0o700); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		if err := os.WriteFile(store.VaultFilePath(), []byte(`{"version":1,"entries":{}}`), 0o600); err != nil {
			t.Fatalf("WriteFile empty entries: %v", err)
		}
		if _, err := store.Get(ctx, ref); !errors.Is(err, ErrSecretNotFound) {
			t.Fatalf("Get on empty entries error = %v, want ErrSecretNotFound", err)
		}
		if err := store.Delete(ctx, ref); err != nil {
			t.Fatalf("Delete on empty entries returned error: %v", err)
		}
		if _, err := os.Stat(store.KeyFilePath()); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("Delete on empty vault created a key file (stat err = %v)", err)
		}
		if err := store.Put(ctx, ref, []byte("new")); err != nil {
			t.Fatalf("Put on empty entries returned error: %v", err)
		}
	})

	t.Run("existing key with missing vault is preserved", func(t *testing.T) {
		store := vaultTestStore(t, t.TempDir())
		if err := store.Put(ctx, ref, []byte("seed")); err != nil {
			t.Fatalf("Put seed: %v", err)
		}
		keyBefore, err := os.ReadFile(store.KeyFilePath())
		if err != nil {
			t.Fatalf("ReadFile key: %v", err)
		}
		if err := os.Remove(store.VaultFilePath()); err != nil {
			t.Fatalf("Remove vault: %v", err)
		}
		if _, err := store.Get(ctx, ref); !errors.Is(err, ErrSecretNotFound) {
			t.Fatalf("Get with missing vault error = %v, want ErrSecretNotFound", err)
		}
		if err := store.Put(ctx, ref, []byte("new")); err != nil {
			t.Fatalf("Put with missing vault returned error: %v", err)
		}
		keyAfter, err := os.ReadFile(store.KeyFilePath())
		if err != nil {
			t.Fatalf("ReadFile key after: %v", err)
		}
		if !bytes.Equal(keyBefore, keyAfter) {
			t.Fatal("existing key file was replaced when vault was missing")
		}
	})
}

func TestVaultCanceledContext(t *testing.T) {
	store := vaultTestStore(t, t.TempDir())
	ref := vaultTestSmallRef(t, "connection", "conn-1", "password")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := store.Put(ctx, ref, []byte("x")); !errors.Is(err, context.Canceled) {
		t.Fatalf("Put canceled ctx error = %v, want context.Canceled", err)
	}
	if _, err := store.Get(ctx, ref); !errors.Is(err, context.Canceled) {
		t.Fatalf("Get canceled ctx error = %v, want context.Canceled", err)
	}
	if err := store.Delete(ctx, ref); !errors.Is(err, context.Canceled) {
		t.Fatalf("Delete canceled ctx error = %v, want context.Canceled", err)
	}
	if _, err := os.Stat(store.dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("canceled operations created vault dir (stat err = %v)", err)
	}
}

func TestVaultConcurrentPutGetDeleteAcrossStoreInstances(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()

	const keys = 16
	errCh := make(chan error, 256)
	var wg sync.WaitGroup

	// 并发 Put：每个 goroutine 使用各自 new 出来的 store 实例写同一个数据目录。
	for i := 0; i < keys; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			store, err := NewVaultStore(root)
			if err != nil {
				errCh <- err
				return
			}
			owner := fmt.Sprintf("conn-%02d", i)
			sref, err := NewSecretRef("connection", owner, "password")
			if err != nil {
				errCh <- err
				return
			}
			if err := store.Put(ctx, sref, []byte(fmt.Sprintf("small-%02d-密码", i))); err != nil {
				errCh <- fmt.Errorf("Put %s: %w", owner, err)
				return
			}
			lref, err := NewLargeRef("connection-ssh", owner, "privateKey")
			if err != nil {
				errCh <- err
				return
			}
			lval := bytes.Repeat([]byte{byte(i), 0xa5}, 512)
			if err := store.PutLarge(ctx, lref, lval); err != nil {
				errCh <- fmt.Errorf("PutLarge %s: %w", owner, err)
				return
			}
			got, err := store.Get(ctx, sref)
			if err != nil || string(got) != fmt.Sprintf("small-%02d-密码", i) {
				errCh <- fmt.Errorf("Get %s = (%q, %v)", owner, got, err)
				return
			}
			lgot, err := store.GetLarge(ctx, lref)
			if err != nil || !bytes.Equal(lgot, lval) {
				errCh <- fmt.Errorf("GetLarge %s = (%d bytes, %v)", owner, len(lgot), err)
			}
		}(i)
	}
	wg.Wait()

	// 全部写入必须保留（没有并发 Put 互相覆盖丢更新）。
	verifier := vaultTestStore(t, root)
	for i := 0; i < keys; i++ {
		owner := fmt.Sprintf("conn-%02d", i)
		sref := vaultTestSmallRef(t, "connection", owner, "password")
		if got, err := verifier.Get(ctx, sref); err != nil || string(got) != fmt.Sprintf("small-%02d-密码", i) {
			t.Fatalf("final Get %s = (%q, %v), want small-%02d-密码", owner, got, err, i)
		}
		lref := vaultTestLargeRef(t, "connection-ssh", owner, "privateKey")
		want := bytes.Repeat([]byte{byte(i), 0xa5}, 512)
		if got, err := verifier.GetLarge(ctx, lref); err != nil || !bytes.Equal(got, want) {
			t.Fatalf("final GetLarge %s = (%d bytes, %v), want %d bytes", owner, len(got), err, len(want))
		}
	}

	// 并发删除偶数 key，同时并发读取奇数 key；随后校验结果。
	for i := 0; i < keys; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			store, err := NewVaultStore(root)
			if err != nil {
				errCh <- err
				return
			}
			owner := fmt.Sprintf("conn-%02d", i)
			if i%2 == 0 {
				sref, _ := NewSecretRef("connection", owner, "password")
				lref, _ := NewLargeRef("connection-ssh", owner, "privateKey")
				if err := store.Delete(ctx, sref); err != nil {
					errCh <- fmt.Errorf("Delete %s: %w", owner, err)
				}
				if err := store.DeleteLarge(ctx, lref); err != nil {
					errCh <- fmt.Errorf("DeleteLarge %s: %w", owner, err)
				}
				return
			}
			sref, _ := NewSecretRef("connection", owner, "password")
			if got, err := store.Get(ctx, sref); err != nil || string(got) != fmt.Sprintf("small-%02d-密码", i) {
				errCh <- fmt.Errorf("concurrent Get %s = (%q, %v)", owner, got, err)
			}
		}(i)
	}
	wg.Wait()

	finalStore := vaultTestStore(t, root)
	for i := 0; i < keys; i++ {
		owner := fmt.Sprintf("conn-%02d", i)
		sref := vaultTestSmallRef(t, "connection", owner, "password")
		lref := vaultTestLargeRef(t, "connection-ssh", owner, "privateKey")
		if i%2 == 0 {
			if _, err := finalStore.Get(ctx, sref); !errors.Is(err, ErrSecretNotFound) {
				t.Fatalf("Get deleted %s error = %v, want ErrSecretNotFound", owner, err)
			}
			if _, err := finalStore.GetLarge(ctx, lref); !errors.Is(err, ErrSecretNotFound) {
				t.Fatalf("GetLarge deleted %s error = %v, want ErrSecretNotFound", owner, err)
			}
			continue
		}
		if got, err := finalStore.Get(ctx, sref); err != nil || string(got) != fmt.Sprintf("small-%02d-密码", i) {
			t.Fatalf("remaining Get %s = (%q, %v), want value intact", owner, got, err)
		}
		if got, err := finalStore.GetLarge(ctx, lref); err != nil || len(got) != 1024 {
			t.Fatalf("remaining GetLarge %s = (%d bytes, %v), want 1024 bytes intact", owner, len(got), err)
		}
	}

	// 混合 Put/Get/Delete 短生命周期 key，验证不丢更新、不留孤儿。
	const workers = 8
	const rounds = 4
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			store, err := NewVaultStore(root)
			if err != nil {
				errCh <- err
				return
			}
			for r := 0; r < rounds; r++ {
				owner := fmt.Sprintf("tmp-%d-%d", w, r)
				ref, _ := NewSecretRef("connection", owner, "token")
				value := []byte(fmt.Sprintf("value-%d-%d", w, r))
				if err := store.Put(ctx, ref, value); err != nil {
					errCh <- fmt.Errorf("ephemeral Put %s: %w", owner, err)
					continue
				}
				got, err := store.Get(ctx, ref)
				if err != nil || !bytes.Equal(got, value) {
					errCh <- fmt.Errorf("ephemeral Get %s = (%q, %v)", owner, got, err)
				}
				if err := store.Delete(ctx, ref); err != nil {
					errCh <- fmt.Errorf("ephemeral Delete %s: %w", owner, err)
				}
			}
		}(w)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent vault operation failed: %v", err)
	}
	for w := 0; w < workers; w++ {
		for r := 0; r < rounds; r++ {
			ref := vaultTestSmallRef(t, "connection", fmt.Sprintf("tmp-%d-%d", w, r), "token")
			if _, err := finalStore.Get(ctx, ref); !errors.Is(err, ErrSecretNotFound) {
				t.Fatalf("ephemeral ref %v still present after delete: %v", ref, err)
			}
		}
	}
	assertNoVaultTempFiles(t, finalStore)
}
