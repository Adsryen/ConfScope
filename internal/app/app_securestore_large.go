package app

import (
	"bytes"
	"context"
	"errors"
	"fmt"

	"confscope/internal/securestore"
)

// 大 secret（SSH 私钥 / 密码 / passphrase）的自管应用凭据库绑定。
//
// 与 SmallSecret 系列共用同一个自管 vault：<DataRoot>/app-data/credentials.vault。
// 小凭据和大凭据按 kind（small / large）与各自 namespace 分隔存储，互不冲突。
// 主数据 JSON 里只存指针（LargeSecretRef + storage=app-vault），值本身不落主数据。
// 旧平台凭据库（Windows DPAPI 文件 / Keychain / Secret Service）只在 vault 查无
// 条目时做一次 best-effort 兼容读取，并在成功写入 vault 后不再参与正常路径。

// LargeSecretRef 是前端传入的大 secret 凭据库引用。
type LargeSecretRef struct {
	Namespace string `json:"namespace"`
	OwnerID   string `json:"ownerId"`
	Field     string `json:"field"`
}

// LargeSecretWriteResult 是大 secret 写入的非敏感摘要。
type LargeSecretWriteResult struct {
	Ref       LargeSecretRef `json:"ref"`
	Storage   string         `json:"storage"`
	ValueSize int            `json:"valueSize"`
	Verified  bool           `json:"verified"`
}

// largeSecretDataDir 返回运行数据根（自管凭据库位于 <DataRoot>/app-data/）。
// 小凭据与大凭据都使用这一个数据根，避免出现两种数据根。
func largeSecretDataDir() (string, error) {
	layout, err := currentRuntimeLayout()
	if err != nil {
		return "", err
	}
	return layout.DataRoot, nil
}

// newPlatformLargeSecretStore 返回自管应用凭据库（历史名称保留，便于调用方/测试沿用）。
func newPlatformLargeSecretStore() (securestore.LargeStore, error) {
	return newVaultStore()
}

// WriteLargeSecret 将大 secret 写入自管应用凭据库，并验证读回结果。
func (a *App) WriteLargeSecret(ref LargeSecretRef, value string) (result LargeSecretWriteResult, err error) {
	detail := map[string]any{"namespace": ref.Namespace, "ownerId": ref.OwnerID, "field": ref.Field}
	store, storeErr := newPlatformLargeSecretStore()
	if storeErr != nil {
		appendOperationalAudit("secret_write_large", "写入大凭据失败", "failure", storeErr.Error(), detail)
		return LargeSecretWriteResult{}, storeErr
	}
	result, err = runWriteLargeSecret(appContext(a), store, ref, value)
	if err != nil {
		appendOperationalAudit("secret_write_large", "写入大凭据失败", "failure", err.Error(), detail)
	} else {
		detail["valueSize"] = len(value)
		appendOperationalAudit("secret_write_large", "写入大凭据", "success", "", detail)
	}
	return result, err
}

// ReadLargeSecret 从自管应用凭据库读取大 secret。
// 仅当 vault 查无条目时，才 best-effort 尝试旧平台大凭据库一次并写回 vault。
func (a *App) ReadLargeSecret(ref LargeSecretRef) (string, error) {
	store, err := newPlatformLargeSecretStore()
	if err != nil {
		return "", err
	}
	return readLargeSecretWithLegacy(appContext(a), store, openLegacyLargeStore, ref)
}

// DeleteLargeSecret 从自管应用凭据库删除大 secret（幂等），并 best-effort 清理旧平台条目。
func (a *App) DeleteLargeSecret(ref LargeSecretRef) (err error) {
	detail := map[string]any{"namespace": ref.Namespace, "ownerId": ref.OwnerID, "field": ref.Field}
	store, storeErr := newPlatformLargeSecretStore()
	if storeErr != nil {
		appendOperationalAudit("secret_delete_large", "删除大凭据失败", "failure", storeErr.Error(), detail)
		return storeErr
	}
	err = deleteLargeSecretWithLegacy(appContext(a), store, openLegacyLargeStore, ref)
	if err != nil {
		appendOperationalAudit("secret_delete_large", "删除大凭据失败", "failure", err.Error(), detail)
	} else {
		appendOperationalAudit("secret_delete_large", "删除大凭据", "success", "", detail)
	}
	return err
}

