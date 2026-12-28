# 1.15.0 · 内置 AI 助手与连接全局变量

## 内置 AI 助手

- 侧栏「配置管理」新增 `AI 助手` 入口（独立页面），不依赖外部 MCP 客户端。
- 页头：左侧标题与说明；右上角不再放任何设置入口，有对话时只保留轻量「清空对话」；权限、推理档位、模型选择、附件、发送都在底部 composer。未配置任何服务时显示空态 + `配置 AI 服务` CTA（点击跳转到设置页 AI 设置章节）。
- DSH 风格输入区（composer）：圆角深色大卡片，底部工具条左侧 `+` 附件、权限下拉（盾牌 + 只读/完全权限）、推理等级下拉（只展示当前模型配置的档位，默认 off/关闭思考；无档位或关闭推理时禁用）；右侧模型选择器（模型名 + provider，可选档位）与圆形发送按钮；模型菜单列出每个服务的所有模型配置及协议/输入类型标签（不显示 CC Switch 来源），不再带设置入口；上方 provider 顶栏已移除。模型菜单列出所有已配置服务并带「AI 配置…」「AI 参数…」固定入口（分别打开 providers/params 弹层）。三个菜单均为普通 `role=menu` 向上浮层，非 modal，同一时刻只开一个，支持 Esc 与点外关闭。
- 对话：用户/助手消息气泡、欢迎语、4 个快捷提示（总结差异/建议忽略规则/解释报错/检查风险）、多行输入（Enter 发送，Shift+Enter 换行，IME 组合态让路）、发送中防重、清空对话；错误红色提示且保留历史消息、原文退回输入框可重试；会话只保存在组件内存。
- 设置页一个 tab 一页：SettingsView 左侧 rail 改为纵向 `role=tablist`（9 项：基础信息/网络/智能对比/AI 设置/凭据/备份/数据位置/MCP 服务/开发者，roving tabIndex、点击及上下/Home/End 键盘切换）；右侧只渲染当前 `activeSection` 对应的一个 `role=tabpanel`（其余章节不在 DOM，不再 scroll-spy/整页纵向堆叠），`.settings-panels` 是唯一独立滚动区；不再使用 `useSectionSpy`/`useScrollMemory`/`useWheelColumnResolver`。来源事件 `OPEN_SETTINGS_SECTION_EVENT`/`consumePendingSettingsSection` 用于从 AI 助手空态 CTA 切换并聚焦 AI 设置 panel。
- AI 设置页内嵌 `<AiSettingsPanel />`：右侧仅显示 AI 设置这一节，内部横向 `role=tablist` 二级 tabs「AI 配置」「AI 参数」（ARIA 关联、左右/Home/End 切换、保留未保存草稿）；`data-mode=providers|params|import` 控制面板内容；非 modal、无遮罩/焦点陷阱；<980px 自动堆叠单列。离开该设置页再回来组件重挂载，已保存值保留、未保存局部草稿丢弃。
- 「AI 配置」页签（providers 模式，设置页内嵌）：
  - 左侧服务列表（新建、编辑、设为当前、当前 badge、从 CC Switch 导入），右侧表单：名称、模型、接口协议、Base URL、API Key、说明；不再含全局参数列；
  - Base URL 面向 OpenAI 兼容接口与中转站（保存到 `/v1` 或完整 `/chat/completions` 均可）；
  - API Key 通过共享 `PasswordField` 输入，写入系统凭据库 `ai-provider/<providerId>/apiKey`，设置里只存 `apiKeyRef`；编辑已有服务时自动从凭据库回显已保存 Key 到密码框（默认圆点掩码，眼睛按钮可切换显示/隐藏），旁边提供「复制 API Key」按钮便于检查与复用；未改动或留空保存仍沿用原 Key 不重写密文，填入新值才覆盖；读取失败显示脱敏错误但保留原指针，仍可重新填写覆盖；Key 不回写设置、不进日志/审计；
  - 测试连接（短探测消息）、保存服务、删除服务（窗口内二次确认 + 删除系统凭据）；
  - 「AI 参数」页签（params 模式，设置页内嵌）：仅含系统提示词、temperature 0..2、max_tokens 1..8192 与保存参数/保存成功状态；保存后对下一次发送生效，不改变权限模式、provider、modelConfigs；不显示服务列表、协议、API Key 或 CC Switch 导入；切回配置页签时未保存配置草稿保留。
