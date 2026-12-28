package securestore

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// 自管本地加密凭据库（App Vault）。
//
// 设计目标：不再依赖操作系统凭据库作为唯一事实源，凭据随数据目录/备份一起
// 迁移。数据落在：
//
//	<DataRoot>/app-data/credentials.key   —— base64 编码的 32 字节随机主密钥
//	<DataRoot>/app-data/credentials.vault —— version 1 的 JSON，条目逐个 AES-256-GCM 加密
//
// 安全边界（务必如实告知用户）：
//   - 密钥与密文放在同一数据目录，属于「本机随机密钥自动解锁」：能读到数据目录的
//     本机用户/进程可以同时读到 key 并解密；它防的是明文意外泄漏/云同步/备份泄露，
//     不是抗同机攻击者的硬件级隔离。
//   - credentials.key 不应随主数据备份 payload 外发；随目录整体迁移时两者必须一起带走。
//
// 并发：同一进程内所有 VaultStore 实例通过包级互斥锁串行化「读-改-写」，
// 避免每次 App 调用 new 一个 store 时并发 Put 丢更新。跨进程并发写未做文件锁，
// 同一数据目录应只由一个 ConfScope 进程写入。

const (
	// VaultStorageKind 是自管应用凭据库的 storage 标识（前端指针记录用）。
	VaultStorageKind = "app-vault"

	vaultDirName     = "app-data"
	vaultFileName    = "credentials.vault"
	vaultKeyFileName = "credentials.key"

	vaultVersion = 1

	vaultKindSmall = "small"
	vaultKindLarge = "large"

	vaultAADPrefix = "confscope-vault-v1"

	vaultKeySize = 32
)

var (
	// ErrVaultCorrupt 表示凭据库文件结构损坏、条目校验失败或无法解密。
	// 返回该错误时原文件保持原样，不会被当成空库覆盖。
	ErrVaultCorrupt = errors.New("credential vault is corrupt")
	// ErrVaultKeyMissing 表示凭据库里有数据但密钥文件缺失。
	ErrVaultKeyMissing = errors.New("credential vault key is missing")
	// ErrVaultKeyInvalid 表示密钥文件损坏或内容不是合法的 32 字节 base64 密钥。
	ErrVaultKeyInvalid = errors.New("credential vault key is invalid")
)

// vaultProcessMu 串行化本进程内所有凭据库操作（含读-改-写全程）。
// 使用单把包级互斥锁而不是按路径分锁：路径别名（大小写、相对路径）不会造成
// 两把锁指向同一文件而丢更新；凭据操作频率低、单条最大 1MiB，代价可接受。
var vaultProcessMu sync.Mutex

type vaultEntry struct {
	Nonce      string `json:"nonce"`
	Ciphertext string `json:"ciphertext"`
}

type vaultFile struct {
	Version int                   `json:"version"`
	Entries map[string]vaultEntry `json:"entries"`
}

// VaultStore 是跨平台的自管加密凭据库，同时实现 Store 与 LargeStore。
type VaultStore struct {
	dataRoot  string
	dir       string
	vaultPath string
	keyPath   string
}

var (
	_ Store      = (*VaultStore)(nil)
	_ LargeStore = (*VaultStore)(nil)
)

// NewVaultStore 在 dataRoot 下创建凭据库句柄（不立即创建任何文件）。
// 实际文件为 <dataRoot>/app-data/credentials.key 与 credentials.vault。
func NewVaultStore(dataRoot string) (*VaultStore, error) {
	root := strings.TrimSpace(dataRoot)
	if root == "" || filepath.Clean(root) == "." {
		return nil, errors.New("应用凭据库需要数据根目录")
	}
	absRoot, err := filepath.Abs(filepath.Clean(root))
	if err != nil {
		return nil, fmt.Errorf("解析应用凭据库数据根失败: %w", err)
	}
	dir := filepath.Join(absRoot, vaultDirName)
	return &VaultStore{
		dataRoot:  absRoot,
		dir:       dir,
		vaultPath: filepath.Join(dir, vaultFileName),
		keyPath:   filepath.Join(dir, vaultKeyFileName),
	}, nil
}

// StorageKind 返回 "app-vault"。
func (s *VaultStore) StorageKind() string {
	return VaultStorageKind
}

