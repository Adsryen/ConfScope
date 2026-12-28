# ConfScope 内置 AI 资产（Skill / Prompt / Tool）

这里是 ConfScope 内置 AI 助手的**单一资产目录**：提示词、内置 Skill、工具定义都随二进制通过 Go `embed` 打包，不依赖用户目录，也不依赖外置 MCP 客户端。前端真实执行器位于 [`src/lib/aiToolExecutor.ts`](../src/lib/aiToolExecutor.ts)。

## 目录

```text
ai/
├── embed.go                 // go:embed prompts / skills / tools
├── catalog.go               // 加载、校验、按权限过滤与组合系统提示词
├── catalog_test.go
├── prompts/
│   ├── system.md            // 角色、事实原则、输出边界
│   ├── permission-readonly.md
│   ├── permission-full.md
│   └── tools-usage.md       // 工具调用总则（先读工具、如实说明、不伪造执行）
├── skills/                  // 8 个内置 Skill
│   ├── connection-management/SKILL.md
│   ├── global-variables/SKILL.md
│   ├── config-compare/SKILL.md
│   ├── audit-matrix/SKILL.md
│   ├── change-safety/SKILL.md
│   ├── ssh-tunnels/SKILL.md
│   ├── bulk-variable-application/SKILL.md
│   └── app-settings/SKILL.md
└── tools/                   // 19 个内置工具（7 只读 + 12 写入）
    ├── list_connections.json
    ├── get_connection.json
    ├── list_connection_variables.json
    ├── get_ai_settings.json
    ├── create_connection.json
    ├── update_connection.json
    ├── delete_connection.json
    ├── upsert_connection_variable.json
    ├── delete_connection_variable.json
    ├── list_ssh_profiles.json
    ├── get_ssh_profile.json
    ├── create_ssh_profile.json
    ├── update_ssh_profile.json
    ├── delete_ssh_profile.json
    ├── bind_ssh_profile_to_connection.json
    ├── bind_variable_to_connections.json
    ├── batch_update_connections.json
    ├── list_app_settings.json
    └── update_app_settings.json
```

## 权限分层

- `readonly`（默认）：只读工具（连接列表/详情、变量元数据、AI 设置摘要、SSH 档案列表/详情、应用设置摘要）；不调用任何写入工具。
- `full`：在只读工具之外允许写入工具；所有写入工具 `requiresConfirmation: true`，执行前必须展示变更预览并等待用户确认，执行后写入操作审计。
- 前端执行器 `executeAITool(name, rawArgs, permission, options)` 再次校验权限：未知工具、只读调用写工具、未确认的写工具都会返回 `ok: false` 且不落盘。
- 权限字符串与 `src/store/settings.ts` 的 `AIPermissionMode`、`internal/app/ai.go` 的 `permissionMode` 一致。

## 工具能力与脱敏约定

