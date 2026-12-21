# 审计日志 · 表格视图重新设计（2026-12-21）

设计帧：`UI.pen` 页 `r6yEJL`（审计日志）→ `n7Z3w`「审计日志 · 表格视图（主题对齐终稿）」，坐标 `(0,1992)`；预览 `UI/measure/data-mgmt-redesign/11-audit-log-table.png`。旧会话时间线帧保留为旧版对照，不再作为实现目标。

## 布局决定

- 去掉「左侧会话列表 + 右侧详情」双栏；主内容区只有一个全宽表格卡片（页面内宽约 1014px），由页面自身滚动。
- 页头：标题 + `audit-trail.jsonl · 对比 / 审计 / 应用 / MCP / 操作审计的完整事件流`；右侧总条数胶囊 + 刷新。
- 表格上方筛选条：`全部 / MCP / 操作审计 / 对比 / 审计 / 应用`（带数量胶囊）+ 关键词搜索框（工具、对象、操作）+「显示配置内容」+ 刷新。
- 表格列：
  | 列 | 内容 |
  |---|---|
  | 时间 | 两行：`HH:mm:ss`（mono）+ `YYYY-MM-DD` 次要信息 |
  | 状态 | 成功（绿）/ 失败（红）/ 进行中 |
  | 类型 | MCP / 操作审计 / 对比 / 审计 / 应用（各自色相，文字不只靠颜色） |
  | 操作 / 事件 | 主标题（可读 label，如 `MCP 工具 · publish_config · app.yaml @ prod`）+ 次行（工具要点/失败原因/sessionId） |
  | 对象 | prod / app.yaml、预设名或 — |
  | 结果 / 耗时 | 事件数、diff 指标、耗时 |
  | 展开 | 行尾 chevron；选中行高亮并切换为向下箭头 |
- 行内展开详情（不是右侧面板）：
  - 选中行 accent 左边条 + 深蓝底；
  - 展开区横跨整行：scope / RPC / remote / 耗时 / sessionId 胶囊；右侧「事件明细 · 已脱敏 · 复制 JSON」；
  - 全宽 monospace JSON 原始事件（只读、完整）；底部说明令牌、密码、正文与 confirm 串不入审计，正文只记 contentLength。
- 空态：表头保留，表体显示「没有匹配的审计记录」+ 清除筛选/刷新，不再退回左右布局。
- 表尾：总数/当前显示、每页条数、分页；表格行高约 50px，选中展开行约 52px + 182px 详情。

## 状态与交互

- 每行是一个 sessionId（单事件 MCP/操作记录一行；compare/audit/apply 多事件会话一行，展开按时间展示事件明细）。
- 点击整行或行尾 chevron 展开/收起；同一时间默认只展开一行，可多选展开由后续交互决定（首版单行展开）。
- 类型筛选与搜索组合过滤；显示配置内容只影响 JSON 中内容字段的展示，不改变审计记录本身。
- 行内展开保留复制 JSON；复制整段会话/单事件由展开区按钮提供。

## 为什么用表格

- 审计是「按时间找一条操作」的检索任务，表格的固定列（时间 / 状态 / 类型 / 操作 / 对象 / 结果）便于横向扫读和排序；
- MCP 工具调用与操作审计记录都是一条事件一个可读标题，表格比左栏卡片列表更像日志/审计控制台；
- 详情改为行内展开后，视线不需要左右往返，窄窗口也不会挤压详情列。


## 打磨稿修订

