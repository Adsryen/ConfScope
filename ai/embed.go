// Package aibuiltin 提供 ConfScope 内置 AI 提示词、Skill 与工具定义的单一资产目录。
package aibuiltin

import "embed"

//go:embed prompts skills tools
var assets embed.FS