// VaultFilePath 返回凭据库文件的绝对路径（诊断/测试用，不含密钥内容）。
func (s *VaultStore) VaultFilePath() string { return s.vaultPath }

// KeyFilePath 返回密钥文件的绝对路径（诊断/测试用，不含密钥内容）。
func (s *VaultStore) KeyFilePath() string { return s.keyPath }

// Put 写入（或覆盖）一条小凭据。
func (s *VaultStore) Put(ctx context.Context, ref SecretRef, value []byte) error {
	if err := validateVaultSecretRef(ref); err != nil {
		return err
	}
	if err := ValidateSecretValue(value); err != nil {
		return err
	}
	if err := vaultContextErr(ctx); err != nil {
		return err
	}

	vaultProcessMu.Lock()
	defer vaultProcessMu.Unlock()
	if err := vaultContextErr(ctx); err != nil {
		return err
	}
	return s.putLocked(vaultKindSmall, ref.Namespace, ref.OwnerID, ref.Field, value)
}

// Get 读取一条小凭据；不存在返回 ErrSecretNotFound 的包装错误。
func (s *VaultStore) Get(ctx context.Context, ref SecretRef) ([]byte, error) {
	if err := validateVaultSecretRef(ref); err != nil {
		return nil, err
	}
	if err := vaultContextErr(ctx); err != nil {
		return nil, err
	}

	vaultProcessMu.Lock()
	defer vaultProcessMu.Unlock()
	if err := vaultContextErr(ctx); err != nil {
		return nil, err
	}
	return s.getLocked(vaultKindSmall, ref.Namespace, ref.OwnerID, ref.Field)
}

// Delete 删除一条小凭据（幂等）。
func (s *VaultStore) Delete(ctx context.Context, ref SecretRef) error {
	if err := validateVaultSecretRef(ref); err != nil {
		return err
	}
	if err := vaultContextErr(ctx); err != nil {
		return err
	}

	vaultProcessMu.Lock()
	defer vaultProcessMu.Unlock()
	if err := vaultContextErr(ctx); err != nil {
		return err
	}
	return s.deleteLocked(vaultKindSmall, ref.Namespace, ref.OwnerID, ref.Field)
}

// PutLarge 写入（或覆盖）一条大凭据。
func (s *VaultStore) PutLarge(ctx context.Context, ref LargeRef, value []byte) error {
	if err := validateVaultLargeRef(ref); err != nil {
		return err
	}
	if err := ValidateLargeSecretValue(value); err != nil {
		return err
	}
	if err := vaultContextErr(ctx); err != nil {
		return err
	}

	vaultProcessMu.Lock()
	defer vaultProcessMu.Unlock()
	if err := vaultContextErr(ctx); err != nil {
		return err
	}
	return s.putLocked(vaultKindLarge, ref.Namespace, ref.OwnerID, ref.Field, value)
}

// GetLarge 读取一条大凭据；不存在返回 ErrSecretNotFound 的包装错误。
func (s *VaultStore) GetLarge(ctx context.Context, ref LargeRef) ([]byte, error) {
	if err := validateVaultLargeRef(ref); err != nil {
		return nil, err
	}
	if err := vaultContextErr(ctx); err != nil {
		return nil, err
	}

	vaultProcessMu.Lock()
	defer vaultProcessMu.Unlock()
	if err := vaultContextErr(ctx); err != nil {
		return nil, err
	}
	return s.getLocked(vaultKindLarge, ref.Namespace, ref.OwnerID, ref.Field)
}

// DeleteLarge 删除一条大凭据（幂等）。
func (s *VaultStore) DeleteLarge(ctx context.Context, ref LargeRef) error {
	if err := validateVaultLargeRef(ref); err != nil {
		return err
	}
	if err := vaultContextErr(ctx); err != nil {
		return err
	}

	vaultProcessMu.Lock()
	defer vaultProcessMu.Unlock()
	if err := vaultContextErr(ctx); err != nil {
		return err
	}
	return s.deleteLocked(vaultKindLarge, ref.Namespace, ref.OwnerID, ref.Field)
}

