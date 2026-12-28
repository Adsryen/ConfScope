package app

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"confscope/internal/appbackup"
	"confscope/internal/portabledata"
)

var autoBackupTestNamePattern = regexp.MustCompile(`^auto-backup-[0-9]{8}T[0-9]{6}\.[0-9]{3}Z-[0-9]{4}\.csbackup$`)

// setupAutoBackupTestDataRoot 把数据根与用户主目录都指向临时目录，避免读写任何真实用户数据。
func setupAutoBackupTestDataRoot(t *testing.T) (root string, autoDir string) {
	t.Helper()
	root = t.TempDir()
	home := t.TempDir()
	t.Setenv(portabledata.DataDirEnvName, root)
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	return root, filepath.Join(root, portabledata.AppDataRecoveryPointDirName, autoBackupDirName)
}

func assertAutoBackupFileName(t *testing.T, name string, notBefore time.Time, notAfter time.Time) {
	t.Helper()
	if !autoBackupTestNamePattern.MatchString(name) {
		t.Fatalf("自动备份文件名 %q 不符合 auto-backup-<UTC 毫秒时间戳>-<序号>.csbackup", name)
	}
	stampStart := len(autoBackupFilePrefix)
	stampEnd := stampStart + len(autoBackupFileTimestampLayout)
	stamp, err := time.Parse(autoBackupFileTimestampLayout, name[stampStart:stampEnd])
	if err != nil {
		t.Fatalf("解析文件名时间戳失败: %v", err)
	}
	if stamp.Before(notBefore.Add(-time.Second)) || stamp.After(notAfter.Add(time.Second)) {
		t.Fatalf("文件名时间戳 %s 不在本次创建时间窗 [%s, %s] 内", stamp, notBefore, notAfter)
	}
}

