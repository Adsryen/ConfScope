package ccswitch

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	sqlite "modernc.org/sqlite"
)

const (
	sqliteDriverName  = "sqlite"
	sqliteReadRetries = 3
	sqliteRetryDelay  = 120 * time.Millisecond
)

func loadSQLite(path string) ([]Provider, error) {
	var lastErr error
	for attempt := 0; attempt < sqliteReadRetries; attempt++ {
		providers, err := readSQLiteOnce(path)
		if err == nil {
			return providers, nil
		}
		if !isSQLiteBusy(err) {
			return []Provider{}, fmt.Errorf("读取 CC Switch 数据库失败：%w", err)
		}
		lastErr = err
		if attempt+1 < sqliteReadRetries {
			time.Sleep(time.Duration(attempt+1) * sqliteRetryDelay)
		}
	}
	return []Provider{}, fmt.Errorf("读取 CC Switch 数据库失败：数据库繁忙，请稍后重试（%w）", lastErr)
}

func sqliteReadOnlyDSN(path string) string {
	if absolute, err := filepath.Abs(path); err == nil {
		path = absolute
	}
	slashPath := filepath.ToSlash(filepath.Clean(path))
	if !strings.HasPrefix(slashPath, "/") {
		slashPath = "/" + slashPath
	}
	uri := url.URL{Scheme: "file", Path: slashPath}
	return uri.String() + "?mode=ro&_pragma=busy_timeout(3000)"
}

func readSQLiteOnce(path string) ([]Provider, error) {
	db, err := sql.Open(sqliteDriverName, sqliteReadOnlyDSN(path))
	if err != nil {
		return nil, err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	ctx := context.Background()
	if err := db.PingContext(ctx); err != nil {
		return nil, err
	}
	if _, err := db.ExecContext(ctx, "PRAGMA query_only=ON"); err != nil {
		return nil, err
	}

	columns, err := sqliteProviderColumns(ctx, db)
	if err != nil {
		return nil, err
	}
	if len(columns) == 0 {
		return nil, errors.New("CC Switch 数据库缺少 providers 表")
	}
	if !columns["app_type"] || !columns["settings_config"] {
		return nil, errors.New("CC Switch 数据库 providers 表缺少必要字段")
	}

	textColumn := func(name string) string {
		if columns[name] {
			return fmt.Sprintf(`CAST("%s" AS TEXT)`, name)
		}
		return "NULL"
	}
	idExpr := "CAST(rowid AS TEXT)"
	if columns["id"] {
		idExpr = `CAST("id" AS TEXT)`
	}
	sortExpr := "0"
	if columns["sort_index"] {
		sortExpr = `CAST("sort_index" AS INTEGER)`
	}

	query := "SELECT " + strings.Join([]string{
		idExpr,
		textColumn("app_type"),
		textColumn("name"),
		textColumn("settings_config"),
		textColumn("website_url"),
		textColumn("category"),
		textColumn("notes"),
		textColumn("meta"),
		textColumn("is_current"),
		sortExpr,
	}, ", ") + ` FROM "providers"`

	rows, err := db.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	inputs := make([]providerInput, 0)
	for rows.Next() {
		var id, appType, name, settings, website, category, notes, meta, isCurrent sql.NullString
		var sortIndex sql.NullInt64
		if err := rows.Scan(
			&id,
			&appType,
			&name,
			&settings,
			&website,
			&category,
			&notes,
			&meta,
			&isCurrent,
			&sortIndex,
		); err != nil {
			return nil, err
		}
		inputs = append(inputs, providerInput{
			appType:    appType.String,
			id:         id.String,
			name:       name.String,
			settings:   []byte(settings.String),
			meta:       []byte(meta.String),
			websiteURL: website.String,
			category:   category.String,
			notes:      notes.String,
			isCurrent:  sqliteBool(isCurrent),
			sortIndex:  sortIndex.Int64,
		})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return finalizeProviders(inputs), nil
}

func sqliteProviderColumns(ctx context.Context, db *sql.DB) (map[string]bool, error) {
	rows, err := db.QueryContext(ctx, `PRAGMA table_info("providers")`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	columns := map[string]bool{}
	for rows.Next() {
		var cid, notNull, primaryKey int
		var name, columnType string
		var defaultValue sql.NullString
		if err := rows.Scan(&cid, &name, &columnType, &notNull, &defaultValue, &primaryKey); err != nil {
			return nil, err
		}
		columns[strings.ToLower(strings.TrimSpace(name))] = true
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return columns, nil
}

func sqliteBool(value sql.NullString) bool {
	if !value.Valid {
		return false
	}
	trimmed := strings.ToLower(strings.TrimSpace(value.String))
	switch trimmed {
	case "1", "true", "t", "yes", "y", "on":
		return true
	}
	number, err := strconv.ParseInt(trimmed, 10, 64)
	return err == nil && number != 0
}

func isSQLiteBusy(err error) bool {
	var sqliteErr *sqlite.Error
	if errors.As(err, &sqliteErr) {
		primary := sqliteErr.Code() & 0xff
		return primary == 5 || primary == 6
	}
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "database is locked") ||
		strings.Contains(message, "database table is locked") ||
		strings.Contains(message, "sqlite_busy") ||
		strings.Contains(message, "sqlite_locked")
}
