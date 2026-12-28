package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"

	"confscope/internal/securestore"
)

// SecureSecretRef 是前端传入的凭据库引用（逻辑 ref，不是 OS 目标名）。
type SecureSecretRef struct {
	Namespace string `json:"namespace"`
	OwnerID   string `json:"ownerId"`
	Field     string `json:"field"`
}

// SecureSecretWriteResult 是真实凭据写入的非敏感摘要。
type SecureSecretWriteResult struct {
	Ref        SecureSecretRef `json:"ref"`
	TargetName string          `json:"targetName"`
	ValueSize  int             `json:"valueSize"`
	Verified   bool            `json:"verified"`
}

// CredentialStorePoCResult 是凭据库最小 PoC 的非敏感执行摘要。
type CredentialStorePoCResult struct {
	OK         bool   `json:"ok"`
	TargetName string `json:"targetName"`
	ReadBackOK bool   `json:"readBackOk"`
	Deleted    bool   `json:"deleted"`
	ValueSize  int    `json:"valueSize"`
}

// 旧平台凭据库只用于「vault 查无条目时的一次性兼容读取/删除」，
// 不再参与正常读写，也不是事实源。测试可替换这两个工厂做注入。
var (
	openLegacySmallStore = func() (securestore.Store, error) {
		return securestore.NewCredentialManagerStore(), nil
	}
	openLegacyLargeStore = func() (securestore.LargeStore, error) {
		dataRoot, err := largeSecretDataDir()
		if err != nil {
			return nil, err
		}
		return securestore.NewLargeStore(dataRoot)
	}
)

// newVaultStore 按当前运行数据根打开自管凭据库（<DataRoot>/app-data/credentials.vault）。
// 小凭据与大凭据共用同一个数据根与同一个 vault 文件。
func newVaultStore() (*securestore.VaultStore, error) {
	dataRoot, err := largeSecretDataDir()
	if err != nil {
		return nil, err
	}
	return securestore.NewVaultStore(dataRoot)
}

// WriteSecureSecret 将真实小凭据写入自管应用凭据库，并验证读回结果。
func (a *App) WriteSecureSecret(ref SecureSecretRef, value string) (result SecureSecretWriteResult, err error) {
	store, storeErr := newVaultStore()
	detail := map[string]any{"namespace": ref.Namespace, "ownerId": ref.OwnerID, "field": ref.Field}
	if storeErr != nil {
		appendOperationalAudit("secret_write", "写入应用凭据库失败", "failure", storeErr.Error(), detail)
		return SecureSecretWriteResult{}, storeErr
	}
	result, err = runWriteSecureSecret(appContext(a), store, ref, value)
	if err != nil {
		appendOperationalAudit("secret_write", "写入应用凭据库失败", "failure", err.Error(), detail)
	} else {
		detail["valueSize"] = len(value)
		appendOperationalAudit("secret_write", "写入应用凭据库", "success", "", detail)
	}
	return result, err
}

// ReadSecureSecret 从自管应用凭据库读取真实小凭据。
// 仅当 vault 查无条目时，才 best-effort 尝试旧平台凭据库一次并写回 vault。
func (a *App) ReadSecureSecret(ref SecureSecretRef) (string, error) {
	store, err := newVaultStore()
	if err != nil {
		return "", err
	}
	return readSecureSecretWithLegacy(appContext(a), store, openLegacySmallStore, ref)
}

// DeleteSecureSecret 从自管应用凭据库删除真实小凭据，并 best-effort 清理旧平台条目。
func (a *App) DeleteSecureSecret(ref SecureSecretRef) (err error) {
	detail := map[string]any{"namespace": ref.Namespace, "ownerId": ref.OwnerID, "field": ref.Field}
	store, storeErr := newVaultStore()
	if storeErr != nil {
		appendOperationalAudit("secret_delete", "删除应用凭据库凭据失败", "failure", storeErr.Error(), detail)
		return storeErr
	}
	err = deleteSecureSecretWithLegacy(appContext(a), store, openLegacySmallStore, ref)
	if err != nil {
		appendOperationalAudit("secret_delete", "删除应用凭据库凭据失败", "failure", err.Error(), detail)
	} else {
		appendOperationalAudit("secret_delete", "删除应用凭据库凭据", "success", "", detail)
	}
	return err
}

// RunCredentialStorePoC 运行应用凭据库最小 PoC。
//
// 该绑定只写入 ConfScope/poc/<run-id> 测试凭据（自管 vault 内），成功后立即删除；
// 它不读取、迁移或修改任何真实连接、SSH、WebDAV 凭据，也不触碰操作系统凭据库。
func (a *App) RunCredentialStorePoC(runID string) (CredentialStorePoCResult, error) {
	store, err := newVaultStore()
	if err != nil {
		return CredentialStorePoCResult{}, err
	}
	return runCredentialStorePoC(appContext(a), store, runID)
}

func appContext(a *App) context.Context {
	if a != nil && a.ctx != nil {
		return a.ctx
	}
	return context.Background()
}

func toSecureStoreRef(ref SecureSecretRef) (securestore.SecretRef, error) {
	return securestore.NewSecretRef(ref.Namespace, ref.OwnerID, ref.Field)
}