func TestAppDataAutoBackupCreateEncryptsAndLists(t *testing.T) {
	root, autoDir := setupAutoBackupTestDataRoot(t)
	app := NewApp()
	const password = "auto-backup-test-password"
	plaintext := `{"schemaVersion":2,"data":{"connections":[{"name":"prod","password":"plain-connection-secret"}]}}`
	meta := appbackup.PackageMeta{
		AppVersion:     "1.9.99",
		SourcePlatform: "windows",
	}
	before := time.Now()
	result, err := app.CreateAppDataAutoBackup(plaintext, password, meta)
	after := time.Now()
	if err != nil {
		t.Fatalf("CreateAppDataAutoBackup returned error: %v", err)
	}

	if AutoBackupRetention != 10 {
		t.Fatalf("AutoBackupRetention = %d, want 10", AutoBackupRetention)
	}
	if result.Retention != AutoBackupRetention {
		t.Fatalf("Retention = %d, want %d", result.Retention, AutoBackupRetention)
	}
	if !filepath.IsAbs(result.Path) {
		t.Fatalf("Path = %q, want absolute path", result.Path)
	}
	if filepath.Dir(result.Path) != autoDir {
		t.Fatalf("Path dir = %q, want %q", filepath.Dir(result.Path), autoDir)
	}
	if result.Name != filepath.Base(result.Path) {
		t.Fatalf("Name = %q, want filepath.Base(Path) = %q", result.Name, filepath.Base(result.Path))
	}
	assertAutoBackupFileName(t, result.Name, before, after)
	if result.Summary.Format != "confscope.app-data-backup" || result.Summary.SchemaVersion != appbackup.PackageSchemaVersion {
		t.Fatalf("Summary = %+v, unexpected format/schema", result.Summary)
	}
	if result.Summary.AppVersion != meta.AppVersion || result.Summary.SourcePlatform != meta.SourcePlatform {
		t.Fatalf("Summary = %+v, want appVersion/sourcePlatform from meta", result.Summary)
	}
	if result.Summary.CreatedAt == "" {
		t.Fatal("Summary.CreatedAt is empty, want current UTC RFC3339")
	}
	createdAt, err := time.Parse(time.RFC3339, result.Summary.CreatedAt)
	if err != nil {
		t.Fatalf("Summary.CreatedAt = %q is not RFC3339: %v", result.Summary.CreatedAt, err)
	}
	if !strings.HasSuffix(result.Summary.CreatedAt, "Z") || createdAt.Location() != time.UTC {
		t.Fatalf("Summary.CreatedAt = %q, want UTC RFC3339", result.Summary.CreatedAt)
	}

	raw, err := os.ReadFile(result.Path)
	if err != nil {
		t.Fatalf("read created auto backup: %v", err)
	}
	if len(raw) != int(result.Summary.Size) {
		t.Fatalf("file size = %d, Summary.Size = %d", len(raw), result.Summary.Size)
	}
	for _, secret := range []string{password, "plain-connection-secret", `"connections"`} {
		if bytes.Contains(raw, []byte(secret)) {
			t.Fatalf("自动备份文件明文包含敏感内容 %q", secret)
		}
	}
	if rendered := fmt.Sprintf("%+v", result); strings.Contains(rendered, password) || strings.Contains(rendered, "plain-connection-secret") {
		t.Fatalf("返回结果泄漏密码或明文: %s", rendered)
	}
	resultJSON, err := json.Marshal(result)
	if err != nil {
		t.Fatalf("json.Marshal result: %v", err)
	}
	var resultFields map[string]json.RawMessage
	if err := json.Unmarshal(resultJSON, &resultFields); err != nil {
		t.Fatalf("json.Unmarshal result: %v", err)
	}
	for _, key := range []string{"summary", "path", "name", "retention"} {
		if _, ok := resultFields[key]; !ok {
			t.Fatalf("result JSON missing key %q: %s", key, resultJSON)
		}
	}
	if len(resultFields) != 4 {
		t.Fatalf("result JSON keys = %d, want exactly summary/path/name/retention: %s", len(resultFields), resultJSON)
	}
	if bytes.Contains(resultJSON, []byte(password)) || bytes.Contains(resultJSON, []byte("plain-connection-secret")) {
		t.Fatalf("result JSON leaks password or plaintext: %s", resultJSON)
	}
	info, err := os.Stat(result.Path)
	if err != nil {
		t.Fatalf("stat created auto backup: %v", err)
	}
	if !info.Mode().IsRegular() || info.Size() != result.Summary.Size {
		t.Fatalf("created auto backup info = mode %v size %d, want regular file size %d", info.Mode(), info.Size(), result.Summary.Size)
	}

	// 自动备份不进入手动恢复点活动/审计：这里应在调用公开读取方法之前无审计文件。
	if _, err := os.Stat(filepath.Join(root, "audit-trail.jsonl")); !os.IsNotExist(err) {
		t.Fatalf("自动备份创建不应写入审计文件，stat err = %v", err)
	}
	recoveryEntries, err := os.ReadDir(filepath.Dir(autoDir))
	if err != nil {
		t.Fatalf("read recovery root: %v", err)
	}
	if len(recoveryEntries) != 1 || recoveryEntries[0].Name() != autoBackupDirName || !recoveryEntries[0].IsDir() {
		t.Fatalf("recovery root entries = %+v, want only %s directory", recoveryEntries, autoBackupDirName)
	}

	decryptedPlain, summary, err := appbackup.DecryptPackage(raw, password)
	if err != nil {
		t.Fatalf("DecryptPackage returned error: %v", err)
	}
	if string(decryptedPlain) != plaintext {
		t.Fatalf("decrypted plaintext = %s, want %s", decryptedPlain, plaintext)
	}
	if summary != result.Summary {
		t.Fatalf("decrypted summary = %+v, want %+v", summary, result.Summary)
	}
	if _, _, err := appbackup.DecryptPackage(raw, "wrong-password"); err == nil {
		t.Fatal("DecryptPackage succeeded with wrong password")
	}

	decrypted, err := app.ReadAppDataBackupFile(result.Path, password)
	if err != nil {
		t.Fatalf("ReadAppDataBackupFile returned error: %v", err)
	}
	if decrypted.PlaintextJSON != plaintext || decrypted.Summary != result.Summary {
		t.Fatalf("ReadAppDataBackupFile = %+v, want plaintext and summary from created backup", decrypted)
	}
	if _, err := app.ReadAppDataBackupFile(result.Path, "wrong-password"); err == nil {
		t.Fatal("ReadAppDataBackupFile succeeded with wrong password")
	}

	entries, err := app.ListAppDataAutoBackups()
	if err != nil {
		t.Fatalf("ListAppDataAutoBackups returned error: %v", err)
	}
	wantEntries := []AppDataAutoBackupEntry{{
		Name:      result.Name,
		Path:      result.Path,
		Size:      info.Size(),
		CreatedAt: info.ModTime().UTC().Format(time.RFC3339),
	}}
	if len(entries) != len(wantEntries) || entries[0] != wantEntries[0] {
		t.Fatalf("ListAppDataAutoBackups = %+v, want %+v", entries, wantEntries)
	}
	if _, err := time.Parse(time.RFC3339, entries[0].CreatedAt); err != nil {
		t.Fatalf("entry CreatedAt = %q is not RFC3339: %v", entries[0].CreatedAt, err)
	}
	if !strings.HasSuffix(entries[0].CreatedAt, "Z") {
		t.Fatalf("entry CreatedAt = %q, want UTC RFC3339", entries[0].CreatedAt)
	}
	entriesJSON, err := json.Marshal(entries)
	if err != nil {
		t.Fatalf("json.Marshal entries: %v", err)
	}
	var entryFields []map[string]json.RawMessage
	if err := json.Unmarshal(entriesJSON, &entryFields); err != nil {
		t.Fatalf("json.Unmarshal entries: %v", err)
	}
	if len(entryFields) != 1 || len(entryFields[0]) != 4 {
		t.Fatalf("entry JSON = %s, want one object with exactly name/path/size/createdAt", entriesJSON)
	}
	for _, key := range []string{"name", "path", "size", "createdAt"} {
		if _, ok := entryFields[0][key]; !ok {
			t.Fatalf("entry JSON missing key %q: %s", key, entriesJSON)
		}
	}
	if bytes.Contains(entriesJSON, []byte(password)) || bytes.Contains(entriesJSON, []byte("plain-connection-secret")) {
		t.Fatalf("entry JSON leaks password or plaintext: %s", entriesJSON)
	}
}

