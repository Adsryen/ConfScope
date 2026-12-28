package aibuiltin

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"path"
	"regexp"
	"sort"
	"strings"
)

const (
	PermissionReadonly = "readonly"
	PermissionFull     = "full"
)

var toolNamePattern = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)

// Prompt 是一个内置提示词文件。
type Prompt struct {
	Name    string `json:"name"`
	Title   string `json:"title,omitempty"`
	Path    string `json:"path"`
	Content string `json:"content"`
}

// Skill 是一个内置 Skill（Markdown + frontmatter 元数据）。
type Skill struct {
	Name        string   `json:"name"`
	Title       string   `json:"title"`
	Description string   `json:"description"`
	WhenToUse   string   `json:"whenToUse,omitempty"`
	Permissions []string `json:"permissions"`
	Path        string   `json:"path"`
	Content     string   `json:"content"`
}

// Tool 是提供给模型的函数工具定义；执行器路由键在 Handler 中。
type Tool struct {
	Name                 string          `json:"name"`
	Title                string          `json:"title"`
	Description          string          `json:"description"`
	Permission           string          `json:"permission"`
	Category             string          `json:"category"`
	Handler              string          `json:"handler"`
	RequiresConfirmation bool            `json:"requiresConfirmation"`
	AuditKind            string          `json:"auditKind"`
	InputSchema          json.RawMessage `json:"inputSchema"`
	Path                 string          `json:"-"`
}

// Catalog 是按权限组合后的内置资产清单。
type Catalog struct {
	Permission   string   `json:"permission"`
	SystemPrompt string   `json:"systemPrompt"`
	Prompts      []Prompt `json:"prompts"`
	Skills       []Skill  `json:"skills"`
	Tools        []Tool   `json:"tools"`
}

// promptTitles 只负责展示标题；内容以 prompts/*.md 为准。
var promptTitles = map[string]string{
	"system":              "系统基础提示词",
	"permission-readonly": "只读权限政策",
	"permission-full":     "完全权限政策",
	"tools-usage":         "工具使用总则",
}

func normalizePermission(permission string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(permission)) {
	case "", PermissionReadonly:
		return PermissionReadonly, nil
	case PermissionFull:
		return PermissionFull, nil
	default:
		return "", fmt.Errorf("未知 AI 权限: %q", permission)
	}
}

// NormalizePermission 规整权限值；空值默认只读。
func NormalizePermission(permission string) (string, error) {
	return normalizePermission(permission)
}

// ListPrompts 返回全部提示词（按文件名排序）。
func ListPrompts() []Prompt {
	entries, err := fs.ReadDir(assets, "prompts")
	if err != nil {
		return []Prompt{}
	}
	prompts := make([]Prompt, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".md") {
			continue
		}
		rel := path.Join("prompts", entry.Name())
		data, err := assets.ReadFile(rel)
		if err != nil {
			continue
		}
		name := strings.TrimSuffix(entry.Name(), ".md")
		prompts = append(prompts, Prompt{
			Name:    name,
			Title:   promptTitles[name],
			Path:    rel,
			Content: strings.TrimSpace(string(data)),
		})
	}
	sort.Slice(prompts, func(i, j int) bool { return prompts[i].Name < prompts[j].Name })
	return prompts
}

// Prompt 按名称查找提示词。
func GetPrompt(name string) (Prompt, bool) {
	for _, prompt := range ListPrompts() {
		if prompt.Name == name {
			return prompt, true
		}
	}
	return Prompt{}, false
}

func parseFrontmatter(content string) (map[string]string, string, error) {
	trimmed := strings.TrimSpace(content)
	if !strings.HasPrefix(trimmed, "---") {
		return nil, "", fmt.Errorf("缺少 frontmatter")
	}
	rest := strings.TrimPrefix(trimmed, "---")
	if strings.HasPrefix(rest, "\r\n") {
		rest = rest[2:]
	} else if strings.HasPrefix(rest, "\n") {
		rest = rest[1:]
	}
	end := -1
	if idx := strings.Index(rest, "\n---"); idx >= 0 {
		end = idx
	}
	if end < 0 {
		return nil, "", fmt.Errorf("frontmatter 未闭合")
	}
	header := rest[:end]
	body := strings.TrimSpace(strings.TrimPrefix(rest[end+1:], "---"))
	meta := map[string]string{}
	for _, line := range strings.Split(strings.ReplaceAll(header, "\r\n", "\n"), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		key, value, ok := strings.Cut(line, ":")
		if !ok {
			return nil, "", fmt.Errorf("frontmatter 行缺少冒号: %q", line)
		}
		meta[strings.TrimSpace(key)] = strings.Trim(strings.TrimSpace(value), `"'`)
	}
	return meta, body, nil
}