func runWriteSecureSecret(
	ctx context.Context,
	store securestore.Store,
	ref SecureSecretRef,
	value string,
) (SecureSecretWriteResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	secretRef, err := toSecureStoreRef(ref)
	if err != nil {
		return SecureSecretWriteResult{}, err
	}
	secretValue := []byte(value)
	result := SecureSecretWriteResult{
		Ref:        ref,
		TargetName: secretRef.TargetName(),
		ValueSize:  len(secretValue),
	}

	if err := store.Put(ctx, secretRef, secretValue); err != nil {
		if errors.Is(err, securestore.ErrSecretTooLarge) {
			return result, fmt.Errorf("%w: 凭据长度 %d 字节，超过应用凭据库单项上限 %d 字节，未迁移，明文保留原样",
				securestore.ErrSecretTooLarge, len(secretValue), securestore.MaxCredentialBlobSize)
		}
		return result, err
	}
	got, err := store.Get(ctx, secretRef)
	if err != nil {
		_ = store.Delete(context.Background(), secretRef)
		return result, err
	}
	if !bytes.Equal(got, secretValue) {
		_ = store.Delete(context.Background(), secretRef)
		return result, fmt.Errorf("验证应用凭据读回失败: %w", securestore.ErrSecretVerifyFailed)
	}
	result.Verified = true
	return result, nil
}

func runReadSecureSecret(ctx context.Context, store securestore.Store, ref SecureSecretRef) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	secretRef, err := toSecureStoreRef(ref)
	if err != nil {
		return "", err
	}
	value, err := store.Get(ctx, secretRef)
	if err != nil {
		return "", err
	}
	return string(value), nil
}

func runDeleteSecureSecret(ctx context.Context, store securestore.Store, ref SecureSecretRef) error {
	if ctx == nil {
		ctx = context.Background()
	}
	secretRef, err := toSecureStoreRef(ref)
	if err != nil {
		return err
	}
	return store.Delete(ctx, secretRef)
}

// readSecureSecretWithLegacy 读 vault；只有明确 ErrSecretNotFound 才尝试旧平台库一次。
// vault 损坏/密钥错误等异常必须原样返回，绝不回退掩盖。
func readSecureSecretWithLegacy(
	ctx context.Context,
	primary securestore.Store,
	openLegacy func() (securestore.Store, error),
	ref SecureSecretRef,
) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	secretRef, err := toSecureStoreRef(ref)
	if err != nil {
		return "", err
	}
	value, err := primary.Get(ctx, secretRef)
	if err == nil {
		return string(value), nil
	}
	if !errors.Is(err, securestore.ErrSecretNotFound) || openLegacy == nil {
		return "", err
	}
	legacyValue, ok := safeLegacySecretGet(ctx, openLegacy, secretRef)
	if !ok {
		return "", err
	}
	// 迁移回写自管 vault；失败不影响本次读取（下次再试）。
	_ = primary.Put(ctx, secretRef, legacyValue)
	return string(legacyValue), nil
}

// deleteSecureSecretWithLegacy 先删 vault（错误照常返回），再 best-effort 删旧平台条目。
func deleteSecureSecretWithLegacy(
	ctx context.Context,
	primary securestore.Store,
	openLegacy func() (securestore.Store, error),
	ref SecureSecretRef,
) error {
	if ctx == nil {
		ctx = context.Background()
	}
	secretRef, err := toSecureStoreRef(ref)
	if err != nil {
		return err
	}
	primaryErr := primary.Delete(ctx, secretRef)
	if openLegacy != nil {
		safeLegacySecretDelete(ctx, openLegacy, secretRef)
	}
	return primaryErr
}

// safeLegacySecretGet 吞掉旧平台库的所有错误/panic，只返回是否读到值。
func safeLegacySecretGet(
	ctx context.Context,
	openLegacy func() (securestore.Store, error),
	ref securestore.SecretRef,
) (value []byte, ok bool) {
	defer func() {
		if recover() != nil {
			value, ok = nil, false
		}
	}()
	store, err := openLegacy()
	if err != nil || store == nil {
		return nil, false
	}
	value, err = store.Get(ctx, ref)
	if err != nil {
		return nil, false
	}
	return append([]byte(nil), value...), true
}

func safeLegacySecretDelete(
	ctx context.Context,
	openLegacy func() (securestore.Store, error),
	ref securestore.SecretRef,
) {
	defer func() { _ = recover() }()
	store, err := openLegacy()
	if err != nil || store == nil {
		return
	}
	_ = store.Delete(ctx, ref)
}

func runCredentialStorePoC(ctx context.Context, store securestore.Store, runID string) (CredentialStorePoCResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	ref, err := securestore.NewSecretRef("poc", runID, "")
	if err != nil {
		return CredentialStorePoCResult{}, err
	}
	result := CredentialStorePoCResult{TargetName: ref.TargetName()}
	value, err := randomPoCSecret()
	if err != nil {
		return CredentialStorePoCResult{}, err
	}
	result.ValueSize = len(value)

	cleanup := func() {
		_ = store.Delete(context.Background(), ref)
	}

	if err := store.Put(ctx, ref, value); err != nil {
		return result, err
	}
	defer cleanup()

	got, err := store.Get(ctx, ref)
	if err != nil {
		return result, err
	}
	result.ReadBackOK = bytes.Equal(got, value)
	if !result.ReadBackOK {
		return result, fmt.Errorf("验证应用凭据读回失败: %w", securestore.ErrSecretVerifyFailed)
	}

	if err := store.Delete(ctx, ref); err != nil {
		return result, err
	}
	if _, err := store.Get(ctx, ref); err == nil {
		return result, fmt.Errorf("验证应用凭据删除失败: %w", securestore.ErrSecretVerifyFailed)
	} else if !errors.Is(err, securestore.ErrSecretNotFound) {
		return result, fmt.Errorf("验证应用凭据删除失败: %w", err)
	}
	result.Deleted = true
	result.OK = true
	return result, nil
}

func randomPoCSecret() ([]byte, error) {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return nil, fmt.Errorf("生成凭据 PoC 随机值失败: %w", err)
	}
	return []byte("secret-" + hex.EncodeToString(buf[:])), nil
}