func TestAppDataAutoBackupRejectsEmptyPasswordAndPlaintext(t *testing.T) {
	root, autoDir := setupAutoBackupTestDataRoot(t)
	app := NewApp()
	cases := []struct {
		name      string
		plaintext string
		password  string
		wantErr   string
	}{
		{name: "empty password", plaintext: `{"ok":true}`, password: "", wantErr: "备份密码不能为空"},
		{name: "whitespace password", plaintext: `{"ok":true}`, password: " \t\n", wantErr: "备份密码不能为空"},
		{name: "empty plaintext", plaintext: "", password: "valid-password", wantErr: "备份内容不能为空"},
		{name: "whitespace plaintext", plaintext: " \n\t", password: "valid-password", wantErr: "备份内容不能为空"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			result, err := app.CreateAppDataAutoBackup(tc.plaintext, tc.password, appbackup.PackageMeta{AppVersion: "test"})
			if err == nil || err.Error() != tc.wantErr {
				t.Fatalf("CreateAppDataAutoBackup error = %v, want %q", err, tc.wantErr)
			}
			if result != (AppDataAutoBackupResult{}) {
				t.Fatalf("result = %+v, want zero value on error", result)
			}
		})
	}

	entries, err := app.ListAppDataAutoBackups()
	if err != nil {
		t.Fatalf("ListAppDataAutoBackups returned error: %v", err)
	}
	if entries == nil || len(entries) != 0 {
		t.Fatalf("entries = %#v, want non-nil empty slice", entries)
	}
	if _, err := os.Stat(filepath.Join(root, portabledata.AppDataRecoveryPointDirName)); !os.IsNotExist(err) {
		t.Fatalf("拒绝写入/只读列表不应创建恢复点目录，stat err = %v", err)
	}
	if _, err := os.Stat(autoDir); !os.IsNotExist(err) {
		t.Fatalf("拒绝写入/只读列表不应创建自动备份目录，stat err = %v", err)
	}
	rootEntries, err := os.ReadDir(root)
	if err != nil {
		t.Fatalf("read temp data root: %v", err)
	}
	if len(rootEntries) != 0 {
		t.Fatalf("temp data root should stay empty, got %+v", rootEntries)
	}
}