// openedVault 是一次加锁读取后的内存视图。
type openedVault struct {
	key   []byte // nil 表示密钥文件缺失且库内无条目
	file  vaultFile
	exist bool // vault 文件是否有非空内容
}

func validateVaultSecretRef(ref SecretRef) error {
	if !validPart(ref.Namespace) {
		return fmt.Errorf("%w: namespace", ErrInvalidSecretRef)
	}
	if !validPart(ref.OwnerID) {
		return fmt.Errorf("%w: ownerID", ErrInvalidSecretRef)
	}
	if ref.Field != "" && !validPart(ref.Field) {
		return fmt.Errorf("%w: field", ErrInvalidSecretRef)
	}
	return nil
}

func validateVaultLargeRef(ref LargeRef) error {
	checked, err := NewLargeRef(ref.Namespace, ref.OwnerID, ref.Field)
	if err != nil {
		return err
	}
	if checked != ref {
		return fmt.Errorf("%w: 大凭据引用必须是不含首尾空白的规范形式", ErrInvalidSecretRef)
	}
	return nil
}

func vaultContextErr(ctx context.Context) error {
	if ctx == nil {
		return nil
	}
	return ctx.Err()
}

func vaultMapKey(kind, namespace, ownerID, field string) string {
	return strings.Join([]string{kind, namespace, ownerID, field}, "\x00")
}

func splitVaultMapKey(mapKey string) (kind, namespace, ownerID, field string, ok bool) {
	parts := strings.Split(mapKey, "\x00")
	if len(parts) != 4 {
		return "", "", "", "", false
	}
	kind, namespace, ownerID, field = parts[0], parts[1], parts[2], parts[3]
	switch kind {
	case vaultKindSmall:
		if validateVaultSecretRef(SecretRef{Namespace: namespace, OwnerID: ownerID, Field: field}) != nil {
			return "", "", "", "", false
		}
	case vaultKindLarge:
		if validateVaultLargeRef(LargeRef{Namespace: namespace, OwnerID: ownerID, Field: field}) != nil {
			return "", "", "", "", false
		}
	default:
		return "", "", "", "", false
	}
	return kind, namespace, ownerID, field, true
}

func vaultAAD(kind, namespace, ownerID, field string) []byte {
	return []byte(vaultAADPrefix + "|" + kind + "|" + namespace + "|" + ownerID + "|" + field)
}

func vaultEntryLabel(kind, namespace, ownerID, field string) string {
	return kind + "/" + namespace + "/" + ownerID + "/" + field
}

// loadLocked 读取并解析 vault 与 key，必须持有 vaultProcessMu。
// 任何结构损坏、版本不符、密钥损坏都会返回错误；不把损坏文件当成空库。
func (s *VaultStore) loadLocked() (*openedVault, error) {
	opened := &openedVault{
		file: vaultFile{Version: vaultVersion, Entries: map[string]vaultEntry{}},
	}

	rawVault, err := os.ReadFile(s.vaultPath)
	switch {
	case err == nil:
		if len(bytes.TrimSpace(rawVault)) > 0 {
			opened.exist = true
			if err := json.Unmarshal(rawVault, &opened.file); err != nil {
				return nil, fmt.Errorf("%w: 解析凭据库 JSON 失败: %v", ErrVaultCorrupt, err)
			}
			if opened.file.Version != vaultVersion {
				return nil, fmt.Errorf("%w: 不支持的凭据库版本 %d", ErrVaultCorrupt, opened.file.Version)
			}
			if opened.file.Entries == nil {
				opened.file.Entries = map[string]vaultEntry{}
			}
		}
	case errors.Is(err, os.ErrNotExist):
		// 不存在视为空库。
	default:
		return nil, fmt.Errorf("读取应用凭据库失败: %w", err)
	}

	rawKey, keyErr := os.ReadFile(s.keyPath)
	switch {
	case keyErr == nil:
		key, err := decodeVaultKey(rawKey)
		if err != nil {
			return nil, err
		}
		opened.key = key
		return opened, nil
	case errors.Is(keyErr, os.ErrNotExist):
		if len(opened.file.Entries) > 0 {
			return nil, fmt.Errorf("%w: 凭据库包含 %d 条记录但密钥文件不存在", ErrVaultKeyMissing, len(opened.file.Entries))
		}
		// 无条目且无密钥：读取方按空库处理；写入方会生成新密钥。
		return opened, nil
	default:
		return nil, fmt.Errorf("读取应用凭据库密钥失败: %w", keyErr)
	}
}