func runWriteLargeSecret(
	ctx context.Context,
	store securestore.LargeStore,
	ref LargeSecretRef,
	value string,
) (LargeSecretWriteResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	largeRef, err := securestore.NewLargeRef(ref.Namespace, ref.OwnerID, ref.Field)
	if err != nil {
		return LargeSecretWriteResult{}, err
	}
	secretValue := []byte(value)
	result := LargeSecretWriteResult{
		Ref:       ref,
		Storage:   store.StorageKind(),
		ValueSize: len(secretValue),
	}

	if err := store.PutLarge(ctx, largeRef, secretValue); err != nil {
		return result, enrichLargeSecretError(err, len(secretValue))
	}
	got, err := store.GetLarge(ctx, largeRef)
	if err != nil {
		_ = store.DeleteLarge(context.Background(), largeRef)
		return result, err
	}
	if !bytes.Equal(got, secretValue) {
		_ = store.DeleteLarge(context.Background(), largeRef)
		return result, fmt.Errorf("验证应用凭据读回失败: %w", securestore.ErrSecretVerifyFailed)
	}
	result.Verified = true
	return result, nil
}

func runReadLargeSecret(ctx context.Context, store securestore.LargeStore, ref LargeSecretRef) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	largeRef, err := securestore.NewLargeRef(ref.Namespace, ref.OwnerID, ref.Field)
	if err != nil {
		return "", err
	}
	value, err := store.GetLarge(ctx, largeRef)
	if err != nil {
		return "", err
	}
	return string(value), nil
}

func runDeleteLargeSecret(ctx context.Context, store securestore.LargeStore, ref LargeSecretRef) error {
	if ctx == nil {
		ctx = context.Background()
	}
	largeRef, err := securestore.NewLargeRef(ref.Namespace, ref.OwnerID, ref.Field)
	if err != nil {
		return err
	}
	return store.DeleteLarge(ctx, largeRef)
}

// readLargeSecretWithLegacy 读 vault；只有明确 ErrSecretNotFound 才尝试旧平台库一次。
// vault 损坏/密钥错误等异常必须原样返回，绝不回退掩盖。
func readLargeSecretWithLegacy(
	ctx context.Context,
	primary securestore.LargeStore,
	openLegacy func() (securestore.LargeStore, error),
	ref LargeSecretRef,
) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	largeRef, err := securestore.NewLargeRef(ref.Namespace, ref.OwnerID, ref.Field)
	if err != nil {
		return "", err
	}
	value, err := primary.GetLarge(ctx, largeRef)
	if err == nil {
		return string(value), nil
	}
	if !errors.Is(err, securestore.ErrSecretNotFound) || openLegacy == nil {
		return "", err
	}
	legacyValue, ok := safeLegacyLargeGet(ctx, openLegacy, largeRef)
	if !ok {
		return "", err
	}
	// 迁移回写自管 vault；失败不影响本次读取（下次再试）。
	_ = primary.PutLarge(ctx, largeRef, legacyValue)
	return string(legacyValue), nil
}

// deleteLargeSecretWithLegacy 先删 vault（错误照常返回），再 best-effort 删旧平台条目。
func deleteLargeSecretWithLegacy(
	ctx context.Context,
	primary securestore.LargeStore,
	openLegacy func() (securestore.LargeStore, error),
	ref LargeSecretRef,
) error {
	if ctx == nil {
		ctx = context.Background()
	}
	largeRef, err := securestore.NewLargeRef(ref.Namespace, ref.OwnerID, ref.Field)
	if err != nil {
		return err
	}
	primaryErr := primary.DeleteLarge(ctx, largeRef)
	if openLegacy != nil {
		safeLegacyLargeDelete(ctx, openLegacy, largeRef)
	}
	return primaryErr
}

// safeLegacyLargeGet 吞掉旧平台库的所有错误/panic，只返回是否读到值。
func safeLegacyLargeGet(
	ctx context.Context,
	openLegacy func() (securestore.LargeStore, error),
	ref securestore.LargeRef,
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
	value, err = store.GetLarge(ctx, ref)
	if err != nil {
		return nil, false
	}
	return append([]byte(nil), value...), true
}

func safeLegacyLargeDelete(
	ctx context.Context,
	openLegacy func() (securestore.LargeStore, error),
	ref securestore.LargeRef,
) {
	defer func() { _ = recover() }()
	store, err := openLegacy()
	if err != nil || store == nil {
		return
	}
	_ = store.DeleteLarge(ctx, ref)
}

// enrichLargeSecretError 把超限错误折成前端可原地显示的中文口径。
func enrichLargeSecretError(err error, valueSize int) error {
	if errors.Is(err, securestore.ErrSecretTooLarge) {
		return fmt.Errorf("%w: 凭据长度 %d 字节，超过大凭据单条上限 %d 字节，未迁移，明文保留原样",
			securestore.ErrSecretTooLarge, valueSize, securestore.MaxLargeSecretSize)
	}
	return err
}