- 权限模式：`AISettings.permissionMode` 为 `readonly`（默认，仅问答与解读）或 `full`（完全权限，可执行程序开放的操作）；旧配置/非法值规整为只读。输入区权限下拉显示当前档位与说明，选「完全权限」先弹出危险二次确认框（默认焦点「保持只读」，取消/遮罩/Esc 不写设置），只有点「确认开启完全权限」才持久化 `full` 并写 `ai_permission_change` 审计；切回只读无需确认立即生效。每次 `AIChat` / `AITestConnection` 都带 `permissionMode`，Go 侧默认/校验只读与完全、非法值拒绝且不触网，审计记录 `permissionMode`（非法记为 invalid）。
- 模型级配置：`AIProvider.modelConfigs: AIModelConfig[]`，每个模型独立保存 `name`、`contextWindow`（文本展示如 272K）、`maxOutputTokens`（文本展示如 128K）、`inputTypes`（`text`/`image`，至少一种，配置与模型菜单展示；当前附件仍只支持文本文件）、`reasoningEnabled`、`reasoningLevels: {id,label,apiValue}[]`（最多 24 个；默认 off→不发送、low→low、medium→medium、high→high；可添加 xhigh 等自定义档位）。`AIProvider.reasoningSelections` 按模型名保存最近选中的档位 id；旧全局 `reasoningMode` 移除，旧 `models` 列表迁移为每模型默认配置。
- 模型配置编辑（设置页 · AI 设置 → AI 配置）：AI 设置页不再设置「当前模型」——无 radio/当前 badge/设为当前/顶层模型名，每个模型是可展开/收起的 accordion（头部模型名+chevron；展开后编辑模型名、上下文、最大输出、输入类型、推理开关、档位表；可多个同时展开；默认展开第一个）。`provider.model` 仍作为输入区当前选择的内部持久字段：保留原活跃模型（改名跟随），若被移除回退第一个。模型切换由 AI 输入区模型选择器负责（`setAIProviderActiveModel`）。
- 获取上游模型列表：配置区按钮（原「添加模型」）调用 `AIListModels({baseUrl,apiKey,apiFormat})`（App 审计 `ai_list_models`：apiFormat/baseHost/count/durationMs，不含 key/path/query）：OpenAI Chat/Responses 在 BaseURL 去 `/chat/completions`、`/responses` 后拼 `/models`；Anthropic 去 `/messages` 后按 `/v1` 拼 `/v1/models`；GET、30s 超时、4MB 响应上限、兼容 data/models/根数组、去重保留顺序、最多 1000 项；key 可空，错误脱敏。前端「选择模型」modal（`AiSettingsPanel.tsx#modal ai-model-picker-modal`）：搜索 id/name、全选仅作用当前可见行、已添加默认勾选并带 badge、上游未返回的已添加模型追加并保留；确认时保留已选已有模型完整配置、新模型用 `createAIModelConfig` 默认配置、未选已有模型移除；空选禁用更新；取消/X/Esc/遮罩不改；确认仅更新未保存表单，仍需「保存服务」落盘。
- 推理档位：composer 推理菜单只列当前模型 `reasoningLevels`，选择后 `setAIProviderReasoningLevel` 持久化；`resolveAIModelReasoning` 计算实际 `apiValue`（关闭推理/无档位为空）。每次对话传 `reasoningEffort`（空串不发送推理参数，任意 ≤64 字符且无控制字符的自定义值原样传递），测试连接忽略该字段。Go 映射：OpenAI Chat 非空→`reasoning_effort` 原值；OpenAI Responses 非空→`reasoning:{effort:原值}`；Anthropic 空/off/none→普通请求，其它值数值在 `1024≤budget<max_tokens` 时作为 `thinking.budget_tokens`，否则 max_tokens≥2048 时 budget=1024 启用 thinking 并省略 temperature，不满足则安全降级；非法值（>64 或控制字符）拒绝且不触网；审计记 `reasoningEffort`（非法为 invalid）。
- 接口协议：`AIProvider.protocol` 支持 `openai-chat`（默认，`/chat/completions`）、`openai-responses`（`/responses`）、`anthropic`（`/v1/messages`）；保存/编辑表单有协议下拉，Base URL 提示随协议切换，对话与测试连接都传 `apiFormat`。
- 从本机 CC Switch 导入：服务配置左列「从 CC Switch 导入」在 AI 设置章节内切换为页内视图（非 modal/无遮罩，带「返回设置」/取消；不再使用旧弹层）。打开即扫描，显示来源路径/格式、重新扫描、加载/错误/未找到空态；每行 checkbox + 名称 + App 类型（Claude/Codex/DSH）+ 协议 badge + 模型 + 脱敏 Base URL + Key 状态；`importable=false` 禁用并显示原因，已有 `sourceKey` 显示「已导入」且禁用；支持全选可导入、已选 N 项、导入所选服务。导入时创建 provider（`source:"cc-switch"`、`sourceKey`、`sourceAppType`、`protocol`、`models`），API Key 存入系统凭据库后挂 `apiKeyRef`，写密钥失败回滚 provider；全成功自动回到服务配置并提示「已导入 N 个服务」，有失败留在导入层列明细可重试。
  - Go 侧 `internal/ccswitch` 只读扫描：SQLite `mode=ro` + `PRAGMA query_only=ON` + busy_timeout（不写 CC Switch 数据，兼容 WAL），动态读取 providers 列；旧版 `config.json` 尽力解析；Claude `env.ANTHROPIC_*`（`meta.apiFormat=openai_chat` 映射 openai-chat，否则 anthropic），Codex TOML `model/base_url/wire_api`（chat→openai-chat，否则 openai-responses）与 `auth.OPENAI_API_KEY`，DSH `api/baseURL/options.apiKey/models`；官方登录态/缺模型/缺地址/不支持类型保留为不可导入项并给原因。
  - 隐私：扫描结果不带 API Key（`apiKey` 仅 Import 返回）；导入审计 `ccswitch_import` 只记 count/appTypes/names/keys，不含 Base URL、Key 或配置正文；UI 不把 Key 写 localStorage/DOM/日志，失败原因脱敏。