func decodeVaultKey(raw []byte) ([]byte, error) {
	text := strings.TrimSpace(string(raw))
	if text == "" {
		return nil, fmt.Errorf("%w: 密钥文件为空", ErrVaultKeyInvalid)
	}
	key, err := base64.StdEncoding.DecodeString(text)
	if err != nil {
		return nil, fmt.Errorf("%w: 密钥不是合法 base64: %v", ErrVaultKeyInvalid, err)
	}
	if len(key) != vaultKeySize {
		return nil, fmt.Errorf("%w: 密钥长度 %d 字节，需要 %d 字节", ErrVaultKeyInvalid, len(key), vaultKeySize)
	}
	return key, nil
}

func newVaultAEAD(key []byte) (cipher.AEAD, error) {
	if len(key) != vaultKeySize {
		return nil, fmt.Errorf("%w: 密钥长度 %d 字节，需要 %d 字节", ErrVaultKeyInvalid, len(key), vaultKeySize)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrVaultKeyInvalid, err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("初始化 AES-GCM 失败: %w", err)
	}
	return aead, nil
}

func encryptVaultEntry(aead cipher.AEAD, aad, plaintext []byte) (vaultEntry, error) {
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return vaultEntry{}, fmt.Errorf("生成凭据库 nonce 失败: %w", err)
	}
	sealed := aead.Seal(nil, nonce, plaintext, aad)
	return vaultEntry{
		Nonce:      base64.StdEncoding.EncodeToString(nonce),
		Ciphertext: base64.StdEncoding.EncodeToString(sealed),
	}, nil
}

func decryptVaultEntry(aead cipher.AEAD, aad []byte, kind, namespace, ownerID, field string, entry vaultEntry) ([]byte, error) {
	label := vaultEntryLabel(kind, namespace, ownerID, field)
	nonce, err := base64.StdEncoding.DecodeString(entry.Nonce)
	if err != nil {
		return nil, fmt.Errorf("%w: 条目 %s 的 nonce 不是合法 base64", ErrVaultCorrupt, label)
	}
	if len(nonce) != aead.NonceSize() {
		return nil, fmt.Errorf("%w: 条目 %s 的 nonce 长度 %d 非法", ErrVaultCorrupt, label, len(nonce))
	}
	ciphertext, err := base64.StdEncoding.DecodeString(entry.Ciphertext)
	if err != nil {
		return nil, fmt.Errorf("%w: 条目 %s 的密文不是合法 base64", ErrVaultCorrupt, label)
	}
	if len(ciphertext) < aead.Overhead() {
		return nil, fmt.Errorf("%w: 条目 %s 的密文被截断", ErrVaultCorrupt, label)
	}
	plaintext, err := aead.Open(nil, nonce, ciphertext, aad)
	if err != nil {
		return nil, fmt.Errorf("%w: 条目 %s 解密失败（密钥不匹配或密文被篡改/搬移）", ErrVaultCorrupt, label)
	}
	return append([]byte(nil), plaintext...), nil
}

// verifyAllLocked 校验库内每个条目的结构、AAD 绑定与认证标签。
// 任何一条损坏都返回错误，保证 Put/Delete 不会在损坏的库上静默改写。
func (s *VaultStore) verifyAllLocked(key []byte, vf *vaultFile) error {
	if len(vf.Entries) == 0 {
		return nil
	}
	aead, err := newVaultAEAD(key)
	if err != nil {
		return err
	}
	for mapKey, entry := range vf.Entries {
		kind, namespace, ownerID, field, ok := splitVaultMapKey(mapKey)
		if !ok {
			return fmt.Errorf("%w: 条目键非法", ErrVaultCorrupt)
		}
		if _, err := decryptVaultEntry(aead, vaultAAD(kind, namespace, ownerID, field), kind, namespace, ownerID, field, entry); err != nil {
			return err
		}
	}
	return nil
}