- 筛选条：类型标签改为「名称 + 右侧计数」双节点，计数完整可读；搜索框加宽到 260px 并加 `⌘K` 键帽提示；`显示配置内容` 与搜索框间距统一。
- 表头/表体：时间列带排序提示；状态改为细描边胶囊 + 状态点；类型改为色点 + 色字；悬停行、斑马行、选中行区分；操作/事件两行层次（主标题 + 次要说明/错误原因）。
- 行内展开重新设计：不再直接塞一段会折行的 JSON 字符串，而是「事件明细」标题 + scope/RPC/成功胶囊 + 复制 JSON / 原始 JSON 动作；四个等宽摘要格（工具、目标、耗时、远端地址）；六个等宽参数格（标签在上、等宽值在下，完整可读）；底部安全提示 + sessionId。状态用色克制（成功绿、失败红、MCP 蓝、操作审计琥珀、对比青绿、应用紫）。
- 侧栏补齐底部「消息中心 / 版本号 / 收起」；页头 `26 条记录` 改为中性胶囊，刷新按钮与筛选条分离。
- 备注：截图仅为设计稿；代码实现仍待按新稿落地。


## 主题与对齐终稿（2026-12-21）

- **主题严格复用现有变量**：页面 `$bg #1E1E1E`、卡片 `$bg2 #252526`、控件 `$bg3 #2D2D30`、悬停 `$bgHover #37373D`、激活 `$bgActive #094771`、主强调 `$accent #007ACC` / `$accentSoft #007ACC26` / `$accentLine #007ACC59` / `$accentText #4FC3F7`、强调底文字 `$onAccent #000000`、正文 `$text #CCCCCC`、次要 `$textDim #A8A8A8`、分隔 `$border #3E3E42`、成功 `$green #4EC9B0`、失败 `$redText #FF8F8F`；不再使用自造的深蓝/亮绿/紫/琥珀等色值。
- **壳层与现有设计帧一致**：侧栏宽度 184（`$bgSide #202020`，右边线 `$border`）；页头高 78（`$bg2` + 底边线）；内容区 `x=202, width=1052`；刷新按钮、记录数、分页、筛选标签均为 28/26px 高，遵循现有紧凑控件尺寸。
- **文字与容器真正居中**：所有标签页、记录数胶囊、状态徽标、复制/原始 JSON 按钮、分页按钮的文字节点改用 `textGrowth="fixed-width-height"`，并设置固定宽高 + `textAlign="center"` + `textAlignVertical="middle"`；修正了上一稿文本未真正居中（字符贴左/贴顶）的问题。表格数据列按表头左对齐，数值/状态/按钮列居中。
- **布局尺寸**：表格头部 43px；普通行 56px；选中展开行 56px；行内详情 236px；表尾 45px。摘要格 4 等分（247px），参数格 6 等分（162px），统一 18px 内边距、8px/5px 间距节奏。
- 实现状态（2026-12-21）：已按本稿重写 `src/components/LogViewer.tsx` 与对应样式为全宽表格：类型/计数标签、搜索、显示配置内容、行内展开单事件摘要与操作参数、多事件时间线、原始 JSON、筛选空态、分页；旧左右布局已移除。新样式统一隔离在 `log-table-*` 命名空间，继续使用现有主题变量。


## 其他日志类型的推演（2026-12-21）

在主题对齐终稿之外补齐三类日志/状态的独立设计帧（均位于 UI.pen 审计日志页，y=1992，主题变量与壳层尺寸与终稿一致）：

1. **会话类日志行内事件时间线** — 帧 `nWpDZ`（x=1344），预览 `12-audit-log-sessions.png`
   - 选中「应用」类型的 `application.yaml` 会话（`apply-mrw6x2a_18`，5 事件，3 项，写后回读通过），表格其它行同时展示 MCP、失败对比、审计、操作审计等日志。
   - 行内详情不是单事件 JSON，而是「会话明细」：scope/sessionId/成功胶囊、复制会话 JSON、全部展开、4 个会话摘要格（对象 / 目标 / 事件数 / 耗时）。
   - 事件时间线：时间（毫秒 mono）/ 事件点 / kind（如 apply_session_start、apply_selection、apply_dryrun、apply_item_result、apply_verify）/ 摘要 / 右侧指标；当前事件行 accentSoft 高亮，提示点击事件查看 JSON。
   - 失败对比行显示 `compare_error · 读取右侧配置超时`；审计行显示 3 个环境、4 事件。