func TestAppDataAutoBackupRapidCreatesRetainLatestTen(t *testing.T) {
	root, autoDir := setupAutoBackupTestDataRoot(t)
	app := NewApp()
	recoveryDir := filepath.Dir(autoDir)
	if err := os.MkdirAll(autoDir, 0o755); err != nil {
		t.Fatal(err)
	}

	extras := map[string]string{
		"other.csbackup":                   "other-backup",
		"auto-backup-note.txt":             "not-a-backup",
		"auto-backup-keep.log":             "wrong-suffix",
		"manual-auto-backup-keep.csbackup": "wrong-prefix",
		"auto-backup-.csbackup":            "empty-middle",
	}
	for name, content := range extras {
		if err := os.WriteFile(filepath.Join(autoDir, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	matchingDir := filepath.Join(autoDir, "auto-backup-dir.csbackup")
	if err := os.Mkdir(matchingDir, 0o755); err != nil {
		t.Fatal(err)
	}
	manualOutside := map[string]string{
		"confscope-app-data-manual.csbackup": "manual-recovery-point",
		"auto-backup-outside.csbackup":       "outside-auto-dir",
	}
	for name, content := range manualOutside {
		if err := os.WriteFile(filepath.Join(recoveryDir, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	const password = "rapid-backup-password"
	const total = AutoBackupRetention + 1
	results := make([]AppDataAutoBackupResult, 0, total)
	plaintexts := make([]string, 0, total)
	seenNames := map[string]bool{}
	seenPaths := map[string]bool{}
	for i := 0; i < total; i++ {
		plaintext := fmt.Sprintf(`{"schemaVersion":2,"seq":%d,"marker":"plaintext-secret-%d"}`, i, i)
		meta := appbackup.PackageMeta{
			AppVersion:     "rapid-test",
			SourcePlatform: "windows",
			CreatedAt:      "2026-07-07T08:00:00.000Z",
		}
		before := time.Now()
		result, err := app.CreateAppDataAutoBackup(plaintext, password, meta)
		after := time.Now()
		if err != nil {
			t.Fatalf("create #%d returned error: %v", i+1, err)
		}
		assertAutoBackupFileName(t, result.Name, before, after)
		if seenNames[result.Name] || seenPaths[result.Path] {
			t.Fatalf("create #%d reused name/path: %q %q", i+1, result.Name, result.Path)
		}
		seenNames[result.Name] = true
		seenPaths[result.Path] = true
		if result.Retention != AutoBackupRetention {
			t.Fatalf("create #%d Retention = %d, want %d", i+1, result.Retention, AutoBackupRetention)
		}
		if result.Summary.CreatedAt != meta.CreatedAt || result.Summary.AppVersion != meta.AppVersion {
			t.Fatalf("create #%d Summary = %+v, want explicit meta preserved", i+1, result.Summary)
		}
		results = append(results, result)
		plaintexts = append(plaintexts, plaintext)
	}

	if _, err := os.Stat(results[0].Path); !os.IsNotExist(err) {
		t.Fatalf("oldest auto backup should be pruned, stat err = %v", err)
	}
	entries, err := app.ListAppDataAutoBackups()
	if err != nil {
		t.Fatalf("ListAppDataAutoBackups returned error: %v", err)
	}
	if len(entries) != AutoBackupRetention {
		t.Fatalf("len(entries) = %d, want %d: %+v", len(entries), AutoBackupRetention, entries)
	}
	for index := range results[1:] {
		// results[1:] 是创建顺序；列表应完全倒序（最新在前）。
		want := results[len(results)-1-index]
		if entries[index].Name != want.Name || entries[index].Path != want.Path {
			t.Fatalf("entries[%d] = %+v, want newest-first %q", index, entries[index], want.Name)
		}
	}
	for i := 1; i < total; i++ {
		raw, err := os.ReadFile(results[i].Path)
		if err != nil {
			t.Fatalf("read kept auto backup #%d: %v", i+1, err)
		}
		plain, _, err := appbackup.DecryptPackage(raw, password)
		if err != nil {
			t.Fatalf("decrypt auto backup #%d: %v", i+1, err)
		}
		if string(plain) != plaintexts[i] {
			t.Fatalf("auto backup #%d plaintext = %s, want %s (files must not overwrite each other)", i+1, plain, plaintexts[i])
		}
	}

	for name, content := range extras {
		data, err := os.ReadFile(filepath.Join(autoDir, name))
		if err != nil || string(data) != content {
			t.Fatalf("non-auto backup %q changed: data=%q err=%v", name, data, err)
		}
	}
	if info, err := os.Stat(matchingDir); err != nil || !info.IsDir() {
		t.Fatalf("matching directory should not be removed: info=%v err=%v", info, err)
	}
	for name, content := range manualOutside {
		data, err := os.ReadFile(filepath.Join(recoveryDir, name))
		if err != nil || string(data) != content {
			t.Fatalf("manual recovery file %q changed: data=%q err=%v", name, data, err)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "audit-trail.jsonl")); !os.IsNotExist(err) {
		t.Fatalf("自动备份创建/清理/列表不应写入审计文件，stat err = %v", err)
	}
}

func TestAppDataAutoBackupListMissingDirectoryReturnsEmptySlice(t *testing.T) {
	_, autoDir := setupAutoBackupTestDataRoot(t)
	app := NewApp()

	entries, err := app.ListAppDataAutoBackups()
	if err != nil {
		t.Fatalf("ListAppDataAutoBackups returned error: %v", err)
	}
	if entries == nil || len(entries) != 0 {
		t.Fatalf("entries = %#v, want non-nil empty slice", entries)
	}
	rawJSON, err := json.Marshal(entries)
	if err != nil {
		t.Fatalf("json.Marshal entries: %v", err)
	}
	if string(rawJSON) != "[]" {
		t.Fatalf("empty list JSON = %s, want []", rawJSON)
	}
	for _, dir := range []string{autoDir, filepath.Dir(autoDir)} {
		if _, err := os.Stat(dir); !os.IsNotExist(err) {
			t.Fatalf("只读列表不应创建目录 %q，stat err = %v", dir, err)
		}
	}
}

func TestAppDataAutoBackupListSortsFiltersAndReportsMetadata(t *testing.T) {
	_, autoDir := setupAutoBackupTestDataRoot(t)
	app := NewApp()
	if err := os.MkdirAll(autoDir, 0o755); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	tieTime := oldTime.Add(time.Hour)
	newTime := tieTime.Add(time.Hour)
	fixtures := []struct {
		name    string
		content string
		mtime   time.Time
	}{
		{name: "auto-backup-old.csbackup", content: "old", mtime: oldTime},
		{name: "auto-backup-tie-a.csbackup", content: "tie-a", mtime: tieTime},
		{name: "auto-backup-tie-b.csbackup", content: "tie-b-longer", mtime: tieTime},
		{name: "auto-backup-new.csbackup", content: "newest-content", mtime: newTime},
	}
	byName := map[string]struct {
		content string
		mtime   time.Time
	}{}
	for _, fixture := range fixtures {
		path := filepath.Join(autoDir, fixture.name)
		if err := os.WriteFile(path, []byte(fixture.content), 0o640); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, fixture.mtime, fixture.mtime); err != nil {
			t.Fatalf("set mtime for %s: %v", fixture.name, err)
		}
		byName[fixture.name] = struct {
			content string
			mtime   time.Time
		}{content: fixture.content, mtime: fixture.mtime}
	}

	extras := []string{
		"other.csbackup",
		"auto-backup-ignore.txt",
		"manual-auto-backup.csbackup",
		"auto-backup-.csbackup",
	}
	for _, name := range extras {
		if err := os.WriteFile(filepath.Join(autoDir, name), []byte("ignored"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	matchingDir := filepath.Join(autoDir, "auto-backup-dir.csbackup")
	if err := os.Mkdir(matchingDir, 0o755); err != nil {
		t.Fatal(err)
	}
	linkPath := filepath.Join(autoDir, "auto-backup-link.csbackup")
	linkCreated := os.Symlink(filepath.Join(autoDir, fixtures[0].name), linkPath) == nil

	entries, err := app.ListAppDataAutoBackups()
	if err != nil {
		t.Fatalf("ListAppDataAutoBackups returned error: %v", err)
	}
	wantNames := []string{
		"auto-backup-new.csbackup",
		"auto-backup-tie-b.csbackup",
		"auto-backup-tie-a.csbackup",
		"auto-backup-old.csbackup",
	}
	if len(entries) != len(wantNames) {
		t.Fatalf("len(entries) = %d, want %d: %+v", len(entries), len(wantNames), entries)
	}
	for index, wantName := range wantNames {
		entry := entries[index]
		want := byName[wantName]
		wantPath := filepath.Join(autoDir, wantName)
		if entry.Name != wantName {
			t.Fatalf("entries[%d].Name = %q, want %q", index, entry.Name, wantName)
		}
		if !filepath.IsAbs(entry.Path) || entry.Path != wantPath {
			t.Fatalf("entries[%d].Path = %q, want absolute %q", index, entry.Path, wantPath)
		}
		if entry.Size != int64(len(want.content)) {
			t.Fatalf("entries[%d].Size = %d, want %d", index, entry.Size, len(want.content))
		}
		wantCreatedAt := want.mtime.UTC().Format(time.RFC3339)
		if entry.CreatedAt != wantCreatedAt {
			t.Fatalf("entries[%d].CreatedAt = %q, want %q", index, entry.CreatedAt, wantCreatedAt)
		}
		parsed, err := time.Parse(time.RFC3339, entry.CreatedAt)
		if err != nil || !parsed.Equal(want.mtime) || !strings.HasSuffix(entry.CreatedAt, "Z") {
			t.Fatalf("entries[%d].CreatedAt = %q does not round-trip UTC mtime %s: %v", index, entry.CreatedAt, want.mtime, err)
		}
	}
	for _, name := range extras {
		if _, err := os.Stat(filepath.Join(autoDir, name)); err != nil {
			t.Fatalf("list must not modify extra file %q: %v", name, err)
		}
	}
	if info, err := os.Stat(matchingDir); err != nil || !info.IsDir() {
		t.Fatalf("matching directory should remain untouched: info=%v err=%v", info, err)
	}
	if linkCreated {
		if info, err := os.Lstat(linkPath); err != nil || info.Mode()&os.ModeSymlink == 0 {
			t.Fatalf("matching symlink should remain untouched: info=%v err=%v", info, err)
		}
	}
}

func TestAppDataAutoBackupListReturnsReadableErrorWhenDirectoryPathIsFile(t *testing.T) {
	_, autoDir := setupAutoBackupTestDataRoot(t)
	app := NewApp()
	if err := os.MkdirAll(filepath.Dir(autoDir), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(autoDir, []byte("not a directory"), 0o600); err != nil {
		t.Fatal(err)
	}
	entries, err := app.ListAppDataAutoBackups()
	if err == nil {
		t.Fatalf("ListAppDataAutoBackups succeeded with file in place of directory: %+v", entries)
	}
	if !strings.Contains(err.Error(), "读取自动备份目录失败") {
		t.Fatalf("ListAppDataAutoBackups error = %q, want readable context", err)
	}
	if entries != nil {
		t.Fatalf("entries = %#v, want nil on list error", entries)
	}
}

func TestAppDataAutoBackupConcurrentCreatesStayUniqueAndBounded(t *testing.T) {
	_, autoDir := setupAutoBackupTestDataRoot(t)
	app := NewApp()
	if err := os.MkdirAll(autoDir, 0o755); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-24 * time.Hour).UTC().Truncate(time.Second)
	for i := 0; i < AutoBackupRetention-1; i++ {
		path := filepath.Join(autoDir, fmt.Sprintf("auto-backup-20200101T000000.000Z-%04d.csbackup", i))
		if err := os.WriteFile(path, []byte("stale"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, oldTime, oldTime); err != nil {
			t.Fatal(err)
		}
	}
	sentinel := filepath.Join(autoDir, "keep-me.csbackup")
	if err := os.WriteFile(sentinel, []byte("sentinel"), 0o644); err != nil {
		t.Fatal(err)
	}

	const workers = 3
	payloads := make([]string, workers)
	passwords := make([]string, workers)
	results := make([]AppDataAutoBackupResult, workers)
	errs := make([]error, workers)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		payloads[i] = fmt.Sprintf(`{"schemaVersion":2,"worker":%d,"marker":"concurrent-secret-%d"}`, i, i)
		passwords[i] = fmt.Sprintf("concurrent-password-%d", i)
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			<-start
			results[index], errs[index] = app.CreateAppDataAutoBackup(payloads[index], passwords[index], appbackup.PackageMeta{AppVersion: "concurrent"})
		}(i)
	}
	close(start)
	wg.Wait()

	created := map[string]AppDataAutoBackupResult{}
	for i := 0; i < workers; i++ {
		if errs[i] != nil {
			t.Fatalf("concurrent create #%d returned error: %v", i, errs[i])
		}
		if results[i].Retention != AutoBackupRetention {
			t.Fatalf("concurrent create #%d Retention = %d, want %d", i, results[i].Retention, AutoBackupRetention)
		}
		if _, exists := created[results[i].Name]; exists {
			t.Fatalf("concurrent create #%d produced duplicate name %q", i, results[i].Name)
		}
		created[results[i].Name] = results[i]
	}

	entries, err := app.ListAppDataAutoBackups()
	if err != nil {
		t.Fatalf("ListAppDataAutoBackups returned error: %v", err)
	}
	if len(entries) != AutoBackupRetention {
		t.Fatalf("len(entries) = %d, want %d: %+v", len(entries), AutoBackupRetention, entries)
	}
	for i := 0; i < workers; i++ {
		if entries[i].Name == filepath.Base(sentinel) {
			t.Fatalf("sentinel should never be listed")
		}
		if _, ok := created[entries[i].Name]; !ok {
			t.Fatalf("entries[%d] = %q is not one of the newly created backups", i, entries[i].Name)
		}
	}
	for i := workers; i < len(entries); i++ {
		if !strings.HasPrefix(entries[i].Name, "auto-backup-20200101T000000.000Z-") {
			t.Fatalf("entries[%d] = %q, want remaining stale auto backup", i, entries[i].Name)
		}
	}
	for i := 0; i < workers; i++ {
		result := results[i]
		if _, err := os.Stat(result.Path); err != nil {
			t.Fatalf("concurrently created backup %q should survive prune: %v", result.Name, err)
		}
		raw, err := os.ReadFile(result.Path)
		if err != nil {
			t.Fatalf("read concurrent backup #%d: %v", i, err)
		}
		plain, _, err := appbackup.DecryptPackage(raw, passwords[i])
		if err != nil {
			t.Fatalf("decrypt concurrent backup #%d: %v", i, err)
		}
		if string(plain) != payloads[i] {
			t.Fatalf("concurrent backup #%d plaintext = %s, want %s", i, plain, payloads[i])
		}
	}
	if data, err := os.ReadFile(sentinel); err != nil || string(data) != "sentinel" {
		t.Fatalf("sentinel changed: data=%q err=%v", data, err)
	}
}
