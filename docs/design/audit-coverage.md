# 审计日志覆盖范围（2026-12-21）

持久化事实源：`[数据根]/audit-trail.jsonl`。前端经 `window.__auditBridge → AppendAuditEvent`，Go 侧经 `audit.Append` 写入同一文件；不记录令牌、密码、secret 值、写工具 confirm 串或配置正文（只记录长度/摘要）。

## MCP 调用与操作

- 每次 HTTP `/mcp` 请求都会产生独立 `scope: "mcp"` 审计会话：
  - `mcp_tool_call`：成功、工具失败、未知工具、只读档拒绝写工具、生产二次确认/confirm 串失败都会记为 success/failure，带工具名、脱敏参数（connectionId/namespace/group/dataId/serviceName/pageSize/limit/allowProduction、contentLength、pathsCount）、远端地址、耗时、错误原因；
  - `mcp_rpc` / `mcp_error` / `mcp_notification`：initialize、ping、tools/list、解析失败、通知消息；
  - `mcp_auth_failed`（缺失/错误 Bearer）、`mcp_rejected`（Host/Origin/HTTP 方法）、`mcp_rate_limited`；
  - `mcp_server_start` / `mcp_server_stop` / `mcp_token_reset` / `mcp_allowlist_update` 生命周期与权限变更。
- `publish_config` / `delete_config` 作为 `mcp_tool_call` 记录目标连接、namespace/group/dataId、allowProduction、正文长度与成功/失败原因；不记录正文与密钥。
- 内存 `CallLog` 仍保留供 MCP `tail_call_log` 工具即时查看；持久审计以 JSONL 为准。

## 其他操作审计

- **前端设置与规则**（唯一写入点 `saveSettings` 的前后快照差异自动生成 `scope: "operation"`）：代理/对比/升级/启动/重复检查设置字段变更；MCP 设置字段变更（不含 token 值）；忽略预设新建/重命名/说明修改/复制新增/删除、设为全局默认、手动选择/恢复自动；规则新增（含快速忽略、行号加入）、删除、启用/停用、原因修改、pattern/范围修改；保留 `rule_delete` 与预设删除的真实前后语义。
- **连接与 SSH 档案**：连接创建/更新/删除（仅字段名，不含凭据值）、项目/环境重命名、清理预设引用；SSH 档案创建/更新/删除。
- **Go 后端高影响操作**：应用数据备份写入/读取/WebDAV 上传下载、恢复快照文件、本地快照创建/删除、快照 WebDAV 上传/导入、SSH 隧道创建/停止/全部停止、SSH 主机密钥信任、数据根迁移/回退、配置版本裁剪/策略保存/钉住状态/清空、系统凭据与大凭据写入/删除（只记录 namespace/owner/field/valueSize，不记录值）、配置源导出、更新安装程序启动。
- 配置发布/删除计划已有完整 `apply_*` 会话审计（选择、dry-run、执行、逐项结果、验证），继续保留。

## 日志展示

- `LogViewer` 新增 `mcp` / `operation` 过滤类型；独立事件（`sessionId` 唯一）按最后结果推导成功/失败，`label` 作为列表标题；旧 compare/audit/apply 会话分组不变。

## 验证

- Go：`go test ./internal/mcpdiag`；`go test ./internal/app -run 'TestSanitizeMCPArgs|TestMcpAuditLabel|TestMcpDiagnostics|Test.*Audit'` 通过；`mcpdiag` 新增覆盖 401、通知、initialize、成功/失败/拒绝写/未知工具、解析失败全部回调。
- 前端：`operationAudit.test.ts`、`LogViewer.test.tsx`、`auditSessionLog.test.ts` 通过；全量 UX guards 128/1057 通过；`pnpm typecheck`、`build:web`/`check:bundle`、`wails build -s` 通过。
- 本机预览：`v1.13.5-local.19`（PID 49088）。