2. **操作审计详情 + 状态筛选** — 帧 `xSUXB`（x=2688），预览 `13-audit-log-operations.png`
   - 筛选条「操作审计」激活；数据行只显示操作审计（新建忽略预设、上传 WebDAV、删除规则、信任 SSH 主机密钥、清空版本历史、写入系统凭据）。
   - 同时推演「进行中」状态（蓝色 task-running 色调 + 次要文字 dim，不误用失败红）。
   - 选中 `rule_delete`：操作明细胶囊（scope operation / rule_delete / 成功），4 个摘要格（动作、对象预设、规则模式、影响范围），5 个参数格（presetId、presetName、ruleId、pattern、onlyDataId），底部说明凭据/私钥不入审计 + sessionId。
3. **筛选无结果空态** — 帧 `A4jHZ`（x=4032），预览 `14-audit-log-empty.png`
   - 筛选条「操作审计」激活，搜索框填入 `rotate-token` 并显示聚焦描边与清除 ×。
   - 表头保留，表体居中显示 search-x 图标、`没有匹配的审计记录`、当前筛选条件、建议文案、`清除筛选` 主按钮与 `刷新` 次按钮；表尾显示 `共 26 条会话 · 当前筛选 0 条`，注明筛选条件不会写入审计记录。

其余已有类型在此前帧中已覆盖：MCP 单事件详情（`n7Z3w`）、操作审计行（`xSUXB` + `n7Z3w`）、对比/审计/应用在表格与会话时间线中展示。代码实现仍待按设计稿落地。


## 实现记录（2026-12-21）

- **组件**：`LogViewer.tsx` 重写为 `<table class="audit-log-table">`（全宽 7 列：时间 / 状态 / 类型 / 操作·事件 / 对象 / 结果·耗时 / 展开）。每行一个 sessionId，点击整行或键盘 Enter/Space 行内展开；同一时间只展开一行。
- **筛选**：全部 + 各类型标签带计数（compare / audit / apply / mcp / operation），点击已激活类型恢复全部；搜索覆盖标题、sessionId、kind/tool/rpc/error/note/dataId 与 operation 参数；显示配置内容沿用 `useRememberedState("log.showContent")` 并影响含 config 内容的事件行显示。
- **单事件详情（MCP / 操作审计）**：标题 + scope/工具或会话/状态胶囊 + 复制 JSON；四格摘要（工具/目标/耗时/远端 或 kind/target/status/session）；operation 键值以等宽格展示；底部脱敏提示 + sessionId；原始事件流 `<details>` 默认折叠。
- **多事件会话（对比 / 审计 / 应用）**：四格会话摘要（对象/目标/事件数/耗时）+ 事件时间线；事件行保留 `<details>` 可控展开（`openEvents` 按原始 index 身份，显示与否在 map 内决定）+ 全部展开/全部收起 + 事件 JSON payload + 原始 JSONL；payload/jsonl 通过共享 scroll reset hook 复位。
- **空态与分页**：全部为空时显示原空态/空态提示/Web 模式提示；有数据但筛选无结果显示「没有匹配的审计记录」+ 当前筛选条件 + 清除筛选/刷新；表尾显示当前范围/总数、每页 20/50/100、页码/上一页/下一页。
- **样式**：新增 `.log-table-*` 样式全部使用现有主题变量（bg/bg2/bg3/bgHover/bgActive/accent/onAccent/accentText/text/textDim/textHi/border/green/redText/amber），复用 `task-status-*` 语义色；`log-viewer` 旧左右布局 CSS 与旧 `.log-detail-*`/`.log-item-*` 覆盖块已删除；新类避开 AuditView 已占用的 `.audit-detail*` 命名。
- **测试**：`LogViewer.test.tsx` 重写为 6 个表格用例（实时/持久化/回退/类型筛选/键盘可达/MCP 与操作详情+搜索空态）；`operationAudit/LogViewer/auditSessionLog` 13 tests；全量 UX guards 128/1057 通过；`typecheck`、`build:web`/`check:bundle`、`wails build -s` 通过。本机预览 `v1.13.5-local.21`。