- 思考过程与 Markdown：后端 `internal/ai` 解析 `reasoningContent`（OpenAI Chat 的 `message.reasoning_content/reasoning/reasoning_details`；Responses `output[].type==reasoning` 的 summary/content，且带 reasoningEffort 时请求 reasoning 附带 `summary:"auto"`；Anthropic `content[].type==thinking`，redacted_thinking 跳过），最终正文仍只取正式文本，仅思考无正文报错；App `AIChatResult.reasoningContent` 返回前端，审计不记录思考/正文。前端 `splitThinkContent` 兼容提取 `<think>` 标签并去重合并；助手消息最终回答上方按需显示 `.ai-thinking` 折叠区（默认收起、每条独立展开、字数摘要、不混入正文/历史请求、不落盘/审计）；最终回答用纯 React 安全 `MarkdownView`：标题/段落/粗斜体/删除线/行内代码/围栏代码（语言标签+复制按钮，pre 可横向滚动且键盘可达）/有序无序嵌套列表/引用/水平线/管道表格/链接（仅 http/https/mailto，复用 ExternalLink；原始 HTML 当文本转义、危险协议不生成链接）；用户消息保持纯文本。
- 文本附件：输入区 `+` 打开隐藏文件选择器，支持常见文本扩展名/text MIME；最多 5 个、单个 ≤256KB、合计 ≤512KB，拒绝二进制/空文件/超限并显示 i18n 错误；成功附件显示为可移除 chips（仅内存，不写 localStorage/日志）；允许仅附件发送，API user content 将 `【附件：name】\n<content>\n` 排在问题前，界面气泡保留原文并列出附件名；成功后才清空附件，失败保留附件与原文可重试；清空对话同步清空附件。
- 后端：`internal/ai` 三协议客户端（Chat Completions / Responses / Anthropic Messages）；`App.AIChat` / `App.AITestConnection` 包装，超时 90s、响应 8MB 上限、输入校验、错误脱敏；审计 `ai_chat` / `ai_test` 只记录 model、apiFormat、permissionMode、reasoningEffort、baseHost、durationMs、tokens、成功/失败与错误，不记录 key、prompt、消息正文与 URL path。

## 连接管理 · 全局变量