- **连接**：`list_connections` / `get_connection` 只返回脱敏摘要（Base URL 去除 userinfo、查询串与片段；不返回 password、AccessKey、Token、`secretRefs` 明文，只返回是否已配置）。`create_connection` / `update_connection` / `delete_connection` 通过现有 store 与系统凭据库执行；敏感字段写入 vault 指针并清空内联值，空字符串表示清除旧凭据。`batch_update_connections` 仅允许非敏感白名单字段，全量校验后才逐条写入。
- **全局变量**：`list_connection_variables` 不返回敏感值；`upsert_connection_variable` 的敏感值只写 vault；`delete_connection_variable` 连同凭据清理。`bind_variable_to_connections` 把目标字段设为 `${KEY}`，并无条件从 `secretRefs` 摘除对应旧指针；删除旧系统密文是 best-effort，缺失/不可用只记非致命 `warnings`/`cleanupWarnings`，连接仍更新为变量引用并落盘；返回每连接 updated/skipped/errors 与 warnings。清空连接/SSH 字段同样先摘指针再尽力删除旧密文，不因凭据缺失阻止核心更新/删除；不会把旧 inline 凭据自动迁移到凭据库。
- **SSH 档案**：`list_ssh_profiles` / `get_ssh_profile` 只返回主机/端口/用户名/认证方式与 hasPassword/hasPrivateKey 等状态和引用连接。`create_ssh_profile` / `update_ssh_profile` 的密码、私钥、口令通过大凭据库（`writeAndVerifyLargeSecret`）保存，`sshSecretRefs` 只存指针；空字符串清除。`delete_ssh_profile` 先用 `countSSHProfileReferences` 做引用保护，被引用时拒绝并返回引用清单。主机密钥信任由用户在探测界面单独确认，工具不自动信任或绕过。
- **应用设置**：`list_app_settings` 返回 compare 排序、ignoreKeyRules 预设摘要、duplicateCheck 与 AI 服务摘要（不含 Key/凭据指针）；`update_app_settings` 仅允许 `compare.sortConnections/sortNamespaces`、`ignoreKeyRules.defaultPresetId/activePresetId`、`duplicateCheck.keyDupEnabled/exactBodyEnabled/ignoredKeyPatterns`，其它字段明确拒绝。
- **受限/不支持字段**：当前连接模型（`src/store/connections.ts` 的 `Connection`）不持久化 `description` 字段，连接相关写工具传入 `description` 会返回明确错误而不是静默丢弃；`secretRefs`、`sshSecretRefs`、`sourceType` 等内部字段不可经 AI 工具修改。`accessKeyId` 与其它连接凭据一样由系统凭据库保存，只返回是否已配置。

## 前端执行器导出

`src/lib/aiToolExecutor.ts`：

- `parseAIToolArguments(raw)`：解析/校验 JSON 对象参数（非法 JSON、数组、null 抛出明确错误；`executeAITool` 会捕获为 `ok: false`）。
- `redactAIToolArgsForDisplay(name, args)`：确认预览脱敏，敏感键显示 `••••••`，普通变量值保留。
- `isAIToolAllowed(name, permission)`：按工具权限与当前权限判断是否允许。
- `executeAITool(name, rawArgs, permission, options?)`：真实执行 19 个工具，返回 `{ ok, content, data?, error? }`；`content` 为紧凑 JSON 字符串；错误内容同样脱敏后返回，不向调用方抛出。

## 新增 Skill

`skills/<name>/SKILL.md` 必须带 frontmatter：

```markdown
---
name: example
title: 示例
description: 一句话说明用途
when_to_use: 什么时候加载
permissions: readonly, full
---
```

正文建议包含「适用场景」「步骤」「安全边界」「输出要求」。技能 ID 需全局唯一。

## 新增 Tool

`tools/<name>.json` 字段：

- `name`：函数名（小写字母/数字/下划线）
- `title` / `description`
- `permission`：`readonly` 或 `full`
- `category`：`connections` / `variables` / `ssh` / `settings`
- `handler`：执行器路由键（如 `connections.list`），必须全局唯一
- `requiresConfirmation`：写入工具必须为 `true`
- `auditKind`：操作审计 kind（不得记录密钥、正文或完整参数中的敏感值）
- `inputSchema`：JSON Schema（`type: "object"`）

## 当前提供的能力

Go 侧 `confscope/ai`（package `aibuiltin`）导出：

- `ListPrompts()` / `Prompt(name)`
- `ListSkills()` / `Skill(name)`
- `ListTools()` / `Tool(name)` / `ToolsForPermission(permission)`
- `SystemPrompt(permission)`：基础系统提示词 + 对应权限政策 + 工具使用总则
- `CatalogFor(permission)`：返回当前权限可用的提示词/Skill/工具清单

Wails 绑定 `App.AIGetBuiltinCatalog(permission)` 返回该清单，供 AI 会话与前端工具执行器读取。
