package ccswitch

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	envCCSwitchDB  = "CONFSCOPE_CC_SWITCH_DB"
	envCCSwitchDir = "CONFSCOPE_CC_SWITCH_DIR"

	sqliteFormat = "sqlite"
	jsonFormat   = "json"

	sqliteFileName = "cc-switch.db"
	legacyFileName = "config.json"
)

type dataSource struct {
	path   string
	format string
}

// discoverSource 解析本机 CC Switch 数据文件。显式环境变量优先于默认目录；
// 默认目录优先 sqlite，只有所有目录都不存在 db 时才回退旧版 config.json。
func discoverSource() (dataSource, bool, error) {
	if raw := strings.TrimSpace(os.Getenv(envCCSwitchDB)); raw != "" {
		path, err := expandHomePath(raw)
		if err != nil {
			return dataSource{}, false, err
		}
		info, err := os.Stat(path)
		if errors.Is(err, os.ErrNotExist) {
			return dataSource{}, false, nil
		}
		if err != nil {
			return dataSource{}, false, fmt.Errorf("无法访问指定的 CC Switch 数据文件：%w", err)
		}
		if info.IsDir() {
			return dataSource{}, false, fmt.Errorf("指定的 CC Switch 数据路径不是文件：%s", path)
		}
		format := sqliteFormat
		if strings.EqualFold(filepath.Ext(path), ".json") {
			format = jsonFormat
		}
		return dataSource{path: filepath.Clean(path), format: format}, true, nil
	}

	var dirs []string
	if raw := strings.TrimSpace(os.Getenv(envCCSwitchDir)); raw != "" {
		dir, err := expandHomePath(raw)
		if err != nil {
			return dataSource{}, false, err
		}
		dirs = []string{filepath.Clean(dir)}
	} else {
		dirs = defaultCCSwitchDirs()
	}
	return discoverInDirs(dirs)
}

func expandHomePath(raw string) (string, error) {
	if raw != "~" && !strings.HasPrefix(raw, "~/") && !strings.HasPrefix(raw, `~\`) {
		return raw, nil
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", fmt.Errorf("无法确定用户主目录以展开 CC Switch 路径")
	}
	if raw == "~" {
		return home, nil
	}
	return filepath.Join(home, raw[2:]), nil
}

func defaultCCSwitchDirs() []string {
	var dirs []string
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		dirs = append(dirs, filepath.Join(home, ".cc-switch"))
	}
	if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
		dirs = append(dirs, filepath.Join(appData, "cc-switch"))
	}
	if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
		dirs = append(dirs, filepath.Join(localAppData, "cc-switch"))
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		dirs = append(dirs, filepath.Join(home, ".config", "cc-switch"))
	}

	seen := make(map[string]struct{}, len(dirs))
	out := make([]string, 0, len(dirs))
	for _, dir := range dirs {
		cleaned := filepath.Clean(dir)
		key := cleaned
		if os.PathSeparator == '\\' {
			key = strings.ToLower(key)
		}
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, cleaned)
	}
	return out
}

type fileCandidate struct {
	path    string
	modTime time.Time
}

func discoverInDirs(dirs []string) (dataSource, bool, error) {
	db, foundDB, err := newestFileInDirs(dirs, sqliteFileName)
	if err != nil {
		return dataSource{}, false, err
	}
	if foundDB {
		return dataSource{path: db.path, format: sqliteFormat}, true, nil
	}

	legacy, foundLegacy, err := newestFileInDirs(dirs, legacyFileName)
	if err != nil {
		return dataSource{}, false, err
	}
	if foundLegacy {
		return dataSource{path: legacy.path, format: jsonFormat}, true, nil
	}
	return dataSource{}, false, nil
}

func newestFileInDirs(dirs []string, fileName string) (fileCandidate, bool, error) {
	var best fileCandidate
	found := false
	for _, dir := range dirs {
		path := filepath.Join(dir, fileName)
		info, err := os.Stat(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return fileCandidate{}, false, fmt.Errorf("无法访问 CC Switch 数据文件：%w", err)
		}
		if info.IsDir() {
			continue
		}
		if !found || info.ModTime().After(best.modTime) {
			best = fileCandidate{path: filepath.Clean(path), modTime: info.ModTime()}
			found = true
		}
	}
	return best, found, nil
}