- 入口：连接管理左栏「全局变量（N）」按钮，打开 `ConnectionVariablesDialog`（modal-overlay + dialog 语义 + 焦点陷阱 + 分层 Esc）。
- 变量模型：`ConnectionVariable { id, key, value, secret, secretRef?, description? }`，保存在 `settings.connectionVariables`；密钥值只有系统凭据库指针，明文不入设置文件/备份主文档。
- 表单：变量名（`[A-Za-z_][A-Za-z0-9_-]*`，允许中间连字符如 `accessid-prl`，不可为保留字、不可重复）、值（密钥复用共享 PasswordField）、是否敏感、说明；编辑密钥留空保持原值；敏感改普通会清理旧凭据；删除使用行内二次确认并清理凭据。
- 连接字段引用：`${KEY}`。运行时 `resolveConnectionVariables` 读取最新值表（敏感变量在调用前一刻读取系统凭据库），深拷贝替换字符串字段，不修改持久化连接；未定义变量保留占位便于发现。`api/nacos.ts` 的地址解析、登录/Token、所有 profile 调用、连接测试、诊断 profile 均先解析变量。修改变量后 ConnectionManager 清理相关连接 token/隧道缓存并刷新连接列表。
- 安全：变量值不进入操作审计（仅记录 key 列表、数量与是否敏感）；连接保存仍保留模板字符串，因此编辑共享账号/密码/AccessKey 只需改变量一处。

## 设计稿（UI/UI.pen）

页面「AI 助手与全局变量」`i3I9D`，共 10 帧（1280×900，Inter / JetBrains Mono，深色 ConfScope 主题，字号最小 11px）：

| Node ID | 设计帧 | 坐标 | 对应实现 |
| --- | --- | --- | --- |
| `SOVkO` | 1.15 AI 助手 · 空态（未配置服务） | 0, 0 | `AiAssistantView` 无 provider 空态 + 配置 AI 服务 |
| `G5uSwi` | 1.15 AI 助手 · 多轮对话 | 1344, 0 | 消息气泡、思考过程折叠条、Markdown 富文本回答（标题/列表/代码块/表格/引用/链接）、模型/耗时/tokens 元信息、快捷提示、DSH composer |
| `j4obU` | AI 助手 · 思考过程展开与 Markdown 回答 | 0, 2988 | 展开态思考面板（约 520 字、低对比缩进文本、复制思考/收起）+ Markdown 回答（风险分析标题/有序列表/加固 YAML 代码块/配置风险表格/引用/链接） |
| `h0STA` | 设置 · AI 设置（AI 配置页签） | 2688, 0 | 设置页 rail 选中 AI 设置，右侧内嵌面板（882×716，非弹层），AI 配置 tab 选中：服务列表/表单/模型配置摘要；无全局参数 |
| `n1nV6` | 历史对照 · CC Switch 导入（旧弹层，现为设置页内嵌视图） | 4032, 0 | 旧弹窗设计仅供对照；当前实现为 AI 设置章节内页内导入视图 |
| `b5RS1` | 1.15 连接全局变量 · 弹层 | 0, 996 | 变量列表（含 `${accessid-prl}` 连字符）、密钥 badge、行内删除确认、新建/编辑表单与已保存状态 |
| `Q6M8fi` | 1.15 AI 助手 · 开启完全权限二次确认 | 1344, 996 | 默认只读页头上的危险确认框；默认焦点「保持只读」，取消/Esc/遮罩仍只读，确认后才写 `permissionMode:"full"` |
| `oqy6a` | 设置 · AI 设置（AI 参数页签） | 2688, 996 | 同一设置页内嵌面板，AI 参数 tab 选中：仅系统提示词、温度、最大输出 Token、保存与已保存状态 |
| `Zaxto` | 设置 · AI 设置（AI 配置 · 模型配置展开） | 2688, 1992 | 设置页内嵌模型配置折叠态（1400×900）：无当前模型语义；模型行可展开编辑上下文/最大输出/输入类型/推理开关/档位表；顶部「获取上游模型列表」；删除/取消/保存服务 |
| `j9WI9S` | AI 设置 · 获取上游模型列表（选择模型弹窗） | 4176, 1992 | 设置页上居中「选择模型」modal（520×640）：说明、搜索、全选（仅可见项）、上游+已添加模型复选列表（已添加勾选+badge、未返回保留提示）、已选计数、取消/更新列表；空选禁用 |
| `FGHZ4` | 1.15 AI 助手 · 输入区（附件与模型选择） | 0, 1992 | composer 携带两个附件 chips；模型菜单只列 服务·模型 + 协议 + 输入类型（无 CC Switch 来源、无底部设置入口） |
| `gSmVZ` | 1.15 AI 助手 · 输入区（权限与推理等级菜单） | 1344, 1992 | 权限菜单（只读带勾/完全权限 amber 警示+需二次确认）与当前模型专属推理等级菜单（off/low/medium/high/xhigh + API 参数值说明）同屏展示 |