func (s *VaultStore) putLocked(kind, namespace, ownerID, field string, value []byte) error {
	opened, err := s.loadLocked()
	if err != nil {
		return err
	}
	if len(opened.file.Entries) > 0 {
		if err := s.verifyAllLocked(opened.key, &opened.file); err != nil {
			return err
		}
	}
	if opened.key == nil {
		key, err := s.createKeyLocked()
		if err != nil {
			return err
		}
		opened.key = key
	}
	aead, err := newVaultAEAD(opened.key)
	if err != nil {
		return err
	}
	entry, err := encryptVaultEntry(aead, vaultAAD(kind, namespace, ownerID, field), value)
	if err != nil {
		return err
	}
	opened.file.Version = vaultVersion
	opened.file.Entries[vaultMapKey(kind, namespace, ownerID, field)] = entry
	return s.writeVaultLocked(opened.file, opened.key)
}

func (s *VaultStore) getLocked(kind, namespace, ownerID, field string) ([]byte, error) {
	opened, err := s.loadLocked()
	if err != nil {
		return nil, err
	}
	if len(opened.file.Entries) == 0 {
		return nil, ErrSecretNotFound
	}
	if err := s.verifyAllLocked(opened.key, &opened.file); err != nil {
		return nil, err
	}
	entry, ok := opened.file.Entries[vaultMapKey(kind, namespace, ownerID, field)]
	if !ok {
		return nil, ErrSecretNotFound
	}
	aead, err := newVaultAEAD(opened.key)
	if err != nil {
		return nil, err
	}
	return decryptVaultEntry(aead, vaultAAD(kind, namespace, ownerID, field), kind, namespace, ownerID, field, entry)
}

func (s *VaultStore) deleteLocked(kind, namespace, ownerID, field string) error {
	opened, err := s.loadLocked()
	if err != nil {
		return err
	}
	mapKey := vaultMapKey(kind, namespace, ownerID, field)
	if len(opened.file.Entries) == 0 {
		return nil
	}
	// 即使目标条目不存在，也先校验整个库，避免在损坏的库上继续操作；
	// 库内条目解密失败（密钥不匹配/密文损坏）时返回错误并保留原文件。
	if err := s.verifyAllLocked(opened.key, &opened.file); err != nil {
		return err
	}
	if _, ok := opened.file.Entries[mapKey]; !ok {
		return nil
	}
	delete(opened.file.Entries, mapKey)
	return s.writeVaultLocked(opened.file, opened.key)
}

// createKeyLocked 生成并持久化 32 字节随机密钥。
// 使用 O_CREATE|O_EXCL 避免覆盖其它进程已创建的密钥；若已存在则读取并校验。
func (s *VaultStore) createKeyLocked() ([]byte, error) {
	if err := s.ensureDirLocked(); err != nil {
		return nil, err
	}
	key := make([]byte, vaultKeySize)
	if _, err := rand.Read(key); err != nil {
		return nil, fmt.Errorf("生成应用凭据库密钥失败: %w", err)
	}
	encoded := base64.StdEncoding.EncodeToString(key) + "\n"

	file, err := os.OpenFile(s.keyPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			raw, readErr := os.ReadFile(s.keyPath)
			if readErr != nil {
				return nil, fmt.Errorf("读取应用凭据库密钥失败: %w", readErr)
			}
			return decodeVaultKey(raw)
		}
		return nil, fmt.Errorf("创建应用凭据库密钥失败: %w", err)
	}
	cleanup := func() {
		_ = file.Close()
		_ = os.Remove(s.keyPath)
	}
	if _, err := file.WriteString(encoded); err != nil {
		cleanup()
		return nil, fmt.Errorf("写入应用凭据库密钥失败: %w", err)
	}
	if err := file.Sync(); err != nil {
		cleanup()
		return nil, fmt.Errorf("同步应用凭据库密钥失败: %w", err)
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(s.keyPath)
		return nil, fmt.Errorf("关闭应用凭据库密钥失败: %w", err)
	}
	_ = os.Chmod(s.keyPath, 0o600)
	return key, nil
}

func (s *VaultStore) ensureDirLocked() error {
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return fmt.Errorf("创建应用凭据库目录失败: %w", err)
	}
	// 权限收紧尽力而为（Windows 上仅影响只读位，忽略错误）。
	_ = os.Chmod(s.dir, 0o700)
	return nil
}