// ListSkills 返回全部内置 Skill（按名称排序）。
func ListSkills() []Skill {
	entries, err := fs.ReadDir(assets, "skills")
	if err != nil {
		return []Skill{}
	}
	skills := make([]Skill, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		rel := path.Join("skills", entry.Name(), "SKILL.md")
		data, err := assets.ReadFile(rel)
		if err != nil {
			continue
		}
		meta, body, err := parseFrontmatter(string(data))
		if err != nil || meta["name"] == "" || meta["description"] == "" {
			continue
		}
		permissions := splitList(meta["permissions"])
		if len(permissions) == 0 {
			permissions = []string{PermissionReadonly, PermissionFull}
		}
		skills = append(skills, Skill{
			Name:        meta["name"],
			Title:       firstNonEmpty(meta["title"], meta["name"]),
			Description: meta["description"],
			WhenToUse:   meta["when_to_use"],
			Permissions: permissions,
			Path:        rel,
			Content:     body,
		})
	}
	sort.Slice(skills, func(i, j int) bool { return skills[i].Name < skills[j].Name })
	return skills
}

// Skill 按名称查找内置 Skill。
func GetSkill(name string) (Skill, bool) {
	for _, skill := range ListSkills() {
		if skill.Name == name {
			return skill, true
		}
	}
	return Skill{}, false
}

// ListTools 返回全部工具定义（按工具名排序）。
func ListTools() []Tool {
	entries, err := fs.ReadDir(assets, "tools")
	if err != nil {
		return []Tool{}
	}
	tools := make([]Tool, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		rel := path.Join("tools", entry.Name())
		data, err := assets.ReadFile(rel)
		if err != nil {
			continue
		}
		var tool Tool
		if err := json.Unmarshal(data, &tool); err != nil {
			continue
		}
		tool.Path = rel
		tools = append(tools, tool)
	}
	sort.Slice(tools, func(i, j int) bool { return tools[i].Name < tools[j].Name })
	return tools
}

// Tool 按名称查找工具定义。
func GetTool(name string) (Tool, bool) {
	for _, tool := range ListTools() {
		if tool.Name == name {
			return tool, true
		}
	}
	return Tool{}, false
}

// ToolsForPermission 返回当前权限可用的工具：只读不含任何 full 工具，full 返回全部。
func ToolsForPermission(permission string) ([]Tool, error) {
	mode, err := normalizePermission(permission)
	if err != nil {
		return nil, err
	}
	tools := ListTools()
	if mode == PermissionFull {
		return tools, nil
	}
	filtered := make([]Tool, 0, len(tools))
	for _, tool := range tools {
		if tool.Permission == PermissionReadonly {
			filtered = append(filtered, tool)
		}
	}
	return filtered, nil
}

// PermissionPolicy 返回内置权限政策提示词。
func PermissionPolicy(permission string) (string, error) {
	mode, err := normalizePermission(permission)
	if err != nil {
		return "", err
	}
	prompt, ok := GetPrompt("permission-" + mode)
	if !ok {
		return "", fmt.Errorf("缺少权限提示词: permission-%s", mode)
	}
	return prompt.Content, nil
}

// SystemPrompt 组合基础系统提示词 + 权限政策 + 工具使用总则。
func SystemPrompt(permission string) (string, error) {
	base, ok := GetPrompt("system")
	if !ok {
		return "", fmt.Errorf("缺少 system 提示词")
	}
	policy, err := PermissionPolicy(permission)
	if err != nil {
		return "", err
	}
	usage, ok := GetPrompt("tools-usage")
	if !ok {
		return "", fmt.Errorf("缺少 tools-usage 提示词")
	}
	return strings.Join([]string{base.Content, policy, usage.Content}, "\n\n"), nil
}