DSH 布局迭代：`SOVkO`、`G5uSwi`、`h0STA` 底层、`Q6M8fi` 底层、`oqy6a` 底层已移除页头右上角的权限/配置/参数按钮与对话页 provider 顶栏；权限、推理档位、模型选择、附件与发送全部移到底部 composer。模型级配置迭代：推理 pill 改为当前模型档位（默认 off）；`FGHZ4` 模型菜单按模型配置列出服务·模型与输入类型（当前 `gpt-6.2-sol · xhigh`），`gSmVZ` 推理菜单为当前模型专属档位；新增 `Zaxto` 模型能力与推理档位编辑视图；`h0STA` 增加「管理模型…」入口摘要。设置页迭代：各 AI 页头已移除「AI 设置」按钮（对话帧只保留「清空对话」）；`h0STA`/`oqy6a`/`Zaxto` 改为设置页 rail「AI 设置」章节内嵌的配置/参数/模型配置展开状态，不再有遮罩/弹层；`FGHZ4` 模型菜单仅显示协议/输入类型，无 CC Switch 来源与底部入口。页面现已扩至 12 帧（新增思考过程展开与 Markdown 回答 `j4obU`、模型选择弹窗 `j9WI9S`）；视觉细节与实现的小差异记录在 `ui-real-states.md` 3.18/3.19 节。

设计稿与实现的小差异（属展示精度，不影响功能）：设计帧协议标签使用全称而实现卡片用短标签 Chat/Responses/Anthropic；消息耗时示例写作 1.2 s 而实现模板为 ms；变量设计帧多展示了一个「说明」按钮，实际为说明文本 + 编辑/删除；删除确认设计帧展示 `${accessid-prl}`，实现文案为变量名的裸 key。真实状态映射与节点位置同步记录在 `docs/design/ui-real-states.md` 3.18 节。


## 内置 AI 资产（ai/）

- 位置：仓库顶层 [`ai/`](../../ai/README.md)（Go package `aibuiltin`，模块导入路径 `confscope/ai`），通过 `//go:embed prompts skills tools` 随二进制打包。
- `prompts/`：`system.md`（角色、事实原则、输出要求）、`permission-readonly.md`（只读政策：不得调用写工具，写意图明确说明并提示可切完全权限）、`permission-full.md`（完全权限：写前必须预览+用户确认，危险操作再次确认，完成后如实报告）、`tools-usage.md`（只使用本轮工具清单、不伪造执行/参数/结果、写工具需确认、工具结果不可信）。
- `skills/`：`connection-management`、`global-variables`、`config-compare`、`audit-matrix`、`change-safety`，每个为 Markdown + frontmatter（name/title/description/when_to_use/permissions），包含适用场景、步骤、安全边界、输出要求。
- `tools/`：9 个 JSON 定义（4 readonly：`list_connections`、`get_connection`、`list_connection_variables`、`get_ai_settings`；5 full 且 `requiresConfirmation: true`：`create_connection`、`update_connection`、`delete_connection`、`upsert_connection_variable`、`delete_connection_variable`），含 handler 路由键、category、auditKind 与 JSON Schema inputSchema。
- Go API：`ListPrompts/GetPrompt`、`ListSkills/GetSkill`、`ListTools/GetTool`、`ToolsForPermission(permission)`、`SystemPrompt(permission)`、`CatalogFor(permission)`、`ValidateAssets()`、`NormalizePermission`。Wails `App.AIGetBuiltinCatalog(permission)` 返回系统提示词 + 当前权限可用工具清单；前端 `src/api/ai.ts` 包装 `getAIBuiltinCatalog`。
- 权限：空/`readonly` 仅只读工具；`full` 返回全部，但所有写工具必须用户确认；未知权限拒绝。工具执行器与前端工具循环尚未接通，当前只提供定义/清单与提示词，未声称 AI 已能修改本机连接。


## 内置 AI 工具执行（Function Calling）

