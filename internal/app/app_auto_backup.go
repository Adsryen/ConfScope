package app

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"confscope/internal/appbackup"
	"confscope/internal/portabledata"
)

// AutoBackupRetention 是自动备份目录中保留的最新备份份数。
const AutoBackupRetention = 10

const (
	autoBackupDirName              = "auto-backups"
	autoBackupFilePrefix           = "auto-backup-"
	autoBackupFileSuffix           = ".csbackup"
	autoBackupFileTimestampLayout  = "20060102T150405.000Z"
	autoBackupFileSequenceAttempts = 10000
)

// autoBackupWriteMu 串行化本进程内的写盘/清理，避免并发创建时互相删掉刚写出的文件。
var autoBackupWriteMu sync.Mutex

// AppDataAutoBackupEntry 自动备份文件元数据（不读取/不解密内容）。
type AppDataAutoBackupEntry struct {
	Name      string `json:"name"`
	Path      string `json:"path"`
	Size      int64  `json:"size"`
	CreatedAt string `json:"createdAt"` // RFC3339
}

// AppDataAutoBackupResult 是创建自动备份后的摘要与落盘信息。
type AppDataAutoBackupResult struct {
	Summary   appbackup.Summary `json:"summary"`
	Path      string            `json:"path"`
	Name      string            `json:"name"`
	Retention int               `json:"retention"`
}

// CreateAppDataAutoBackup 使用加密备份逻辑将应用数据写入自动备份目录，并按保留策略清理旧自动备份。
//
// 自动备份只写 auto-backups 子目录，不进入手动恢复点，也不写备份操作审计；
// 密码与明文只作为本次加密的输入，不落盘、不记录。
func (a *App) CreateAppDataAutoBackup(plaintextJSON string, password string, meta appbackup.PackageMeta) (AppDataAutoBackupResult, error) {
	if strings.TrimSpace(password) == "" {
		return AppDataAutoBackupResult{}, errors.New("备份密码不能为空")
	}
	if strings.TrimSpace(plaintextJSON) == "" {
		return AppDataAutoBackupResult{}, errors.New("备份内容不能为空")
	}
	if strings.TrimSpace(meta.CreatedAt) == "" {
		meta.CreatedAt = time.Now().UTC().Format(time.RFC3339)
	}

	// 先完成校验与加密，再创建目录/占用文件名；失败时不在自动备份目录留下空文件。
	packageBytes, summary, err := appbackup.EncryptPackage([]byte(plaintextJSON), password, meta)
	if err != nil {
		return AppDataAutoBackupResult{}, err
	}

	autoBackupWriteMu.Lock()
	defer autoBackupWriteMu.Unlock()

	autoDir, err := appDataAutoBackupStorageDir()
	if err != nil {
		return AppDataAutoBackupResult{}, err
	}
	autoDir, err = filepath.Abs(autoDir)
	if err != nil {
		return AppDataAutoBackupResult{}, fmt.Errorf("解析自动备份目录失败: %w", err)
	}
	if err := os.MkdirAll(autoDir, 0o755); err != nil {
		return AppDataAutoBackupResult{}, fmt.Errorf("创建自动备份目录失败: %w", err)
	}

	path, name, err := reserveAutoBackupFile(autoDir, time.Now().UTC())
	if err != nil {
		return AppDataAutoBackupResult{}, err
	}
	if err := appbackup.WriteLocalBackup(path, packageBytes); err != nil {
		_ = os.Remove(path)
		return AppDataAutoBackupResult{}, fmt.Errorf("写入自动备份文件失败: %w", err)
	}

	pruneAutoBackups(autoDir, name)

	return AppDataAutoBackupResult{
		Summary:   summary,
		Path:      path,
		Name:      name,
		Retention: AutoBackupRetention,
	}, nil
}

// ListAppDataAutoBackups 只读列出 auto-backups 中的自动备份元数据，最新在前。
func (a *App) ListAppDataAutoBackups() ([]AppDataAutoBackupEntry, error) {
	autoDir, err := appDataAutoBackupStorageDirForList()
	if err != nil {
		return nil, err
	}
	autoDir, err = filepath.Abs(autoDir)
	if err != nil {
		return nil, fmt.Errorf("解析自动备份目录失败: %w", err)
	}
	files, err := scanAutoBackupFiles(autoDir)
	if err != nil {
		return nil, err
	}
	entries := make([]AppDataAutoBackupEntry, 0, len(files))
	for _, file := range files {
		entries = append(entries, file.AppDataAutoBackupEntry)
	}
	return entries, nil
}