// CatalogFor 返回当前权限可用的完整内置资产清单。
func CatalogFor(permission string) (Catalog, error) {
	mode, err := normalizePermission(permission)
	if err != nil {
		return Catalog{}, err
	}
	systemPrompt, err := SystemPrompt(mode)
	if err != nil {
		return Catalog{}, err
	}
	tools, err := ToolsForPermission(mode)
	if err != nil {
		return Catalog{}, err
	}
	return Catalog{
		Permission:   mode,
		SystemPrompt: systemPrompt,
		Prompts:      ListPrompts(),
		Skills:       ListSkills(),
		Tools:        tools,
	}, nil
}

// ValidateAssets 校验资产完整性，供测试与启动前自检使用。
func ValidateAssets() error {
	prompts := ListPrompts()
	if len(prompts) < 4 {
		return fmt.Errorf("内置提示词不足: %d", len(prompts))
	}
	for _, required := range []string{"system", "permission-readonly", "permission-full", "tools-usage"} {
		if _, ok := GetPrompt(required); !ok {
			return fmt.Errorf("缺少内置提示词: %s", required)
		}
	}
	for _, prompt := range prompts {
		if strings.TrimSpace(prompt.Content) == "" {
			return fmt.Errorf("提示词为空: %s", prompt.Path)
		}
	}
	skills := ListSkills()
	if len(skills) < 8 {
		return fmt.Errorf("内置 Skill 不足: %d", len(skills))
	}
	seenSkills := map[string]bool{}
	for _, skill := range skills {
		if seenSkills[skill.Name] {
			return fmt.Errorf("Skill 名称重复: %s", skill.Name)
		}
		seenSkills[skill.Name] = true
		if strings.TrimSpace(skill.Title) == "" || strings.TrimSpace(skill.Description) == "" {
			return fmt.Errorf("Skill 缺少标题或描述: %s", skill.Path)
		}
		if strings.TrimSpace(skill.Content) == "" {
			return fmt.Errorf("Skill 正文为空: %s", skill.Path)
		}
		for _, permission := range skill.Permissions {
			if permission != PermissionReadonly && permission != PermissionFull {
				return fmt.Errorf("Skill %s 权限值非法: %s", skill.Name, permission)
			}
		}
	}
	tools := ListTools()
	if len(tools) < 18 {
		return fmt.Errorf("内置工具不足: %d", len(tools))
	}
	seenTools := map[string]bool{}
	seenHandlers := map[string]bool{}
	for _, tool := range tools {
		if !toolNamePattern.MatchString(tool.Name) {
			return fmt.Errorf("工具名非法: %q", tool.Name)
		}
		if seenTools[tool.Name] {
			return fmt.Errorf("工具名重复: %s", tool.Name)
		}
		seenTools[tool.Name] = true
		if tool.Handler == "" || seenHandlers[tool.Handler] {
			return fmt.Errorf("工具 handler 缺失或重复: %s", tool.Name)
		}
		seenHandlers[tool.Handler] = true
		if tool.Permission != PermissionReadonly && tool.Permission != PermissionFull {
			return fmt.Errorf("工具 %s 权限值非法: %q", tool.Name, tool.Permission)
		}
		if tool.Permission == PermissionFull && !tool.RequiresConfirmation {
			return fmt.Errorf("写入工具必须要求确认: %s", tool.Name)
		}
		if tool.Category == "" || tool.AuditKind == "" || strings.TrimSpace(tool.Description) == "" {
			return fmt.Errorf("工具 %s 缺少 metadata", tool.Name)
		}
		var schema map[string]any
		if err := json.Unmarshal(tool.InputSchema, &schema); err != nil {
			return fmt.Errorf("工具 %s inputSchema 不是合法 JSON: %w", tool.Name, err)
		}
		if schema["type"] != "object" {
			return fmt.Errorf("工具 %s inputSchema 必须为 object", tool.Name)
		}
	}
	return nil
}

func splitList(raw string) []string {
	var out []string
	seen := map[string]bool{}
	for _, part := range strings.FieldsFunc(raw, func(r rune) bool { return r == ',' || r == '，' || r == ' ' }) {
		value := strings.TrimSpace(part)
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		out = append(out, value)
	}
	return out
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}