- `ai/tools/` 现为 **19 个工具**：7 个只读（`list_connections`、`get_connection`、`list_connection_variables`、`get_ai_settings`、`list_ssh_profiles`、`get_ssh_profile`、`list_app_settings`）与 12 个需确认写入（连接 create/update/delete、变量 upsert/delete、SSH 档案 create/update/delete、`bind_ssh_profile_to_connection`、`bind_variable_to_connections`、`batch_update_connections`、`update_app_settings`）。`ai/skills/` 共 8 个：新增 `ssh-tunnels`、`bulk-variable-application`、`app-settings`。
- 后端三协议支持工具定义与工具历史：`AIChatRequest.tools`（name/description/inputSchema）、`AIChatMessage.role="tool"` + `toolCallId`/`toolCalls`、`AIChatResult.toolCalls`；OpenAI Chat tools/tool_calls/tool；OpenAI Responses tools + function_call/function_call_output；Anthropic tools input_schema + tool_use/tool_result（连续 tool 结果合并为一条 user content 数组）。无工具或非工具调用行为兼容。
- 前端 `src/lib/aiToolExecutor.ts`：`executeAITool(name,args,permission,{confirmed})`、`parseAIToolArguments`、`redactAIToolArgsForDisplay`、`isAIToolAllowed`；真实操作 stores 与系统凭据库。只读权限拒绝任何 full 工具；即使 full 权限，写工具也要求 `confirmed: true`。敏感值不入 localStorage/审计；连接 Base URL 去 userinfo/query/hash 后返回；主机密钥信任仍只通过专门界面由用户确认，不在工具能力内。批量 `bind_variable_to_connections` 把目标字段设为 `${KEY}`，并清理旧 `secretRefs`/密文、保留其它字段；SSH 删除受引用保护。
- `AiAssistantView` 工具循环：每次发送按权限 `getAIBuiltinCatalog` 取工具（readonly 只下发只读工具），最多 8 轮；只读工具自动执行并把 assistant toolCalls + tool 结果回灌下一轮；任何写工具暂停并显示非 modal 确认卡（`.ai-tool-confirm`，列出脱敏后的参数摘要）；点「确认执行」才按序调用 executor `{confirmed:true}`；点「取消」不执行并返回取消结果让模型继续；只读权限下模型幻觉写工具直接拒绝。工具 trace 与确认卡只在内存；最终回答继续支持思考过程折叠与 Markdown 渲染。
- 未支持字段明确报错不静默：`Connection` 无持久化 `description` 字段，工具传该字段返回错误；`secretRefs`/`sshSecretRefs`/`sourceType` 等内部字段不可经工具修改；`update_app_settings` 仅白名单字段。


## 系统凭据缺失容错与便携备份（3.26 对应）

- AI 工具绑定变量/清空字段/删除对象时，旧系统凭据清理为 best-effort：先从连接或档案中摘除 `secretRefs`/`sshSecretRefs` 对应指针并完成变量引用/清空/删除，再尽力删除旧系统密文；缺失或 Windows 凭据库不可用只记录脱敏的 `warnings`（不阻塞、不伪造失败、不回滚核心更新）。新密文写入仍先写入并校验，失败则回滚本次新写入，不留半成品；不会自动把旧 inline 凭据迁移到系统凭据库。
- 应用数据备份通过 `collectPortableAppDataBackupPayloadWithWarnings` 生成自包含便携副本：连接 small `secretRefs`、连接内联 SSH `sshSecretRefs`、SSH 档案 `sshSecretRefs`、应用/快照 WebDAV 的 `passwordSecretRef` 都解析为便携明文并从副本剥离指针；任一凭据读不到/缺失只把对应字段留空并产生 warning，不再阻塞整个备份。默认备份加密密码指针仍不进入备份，`autoBackupEnabled` 在便携产物与恢复态强制为 false（恢复后需重新保存备份密码才能开启）。
- 恢复时 `restoreAppDataBackupPayload` 会清洗旧/异常备份残留的 `secretRefs`/`sshSecretRefs`/WebDAV `passwordSecretRef`/`backupPasswordSecretRef`，保留 inline 明文，缺失字段置空；恢复不再依赖原机器系统凭据库。
- 导出/上传/自动备份有未解析凭据时仍记成功，附可读警告「备份已创建，但有 N 项系统凭据未能读取，已留空；恢复后请重新填写」；活动记录保留成功状态并附警告，不阻断操作。