// writeVaultLocked 以「同目录临时文件 + fsync + rename」原子写入 vault。
// 失败时清理临时文件并保持原 vault 不变。
func (s *VaultStore) writeVaultLocked(vf vaultFile, key []byte) error {
	if err := s.ensureDirLocked(); err != nil {
		return err
	}
	if key == nil {
		return fmt.Errorf("%w: 写入凭据库需要密钥", ErrVaultKeyInvalid)
	}
	// 正常情况下密钥已由 createKeyLocked 或先前写入持久化；这里再次确保，
	// 但绝不覆盖已存在的密钥文件。
	if _, err := os.Stat(s.keyPath); errors.Is(err, os.ErrNotExist) {
		if _, err := s.createKeyFromExistingLocked(key); err != nil {
			return err
		}
	}
	vf.Version = vaultVersion
	if vf.Entries == nil {
		vf.Entries = map[string]vaultEntry{}
	}
	payload, err := json.MarshalIndent(vf, "", "  ")
	if err != nil {
		return fmt.Errorf("序列化应用凭据库失败: %w", err)
	}
	payload = append(payload, '\n')

	tmp, err := os.CreateTemp(s.dir, vaultFileName+".*.tmp")
	if err != nil {
		return fmt.Errorf("创建应用凭据库临时文件失败: %w", err)
	}
	tmpName := tmp.Name()
	tmpClosed := false
	cleanup := func() {
		if !tmpClosed {
			_ = tmp.Close()
		}
		_ = os.Remove(tmpName)
	}
	_ = tmp.Chmod(0o600)
	if _, err := tmp.Write(payload); err != nil {
		cleanup()
		return fmt.Errorf("写入应用凭据库临时文件失败: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return fmt.Errorf("同步应用凭据库临时文件失败: %w", err)
	}
	if err := tmp.Close(); err != nil {
		tmpClosed = true
		_ = os.Remove(tmpName)
		return fmt.Errorf("关闭应用凭据库临时文件失败: %w", err)
	}
	tmpClosed = true
	if err := os.Rename(tmpName, s.vaultPath); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("替换应用凭据库文件失败: %w", err)
	}
	_ = os.Chmod(s.vaultPath, 0o600)
	syncDirBestEffort(s.dir)
	return nil
}

// createKeyFromExistingLocked 把内存中的密钥落盘（只在 key 文件不存在时使用）。
func (s *VaultStore) createKeyFromExistingLocked(key []byte) ([]byte, error) {
	if len(key) != vaultKeySize {
		return nil, fmt.Errorf("%w: 密钥长度 %d 字节，需要 %d 字节", ErrVaultKeyInvalid, len(key), vaultKeySize)
	}
	encoded := base64.StdEncoding.EncodeToString(key) + "\n"
	file, err := os.OpenFile(s.keyPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			raw, readErr := os.ReadFile(s.keyPath)
			if readErr != nil {
				return nil, fmt.Errorf("读取应用凭据库密钥失败: %w", readErr)
			}
			existing, decodeErr := decodeVaultKey(raw)
			if decodeErr != nil {
				return nil, decodeErr
			}
			if !bytes.Equal(existing, key) {
				return nil, fmt.Errorf("%w: 密钥文件已被其它密钥替换", ErrVaultKeyInvalid)
			}
			return existing, nil
		}
		return nil, fmt.Errorf("创建应用凭据库密钥失败: %w", err)
	}
	if _, err := file.WriteString(encoded); err != nil {
		_ = file.Close()
		_ = os.Remove(s.keyPath)
		return nil, fmt.Errorf("写入应用凭据库密钥失败: %w", err)
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		_ = os.Remove(s.keyPath)
		return nil, fmt.Errorf("同步应用凭据库密钥失败: %w", err)
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(s.keyPath)
		return nil, fmt.Errorf("关闭应用凭据库密钥失败: %w", err)
	}
	_ = os.Chmod(s.keyPath, 0o600)
	return key, nil
}

func syncDirBestEffort(dir string) {
	f, err := os.Open(dir)
	if err != nil {
		return
	}
	_ = f.Sync()
	_ = f.Close()
}