func appDataAutoBackupStorageDir() (string, error) {
	recoveryDir, err := appDataRecoveryPointStorageDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(recoveryDir, autoBackupDirName), nil
}

// appDataAutoBackupStorageDirForList 按与 PrepareAppDataRecoveryPointDataFor 相同的数据根解析计算目录，
// 但刻意不调用准备函数，避免只读列表顺带创建恢复点目录或自动备份目录。
func appDataAutoBackupStorageDirForList() (string, error) {
	exePath, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("获取程序路径失败: %w", err)
	}
	dataRoot := portabledata.DataRootFor(exePath)
	return filepath.Join(dataRoot, portabledata.AppDataRecoveryPointDirName, autoBackupDirName), nil
}

func reserveAutoBackupFile(dir string, now time.Time) (string, string, error) {
	stamp := now.UTC().Format(autoBackupFileTimestampLayout)
	for sequence := 0; sequence < autoBackupFileSequenceAttempts; sequence++ {
		name := fmt.Sprintf("%s%s-%04d%s", autoBackupFilePrefix, stamp, sequence, autoBackupFileSuffix)
		path := filepath.Join(dir, name)
		file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			if closeErr := file.Close(); closeErr != nil {
				_ = os.Remove(path)
				return "", "", fmt.Errorf("创建自动备份文件失败: %w", closeErr)
			}
			return path, name, nil
		}
		if errors.Is(err, fs.ErrExist) {
			continue
		}
		return "", "", fmt.Errorf("创建自动备份文件失败: %w", err)
	}
	return "", "", errors.New("创建自动备份文件失败：同一时间戳下可用文件名已耗尽")
}

func isAutoBackupFileName(name string) bool {
	return strings.HasPrefix(name, autoBackupFilePrefix) &&
		strings.HasSuffix(name, autoBackupFileSuffix) &&
		len(name) > len(autoBackupFilePrefix)+len(autoBackupFileSuffix)
}

type autoBackupFile struct {
	AppDataAutoBackupEntry
	modTime time.Time
}

func scanAutoBackupFiles(dir string) ([]autoBackupFile, error) {
	dirInfo, err := os.Stat(dir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return []autoBackupFile{}, nil
		}
		return nil, fmt.Errorf("读取自动备份目录失败: %w", err)
	}
	if !dirInfo.IsDir() {
		return nil, fmt.Errorf("读取自动备份目录失败: %s 不是目录", dir)
	}
	dirEntries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return []autoBackupFile{}, nil
		}
		return nil, fmt.Errorf("读取自动备份目录失败: %w", err)
	}

	files := make([]autoBackupFile, 0, len(dirEntries))
	for _, entry := range dirEntries {
		name := entry.Name()
		if !isAutoBackupFileName(name) || !entry.Type().IsRegular() {
			continue
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() {
			// 列表/清理期间文件可能被并行删除；跳过不可读取的单个条目，保持只读列表稳定。
			continue
		}
		absPath, err := filepath.Abs(filepath.Join(dir, name))
		if err != nil {
			return nil, fmt.Errorf("解析自动备份文件路径失败: %w", err)
		}
		modTime := info.ModTime()
		files = append(files, autoBackupFile{
			AppDataAutoBackupEntry: AppDataAutoBackupEntry{
				Name:      name,
				Path:      absPath,
				Size:      info.Size(),
				CreatedAt: modTime.UTC().Format(time.RFC3339),
			},
			modTime: modTime,
		})
	}
	sortAutoBackupFiles(files)
	return files, nil
}

func sortAutoBackupFiles(files []autoBackupFile) {
	sort.SliceStable(files, func(i, j int) bool {
		if !files[i].modTime.Equal(files[j].modTime) {
			return files[i].modTime.After(files[j].modTime)
		}
		return files[i].Name > files[j].Name
	})
}

// pruneAutoBackups 在写盘成功后尽力清理超出保留份数的旧自动备份。
// 刚写入的文件始终保留；不匹配自动备份命名或不是普通文件的条目一律不碰；删除失败忽略。
func pruneAutoBackups(dir string, currentName string) {
	files, err := scanAutoBackupFiles(dir)
	if err != nil {
		return
	}
	kept := 1 // 已为刚写入的文件预留名额
	for _, file := range files {
		if file.Name == currentName {
			continue
		}
		if kept < AutoBackupRetention {
			kept++
			continue
		}
		_ = os.Remove(file.Path)
	}
}
