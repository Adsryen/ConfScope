# Changelog

本项目的所有显著更改都将记录在此文件。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/)，
并且本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

<!--
自 1.9.2 起本文件与 tag 同步维护：发版前必须先把该版本的段落写好（scripts/verify-release-version.sh
会校验 tag / package.json / 本文件顶部三处版本一致）。本文件是发布说明的唯一事实源：
GitHub Release 正文与应用内更新面板都从这里取（scripts/sync-github-release-notes.mjs 与
scripts/extract-release-notes.mjs），1.0.0 起各段已按 tag 区间提交取证回填。

行尾「仓库指针」约定（1.12.0 起，判据钉在 tests/ux/releaseChainContractStaysAligned.test.ts）：
每条功能 bullet 的行尾带一层括号，写明这段改动的出处——PR 号、commit 短哈希、落点文件，例如
  （[#5](https://github.com/Adsryen/ConfScope/pull/5) · [825e9d8](https://github.com/Adsryen/ConfScope/commit/825e9d8) · `src/lib/yamlCompat.ts`）。
GitHub Release 正文原样渲染，用户能顺着说明点到代码；应用内更新面板是纯文本（没有链接能力），
抽取时由 changelogSection.mjs 的 stripRepoPointers 把整组括号剥掉，面板只留人话。
只有真链接才算指针：写成 `825e9d8` 反引号或 (825e9d8) 纯文本都不算，会原样落进应用——
漏接线时看得见，而不是静默丢信息。贡献者致谢放在该段的「### 致谢」小节。
-->

## [Unreleased]

### Added
- **内置 AI 助手**：支持用户配置 OpenAI 兼容服务与 AI 中转站（自定义 Base URL、模型、API Key），多服务管理与切换、测试连接、全局对话参数、多轮对话与快捷提示；API Key 仅存系统凭据库，调用记录脱敏审计
- **AI 后端调用**：Go 侧统一 Chat Completions 客户端，兼容官方接口与自定义中转路径，限制超时/消息大小/输出 Token，错误脱敏，支持连接测试与取消上下文
- **从本机 CC Switch 快速导入**：AI 服务配置新增「从 CC Switch 导入」，只读扫描本机 CC Switch SQLite（兼容 WAL，不修改其数据库）及旧版 config.json；支持 Claude / Codex / DSH 的 Base URL、模型、Key 与协议映射，列表区分可导入、已导入与不可导入原因，多选导入后 API Key 只写入 ConfScope 系统凭据库
- **AI 多协议调用**：后端与配置界面支持 OpenAI Chat Completions（/chat/completions）、OpenAI Responses（/responses）与 Anthropic Messages（/v1/messages），自动适配官方地址、中转站与带路径前缀的 Base URL；导入服务与手工服务均可编辑协议、测试连接并对话
- **AI 助手权限模式**：支持「只读」（默认，仅问答与解读）与「完全权限」两档；切换完全权限必须通过危险二次确认框（默认焦点在取消，取消/遮罩/Esc 保持只读），切回只读立即生效；权限随每次 AI 调用传给后端校验并写入操作审计，非法值拒绝且不触网
- **AI 设置迁入设置页**：移除 AI 助手页头右上角的「AI 设置」按钮与设置/导入弹窗；设置页左侧 rail 新增「AI 设置」章节（9 节），页面内嵌「AI 配置」「AI 参数」两个页签（键盘左右/Home/End 切换、保留未保存草稿）：配置页管理服务/协议/API Key/中转站、CC Switch 页内导入（非弹窗）与模型能力/推理档位，参数页管理全局系统提示词/温度/最大输出 Token；AI 助手空态「配置 AI 服务」跳转到该章节；模型选择菜单不显示 CC Switch 来源与底部设置入口，只显示 服务·模型、协议与输入类型
- **AI 助手 DSH 风格输入区**：参考 DSH 将权限、思考方式、模型选择、附件与发送全部收进底部 composer；页头右上角与 provider 顶栏不再放这些操作，模型菜单不再保留设置入口（统一由页头「AI 设置」进入）；支持文本附件 chips（最多 5 个、单文件 256KB、合计 512KB，可仅附件发送、失败保留重试）
- **模型级推理档位与能力配置**：推理不再使用内置 auto/fast/deep；每个模型独立配置上下文窗口、最大输出 Token、输入类型（文本/图片）、是否启用推理等级，以及档位名→API 参数值映射（默认 off→不发送、low/medium/high；可添加 xhigh 等自定义档位，最多 24 个）；composer 推理菜单只展示当前模型自己的档位，选择持久化到该模型；请求发送 `reasoningEffort`（OpenAI Chat→`reasoning_effort`、OpenAI Responses→`reasoning.effort`、Anthropic→thinking budget/安全降级），空值不发送推理参数，非法值拒绝且不触网，审计记录 `reasoningEffort`；AI 配置可维护多模型并切换当前模型，模型菜单列出每个服务的全部模型与输入类型
- **设置页一个 tab 一页**：左侧设置索引改为纵向 `role=tablist`（9 个 tab，支持点击与上下/Home/End 键盘切换），右侧只渲染当前章节的 `role=tabpanel`，不再把所有设置节纵向堆在同一滚动页；右栏 `.settings-panels` 独立滚动，保存提示按节显示；AI 设置作为其中一个页面，内部横向「AI 配置 / AI 参数」二级 tabs 保持，空态 CTA 跳转仍定位到 AI 设置页
- **模型配置折叠与获取上游模型列表**：AI 设置页模型配置改为每个模型可展开/收起编辑，移除页面内「当前模型/设为当前」控件（模型切换由输入区模型选择器负责）；「添加模型」改为「获取上游模型列表」：后端 `AIListModels` 只读请求上游 `/models`（OpenAI Chat/Responses）或 `/v1/models`（Anthropic），30s 超时、4MB 限制、支持 data/models/根数组兼容并按 id 去重；前端「选择模型」弹窗支持搜索、全选仅作用可见项、已添加模型默认勾选并标记、上游未返回的已添加自定义模型追加保留；确认时保留已有模型完整配置、新模型用默认配置、取消勾选移除，且只改表单草稿，需再点保存服务落盘；获取失败脱敏显示，API Key 不落日志
- **AI 服务 API Key 回显**：进入 AI 设置的已有服务时自动从系统凭据库读取并回显已保存 Key 到密码框（默认圆点掩码，可切换显示/隐藏；提供「复制 API Key」按钮便于检查与复用）；提示明确已回显/可修改/留空保存沿用原 Key；未改动或留空保存不重写密文，读取失败显示脱敏错误并允许重新填写覆盖；Key 仍只存凭据库，不写设置/日志
- **AI 对话思考过程与 Markdown 渲染**：后端三协议解析思考内容并返回 `reasoningContent`（OpenAI Chat `reasoning_content`/`reasoning`、OpenAI Responses 的 `reasoning` 输出与 `summary:"auto"` 请求、Anthropic `thinking` 块；仅思考无正文仍报错），审计不记录思考/正文；前端助手消息显示可折叠「思考过程」（默认收起、可独立展开/收起、`N 字` 摘要、`aria-expanded`/`aria-controls`），并兼容 `<think>...</think>` 提取去重；最终回答用安全纯 React MarkdownView 渲染标题、粗斜体/删除线、行内代码、围栏代码块（语言+复制）、有序/无序/嵌套列表、引用、水平线、管道表格、链接（仅允许 http/https/mailto，复用 ExternalLink；原始 HTML 转义），用户消息保持纯文本，思考/回答仅内存不写 localStorage/审计
- **内置 AI 资产目录 `ai/`**：新增 Top-level `ai/` Go `embed` 包（package `aibuiltin`）集中维护内置提示词（系统、只读/完全权限政策、工具使用总则）、5 个 Skill（连接管理、全局变量、配置对比、对比矩阵审计、安全变更与回退）与 9 个工具 Schema（4 个只读查询 + 5 个需确认写入：连接 CRUD、全局变量 upsert/delete）；提供 `ValidateAssets` 资产自检、`SystemPrompt(permission)` 组合、`ToolPermissions` 权限过滤与 `App.AIGetBuiltinCatalog(permission)` Wails 只读接口；初版仅定义；本轮已补齐至 19 工具/8 Skill 并接通执行器与模型工具循环（见下条）
- **内置 AI 工具执行与 Function Calling 闭环**：`ai/tools/` 扩至 19 个（7 只读+12 写入，含 SSH 档案 CRUD/绑定、批量 `bind_variable_to_connections`、`batch_update_connections`、应用设置白名单读写），`ai/skills/` 扩至 8 个（新增 ssh-tunnels、bulk-variable-application、app-settings）；Go 三协议工具调用（OpenAI Chat tools/tool_calls/tool、Responses function_call/function_call_output、Anthropic tool_use/tool_result）、`AIChatRequest.tools`/`AIChatResult.toolCalls`；前端 `aiToolExecutor.ts` 真实执行 19 个 handler（权限闸门：readonly 拒写、full 写工具必须 confirmed；连接/变量/SSH/设置敏感值只走凭据库，批量绑定变量会清理旧 secretRef）；`AiAssistantView` 最多 8 轮工具循环，只读工具自动执行，写工具在消息区显示脱敏参数确认卡，用户点「确认执行」才执行、取消不执行，结果回传模型继续总结；工具 trace 与确认卡非 modal，不落盘；新增 `AIGetBuiltinCatalog` 前端包装
- **设置页克制减法设计落地**：8 个非 AI 设置页按已认可设计重构样式与部分结构：右侧内容区随视窗自适应、填满可用宽度（移除固定 max-width 上限，内边距 clamp 随视窗缩放）、单面板中性深色、细分隔线替代彩色卡片/渐变/装饰性 badge，每页最多一个实心主按钮，危险操作置底且仅用低对比 danger 文字；网络三列表单改单列三行、凭据/对比/数据位置补弱说明并去彩卡、备份按钮权重收紧（仅导出加密文件为实心主按钮，恢复降为低对比 ghost danger，管理守卫同步）、MCP 状态/权限/连接/客户端配置中性平铺、开发者页承接版本历史保留策略/按新上限清理/清除本机版本历史（从数据位置迁入，更新测试）；新增 `settings.compareScopeNote`/`credentialsVaultNote*`/`dataLocationsFlowHint`/`dataLocationsCleanupHint` locale；UI.pen 新增 canonical 页面 `F4mDIa`（11 帧 1334 节点，合并 AI 设置三帧并归档旧设置稿 `qz9ai` 为历史对照）
- **AI 助手历史会话聊天记录**：新增 `src/store/aiConversations.ts` 持久化存储（`cs.aiConversations`，最多100会话/每会话500条，损坏/配额容错，active 回退，订阅同步）并注册进主数据文件 `appDataDoc`（`data.aiConversations`，旧文档缺失不清空本地历史）；AI 页新增 252px 历史会话侧栏（窄屏可折叠非 modal 抽屉）：新对话（空会话复用）、倒序列表/active 指示、单击切换恢复消息/Markdown/思考折叠/工具 trace/元信息、行内重命名（Enter/失焦保存、Esc 取消、空名拒绝）、删除行内二次确认（删除 active 自动切相邻或回空态）、清空仅清当前会话；首个问题自动标题不覆盖手动重命名；发送时先持久化用户消息、完成后追加 assistant 消息及 reasoning/trace 摘要，失败回滚（新建会话失败则删除临时会话）；附件仅存展示字段与 apiContent 上下文，不存原正文/敏感工具参数/Key/pending；等待工具确认期间禁止会话切换/修改；设计稿新增 `wWY1H` AI 助手·历史会话侧栏
- **SSH 主机密钥信任确认通用化**：后端 `KnownHosts.HostKeyCallback` 对 unknown/changed/mismatch 记录结构化挑战（verdict/host/port/recordId/hostname/keyType/fingerprint/keyBase64/recordFingerprint/knownHostsPath，按 recordID pending），新增 `SSHGetLastHostKeyChallenge`/`SSHGetHostKeyChallenge` 只读绑定、Trust 成功后清理挑战；前端中央 `wailsjs/go/app/App.ts` 的 `call` 统一拦截 `hostKeyUnknown` 错误，取挑战后经全局 `SSHHostKeyTrustHost`（复用 ConfirmModal，挂载 App 顶层）展示主机/算法/SHA256 指纹/known_hosts 路径，确认后写 `TrustSSHHostKey` 并自动重试原 Wails 调用一次；取消不写盘不重试，Trust 失败不重试，重试仍 unknown 不二次弹窗；并发同密钥共享确认、不同主机排队；changed/mismatch 硬阻断不提供信任；SSHManagerView 的 probe 确认保留；新增/更新测试 45 用例与全量 UX 守卫；设计稿新增 `tc7fG` 通用确认窗
- **凭据存储改为程序自管加密凭据库（app-vault）**：新增 `internal/securestore/vault.go`（跨平台 AES-256-GCM，`<数据根>/app-data/credentials.vault` + `credentials.key`，随机 nonce、AAD 绑定 ref/kind、原子写、并发互斥、损坏/缺 key 明确报错不静默重建）；小/大凭据与备份密码统一走自管 vault，OS 凭据管理器不再参与正常读写，仅旧条目读取时 best-effort 惰性回填；Wails API/结果签名保持，`storage=app-vault`；前端凭据/设置/备份/SSH/AI 等用户文案改「应用凭据库（本机加密）」，旧 storage 指针可读/迁移；更新凭据交互与备份恢复链路（便携备份自包含、缺失凭据留空+warning、恢复清洗旧指针）及设计稿 3.27
- **连接管理全局变量**：可在连接管理中维护全局变量，连接字段以 `${KEY}` 引用共享账号、密码、AccessKey、地址等；修改变量后所有引用连接统一生效，运行时解析不修改持久化连接，敏感变量存入系统凭据库并支持统一轮换
- **自动备份与备份密码一次保存自动复用**：设置→备份新增「配置变更后自动备份」开关（须先保存备份加密密码；清空密码自动停用并提示）；真实配置键变更经 1500ms 防抖、单飞队列与完成后补跑一次触发，自动从系统凭据库读取已保存密码，用与手动导出相同的 payload 调用后端自动备份（保留最近 10 份），不落盘密码；成功/失败记录 `auto_backup` 活动并更新最后备份时间，失败 toast/reportError 且不阻断后续恢复；面板展示最近自动备份列表并可「立即备份」；已保存密码时本地导出/恢复/WebDAV 密码字段取消必填 `*`/`aria-required`，placeholder 提示「留空使用已保存密码」且留空直接复用；新增 appDataDoc 本地写入事件总线、App watcher 挂载（水合/启动/恢复/更新检查等内部写入不误触发）、Wails 绑定/API/retest bridge 与测试（`src/lib/appDataAutoBackup.ts` · `src/lib/appDataDoc.ts` · `src/store/appDataBackup.ts` · `src/api/appDataBackup.ts` · `src/components/AppDataBackupPanel.tsx` · `src/App.tsx` · `internal/app/app_auto_backup.go`）
- **AI 会话标题改为基于最近聊天内容的 AI 摘要**：会话 store 新增 `titleSource`（default/auto/manual）、`titleGeneratedMessageCount/At` 与 `setAIConversationGeneratedTitle`（manual 保护、force 可覆盖且不改 `updatedAt`，旧标题按 legacy auto 兼容）；新增 `aiConversationTitle` 调度器：首轮最终回复持久化后首次生成，之后新增消息达到 6 条（约 3 轮）自动刷新，legacy auto 下次完成后升级，manual 自动不覆盖；调用当前 active provider/model 时带 `purpose:"title"`（后端跳过标题请求的对话审计），标题 sanitize 后最长 28 字符，失败保留旧标题可重试、同会话不并发；AI 历史侧栏每项新增「重新生成标题」图标按钮（force 转 auto）与「正在生成标题…」spinner 弱状态，手动重命名仍优先；移除旧的首条用户消息截断启发式标题调用，生成过程不阻塞发送/composer（`src/lib/aiConversationTitle.ts` · `src/lib/aiConversationTitle.test.ts` · `src/store/aiConversations.ts` · `src/api/ai.ts` · `src/components/AiAssistantView.tsx` · `src/components/AiAssistantView.css` · `internal/app/ai.go`）

### Changed
- **设置→备份重做为「本地备份 / 云端备份」两个 Tab**：顶部保留标题/说明/必填提示与共享「备份加密密码」凭据卡（两端均可保存/清除，并解锁自动备份与密码复用）；下方 segmented Tab 默认选中本地且不持久化，本地 Tab 含自动备份、本地导出、本地恢复与本地恢复确认，云端 Tab 仅含 WebDAV 配置、上传/恢复、远端列表/预览与云端恢复确认（恢复确认只在来源 Tab 显示）；活动区保留共享显示全部备份活动。Tab 支持 roving tabIndex、点击、ArrowLeft/ArrowRight 循环、Home/End、焦点跟随及完整 tablist/tab/tabpanel ARIA 关联；输入草稿、已选本地文件、远端列表、自动备份状态和进行中操作跨 Tab 保留，切换不触发保存/上传/备份/网络请求；内容切换使用 190ms 淡入 + 8px 水平位移进入动画，`prefers-reduced-motion: reduce` 显式禁用动画/transform/transition（`src/components/AppDataBackupPanel.tsx` · `src/styles.css` · `src/locales/zh-CN.json` · `src/locales/en-US.json`）

### Fixed
- **应用数据备份不再依赖源机器系统凭据库**：便携导出将连接小凭据、连接内联 SSH、SSH 档案与应用/快照 WebDAV 密码解析为自包含明文并剥离全部系统凭据指针；单项凭据缺失、状态不可用或系统凭据库读取失败时仅将对应字段留空并回调可读警告，不阻塞整个导出、不改动源数据且警告不含凭据值；恢复时剥离旧备份残留的 `secretRefs`/`sshSecretRefs`/`passwordSecretRef`/`backupPasswordSecretRef` 并强制关闭自动备份；本地导出、WebDAV 上传与自动备份均提示未解析凭据数量，自动备份活动消息附带警告但仍记录成功（`src/lib/appDataBackup.ts` · `src/lib/appDataAutoBackup.ts` · `src/components/AppDataBackupPanel.tsx` · `src/locales/zh-CN.json` · `src/locales/en-US.json`）
- **AI 写操作确认卡长参数不可操作修复**：确认卡改为受控高度（`min(46vh, 430px)`）flex 列布局，头部与底部确认/取消固定（`flex:none`），中间 `.ai-tool-confirm-scroll` 成为键盘可聚焦、`overscroll-behavior:contain` 的统一滚动区；每条待确认工具默认只显示标题/内部名/单行安全摘要（`variableKey`/连接数/字段等），参数 JSON 默认收起，逐项「查看参数/收起参数」独立展开并在最高 180px 的脱敏 `pre` 内滚动；未知工具只显示顶层 key/字符数，摘要不泄露密码/敏感变量值；展开状态随 pending 清理、新一组自动复位滚动到顶部，确认/取消原始参数与执行逻辑不变（`src/components/AiAssistantView.tsx` · `src/components/AiAssistantView.css` · `src/lib/aiToolArgsSummary.ts` · `src/locales/zh-CN.json` · `src/locales/en-US.json`）
- **备份表单必填项标记补齐**：设置→备份（保存备份加密密码、本地导出/恢复、WebDAV 设置/上传、远端恢复）与备份页 WebDAV/快照包密码表单按实际 validator 为必填项显示红色 `*` 并加 `aria-required`，可选 WebDAV 用户名/密码/远端目录不误标；备份页顶部/分组增加「带 * 为必填项」弱提示并说明已保存密码时可留空复用；原有空值/不一致校验错误、按钮与布局保持不变（`src/components/AppDataBackupPanel.tsx` · `src/components/BackupView.tsx` · `src/components/PasswordField.tsx` · `src/styles.css` · `src/locales/zh-CN.json` · `src/locales/en-US.json`）
- **被引用的 SSH 档案可快捷处理引用后删除**：引用提示区新增「取消隧道」与「切换到其他隧道」快捷操作，删除遇到引用时直接打开处理弹窗；可预览受影响连接、取消这些连接的隧道或切换到其他 SSH 档案后再删除当前档案，保留连接其它字段并清理旧内联隧道与凭据指针，更新异常时回滚并保留档案（`src/components/SSHManagerView.tsx` · `src/components/SSHProfileReferenceDialog.tsx` · `src/lib/sshProfileReferences.ts`）
- **已忽略行不再被隐藏**：配置对比与配置矩阵中被忽略规则命中的行始终保留原文，以灰显 +「已忽略」徽标展示并继续按无差异计入统计；移除会隐藏行的「显示已忽略的行」开关，历史 `showIgnored=false` 偏好不再生效；仅主动勾选「仅显示变更」时才隐藏无差异行
- **合并预览工具区空白带修复**：批量对比的合并预览头部与底部操作栏改为不换行紧凑排布，消除右侧控件与摘要因 `flex-wrap` 产生的多余换行高度，垂直空白由 108px 收回 60px，配置差异区多出 48px 可视空间；窄屏（≤1100px）才允许换行
- **操作历史「本次改动」长 diff 滚轮修复**：为操作历史「本次改动」中的 diff 设置视口内高度上限，长文件在正文内容区内直接滚轮即可滚动文件（行号与代码同步、保留横向滚动/仅显示变更/查找定位）；内层滚到边界或短内容没有溢出时把滚轮接力给外层详情列，不再被 `overscroll-behavior: contain` 吞掉而必须移出容器才能滚
- **备份快照列表按最新在前排序并可切换顺序**：进入页面默认按快照 `createdAt` 真实时间戳降序展示（缺失/非法时间沉底且保持稳定顺序），不再依赖后端目录枚举顺序；搜索框旁新增带方向图标的排序切换按钮，反复点击在「最新在前↔最早在前」间切换，搜索结果、刷新与删除后保持当前选定顺序，仅改展示不改快照数据
  (`src/components/BackupView.tsx` · `src/lib/snapshotSort.ts`)

## [1.14.0] - 2026-12-21

### Added
- **全局忽略键预设方案库**：支持多预设、全局默认、当前手动选择、连接默认回退与矩阵多环境一致回退；旧 `rules` 迁移为内置「默认方案」规则，规则支持启停、原因、范围与独立删除确认
  ([9eb2ac2](https://github.com/Adsryen/ConfScope/commit/9eb2ac2) · `src/store/settings.ts` · `src/lib/ignoreKeyPresets.ts`)
- **独立「忽略键预设」管理页**：全宽两栏布局，搜索预设、卡片状态徽标、生效优先级说明、详情摘要、全局默认条、规则编辑、空态引导与连接引用；入口归入左侧「系统设置」组
  ([9eb2ac2](https://github.com/Adsryen/ConfScope/commit/9eb2ac2) · `src/components/IgnoreKeyPresetManager.tsx` · `src/components/IgnorePresetsView.tsx`)
- **行号快捷加入忽略规则**：行号悬浮/右键弹出结构化菜单，可按仅当前 dataId、全部配置或通配模式加入当前预设，带键槽、分组、参数胶囊与键盘提示
  ([c1a49c5](https://github.com/Adsryen/ConfScope/commit/c1a49c5) · `src/components/DiffPanel.tsx` · `src/components/KeyLineActions.tsx`)
- **配置对比三态注释处理**：新增参与对比、忽略纯注释行、忽略含行尾注释三态；纯注释与行尾注释按无差异灰显并带标签，统计与导出分类同步，偏好持久化且不重取数
  ([c1a49c5](https://github.com/Adsryen/ConfScope/commit/c1a49c5) · `src/lib/ignoreComments.ts` · `src/components/IgnoreCommentsControl.tsx`)
- **MCP 与操作持久审计**：MCP 每次 RPC/工具调用、权限拒绝、鉴权失败、限流与启停/令牌重置写入 `audit-trail.jsonl`；备份、快照、SSH、版本历史、凭据及前端预设/连接/设置变更同步留痕，凭据值、令牌、配置正文与 confirm 串不入日志
  ([31fde2d](https://github.com/Adsryen/ConfScope/commit/31fde2d) · `internal/mcpdiag/server.go` · `internal/app/app_mcp_audit.go`)

### Changed
- **批量合并预览操作区改为两层**：上层展示合并预览状态、范围与预设切换，下层分组返回/统计/显示选项与过滤/导出/进入计划主操作
  ([c1a49c5](https://github.com/Adsryen/ConfScope/commit/c1a49c5) · `src/components/DiffView.tsx`)
- **连接管理增强**：连接检索支持规范化子序列匹配，连接表单可选择默认忽略预设并随连接保存，保留本地快照来源校验
  ([6bc3eae](https://github.com/Adsryen/ConfScope/commit/6bc3eae) · `src/components/ConnectionManager.tsx`)
- **设置与关于页信息架构重整**：设置页收敛为 8 节，移除重复的应用更新入口；关于页集中版本状态、跳过更新恢复提醒与相关链接
  ([604ad4f](https://github.com/Adsryen/ConfScope/commit/604ad4f) · `src/components/SettingsView.tsx` · `src/components/About.tsx`)
- **审计日志改为全宽表格**：类型计数筛选、搜索、显示配置内容、行内摘要/参数/事件时间线、原始 JSON、筛选空态与分页；不再使用左右列表+详情布局
  ([31fde2d](https://github.com/Adsryen/ConfScope/commit/31fde2d) · `src/components/LogViewer.tsx` · `src/styles.css`)

### Fixed
- **审计覆盖遗漏与失败状态误判**：MCP 工具执行失败、只读档拒绝写工具、未知工具、解析失败与拒绝请求均如实落盘，审计日志页新增类型推断与可读标题
  ([31fde2d](https://github.com/Adsryen/ConfScope/commit/31fde2d) · `src/components/LogViewer.tsx` · `src/lib/auditSession.ts`)
- **忽略规则删除缺少二次确认**：预设规则、矩阵规则与名称归一化规则删除均改为应用内危险确认框，明确影响范围并默认聚焦取消
  ([c1a49c5](https://github.com/Adsryen/ConfScope/commit/c1a49c5) · `src/components/AuditView.tsx` · `src/components/IgnoreKeyRules.tsx`)
- **界面主题与可访问性细节**：设计稿与实现统一复用现有主题变量，修复表格列错位、文字居中、滚动复位，并让日志表格行可用键盘操作
  ([354fda9](https://github.com/Adsryen/ConfScope/commit/354fda9) · `UI/UI.pen` · `docs/design/audit-log-table-redesign.md`)

## [1.13.4] - 2026-12-16

### Added
- **SSH 隧道页首次进入自动选中第一条已有档案**：左侧高亮、右侧立即回显配置，经系统凭据库保存的密码也一起读回并计入基线，不会被误判成已修改
  ([c1d437a](https://github.com/Adsryen/ConfScope/commit/c1d437a) · `src/components/SSHManagerView.tsx`)
- **档案列表搜索**：按档案名称、主机、用户名或 user@host:port 过滤，无匹配时给出「没有匹配的 SSH 档案」并可一键清空搜索
  ([c1d437a](https://github.com/Adsryen/ConfScope/commit/c1d437a) · `src/components/SSHManagerView.tsx`)
- **未保存修改提醒与确认**：表单改动后头部亮起「有未保存的修改」，此时切换其它档案或点「新建 SSH 档案」先弹确认，取消保留现场、放弃才丢弃；保存成功后基线刷新
  ([c1d437a](https://github.com/Adsryen/ConfScope/commit/c1d437a) · `src/components/SSHManagerView.tsx`)

### Changed
- **未引用档案删除前先确认**：弹窗写明将移除档案、本地配置与它保存在系统凭据库里的 SSH 凭据且不可恢复；被引用档案仍在点击时直接拦截并展示引用列表，删除图标改为 ×
  ([c1d437a](https://github.com/Adsryen/ConfScope/commit/c1d437a) · `src/components/SSHManagerView.tsx`)
- **测试 SSH / 保存动作条吸底常驻**：长表单或较矮窗口滚动时按钮仍贴在底部，不再需要滚到表单末尾；引用关系列表改用琥珀色提示，不再用报错红
  ([c1d437a](https://github.com/Adsryen/ConfScope/commit/c1d437a) · `src/styles.css`)
- **SSH 页中英文案同步**：新增搜索占位与空态、删除确认、未保存徽标与放弃确认等文案
  ([c1d437a](https://github.com/Adsryen/ConfScope/commit/c1d437a) · `src/locales/zh-CN.json`)

## [1.13.3] - 2026-12-16

### Added
- **备份快照：远端备份抽屉 + 打包密码弹层**：WebDAV 连接设置从每份快照详情移到页头「远端备份」抽屉；上传与导入各自在弹层里输入打包密码，仅本次使用、不保存；删除确认补充会受影响与不受影响说明
  ([3f3397b](https://github.com/Adsryen/ConfScope/commit/3f3397b) · `src/components/BackupView.tsx`)
- **备份快照：列表搜索与真实指标卡**：快照列表支持按名称、来源连接、命名空间搜索，无匹配时可一键清空；详情展示配置数量、分组数、创建时间与来源连接四张真实指标卡，并用「本地快照」标记说明存储位置
  ([3f3397b](https://github.com/Adsryen/ConfScope/commit/3f3397b) · `src/components/BackupView.tsx`)
- **任务中心：详情取消、失败横幅与结果摘要**：运行中或待执行且可取消的任务在详情头部即可取消；失败任务显示「任务未完成：N 项失败，M 项已完成」与错误详情；结束的任务用摘要卡展示已完成、失败与总计
  ([3f3397b](https://github.com/Adsryen/ConfScope/commit/3f3397b) · `src/components/TaskCenter.tsx`)
- **操作历史：回退提示条分层**：可回退记录在标题下给绿色提示条与回退/沙箱按钮，不可回退记录给琥珀色提示条并说明具体原因
  ([3f3397b](https://github.com/Adsryen/ConfScope/commit/3f3397b) · `src/components/OperationHistoryView.tsx`)

### Changed
- **数据管理四页统一新版视觉**：备份快照、操作历史、任务中心、审计日志统一页头、胶囊徽标、卡片化主从区与选中态、居中空态卡、等宽事件类型；备份详情改用真实指标卡（配置数量、分组数、创建时间、来源连接）
  ([3f3397b](https://github.com/Adsryen/ConfScope/commit/3f3397b) · `src/styles.css`)
- **设计与业务状态文档同步**：设计稿新增改版设计帧与旧版对照，业务状态文档补齐状态盘点与落地口径
  ([3f3397b](https://github.com/Adsryen/ConfScope/commit/3f3397b) · `docs/design/ui-real-states.md`)

## [1.13.2] - 2026-12-15

### Added
- **服务列表每行显示健康实例数与实例总数**（issue #6：优化支持显示命名空间下的服务注册情况与列表）：Nacos catalog、Nacos 3 分页与 MSE OpenAPI 的计数随列表一起带回，如 6/6
  ([#6](https://github.com/Adsryen/ConfScope/issues/6) · [736985d](https://github.com/Adsryen/ConfScope/commit/736985d) · `internal/provider/types.go`)
- **服务行悬停提示「6/6 健康」**：接口没给计数时不显示，不会编出 0/0
  ([736985d](https://github.com/Adsryen/ConfScope/commit/736985d) · `src/components/ServiceRegistryPane.tsx`)

### Fixed
- **变更计划生成失败「cs.applyPlans exceeded the quota」**：全量计划快照改存主数据文档，不受浏览器 5MB 配额限制
  ([2140beb](https://github.com/Adsryen/ConfScope/commit/2140beb) · `src/store/applyPlans.ts`)
- **localStorage 只保留体积预算内的最近镜像**（约 4MB），写缓存时不再撞配额；全量计划仍保留最近 100 份
  ([2140beb](https://github.com/Adsryen/ConfScope/commit/2140beb) · `src/store/applyPlans.ts`)
- **启动回写不再冲掉旧计划**：缓存比文件新时先并入文件里的全量计划再回写；恢复备份也不整包写进 localStorage
  ([2140beb](https://github.com/Adsryen/ConfScope/commit/2140beb) · `src/lib/appDataDoc.ts`)
- **Nacos 服务计数解析**：catalog 与 Nacos 3 的 pageItems 读取 healthyInstanceCount / ipCount，MSE 一路映射到列表
  ([736985d](https://github.com/Adsryen/ConfScope/commit/736985d) · `internal/nacos/service.go`)

### 工程
- **设计稿补 MCP 服务两帧**：按 1.13.1 实机截图画「运行中 · 只读」与「客户端接入」，并更新逐屏形态清单
  ([812584f](https://github.com/Adsryen/ConfScope/commit/812584f) · `docs/design/ui-real-states.md`)

## [1.13.1] - 2026-12-12

### Added
- **MCP 服务页重做**：权限范围改成两张可选卡片（只读推荐 / 可写），每张写明代价；可访问连接支持过滤、全选、反选、取消全选并显示已选/总数；访问令牌默认打码，客户端配置整段可复制
  ([f6ccdf4](https://github.com/Adsryen/ConfScope/commit/f6ccdf4) · `src/components/McpDiagnosticsPanel.tsx`)
- **服务注册失败逐条交代**：每个端点路径与状态码分开列，并附服务端原文，不再只给一句「500」
  ([52c3ad7](https://github.com/Adsryen/ConfScope/commit/52c3ad7) · `internal/app/service_diagnostics.go`)
- **凭据来源可见**：get_storage_info 回报凭据是否在系统凭据库（只回布尔，不回值）
  ([2288adf](https://github.com/Adsryen/ConfScope/commit/2288adf) · `internal/app/mcp_diag.go`)

### Changed
- **MCP 页面从「诊断通道」改名为「MCP 服务」**，并按真实使用顺序重排：状态条 → 权限范围 → 可访问连接 → 客户端配置
  ([f6ccdf4](https://github.com/Adsryen/ConfScope/commit/f6ccdf4) · `src/locales/zh-CN.json`)
- **检查更新只报不下载**：查到新版本先摆出版本号、来源与发布说明，下载与否由用户点；预览版轮转期不再悄悄吃掉几十 MB
  ([93d42a9](https://github.com/Adsryen/ConfScope/commit/93d42a9) · `src/components/About.tsx`)
- **安装包不再静默干等**：目标被占用时当场问「我已经关掉了 / 继续等 / 退出安装」，静默安装与自查更新取默认继续等；仍然零终止，不代用户关任何进程
  ([35ad479](https://github.com/Adsryen/ConfScope/commit/35ad479) · `build/windows/installer/project.nsi`)

### Fixed
- **删除连接确认文案的占位符没被替换**：按钮上真的显示「确定要删除连接「{name}」吗？」，现在显示卡片上的那个名字
  ([bf8d226](https://github.com/Adsryen/ConfScope/commit/bf8d226) · `src/components/ConnectionManager.tsx`)
- **Nacos 3 服务列表永远空**：补上 pageItems 分页解析
  ([cc3c3f6](https://github.com/Adsryen/ConfScope/commit/cc3c3f6) · `internal/nacos/service.go`)
- **MSE 密钥错误被说成「在打 Nacos 接口」**：InvalidAccessKeyId 与 SignatureDoesNotMatch 各自给出该改哪里，并排在 404 那条判断之前
  ([d658d1b](https://github.com/Adsryen/ConfScope/commit/d658d1b) · `internal/app/service_diagnostics.go`)
- **一条坏快照把备份页打成崩溃屏**：metadata 里 configs 取值为空（null）的快照按 0 配置渲染
  ([d658d1b](https://github.com/Adsryen/ConfScope/commit/d658d1b) · `src/lib/snapshot.ts`)

### 工程
- **安装包自带两道自检**：仓库里的安装脚本必须保持手写形态（每用户安装、等程序退出、让位覆盖），编出来的安装包必须还能读到 install.json 与那两句中文提示
  ([35ad479](https://github.com/Adsryen/ConfScope/commit/35ad479) · `scripts/check-installer-script.mjs`)
- **MCP 页的无障碍与可复制口径补齐**：端点、连接名、详情、令牌放开选中（全文另挂 title），客户端配置可用 Tab 到达并画出焦点环，滚动链收进容器
  ([bf8d226](https://github.com/Adsryen/ConfScope/commit/bf8d226) · `src/styles.css`)
- **日志流 smoke 套件退场**：nativeApp 探测改成读真实运行形态
  ([9cdf904](https://github.com/Adsryen/ConfScope/commit/9cdf904) · `tests/smoke/env/nativeApp.ts`)
- **UI.pen 设计稿与截图对照工具入库**：附一份逐屏形态清单，写清配色令牌、窗口骨架，以及各页的空、加载、错误与只读状态
  ([b4ed0c6](https://github.com/Adsryen/ConfScope/commit/b4ed0c6) · `docs/design/ui-real-states.md`)

## [1.13.1-beta-r5] - 2026-12-12

### Fixed
- **诊断通道判断「没配凭据」是错的**：连接的密码与 AccessKey 早已搬进系统凭据库，
  主数据文件里对应字段是空的，只看文件就会以为没配。现在优先从凭据库读
  （[4def329](https://github.com/Adsryen/ConfScope/commit/4def329) · `internal/app/mcp_diag.go`）。
- **MSE 地址缺协议头**：控制台给的是 `mse-xxx...:8848` 这种没有 `http://` 的形态，
  直接请求拼不出合法地址；现在缺协议头会补上
  （[4def329](https://github.com/Adsryen/ConfScope/commit/4def329) · `internal/app/mcp_diag.go`）。
- **重启后连接白名单静默失效**：设置里勾了「只允许勾选的连接」，重启通道后却变成全部可用；
  现在启动时按设置恢复
  （[4def329](https://github.com/Adsryen/ConfScope/commit/4def329) · `internal/app/mcp_diag.go`）。
- **Nacos 3 永远拿不到 accessToken**：登录端点只认 `/v1/auth/login`，而 3.x 在
  `/v3/auth/user/login`；现在按声明版本先试、再试另一侧
  （[4def329](https://github.com/Adsryen/ConfScope/commit/4def329) · `internal/nacos/auth.go`）。

### 工程
- 地址归一化与凭据来源补了回归：`host:port` 要补协议、本地快照路径要原样保留
  （[4def329](https://github.com/Adsryen/ConfScope/commit/4def329) · `internal/app/mcp_diag_test.go`）。
- 登录端点双试这一层用真实的 Nacos 3 容器行为对齐：`/v1/ns/service/list` 在 3.x 上返回 501、
  `/v3/admin/ns/service/list` 需要登录
  （[4def329](https://github.com/Adsryen/ConfScope/commit/4def329) · `internal/nacos/auth.go`）。

## [1.13.1-beta-r4] - 2026-12-12

### Fixed
- **诊断通道读到 0 条连接**：主数据文档是 `{ data: { connections: […] } }` 的嵌套结构，
  按顶层 `connections` 去解永远是空——文件明明有几 MB，列表却是空的；现在按真实结构读
  （[4def329](https://github.com/Adsryen/ConfScope/commit/4def329) · `internal/app/mcp_diag.go`）。
- **多网卡机器把客户端地址写成 169.254**：原来看「第一个非回环地址」，而 Hyper-V / WSL /
  蓝牙插进来的链路本地地址经常排在前面，别的机器照着粘根本连不通；现在按可信度挑
  `192.168 > 10 > 172.16-31`，并跳过链路本地与虚拟网卡
  （[4def329](https://github.com/Adsryen/ConfScope/commit/4def329) · `internal/app/mcp_diag.go`）。

### 工程
- 补了两条回归：数据文档的嵌套结构必须能解出连接；地址打分与虚拟网卡识别
  （[4def329](https://github.com/Adsryen/ConfScope/commit/4def329) · `internal/app/mcp_diag_test.go`）。
- 远端排查时先看 `get_storage_info` 的 `connectionCount` 与 `appDataSize` 是否对得上，
  对不上就是解析层，不是权限或白名单
  （[4def329](https://github.com/Adsryen/ConfScope/commit/4def329) · `docs/design/local-mcp-diagnostics.md`）。
- 客户端配置里的地址现在与「列表里选的监听地址」一致：选 `0.0.0.0` 就给可达地址，
  选回环就给回环，不再出现「开了跨机、复制出来还是 127」这种自相矛盾
  （[4def329](https://github.com/Adsryen/ConfScope/commit/4def329) · `internal/app/mcp_diag.go`）。
- 连接清单里每行都带「来源类型 · 主机 · 命名空间」，重名连接能分辨
  （[b6b8b52](https://github.com/Adsryen/ConfScope/commit/b6b8b52) · `src/components/McpDiagnosticsPanel.tsx`）。
- 授权列表改成按连接 id 匹配，改名字不会把已有授权弄丢
  （[b6b8b52](https://github.com/Adsryen/ConfScope/commit/b6b8b52) · `internal/app/mcp_diag.go`）。

## [1.13.1-beta-r3] - 2026-12-12

### Fixed
- **诊断通道看不到任何连接**：读连接时按「未安装」形态去解析数据根，装好的版本数据在
  `%LOCALAPPDATA%\ConfScopeData`，两处不一致于是永远是空列表；现在用应用自己的运行形态解析
  （[afe7be5](https://github.com/Adsryen/ConfScope/commit/afe7be5) · `internal/app/mcp_diag.go`）。
- **重启通道会换令牌**：换端口或换权限都会重新生成令牌，客户端那条 Bearer 当场作废，
  界面上还看不出原因。现在重启沿用上次令牌，只有点「重置令牌」才换
  （[b6b8b52](https://github.com/Adsryen/ConfScope/commit/b6b8b52) · `internal/app/mcp_diag.go`）。
- **绑 `0.0.0.0` 时客户端配置写的是 `127.0.0.1`**：别的机器照着粘就连到自己了；
  改成给出本机可达地址
  （[afe7be5](https://github.com/Adsryen/ConfScope/commit/afe7be5) · `internal/app/mcp_diag.go`）。

### Changed
- **可授权连接列表要能分辨**：每行在名称之外补上「来源类型 · 主机 · 命名空间 · 分组 · 环境角色」，
  并加一个按名称/主机/命名空间/id 过滤的搜索框——`MSE`、`本地快照`、`云上公网` 这类重名一多，
  只看名字根本选不对
  （[b6b8b52](https://github.com/Adsryen/ConfScope/commit/b6b8b52) · `src/components/McpDiagnosticsPanel.tsx`）。
- **新增只读工具 `get_storage_info`**：返回数据根、主数据文件是否存在、连接条数、白名单是否生效，
  远端排查「看不到连接」时一眼定位
  （[b6b8b52](https://github.com/Adsryen/ConfScope/commit/b6b8b52) · `internal/app/mcp_diag.go`）。
### Fixed
- **勾了「包含预览版」却查不到新预览**：读 Release 列表走的是 GitHub API，未认证每小时只有
  60 次，被别的工具打满之后预发布通道静默失败、界面只显示「已是最新」。现在先读不需要令牌
  的 Release 订阅（atom），失败才退回 API，并把失败原因显示在界面上
  （[6dbe622](https://github.com/Adsryen/ConfScope/commit/6dbe622) · `internal/updatecheck/checker.go`）。
- **轮转版本比大小错**：`beta-r10` 会被判成比 `beta-r9` 旧（按字典序比），轮转到两位数后
  就再也升不上去；现在按 semver 比数字尾巴
  （[6dbe622](https://github.com/Adsryen/ConfScope/commit/6dbe622) · `internal/updatecheck/checker.go`）。

### 工程
- 诊断通道读取连接改为走应用自己的运行形态，安装版与便携版不会读到不同目录
  （[afe7be5](https://github.com/Adsryen/ConfScope/commit/afe7be5) · `internal/app/app_data_root.go`）。
- 补了两种回归：重启后令牌必须不变、绑 `0.0.0.0` 时客户端配置必须是可达地址
  （[b6b8b52](https://github.com/Adsryen/ConfScope/commit/b6b8b52) · `internal/app/mcp_diag_test.go`）。


## [1.13.1-beta-r2] - 2026-12-12

### Added
- **本机诊断通道（MCP over HTTP）**：同一网段里的助手可以直接调这台机器上的 ConfScope，
  用连接自己的凭据去查配置与服务，不必让用户把生产地址和密钥发出来
  （[85ad95f](https://github.com/Adsryen/ConfScope/commit/85ad95f) · `internal/mcpdiag/server.go`）。
- **两档权限**：只读档只给查（连接、命名空间、配置列表与正文、服务与实例、调用审计）；
  全部权限档才多出 `publish_config` / `delete_config`，且每次写都要手敲确认串、
  生产目标还要二次确认，并留下写入前的快照与写后回读
  （[8171283](https://github.com/Adsryen/ConfScope/commit/8171283) · `internal/app/mcp_diag.go`）。
- **连接白名单**：可以只让某几条连接被 MCP 使用；没勾的连接在通道里既看不到也调不动，
  令牌万一泄露，影响面就锁在这几条上
  （[a7b4b44](https://github.com/Adsryen/ConfScope/commit/a7b4b44) · `src/components/McpDiagnosticsPanel.tsx`）。
- **服务页签的错误态多一颗「复制诊断信息」**：输出已脱敏的连接事实与逐条探测结果，
  主机只留首字母与域名后缀、凭据只报有没有配
  （[9b98ea9](https://github.com/Adsryen/ConfScope/commit/9b98ea9) · `internal/app/service_diagnostics.go`）。

### Fixed
- **绑定 `0.0.0.0` 时跨机请求被 403**：Host 白名单原来只认回环，同网段客户端带自己的
  IP 当 Host 就被挡掉；现在放行本机全部网卡地址，只拒域名形态（DNS rebinding）
  （[85ad95f](https://github.com/Adsryen/ConfScope/commit/85ad95f) · `internal/mcpdiag/server.go`）。
- **通道重启即丢配置**：监听地址、端口、权限、令牌、开关都落盘，启动时自动恢复
  （[85ad95f](https://github.com/Adsryen/ConfScope/commit/85ad95f) · `src/store/settings.ts`）。
- **MSE 连接没填实例 ID 时报一串 404**：改成当场说明缺哪个字段，一个请求都不发
  （[fc24f24](https://github.com/Adsryen/ConfScope/commit/fc24f24) · `internal/provider/nacos.go`）。

### 工程
- 诊断通道的读取路径改为「应用自己的运行形态」解析数据根，避免安装版与便携版读到不同目录
  （[afe7be5](https://github.com/Adsryen/ConfScope/commit/afe7be5) · `internal/app/app_data_root.go`）。
- 连接清单与搜索、`get_storage_info` 都补了回归，避免「列表空了还以为没勾」这类误判
  （[b6b8b52](https://github.com/Adsryen/ConfScope/commit/b6b8b52) · `internal/app/mcp_diag_test.go`）。
- 通道加了每分钟调用上限（超出 429）、`/mcp` 只收 POST、请求体上限 1MB
  （[85ad95f](https://github.com/Adsryen/ConfScope/commit/85ad95f) · `internal/mcpdiag/server.go`）。
- 修掉 `Start` 里 goroutine 直接读可被置空的 `s.server` 导致的崩溃
  （[5300414](https://github.com/Adsryen/ConfScope/commit/5300414) · `internal/mcpdiag/server.go`）。
- 把「连一次真实客户端会走的那几步」钉成了回归：握手、列工具、调工具，以及通知类消息只回执不产生结果
  （[9624661](https://github.com/Adsryen/ConfScope/commit/9624661) · `internal/mcpdiag/server_test.go`）。
  （[9624661](https://github.com/Adsryen/ConfScope/commit/9624661) · `internal/mcpdiag/server_test.go`）。

## [1.13.1-beta-r1] - 2026-12-12

### Added
- **配置浏览新增「服务」页签**：同一页里按同一条作用域（项目 / 环境 / 来源 / 命名空间）看配置项
  与注册中心里的服务。整页只读，不下线、不改权重、不改元数据
  （[#6](https://github.com/Adsryen/ConfScope/issues/6) · [15746fd](https://github.com/Adsryen/ConfScope/commit/15746fd) · `internal/nacos/service.go`、`src/api/serviceRegistry.ts`）。
- **服务 → 实例 → 节点 三列联动**：左列服务、中列实例（健康、集群、权重）、右列节点详情
  （地址、集群、权重、健康、启用、临时实例、实例 ID、元数据、心跳间隔、保护阈值）
  （[15746fd](https://github.com/Adsryen/ConfScope/commit/15746fd) · `src/components/ServiceRegistryPane.tsx`）。
- **连接可以单独指定「服务发现基址」**：自建 Nacos 3 把控制台放在 8080、接口放在 8848 时，
  可以单独指一个地址；留空就复用主地址，老连接不用改
  （[e8636ca](https://github.com/Adsryen/ConfScope/commit/e8636ca) · `internal/provider/nacos.go`）。
- **测试连接把两条链路分开报**：配置中心一条、服务发现一条，失败只影响自己那一行
  （[e8636ca](https://github.com/Adsryen/ConfScope/commit/e8636ca) · `internal/app/app.go`）。
- **服务列表显示「刷新于 时刻」**，刷新按钮在加载中不可点
  （[9d38e81](https://github.com/Adsryen/ConfScope/commit/9d38e81) · `src/components/ServiceRegistryPane.tsx`）。
- **阿里云 MSE 用它的 OpenAPI 读注册中心**：MSE 不开放 Nacos 的服务接口，连接里填上
  实例 ID 与地域后，服务与实例改走 `ListAnsServices` / `ListAnsInstances`
  （[61b6cb9](https://github.com/Adsryen/ConfScope/commit/61b6cb9) · `internal/mse/client.go`）。

### Fixed
- **服务在自定义分组里却显示「共 0 个服务」**：以前只按默认分组查，组名是硬过滤；
  现在先取「所有分组」的目录，列表里给非默认分组的服务标出组名，点进去也按该组查实例
  （[02d822e](https://github.com/Adsryen/ConfScope/commit/02d822e) · `internal/nacos/service.go`）。
- **服务发现按 v1 / v2 / v3 三代选路**：遇到 Nacos 3 不再只报一句 500「No static resource」；
  错误里会列出试过的每一条地址，403 与「路径不存在」分开说
  （[939bda6](https://github.com/Adsryen/ConfScope/commit/939bda6) · `internal/nacos/service.go`）。
- **服务名不再带分组前缀显示**、**节点详情能看到心跳间隔**、**没有权限时不再显示成「没有服务」**
  （[15746fd](https://github.com/Adsryen/ConfScope/commit/15746fd) · `src/components/ServiceRegistryPane.tsx`）。

### 工程
- **检查更新支持「包含预览版」**：默认只跟稳定版；打开开关才会看到 `-beta-r1` 这类轮转版本。
  GitHub 的 `releases/latest` 永远跳过预发布，所以预览通道单独列一遍 Release 再挑版本最高的那条
  （[70a3433](https://github.com/Adsryen/ConfScope/commit/70a3433) · `internal/updatecheck/checker.go`）。
- **发布流程认预发布 tag**：版本号里带 `-` 的自动建成预发布，不占 latest 指针，
  latest 断言这类发布自动跳过（[70a3433](https://github.com/Adsryen/ConfScope/commit/70a3433) · `.github/workflows/release.yml`）。

- 服务发现的错误路径补了回归：半截 JSON、502 加 HTML 页面、请求超时、切服务时的陈旧响应，
  都不许静默变成空列表或覆盖新选中
  （[6cee1c7](https://github.com/Adsryen/ConfScope/commit/6cee1c7) · [0f08c0e](https://github.com/Adsryen/ConfScope/commit/0f08c0e) · `internal/nacos/service_test.go`）。
- 新增一个 CI 作业，用真 Nacos 镜像跑两代接口的契约，服务端改字段时能先红
  （[0f08c0e](https://github.com/Adsryen/ConfScope/commit/0f08c0e) · `.github/workflows/nacos-contract.yml`）。

## [1.12.0] - 2026-12-03

### Added
- **编辑态换成 CodeMirror 6**：折叠三角、行号、缩进引导线（画到全部层级）、原生选区与输入法处理。
  折叠规则与浏览态是同一套：YAML 顶层块、JSON 对象、Properties/TOML 段，
  连 `mail: '<p ...>` 这类多行引号标量的顶格续行也能折；浏览态同样可以按层级折叠。
  （[#5](https://github.com/Adsryen/ConfScope/pull/5) · [825e9d8](https://github.com/Adsryen/ConfScope/commit/825e9d8) · `src/components/CodeEditor.tsx`、`src/lib/codeFold.ts`）
- **查找栏接回编辑态**：`Ctrl+F` 开栏、Enter / Shift+Enter / F3 / Shift+F3 导航、Esc 按分层归属
  （只收查找栏，不会穿透关掉宿主弹层）；开栏即搜的取词口径与浏览态一致（选区 > 栏内旧词 > 外部搜索词）。
  （[#5](https://github.com/Adsryen/ConfScope/pull/5) · [825e9d8](https://github.com/Adsryen/ConfScope/commit/825e9d8) · `src/components/CodeEditor.tsx`、`src/components/AlertModal.tsx`）
- **校验没通过时给出「仍然生成变更计划」出口**：本地解析器的口径不再一票否决——Nacos 发布接口
  不解析正文，真正解析发生在应用启动时，由用户拍板继续；基线未知等硬阻断不受影响。
  （[#5](https://github.com/Adsryen/ConfScope/pull/5) · [825e9d8](https://github.com/Adsryen/ConfScope/commit/825e9d8) · `src/components/ConfigEditor.tsx`）

### Fixed
- **YAML 多行引号标量的顶格续行不再被误判为语法错误**。以前这份配置明明能被服务端正常解析，
  编辑器却报「缺少闭合引号」并拦住生成变更计划；现在解析口径与 Java / Go / Python 主流实现一致，
  只补齐顶格续行的缩进，NBSP / 全角空格等内容字符原样保留，真正的未闭合引号与重复键照常报错。
  （[825e9d8](https://github.com/Adsryen/ConfScope/commit/825e9d8) · `src/lib/yamlCompat.ts`）
- **「跳到第 N 行」不再落错位置**：兼容处理后剩余错误的行列坐标换算回原文，
  校验提示指哪一行就跳哪一行。（[825e9d8](https://github.com/Adsryen/ConfScope/commit/825e9d8) · `src/lib/validate.ts`）
- **编辑态缩略图与查找条的位置修正**：正文顶部留白与缩略图纵向对齐，
  查找条和 ⌕ 按钮在缩略图在场时让出同一份留白，不再压在缩略图上。
  （[825e9d8](https://github.com/Adsryen/ConfScope/commit/825e9d8) · `src/styles.css`、`src/components/CodeView.tsx`）

### 致谢
- 本版本的编辑态与 YAML 校验改动来自 [@970023688](https://github.com/970023688) 的投稿；
  评审提出的两条缺陷——语义空格（NBSP / 全角空格）被当成缩进吃掉、兼容修复后校验跳转错行错列——
  都在合入前修好，逐条复核后才合并。
  （[#5](https://github.com/Adsryen/ConfScope/pull/5) · [825e9d8](https://github.com/Adsryen/ConfScope/commit/825e9d8) · 经 [a021422](https://github.com/Adsryen/ConfScope/commit/a021422) 并入 main）

## [1.11.3] - 2026-11-02

### Fixed
- **配置对比里把本地快照放在 B 侧时，「进入配置变更计划」不再可点**。按钮直接灰掉，旁边把原因说完：
  B 侧是本地快照或只读来源，写不回去；要落地改动，请把它换成可写的配置中心。
- **单个配置的「应用」走同一套拦截**。目标侧只读时这个入口同样灰掉并就地说明，不必等你改完、
  走到第 5 步执行时才看到失败。
- **两侧之间的方向箭头不再骗人**。目标侧只读时点它只提示写不回去，不再把你带进变更计划的下一步。
- **只读与「对比结果已过期」同时出现时只说一句**。以写不回去为先，两条提示不再叠在一起让人猜
  哪条才是真正的原因。
- **本地快照放在 A 侧一切照旧**。拿它当来源和线上对比、并据此生成变更计划，不受上面几条影响。

## [1.11.2] - 2026-11-02

### Fixed
- **编辑连接保存后不再跳回「新建连接」**。表单停在这条连接上，字段保持刚存的值，原地回执「已保存：连接名」；
  要新建由你点「新增来源」，不再被一次保存顺手带走。
- **改本地快照的目录后能真正存上**。此前改了目录点保存，经常是一个字都不提示、数据也没落盘：
  「需要先重新校验目录」这类拦截理由被上一次校验的结果盖住，看不见。现在每一条拦截都会明说拦在哪一步。
- **目录写法只差一个结尾分隔符不再被判成「未校验」**。路径结尾带不带 `\`、盘符大小写不同、
  `/` 与 `\` 混用，以前都会被拦住；现在按同一个目录处理，校验通过就能存。
- **凭据没能进系统凭据库时不再连带整个保存失败**。连接照常存下，并把话说清楚：
  凭据没能写入系统凭据库（附上原因），这些字段本次以明文留在本地数据中。
- **换目录或换地址之后立刻作用到别处**。配置浏览页此前还在显示旧目录的文件列表；
  缓存也只按新地址清理，旧目录那一份会一直跟着这条连接。现在换完就重新取列表，新旧地址的缓存各清一次。
- **连点保存只落一次**。凭据结算需要一点时间，这期间连点按钮或连按回车会把同一份草稿存两遍。

### Changed
- **本地快照改用一套自己的表单**。它是离线目录，也写不回任何环境，这一档因此不再有「网络」那套字段：
  分区标题改成「快照来源」，「安全」区块和「写入确认策略」不再出现，原位置换成一句只读交代。
  目录改过就在字段下方提示「目录改过了，重新校验通过后才能保存」，不用等点保存才发现。
- **写不回去的来源在列表里挂「只读」标识**。本地快照、被标记为只读、强制走快照这三类，
  以前要走到发布那一步才被拒绝，现在在连接列表上就能看出来；这些连接也不再留下那条不会生效的写入确认策略。
- **本地快照这套表单在标题上就能认出来**。表单标题旁标出「本地快照 · 只读来源」，不用滚下去数区块
  才知道自己开的是哪一种；那句只读交代改用中性样式，不再像一条报错；底栏与「校验目录」重复的
  「连接测试」去掉，只留贴着目录那一行的那颗。


## [1.11.1] - 2026-10-30

### Added
- **Windows 安装程序装完可以直接把 ConfScope 打开**。首次安装的收尾页默认勾上「运行 ConfScope」；
  用应用内「退出并安装」升级的，装完会问一句「是否现在启动」，点「是」立刻打开，不必再去桌面找图标。
- 升级时如果旧窗口一直关不掉（安装程序是把旧文件挪了位置才装上新的），它不会贸然再开一个窗口：
  两个实例共用同一份本地数据，保存会互相覆盖。这时会把原因说清楚，让你先关掉还开着的窗口。
- 装完会回头确认程序确实起来了。万一没起来，会告诉你从桌面或开始菜单打开就行，安装本身已经完成、
  配置与凭据数据没有被动过，不再留一个毫无反应的桌面让人猜是不是装坏了。

### Changed
- **应用内「退出并安装」的说明跟上这个变化**，写清装完之后会问一句要不要立刻打开。
- **配置矩阵的条件区跑完审计自动让位给表格**。「执行审计」提到页面最上方常驻，不再压在整排环境卡片下面；
  跑完审计把条件区收起成一行摘要（哪套项目、几个环境、几条忽略规则、名称归一化开没开），悬停摘要能看清
  具体条件，点「展开审计条件」回去改。还没跑过审计时条件区照常展开，第一次进来不会撞上一行看不懂的东西。
- **忽略一条差异不再需要绕去设置页**。矩阵每行放一枚「忽略」，配置详情里是「忽略该配置项」：点一下写入忽略规则并当场
  重排矩阵，用的是已经取回的数据，不会多扫一遍网络；回执上带着「撤销」，误点了直接收回。写进去的规则
  用归一化后的配置名，开着名称归一化时也能真的命中。
- **矩阵格子可以自动换行**。过滤栏多一个开关：长值最多显示四行、配置名最多两行，行高跟着放开，
  不用逐格悬停才知道完整内容；这一档会被记住，下次进页面还是你上次选的样子。
- **「执行审计」不再一边跑一边变宽**。扫描进度从按钮文字里搬出来，单独占一栏常驻位置，
  整条动作条不会随着进度文案左右抖。
- **审计日志改成先看会话、再看事件**。列表每行给出状态、类型、时刻、这一趟做了什么的一句话摘要，
  以及这次会话留下几条事件、比对出多少处差异；点开是一条按时间排列的事件流，按档位上色、出错的那条直接
  高亮，可以一键展开全部或收起全部，原始 JSONL 收进默认折叠的一栏，需要核对原文时再打开。
- **连接管理的表单与设置页的主体跟着窗口伸缩**，不再钉死一个最大宽度：窗口拉宽，表单就跟着变宽，
  两侧不再留大片空白。窄窗口（980px 以下）的排布与原来一致。
- 任务中心的耗时与界面其他地方统一口径（`75m 30s` 写作 `1h 15m`、`3m 5s` 写作 `3m 05s`）。

### Fixed
- **编辑已经迁移过凭据的 SSH 隧道档案与连接，不再是一片空白**。把口令与私钥口令迁进系统凭据库之后，
  再打开这份档案时表单连自己填过的内容都显示不出来，只能从头重填。现在打开就把值读回来，字段下面说明
  这一项存放在系统凭据库里；这台机器读不回来时直说请重新填写，不再静默留空让你以为档案被清空了。
- **只改个名字保存，不会把明文凭据悄悄写回本地数据**：编辑后保存，凭据仍留在系统凭据库，本地只保留指向
  它的引用。复制连接也不再出现「新记录指着旧凭据」——以前复制出来的连接因为指针还指向源记录而取不到凭据。
- **配置矩阵行内那枚「忽略」按钮在不悬停时也看得清了**。它的静息状态原本靠半透明淡出，深色行底上文字
  对比度达不到 WCAG AA 的最小可读门槛；现在改用字色分档，静息弱一档、悬停与键盘聚焦抬到全亮，
  观感不变而每一档都可读。
- **审计日志的状态徽章恢复了颜色**（失败 / 成功 / 进行中此前一律显示成没有样式的纯文字）。
- **审计日志的类型筛选不再会自己消失**。计数原先从已经筛过的结果里算，选中一档之后其余档位归零、
  按钮就从页面上没了，只能先清掉筛选再换档；现在计数按全部会话算，档位之间可以直接来回切。

### Engineering
- 这一版没有改动本地数据格式：升级后连接、操作历史、备份快照与本机版本记录照常可用，不需要迁移。
- 补了两条可重复的检查，盯住这两处最容易复发的毛病：凭据迁进系统凭据库之后重开档案读不回自己填过的内容、
  只改个名字保存却把明文写回本地数据。

## [1.11.0] - 2026-10-30

### Added
- **配置矩阵支持在一个项目的所有环境里搜同一份内容**。以前想知道「这个值散在哪几套环境」，只能一个环境一个环境
  打开配置去翻；现在在审计结果上搜一次，整张矩阵一起给出命中位置。
- 搜索框旁边可切换三档范围：全部（配置名与正文一起搜）、仅名称、仅值。页面空白处直接按 `Ctrl+F` 也会把光标
  送进这个搜索框；焦点已经在别的输入框里时不抢，浏览器自己的查找照常可用。
- 命中的每一处都标红底，当前这一处用实心高亮区分，旁边写着「第几处 / 一共几处」。按 ↑ ↓ 或 `F3` 逐处跳，
  跳到的行自动带进视野，不会停在看不见的位置。
- 每个环境列头显示这一列命中几处，横向一比就知道哪套环境有、哪套没有；列头的数字与格子里的红底是同一份计数。
- 默认只列出命中行，配置上百条时不必在整张表里找。取消勾选「只看命中行」回到完整矩阵，行列位置都不丢。
- 还没执行审计时搜索框照样能输入：回车会先跑完这次审计再带着原词搜索，也可以直接点「执行并搜索」，
  省一趟来回点。
- 搜不到时会说清在多少行、几个环境里没有找到这个词，不再只回一句「无结果」；这次审计有配置没取回时，
  也会写明搜索结果不覆盖缺失的那部分。
- 命中行点开详情，红底位置一并显示，就地可以「跳转 Diff 对比」或「生成变更计划」，搜到就能处理。
- 表体很大时输入不会每敲一个字重扫一遍整张表；中文输入法候选窗还没上屏时，也不会拿半截词去搜。

### Engineering
- 这一版没有改动本地数据格式：升级后连接、操作历史、备份快照与本机版本记录照常可用，不需要迁移。

## [1.10.1] - 2026-10-29

### Changed
- **变更向导第三步「微调右侧」与第四步「编辑目标内容」改为全屏弹窗**。原先这两块编辑区嵌在结果上方、高度写死，
  一屏只看得到十几行，而手写的正是最终要写进生产的那份内容。现在弹窗随窗口长高，窗口高度 900 时一屏能看到三十行以上。
- **保存成功就收起弹窗；校验没过时弹窗保持打开**，错误逐条列在弹窗里，改对再保存才收起。
- **取消、Esc、点弹窗外的遮罩都只收起弹窗，不销毁手写内容**：重新打开还是同一份字迹。第四步原先点「取消」会把刚写的
  几十行直接丢掉，现在条目上留一枚「未保存的手改」标记，入口按钮变成「继续编辑」。
- 第四步的编辑弹窗里 Ctrl+S 就是「保存并重新校验」。以前在同一个向导里，第三步按 Ctrl+S 有反馈、第四步按了没反应。
- 微调保存后的连带说明（原先挑过的行级标记已清空）从编辑区里挪到对比结果上方，收起弹窗后仍然看得见，也可以手动关掉。

### Fixed
- **编辑配置时，光标和选区整体偏左，指的不是你看到的那个字**。看得见的文字由下方的高亮层绘制，
  光标与选区由它上方的透明输入区绘制，两层要用同一份字体才能逐字符对上。此前高亮层漏了一条字体继承，
  退回浏览器自带的系统等宽字体，两层单字符宽度不同：光标因此恒定居在所选字符的左边，越往右偏得越多。
- 同一个偏移还让划选中的是左边那几个字，敲下去的内容落在别的字符上——改完才看出来改错了地方。
  浏览模式始终正常，这个偏移只在编辑模式出现。
- 会不会遇到这个偏移取决于本机装了哪些等宽字体：装有 SF Mono、JetBrains Mono 这类字体，
  或者系统等宽字体与本应用的字体栈不是同一款的机器才会碰到，Windows 上尤其常见。现在两层字体强制同源。
- 这条对齐以后不会再被别处的样式改动悄悄打断：任何规则想单独给高亮层指定字体或左内边距，
  都会在发布前的检查里被拦下。
- **变更计划第 5 步执行完一项之后，「执行选中」再也点不动**。以前一份计划只能整体执行一次，
  写完一条就锁死，想继续把剩下的配置落下去，只能退回第一步重新生成一份计划。
- 现在按项记账：真正写进目标的那一条会标出「已应用」并退出勾选，其余项照常勾选、照常继续执行，
  一份计划里的多条变更可以分批落完。执行按钮上方同时写明已应用几条、还剩几条可继续执行。
- 分批之间随时可以再点「Dry-run 检查」核对目标现状：写过的项不会被再写一遍，整版都写完之后
  这颗按钮也不会跟着变灰。
- 按钮点不动时说的原因也拆开了。以前「这一版已经执行成功」和「请至少勾选一项」混成一句，
  现在分别讲清是这一版都写完了、还是你还没勾选，两者要走的下一步不一样。
- **配置对比里点「拿左侧到右侧预览」之后，正文不再整屏跳回开头**。以前这一颗箭头按下去，左右两列
  一起滚回文件第一行，刚看到的位置要重新找。现在只有换成另一对文件（在批量结果里点下一个配置）才回到
  开头，就地改内容时你停留的位置保持不变。
- **并排对比里只想复制一侧时，另一侧不再被一起选中**。沿着左栏往下拖选，右侧对应的几行以前会一并
  进选区，复制出来两栏粘在一起；现在选区只跟随你起手的那一侧，从行号、标签栏这类位置起手也一样。

### Engineering
- 这一版没有改动本地数据格式：升级后连接、操作历史、备份快照与本机版本记录照常可用，不需要迁移。

## [1.10.0] - 2026-10-29

### Added
- **SSH 主机密钥校验**。通过 SSH 跳板连接配置中心之前，先核对服务器出示的主机密钥：第一次连某台主机时
  弹出确认，写清算法、指纹、端口与记录写在哪里，确认之后才真正建立连接并把这台主机记在本机，再连不再询问。
- **主机密钥对不上就拒连**。指纹与本机记录不一致时认证信息不会发出去，也不提供任何「仍然连接」的放行入口。
  这是有意的行为变更：升级后本机还没有任何主机密钥记录，每台 SSH 跳板的第一次连接都需要你确认一次指纹。
- **凭据进操作系统凭据库**。连接口令、SSH 私钥与 passphrase 不再以明文躺在本地数据文件里，主数据文件里
  只留一个引用：口令与私钥进系统凭据库（Windows 凭据管理器 / macOS 钥匙串 / Linux Secret Service），
  Windows 上的私钥存进只对你这个登录用户生效的加密文件。
- **设置页可一次迁完本机明文凭据**。结果如实报「已迁移 / 不支持 / 失败」三档；这台机器上没有可用的凭据
  服务时直说不支持，不会悄悄把明文留在数据文件里当作已经迁走。
- **SSH 隧道拨号前才取回凭据**。取不到时会说清是哪一个连接的哪一项，不会带着半套凭据去连。
- **审计页跨配置重复检查**。对本次审计已加载好的配置做只读扫描，按两条规则找出重复：同一个 key 出现在
  多个配置里（再分「值相同」与「值不同」两类），以及正文归一化之后完全相同。每组给出用了哪条规则、命中的
  key、涉及几个配置。
- **重复清单里的位置可直接送去对比**。勾选 2 个位置进对比，「值不同」那一类还能生成回退计划（只出一份
  计划，不当场写入）。忽略清单支持 `*` 通配（如 `password`、`db.*.url`），设一次就记住。
- **重复清单默认收起**。收起时也能看到命中组数，展开后每页 10 组按需放开，长清单不再挤掉页面底部的详情条。
- **arm64 的机器也能用了**。发布矩阵补上 linux-arm64 与 windows-arm64 两档：ARM 的 Linux 直接装 deb 或
  rpm，Windows ARM 提供便携包。
- **连接可以声明环境角色与写入确认方式**。连接表单多了两项：环境角色（开发 / 测试 / 预发 / 生产）与
  写入确认策略（每次都要手敲 / 仅受保护目标要 / 不需要）。声明成生产就按受保护目标对待，声明成开发、测试、
  预发就按普通目标对待，第 5 步要不要手敲确认文本以你的声明为准，不再靠连接叫什么名字去猜。
- **不声明就维持现状**。留空按未声明处理：受保护与否仍按连接名、环境名、来源名推断，第 5 步的确认方式与
  这一版改动前逐字一致；已有数据与备份包照常加载，保存时不会替你补上这两个字段。

### Removed
- 变更计划第 5 步不再提供「晋级到生产」。程序不替你判定哪一套环境算生产：需要把改动落到别的环境，
  就从配置浏览或配置对比正常发起一份计划，把那一套环境选成目标，五步确认与强确认文本照常生效；
  该步标题相应从「执行、验证与晋级」改为「执行与验证」。
- 已经存在的晋级记录、沙箱验证标记与它们的回退能力都保留，照常查看与回退，只是不再产生新的晋级计划。

### Fixed
- 配置浏览就地编辑配置时，搜索命中的那个词会把显示的文字往右推一小截，光标看着停在这个字、实际改的是
  隔壁那个字，划选也一样错开；现在两层重新对齐，选中命中词时文字也不会再被选区底色糊掉。
- 审计矩阵在几千条配置时以前打开要等一会儿、滚动会一顿一顿；现在只画屏幕内那一屏的行，行定位、复制、
  悬停看全文这些用法都不变。
- 变更计划第 5 步在窗口偏矮时，执行回执和它后面的内容会被整块切掉且没有任何滚动条，滚轮和键盘都够不着；
  现在整列可以滚动，中间的差异面板也保住最小高度不再被压平。
- 审计页的重复配置清单很长时，会把页面底部钉住的配置详情条整条顶出视口、怎么看都缺一段；
  现在清单默认收起并分页，详情条始终贴在视口下缘。
- 主机密钥校验不通过时不再是一句笼统的连接失败：未确认会说明需要先确认指纹，指纹对不上会说明是哪台主机
  的记录变了、以及要清掉哪一条记录才能重连（不会自动替你删）。
- 本机保存的主机密钥记录格式与 OpenSSH 对齐：非默认端口统一写成 `[主机]:端口`。以前用主机名连非标准
  端口时记下的写法 `ssh` 自己认不出来，害你第二次确认，现在两边共用同一份记录。
- 设置页「本机版本历史」那行的条数与体积以前可能比实际少几条：刚记下的版本还在落盘途中，界面就已经读了数，
  而这一行只在进入设置页时读一次，少掉的几条不会自己补上来。现在读之前先等在途的记录落地；
  「清除本机版本历史」也一样，先落地再删，不会刚提示清完却还剩一条。
- Windows ARM 上的安装版以前检查更新时会把 amd64 的安装包排进候选，下载回来装不上。现在更新检查把平台与
  包形态配成一对，ARM 机器只会拿到 ARM 的包，拿不到就说没有匹配的版本。

### Engineering
- 本版本没有改动本地数据格式：连接上新增的两项都是可选项，没有声明就不会写进保存的文档，老数据与备份包
  照常加载，升级后连接、操作历史、备份快照与本机版本记录照常可用，不需要迁移。
  凭据进系统凭据库是你在设置页发起的一次动作，迁移失败不会破坏原有数据。
- 备份包（`.csbackup`）仍可跨机器迁移：导出时把引用还原成明文一起打包，哪一条还原不出来就点名是哪一条
  并停止出包，不会带着缺口出一个「看着没问题」的备份。
- 这一版的检查补住两类「界面少了一块」的损坏：钉在页面底部的配置详情条必须始终留在屏幕内，超大数据量的
  配置矩阵按数据规模而不是当前屏幕行数验收。

## [1.9.20] - 2026-10-27

### Fixed
- 变更计划第 4 步的差异预览以前在窗口偏窄时会被挤成看不见，解析提示还会压在统计和表头上叠成一片；
  现在预览保住高度，矮窗口里改成整块滚动，差异照常看得清。
- 配置浏览侧栏的「创建当前列表快照」按钮以前会把文字截成「创建当前列表快…」，
  现在放不下就换到下一行，按钮文字始终完整。
- 「导出当前列表」和「导出源文件到目录」以前用的是同一枚图标，只能靠鼠标悬停才分得清；
  现在两枚图标画法不同，导清单还是导文件一眼可见。
- 任务中心和操作历史在一条记录都没有时，以前左右各摆一句空提示；现在只留一句，右侧那块空白跟着收掉。
- 连接管理表单里的「默认来源」复选框以前掉在标签下一行还左对齐、右边空一片；
  现在和标签同一行靠右排，点标签文字也能勾选。

### Engineering
- 这一版没有改动本地数据格式：升级后连接、操作历史、备份快照与本机版本记录照常可用，不需要迁移。
- 发版多了一道前置检查：必须留下你在对话里明确同意发布的那句话，否则发布入口直接拒绝，
  不会再出现你没同意就已经更新过的版本。

## [1.9.19] - 2026-10-27

### Added
- 设置页「数据位置」里可以调「每配置保留版数」：每个配置在本机留多少版正文，由你自己定。
- 「本机历史」里的每一版可以单独「钉住」：钉住的正文不会被按上限清理删掉，内容相同的版本一起保住。
- 把上限调小之后可以点「按新上限清理」，立刻把超出的旧版本从本机磁盘上腾出来；每个配置最早那一版始终留着。

### Fixed
- 执行变更时被配置中心以「权限不足」拒绝，界面不再只甩出一大段排障原文：会说明这是权限问题、该找实例管理员为这个账号开哪一项权限，写入被拒说写入、读取被拒说读取，并提醒重填 AccessKey 不会改变结果。
- 发布或删除没有被服务端接受时，界面会说清是哪一个配置没写成，位置一直写到命名空间、分组和配置名；一次执行十几项时也能一眼看出卡在哪一项。
- 服务端只回一个失败、没有给出原因时，界面如实说明「服务端没有给出任何原因」，不再留下一行以冒号结尾的空白。
- 两条跟响应编码有关的提示以前显示成一串问号，现在是读得出来的中文。
- Windows 安装程序不再卡在「等待 ConfScope 退出」：等了一会儿程序还没退出，它就把正在运行的那一份让到一边，新版本照常装到原位置，让出来的旧副本在你下次启动时自动清理。整个过程不强杀进程，正在写入的本地数据不会丢。

### Security
- 错误提示里带出的请求地址不再包含 Nacos 的会话令牌：把报错复制给别人或翻看操作历史时，不会连凭据一起带出去。

### Engineering
- 这一版没有破坏性变更：本地数据格式不变，升级后不需要迁移数据或重新配置连接。
- 发布前会自动核对版本号在关于页、安装包和更新清单里一致，并检查安装包内的界面文案不乱码。

## [1.9.18] - 2026-10-27

### Added
- 执行到一半失败时，除了「到操作历史回退本次改动」，现在多了一条「跳过这一项，继续剩下的」：把失败的那一项摘掉继续写完剩下的，前面已经写好的不会被再写一遍。

### Fixed
- 目标配置已经就是要写的那一版时，不再被当成「计划已过期」拦下整份计划：这一项自动跳过、不写入、不进本次备份，其余项照常执行。以前写完几项后再重试，剩下的会因为前几条已经生效而全部被拒。
- 勾选的项全部都已经是要写的那一版时，界面如实说明「没有需要写入的内容」并列出是哪几项：不写配置、不建备份，也不往操作历史记一条并不存在的变更。
- 执行成功后的「已应用 N 项」按真正写成的条数计算。跳过失败项继续时，勾了 2 条只写 1 条，横幅说 1 项，操作历史里的「本次写入」也是 1 项，两处对得上。
- 成功与失败两种结果屏幕都会说明「另有 N 项目标已经是这一版，本次没有重复写入」。

### Engineering
- 这一版没有破坏性变更：本地数据格式不变，升级后不需要迁移数据或重新配置连接。

## [1.9.17] - 2026-10-27

### Fixed
- 正在编辑一份配置时，如果服务端内容这次没取到，编辑器不再整块消失：你写的字还在屏幕上，可以继续改，也可以用「复制草稿」原样抄走，不必重打。
- 这种情况下编辑区上方会说明「服务端正文这次没取到」；在重新载入成功之前「生成变更计划」不可用，避免拿一份空正文把整份文件覆盖上去。
- 重新载入成功后一切自动恢复：说明消失、「生成变更计划」恢复可用，生成的计划带的仍是你屏幕上的那份内容。
- 出错提示里的「重试」更谨慎：换了连接或命名空间，或者已经离开配置浏览页，都不会再执行，只说明这次重试已过期——不会替你已经离开的地方白读一次内容，也不会顶掉你当前的改动。

### Engineering
- 这一版没有破坏性变更：本地数据格式不变，升级后不需要迁移数据或重新配置连接。

## [1.9.16] - 2026-10-27

### Fixed
- 正在编辑一份配置时，如果服务端把同一份配置改成了别的内容，程序不再悄悄替换你编辑器里的文字：正文上方会提示服务端已更新，你可以选择改用服务端最新内容，或者继续用我的改动。
- 出错提示里的「重试」不再过期执行：换了连接或命名空间之后再点它，程序会说明这次重试已经过期，不会把你带回出错时的配置，也不会覆盖你还没保存的改动。
- 界面某处出错不再整片空白：改为一条看得懂的提示，诊断信息可以一键复制，也能就地重新载入界面，不必退出应用。
- 桌面端功能调用不到时，提示里带上具体功能名，反馈问题时能直接说清是哪一步。
- 关于页「提交 Issue」按钮的文字在蓝色底上太浅，几乎看不清；现在按按钮的正常字色显示。

### Changed
- 关于页页脚的署名跟随界面语言显示，中文界面下不再是一整句英文。

### Engineering
- 这一版没有破坏性变更：本地数据格式不变，升级后不需要迁移数据或重新配置连接。

## [1.9.15] - 2026-10-27

### Changed
- 浮动提示改到窗口右下角出现：以前顶部居中会压住配置浏览的连接选择器和配置对比的步骤按钮，正是要点的那两处。
- 程序自己发现的事不再抢一条浮动提示：启动时用本机数据文件恢复或建立连接、后台检测到新版本，改为记进消息中心并亮起未读角标。
- 出错与警告仍然第一时间弹出：本地数据文件损坏回退、数据保存重试失败，都会立刻告诉你，同时在消息中心留痕。
- 消息中心里数据文件相关的记录有了独立标题：「已用本机数据文件里的数据」「本机数据文件已从浏览器缓存建立」，事后能看出本次数据来自哪一份。

### Fixed
- 重复的同一句提示会合并成一条并标出次数，不再一次一条铺满屏幕。
- 连接管理里项目树节点的重命名按钮补上了名称，读屏不再把它念成一串符号。
- 未读条数对读屏可见：角标变化时会播报「消息中心有 N 条未读」，英文下单条与多条用词分别给出。

### Engineering
- 这一版没有破坏性变更：本地数据格式不变，升级后不需要迁移数据或重新配置连接。

## [1.9.14] - 2026-10-27

### Added
- 关于页新增「反馈问题」：提交 Issue 时自动带上版本号、平台和运行形态，正文预填问题描述、复现步骤、期望表现三段，不用再手抄运行环境。
- 「反馈问题」附带的运行环境信息只有版本号、平台、运行形态、安装包名与界面语言，不含数据目录路径、连接名、命名空间与配置内容。

### Fixed
- 执行到一半失败的写入记录，「本次改动」只列真正落笔的那几个配置位置，并写明「只写成了几项」。
- 这类记录的「生成回退计划」只回退真正写过的配置，不再连带覆盖本次没有落笔的位置。
- 一项都没写成的失败记录不再给出回退入口，并说明原因：本次执行没有任何配置落笔。
- 旧的失败记录不会套用上面的说法，界面继续按原来的范围显示，不会凭空给出一份差异清单。
- 按 Esc 或「取消」退出编辑态时，放弃确认不再提示「切换后将丢失这些改动」，改为「放弃后这些改动会丢失」，按钮相应改成「放弃修改」与「继续编辑」。
- 连接管理里的 SSH 加密标识改用单色线性图标，读屏不再把它念成表情符号名称。

### Engineering
- 这一版没有破坏性变更：本地数据格式不变，升级后不需要迁移数据或重新配置连接。

## [1.9.13] - 2026-10-26

### Added
- 操作历史点开一条成功的写入记录就能看到「本次改动」：逐项列出这次改过的配置，展开即是写前与写后的差异，不用再先生成一份回退计划。
- 「本次改动」给出「本次写入 N 项，其中 M 项有实际变化」的汇总，并支持只看有变化的配置。
- 记录详情直接显示沙箱验证状态：有没有标记过、标在哪套环境的哪个命名空间、什么时间。
- 变更计划第5步执行成功后就地准备晋级：标记沙箱验证通过、选择生产目标，一键生成一份新的变更计划。
- 晋级可以点名生产命名空间，默认沿用沙箱那套；沙箱的命名空间在目标上不存在时会提示「晋级会新建它，而不是覆盖同名配置」。
- 选中的生产目标名字里没有「生产」这类标记时，这句话就写在旁边，提醒你再确认一次要写入的环境。

### Changed
- 晋级入口从操作历史搬到变更计划第5步：刚写完沙箱、正对着回读结论的那一刻才是决定要不要推生产的时候，操作历史回到只做审计。
- 已经标记过验证的记录上，那颗按钮改叫「重新标记沙箱验证通过」，不再容易被读成查看状态。
- 没有可写入的生产目标时（只有本地快照或只读连接），界面直接说明需要先在连接管理里添加一套能写入的环境，不再留一个空下拉。

### Fixed
- 第5步执行成功后再跑一次 dry-run，晋级与回退入口不再消失，仍然指向刚才那一次真实写入。
- 晋级时选择公共命名空间，写入的就是公共命名空间，不再落回沙箱那套租户。
- 命名空间下拉里的公共空间不再显示成 `public ()` 这种带空括注的读数。
- 从操作历史、审计、备份或配置浏览进入的变更计划，顶部步骤条不再把前几步提示成「回到某一步（进度保留）」：这些计划没有可回退的对比现场，现在只做进度指示。
- 本地快照与只读连接不再出现在晋级目标候选里，选中它们必然写失败的情况从源头堵住。
- 正文没有随计划存档的旧记录，「本次改动」会写明「正文未随计划存档，无法给出差异」，不再给出一份空差异。

### Engineering
- 这一版改动集中在配置变更与操作历史这两条链路：写入仍然只在变更计划第5步确认后发生，晋级产出的是一份新计划而不是直接落笔。本地数据格式没有变化，升级不需要迁移。

## [1.9.12] - 2026-10-25

### Added
- 操作历史现在逐条告诉你能不能回退：可以回退的直接给出「生成回退计划」，点一下带着这条记录进到变更计划页接着走 dry-run 与确认。
- 回退走哪条路会说清：这次改过的按写前备份快照恢复；更早的单条发布、删除记录按当时留下的原正文恢复。回退完成后「返回」会落回操作历史。
- 不能回退不再只写「不可回退」，会指出缺了哪一环：这条没关联变更计划、没有写前备份快照、计划快照已超出保留数量、目标连接已删除，或目标当前不可写。
- 半截失败的写入记录同样给出口：前面几条已经落到目标上时，可以直接按备份快照把已写入的那几条退回去。
- 操作历史新增「只看可回退」筛选，这个筛选会被记住，切到别的页面再回来还是上次那个选择。
- 设置页左侧目录支持方向键浏览：上下或左右移动焦点，Home 与 End 到首尾；焦点只在目录里移动，不会替你切换章节。

### Changed
- 设置页的「已保存」提示挪到你刚改动的那一节旁边，不再出现在整页右上角，一眼能看出刚才那一下确实生效了。
- 网络代理的三个输入框改成离开焦点或按 Enter 才写入：填了不合法的地址不再悄悄存下来，而是就地在那一格下面说明哪里不对。
- 代理地址只接受 http 与 https 前缀，界面上写清了这一点，也补上了「代理只作用于应用更新」这句早就存在却没显示出来的说明。
- 设置页里会删除或覆盖本机数据的操作统一成同一种红色描边样式，一眼能分出哪几颗不能随便按。
- 设置页右侧的空白收窄，输入框撑满整列：很长的文件路径不再被截成半截，「文件位置」这类标签也不再竖着排。
- 备份那一节只保留一颗主要按钮，步骤序号转成次要色，动作名称统一按「动词+对象」重排，先看序号再做动作即可。
- 「显示密码」换成线性图标，Windows 与 macOS 上看到的一致；界面文字里的彩色表情符号清零，图标收进同一族。
- 「智能对比」的两条选项改成整行都可以点，鼠标移上去和键盘聚焦时都有反馈，每条各补了一句效果说明。

### Fixed
- 设置页里「连接下拉按名称排序」这颗开关此前点了不生效，下拉始终是排好的顺序；现在勾选才按名称排序，取消勾选就保留你在连接管理里排的先后。
- 对比页左右两侧的来源下拉都跟着这条开关走，与命名空间排序是同一个口径。
- 指针停在设置页左侧目录上时滚动不再没有反应，页面会跟着滚。
- 窗口收窄到 720 像素左右时，设置页不再出现横向超出窗口的内容。
- 确认删除这类不可逆动作的按钮，此前是灰底配淡红字，看起来像点不动；现在是实心红底白字，和其他按钮一眼分开。
- 暂时不能用的按钮不再变成一团灰蓝压着黑字，统一显示成淡描边，从形状就能看出现在按不了。
- 按钮进入处理状态时不再左右跳动宽度：处理中与处理完的两段文字都留在原位，只切换显示哪一段。
- 更改数据位置、打开所在目录、回退、重新校验这类要等几秒的动作，按下去立刻有回应，不再出现「点了像没点」。
- 从设置页点「检查更新」，或从消息中心点新版本提醒进来时，关于页会直接落到「应用更新」这一节并短暂高亮。
- 关于页的「检查更新」按钮不再被拉成一整行宽，回到和页面里其他按钮一样的大小。
- 用键盘 Tab 走到按钮时现在有清楚的焦点框；此前依赖系统默认样式，两台机器上看到的不一样。
- 清理缓存失败时不再只说一句失败：给出失败原因的原文，并提供复制按钮，方便原样贴给别人排查。
- 输入框下面的错误提示此前会被版面样式吃成灰色，看起来像普通说明；现在按错误颜色显示，一眼能看出是报错。
- 点「复制」成功后那一行的宽度不再变化，整行内容不会跟着左右抖动。
- 「本地数据文件」这一行补了复制按钮，长路径不用再手动选中。
- 在同一次操作里连着改两个设置项时，前一项不会再被后一项覆盖回原来的值。

### Engineering
- 本版不含破坏性变更：数据目录、连接配置与凭据都不需要迁移，已在使用的老版本仍能正常收到更新提醒。

## [1.9.11] - 2026-10-24

### Fixed
- 从应用内升级时，安装程序不再卡在「等待 ConfScope 退出」反复打转。此前它把能不能覆盖寄托在
  应用进程号上：进程其实已经退出、系统还留着句柄时，它就一直等下去。现在只看目标程序文件
  是不是真的还被占用，无关的程序不再挡路。
- 关闭 ConfScope 时，如果某条远程连接迟迟没能停下来，程序最多等 2 秒就照常退出，并把到底是
  哪条连接拖住退出记进数据目录的日志。不会再出现「窗口已经没了，程序却退不出去」，
  也就不会再让安装程序一直以为文件被占着。
- 安装进度页现在会写清在等哪个文件、应用进程是否还在运行，并每 5 秒报一次「已等 N 秒」，
  看得见它还在等，而不是停在那里不动。
- 等待到上限后不再无声放弃：会明确告诉你已安装的版本完好无损，直接重新打开 ConfScope 就能
  继续用；想立刻装这一版，结束残留进程后重新运行下载好的安装程序即可。

### Engineering
- Windows 出包链路新增升级交接检查：文件被占用、无关进程在跑、进程已退但句柄未放、目标空闲
  四种情况逐一核对安装结果，检查没有打印成功标记就不出包。
- 本版不含破坏性变更：数据目录、连接配置与凭据都不需要迁移，已在使用的老版本仍能正常收到更新提醒。

## [1.9.10] - 2026-10-24

### Changed
- 下载文件名统一成「confscope-平台-形态」：Windows 便携包由 `ConfScope.exe` 改为
  `confscope-windows-amd64-portable.exe`，macOS 的镜像包由 `ConfScope-darwin-*.dmg` 改为
  `confscope-macos-*.dmg`。
- 便携版换包时以新的文件名为准；安装版装进程序目录的可执行文件仍然是 `ConfScope.exe`，
  快捷方式与控制面板里的卸载入口都不受影响。
- 1.9.2 起各版本的发布说明全部改写成面向用户的口径。你在使用前那几个版本里看到的开发记录式文字，
  现在换成「这一版你能做什么、不会再遇到什么」。

### Fixed
- Windows 安装程序在安装进度页里的中文提示不再显示成乱码。上一版的安装包受影响，
  只是文字显示问题，不影响安装结果，也不碰你的数据。
- 出包链路新增一道安装包文字检查：界面文案在编译出来的安装程序里必须是真正的中文，
  否则这一版直接不出包。

### Engineering
- 发布前的检查覆盖到编译产物本身：Linux 侧与 Windows 侧出包都会跑同一条文字检查，
  缺运行环境或缺产物时报错停下，不会静默跳过。
- 本版不含破坏性变更：数据目录、连接配置与凭据都不需要迁移，已在使用的老版本仍能正常收到更新提醒。

## [1.9.9] - 2026-10-24

### Fixed
- 「退出并安装」被挡住时，提示会说出是哪一条 SSH 隧道在挡路（连接名与环境），不再只给一串看不懂的内部编号。
- 挡路的隧道下面新增「关闭这些隧道并继续」：不用自己跑到 SSH 页关掉，再回关于页从头点一遍。
- 关掉隧道不影响下次浏览配置——隧道按需建立，传输断了会自动重建，不必为了留着它而卡在升级这一步。
- 关完继续按原来的顺序走：确认没有正在写入的任务 → 把数据落盘 → 交给安装程序 → 退出，不另开捷径。
- 点「关闭」之后先等到系统确认真地关掉了才重新检查，不再出现「点了关闭仍然提示忙碌」。
- 有任务正在写入、或数据还没落盘时不显示这颗按钮：这两件事没有可以代劳的动作，
  给一颗按下去什么都不解决的按钮比不给更糟。
- 连接已经被删掉的那条隧道照样列出来，并明说它已经不在连接列表里，仍然可以关。

## [1.9.8] - 2026-10-24

### Added
- 配置版本历史不再只依赖中间件或云产品：程序自己记下本机见过的每一个版本，读到正文记一版，
  写入并回读确认再记一版。
- Apollo、Consul 与本地快照从此也有版本历史可看——这三类本来就不提供服务端历史。
- 历史页并列「服务端历史」与「本机历史」两个来源，两边都取得到时才显示切换。从本机历史可以直接回滚，
  回滚仍然走变更计划五步审核，不开直接的写入通道。
- 本机历史保留最早一版加最近 50 版。超过 512KB 的正文只留摘要并标注超限，不拿半截内容冒充完整版本。
- 版本历史存在本机数据目录里，换数据位置时整目录跟着走；设置页「数据位置」能看到它占多大、在哪里，
  也可以单独清掉，不必连着审计日志和缓存一起清。
- 第 5 步的确认文本改成 `APPLY <计划ID>`：可以选中、有复制按钮、多打一个末尾空格也算通过，
  「没输入」和「输入不一致」是两句不同的提示。
- 「需重启才能生效」这类常驻提示终于有关闭按钮，不用再挂到重启为止。

### Fixed
- 每个密码与令牌框各自有自己的显示开关。此前连接表单里一个开关会同时切换 Apollo Token、Consul Token、
  密码和 AK/SK 四个框，想只看其中一个做不到。
- 读屏念出的输入框名称只剩标题本身，不再把同一行里的按钮文字（如「加载命名空间」「重试配置列表」）并进名字。
- 设置页左侧目录点一下就定位到对应章节，当前所在的小节会标出来，切走再回来停在原来那一屏，
  提示出现时自动滚进可视区。
- 「清理缓存」按钮在执行中显示真实文案并钉住最小宽度，不再塌成一条细缝，让人分不清是在忙还是点坏了。
- 应用失败时同一句长错误不再在同屏出现两份：详情只留可以复制的那一份，进度面板只报状态、进度和任务号。
- 「数据位置」每一行的复制与打开按钮各自有明确名字，用 Tab 走查时不再连读七遍「复制」「打开」。
- 备份快照的时间与体积改成本机可读的格式，不再显示带 Z 和毫秒、和本机差八小时的 UTC 原文。
- 本机版本历史取不出来时如实报错并说明原因，不再冒充「本机没记过」；拿不到可信结果时也不会把这份历史清空。

### Engineering
- 编辑中的草稿与 dry-run 预览不进版本历史，没落到服务端的内容不会被当成一个版本。
- 本版不含破坏性变更：本机版本历史是新增的本机存储，取不出来时按「没有记录」如实降级，
  已有数据与连接配置不需要迁移。

## [1.9.7] - 2026-10-23

### Added
- 第 5 步中途失败时给出出路：面板说明已经写入几项、断在哪个命名空间 / 分组 / dataId，
  并直接放出到操作历史的回退入口。
- 跳转后自动点亮本次记录，并先解掉挡路的连接、类型与 dataId 筛选；列表里确实找不到这条记录时会说明原因，
  不再停在列表开头让人以为没生成记录。
- 回退、沙箱验证、晋升生产这三件事的作用范围，按这一次真正写入的位置来定，
  不再照整个计划的范围算——部分执行时这两个范围不是一回事。
- 旧的操作记录没有「实际写入位置」这份信息时，退回按写前备份快照的范围计算；两边都取不到内容就拒绝生成入口
  并说明原因，而不是给一个空计划让你以为已经处理好了。

### Fixed
- 应用中途失败后点「按备份快照回退已写入项」，回退计划只包含这次真正写入过的配置，
  不再把没勾选、没写入的配置算成要删除的项。
- 阿里云 MSE 只要 AccessKey 与 SecretKey 填全就会签名，不再因为命名空间、分组两个下拉没配对而降成匿名请求
  （匿名请求会被服务端挡在 403）。
- 从密钥管理页复制过来的 AK/SK 自动去掉首尾空格，带空格也能正常签名。
- 被 403 挡住且报文在索要 AccessKey 时，提示会告诉你下一步做什么（去连接设置重新填写）；
  其余状态码原样转述服务端的回答，不替你猜原因。
- 官方源不可达时，产物下载也跟着走镜像地址。此前只有更新清单走镜像，点了下载仍然会失败。
- 走镜像下载时校验值和文件名一律沿用清单里的原值：镜像换了包会表现为校验失败，
  而不是悄悄装上来源不明的文件。
- 对比页拖选只选中鼠标起手的那一侧，不再把另一侧同一行的内容一起选进剪贴板。
- 窄窗口下变更流程的第 5 步不再被裁掉，超出部分可以横向滚动；步骤条也能用 Tab 走到，并有可见的焦点提示。
- 中文输入法不再把还没上屏的拼音当成搜索条件，列表不会闪一下假的「没有结果」；
  回车、搜索按钮与切换搜索模式仍然是立即执行。
- 切到英文界面后，内置的「项目 / 环境 / 来源」默认名不再露出中文。存档与分组匹配照旧，只有显示跟随语言。
- 解析告警句尾的中文说明在英文界面下也翻译了；认不出的尾注原样保留，不会为了整齐把真错误吞掉。
- 只有旋转箭头图标的「重新匹配」与「刷新内容」两颗按钮补上了可访问名称，读屏不再念出一个符号。
- 代码缩略图在读屏里按滚动条播报「第 N 行，共 M 行」；键盘滚动仍然归正文，缩略图不抢焦点。

### Engineering
- 本版全部是交互与可靠性修复，不含破坏性变更：操作记录的新字段随写入补齐，
  旧记录缺失时自动退回按备份快照计算，历史配置与数据文件都不需要迁移。

## [1.9.6] - 2026-10-22

### Security
- 公开文档与 README 用到的界面截图，现在出包前都会检查一遍是否为脱敏数据集：图片必须是人工复核过的那一份，
  尺寸与内容逐位对得上，且不留磁盘上已经不存在的记录。
- 截图工具常把本机绝对路径与用户名写进 PNG 的元数据块。这类残留现在同样拦下，
  「图片打过码、元数据没打码」不再算合格。
- 仓库里的文档与发布说明文字会扫描凭据形态：明文口令赋值、带账号的连接串、真实内网地址一律拦下，
  占位与合成数据形态放行。
- 早期 21 个版本（v1.0.0 至 v1.9.2）README 的截图取自真实内网环境，图里能读到缓存与数据库中间件的口令、
  带账号的连接串、内网地址与真实命名空间标识。处置记录见 `docs/security/public-screenshot-exposure-2026-10.md`。
- 如果你用过那些截图所在的环境，请按处置记录里按优先级排好的清单轮换涉及的凭据——
  公开过的凭据应当视为已经失效，仓库侧能做的是不让它再回潮。
- 仓库侧不删旧 tag、不改写历史：删 tag 会连带删掉这 21 个版本的安装包，断掉正在使用老版本的人的升级路径。

### Engineering
- 本版功能与运行行为和 1.9.5 完全一致，改动只在发布前的检查与公开文档，程序运行时逻辑一行未动。
- 重拍公开截图的正路固定下来：用测试数据跑截图任务 → 人工逐张确认 → 放进仓库 →
  在同一个提交里更新指纹记录。连脱敏处理过的真实环境截图也不进仓库。

## [1.9.5] - 2026-10-22

### Added
- 数据存在哪里现在按「这份副本是怎么跑的」决定：便携版跟着 exe 走，安装版落系统用户数据目录。
  设置页「数据位置」会写明命中的是哪一档、依据是什么，不用你自己猜。
- 老便携版用户升到这一版没有任何迁移动作：解析时先采纳已经有数据的那个目录，位置和过去一致。
- Windows 新增安装版 `confscope-windows-amd64-installer.exe`：装到当前用户的
  `%LOCALAPPDATA%\Programs\ConfScope`，不需要管理员权限，控制面板里能正常卸载。
  此前只有一个 exe，升级全靠人自己覆盖文件，放进 Program Files 还会撞上权限问题。
- 设置页可以更换数据位置：先看清「会复制哪几项、多大」再确认，复制完逐项校验，最后一步才写位置指针。
  旧目录原样保留，只留一个 `MIGRATED-` 标记。
- 换位置需要重启一次才全量生效，界面把这句话挂在待重启横幅上，不假装已经切过去了。
- 换错了还能回来：「回退到旧位置」只改指针，不搬不删任何文件。确认框里先给你看两侧主数据文件各自的
  保存时间与大小——哪边是新的、点下去会回到哪份数据，看清楚再决定。
- 数据位置列表补上「运行日志」。此前主数据、缓存、快照、备份、审计都能一键打开，只有日志要自己翻目录。
- 「检查更新」不再只通知你有新版本：点一下替你下载好并按清单里的 sha256 校验，然后按你这台机器的实际形态
  给出下一步——安装版起安装程序后退出，便携版打开下载位置，deb / rpm 把命令摆在界面上给你复制，
  macOS 挂载镜像后由你拖进 Applications。
- 「下载并安装」动手之前会先看有没有正在写入的任务、还开着的 SSH 隧道、主数据是否已落盘，
  任何一项没清空就原地停下并告诉你是哪一项。要把生产配置写出去的当口，程序不会自顾自换掉自己。
- 安装程序不强杀 ConfScope：它按发起它的那个进程有界等待（约 15 秒），等不到就给「重试 / 取消」，
  静默安装直接放弃覆盖，已装的版本保持可用。
- 卸载只删程序文件，永远保留数据目录、凭据和旧缓存。
- 程序自己不替换自己的二进制：deb / rpm 只给命令，不提权也不代跑；macOS 只挂载，不自动替换。

### Fixed
- 装到只读目录时，数据自动改落系统用户数据目录，不再因为建目录失败一路报错却没地方存数据。
- 旧的浏览器缓存迁移不再把上层目录递归拷进自己的子目录。数据根设在 `%APPDATA%\ConfScope` 下面时，
  这个动作会自拷到磁盘满为止。
- 检查到新版本却拿不到可用产物时，界面不再卡在「检查中」转圈，也不会摆一颗点了没反应的下载按钮，
  改成「打开下载页」并说明为什么没有自动下载。
- 校验失败不再谎报「下载完成」：进度只在 sha256 比对通过后发出，清单里没带校验值的下载直接中止。
  过去半截文件、内容不对的包也会被当成已就绪。
- 记录「你选了哪个数据位置」的指针文件不再跟着数据位置一起搬。它与默认数据位置重叠时会改落到旁边的
  `ConfScopeRuntime`，否则把数据搬到那个目录会把指针文件自己也当成一条数据复制过去。

### Engineering
- 「数据落在哪里、这一份是便携态还是安装态」由同一次解析同时得出，更新出路、安装标记、设置页展示、
  审计目录都从这一处取，不再各自拼路径。
- 更换位置的规则固定为：复制优先，逐项校验通过后才写指针；中断可以续跑；失败只清理本次自己拷出去的文件，
  绝不删源目录、绝不清空目标目录；回退只改指针。
- 本版不含破坏性变更，已有数据文件与连接配置不需要迁移。

## [1.9.4] - 2026-10-22

### Added
- 变更向导第三步「选择变更」可以人工微调右侧目标内容了。跨环境同步时来源侧的值常常不能原样落到目标——
  内网地址、密码、命名空间、租户名、开关默认值都不一样，原先只能整块从左边挑，挑完就得进计划。
- 批量结果与单配置结果都能就地手写「右侧最终要接收的内容」，保存后以这份文本进入变更计划。
  计划列表与详情给出「人工微调」徽标，哪些是人写的、哪些是从来源搬来的，一眼分得清。
- 微调抽屉的键盘路径与其它编辑面一致：焦点在这份正文里时 `Ctrl+S` 就是保存它，
  `Esc` 与「取消」只收起抽屉——字迹留着，回来还是同一份，不会因为按错一个键就重写几十行 YAML。
- 微调只记定位、长度、行数与被清掉的挑块标记数，不记正文：含凭据的配置不会在审计日志里多落一份明文。

### Fixed
- 应用到阿里云 MSE 一律 403（`accessKeyId can't be null`）：写入走的是不带连接凭据的遗留通道，
  签名在凭据缺失时被跳过，匿名请求就被服务端挡下。现在读与写共用同一套凭据解析，
  缺凭据就在发出请求之前失败，并把「去连接设置重新填写 AccessKey」写进报错。
- 执行到一半失败、但一项都没写出去时，界面不再提示「可用本次备份快照回退」：没有写入就没有可回退的东西。
- 「还原为右侧原内容」现在先问一句再丢：这一步之后手写的正文找不回来。与右侧原文一字不差时直接放行，
  不做无意义的打断。
- 人工微调改过正文后，原先的行级挑选标记立即清空并说明原因——行号不再指向你挑过的内容，
  留着会让人以为那几行还是从左边挑的，而下一步是真要写进生产。
- 对比结果已经过期、且还有没清空的人工微调时，锁死「进入配置变更计划」并说明原因，
  不让你带着旧基线上的手写字进计划。
- 对比页在后台保持显示时，还开着的手动微调抽屉会替当前视图抢走 `Esc`，这条出口现在与 `Ctrl+F` 用同一个开关。

### Engineering
- 微调后的内容仍然经过第四步同一套校验，与行级挑选共用一条通道，不另开一套持久化和审计。
- 本版不含破坏性变更：微调标记随变更计划项往返，本地数据格式版本不变。

## [1.9.3] - 2026-10-21

### Added
- 批量对比结果左栏加了跨项内容搜索：只扫这一批已经加载的两侧正文，并把作用范围说清楚。
  A 侧与 B 侧分开计数（A 有 B 没有，意味着这个值会被删掉），命中项带处数徽标和标红片段。
- 「只看命中项」只是换一种看法，不改变将要进入变更计划的条数。
- 搜索词继续下传到右侧正文，用同一份实现标红；点命中行会真的滚到那一行。
- 变更计划执行后新增写后回读：按退避间隔并发回读服务端，逐项给「已确认 / 有漂移 / 读不到」，
  没确认的项按可读标签列在面板里。有漂移时不建议你直接标记验证通过。
- 执行到一半失败不再只有「失败」两个字：外露已写入几项、断在哪个命名空间 / 分组 / dataId，
  写入进行中离开页面会先确认一次。
- 只有支持版本历史的服务（Nacos，含阿里云 MSE 兼容端点）显示「历史变更」标签页；
  Apollo、Consul 与本地快照不再放一个点进去只会报错的空入口。
- 历史列表补上发布来源（IP 与操作人）和每个版本自己的格式，正文按那一版当初发布时的格式渲染。
- 计划生成失败与执行失败都能在原地重试；执行成功后，只读预演不再被一起禁掉。

### Fixed
- 执行前不再拿旧值覆盖别人刚改过的配置：落笔前最后一刻复检目标现值，与计划里记录的不符就按冲突失败并跳过该项。
- 界面不再吐机器码：计划过期的提示从 `provider|connectionId|…` 这类拼接串换成
  「命名空间 / 分组 / dataId（键）· 来源 / 目标」，阻断原因与沙箱漂移改用能读懂的标签。
- 空正文整篇写入原先要到服务端报错才发现，现在在计划阶段就阻断；人工编辑把内容清空同样拦下。
- 备份快照跟随计划的目标端取配置来源，不再固定读默认端。
- 批量对比导出补上「未变更」口径：单侧文件记增删，正文一致记未变更。
- 历史页带着搜索词切换版本时，行号列不再停在上一版的偏移处，新版本的标红也不会滚在屏幕外。
- 搜索命中片段带省略号时也能复制走原文。
- 执行页的两趟批量读取改为并发，配置集很大时不再一串排队读。

### Engineering
- 本版不含破坏性变更，本地数据与历史记录不需要迁移。

## [1.9.2] - 2026-10-20

### Added
- 配置浏览的代码视图支持行号显示、搜索命中词标红并整行高亮、右侧类 VSCode 缩略图（可点可拖），
  以及就地 `Ctrl+F` 文件内查找（`Enter` / `Shift+Enter` / `F3` 逐处跳转，可区分大小写与全词匹配）。
- 编辑态同样补齐行号、文件内查找与右侧缩略图；滚轮落在缩略图或查找控件上照样滚正文。
- 配置对比的并排差异与历史「高亮变更」正文接入同一套文件内查找，命中词标红与行号标记的表现一致。
- 历史页的视图切换改成两颗名称固定的分段按钮，按钮文案不再与当前所在的视图相反。
- 四个直接写入配置的入口统一改为走变更计划；计划执行成功后，相关视图会去取服务端的真值。
- 设置页展示数据位置并可以直接打开对应文件夹；端口等数字输入加了范围约束，鼠标滚轮不再误改。
- 轻提示可读、可关、可悬停暂停，并能盖住报错弹框；审计、历史、备份页切走再回来不再丢筛选与滚动位置。

### Fixed
- 发布产物里的版本号从未注入成功：自 v1.9.1 起安装包显示 `vdev`，「检查更新」永远提示有新版本。
  现在修正注入路径，后台自动检查只在版本号可比时发起。
- 更新弹窗里的发布说明永远只有一句「发行版 x.y.z」：发布流程去读的是一份还没创建出来的正文，
  失败又被静默咽掉。现在说明取自本文件对应段落，段落缺失、标题没写日期、正文为空都会让出包直接失败。
- 本地主数据文件自 2026-09-05 起实际未被写入：一处过时的绑定写法让程序静默退回只存浏览器缓存。
  现在落盘、首次启动读取与损坏隔离恢复生效，配置和连接不会再只活在缓存里。
- 配置对比的来源不再有两套状态互相覆盖，重启后不会丢掉你实际比过的那一对。
- 审计页配置矩阵的默认窗口不再塌成 0 行，执行审计的工具栏不再把面板挤变形。
- 变更计划里的引擎报错翻成界面语言可读的文案，`$` 序列不再被插值吞掉。
- 只有图标的按钮补上可访问名称；加载中、进度条、保存与测试结果可以被读屏读出；弹层获得对话框语义与
  焦点范围，嵌套确认框不再被外层抢走 `Esc` / `Tab`。
- 编辑区 `Ctrl+S` 保存配置内容而不再弹出浏览器原生的「保存网页」；输入法候选状态与弹框回车不再互相劫持。
- 关闭新建配置之前先确认，写了半篇的 YAML 不再点一下遮罩就丢。
- 关于页外链改走系统浏览器，不再是点了没反应的死按钮；被省略号截断的文字悬停可见全文且可以复制。

### Engineering
- 出包之前先过一道检查：类型检查、前端构建、静态检查、Go 编译与测试、版本号一致性，
  任一不过就不进入构建，四个平台的构建都依赖这一关。
- 更新清单里的字段名、下载地址与发布文件三处名称逐键比对：过去漂一个字母只会让校验值变空，
  不会让出包变红。
- 本版不含破坏性变更。

## [1.9.1] - 2026-09-07

### Added
- 配置数据改存本地数据文件，浏览器缓存只用于加速；数据文件损坏时自动隔离坏副本并回退到缓存。
- 内容批量替换支持选择来源连接作为目标，可原地批量改值。
- 配置对比的 5 步流程改成顶栏进度条，点步骤就能前进或回退，回退时目标步骤会闪烁提示。
- 构建脚本新增快速编译模式（复用前端 dist 只重编 Go 侧）与耗时统计。

### Fixed
- 修复批量替换计划在执行前总被判定为「配置已变化」而无法提交的问题。
- 浏览页操作行被分组筛选垂直撑高的布局问题。
- 修复开发模式下备份本地数据时因 Windows 路径过长而失败的问题。
- Windows 一键构建脚本兼容旧版 PowerShell，不再因脚本编码中断，缺少构建工具时自动补齐路径。
- `wails.json` 的 `frontend:build` 含 shell 操作符导致 Linux/macOS 构建失败；Release 工作流对齐 wails v2.13 构建环境。
- 修复会话审计记录不落盘、清理历史后读不到已有记录的问题。

### Engineering
- 后端代码重新分层，仓库目录归拢；本版无破坏性变更，已有的连接、历史与备份数据无需迁移。
- 统一仓库内脚本的换行符，避免脚本检出到 Windows 后无法执行。
- 数据兼容与损坏回退补上自动化检查，覆盖旧版本数据与新数据文件的相互读写。

## [1.9.0] - 2026-09-02

### Added
- 新增会话审计日志与独立的审计日志页：变更计划的 5 个步骤全程留痕，每一步读到的完整配置内容也会记录。
- 变更计划内可人工编辑目标配置，用于机器判定不准或需要补充的场景。
- 重复 key 的位置在对比页与计划详情里都有提示条；判定按完整层级路径，不同父路径下的同名 key 不再误报。
- 计划详情的差异上方标明这只是 dry-run 预览，第 4 步就说清此刻还没有写入，避免把预览当成已生效。
- Nacos 后端支持命名空间/组列表查询与审计事件持久化；浏览与对比页增加 group 下拉、来源恢复，对比页记住左右来源并自动恢复。
- 设置页新增开发者入口，可清理本地缓存与审计日志。

### Fixed
- YAML duplicate key 降级为警告，不再阻塞配置同步。
- 修好配置矩阵的滚动与详情面板布局，跳转到对比视图的按钮不再被遮挡。
- 修复 Nacos v1 列表接口的字段对不上、批量匹配找不到配置项的问题。
- 修复对比应用箭头失效、搜索无高亮、拖选复制含两端代码块以及审计跨命名空间对齐问题。

### Engineering
- 升级 Wails v2.12 → v2.13 以支持 webkit2gtk-4.1。
- 发布前按真人操作方式跑一遍全流程回归，覆盖配置晋级、导出、快照恢复、执行失败与任务详情。

## [1.8.0] - 2026-08-11

### Added
- 配置浏览支持内容搜索、批量替换，并安全进入变更计划。
- 配置对比固定左到右的应用方向并保留对比上下文。
- 备份加密密码通过系统凭据库持久保存，且不进入可移植备份包。

## [1.7.1] - 2026-07-30

### Added
- 配置对比支持批量差异的双向合并预览并物化为变更计划，合并预览交互与工作流布局重构。
- 支持 `CONFSCOPE_DATA_DIR` 便携数据目录，配置浏览细化范围筛选，文件选择与返回流程优化。
- 配置源文件导出，应用数据备份集成快照。
- 对比工作流引导与变更计划文案统一。

### Fixed
- 清理设置页保存提示的残留定时器。

## [1.7.0] - 2026-07-23

### Added
- 配置浏览支持按分组筛选，并优化左侧工具条布局与 SVG 图标显示。
- 配置对比页记住上一次左右来源，并在批量对比中标记仅左侧/仅右侧存在的配置。
- 应用计划支持 diff 预览、dry-run 检查和按配置项选择执行。
- Windows 便携版将 WebView 数据保存到 exe 同级目录，并支持从旧 AppData 数据自动迁移。

### Fixed
- 修复 SSH 隧道 localhost/IPv6、过期端口缓存和并发创建导致的连接失败。
- 修复 Nacos 中文响应在 GBK/GB18030 场景下显示乱码的问题。
- 修复对比页和筛选下拉弹层被父容器遮挡的问题。

### Engineering
- 增加便携数据迁移、SSH 隧道复用、配置浏览分组、对比偏好和应用计划 dry-run 的回归测试。

## [1.6.5] - 2026-07-15

### Added
- 恢复 macOS 发布产物：GitHub Actions 自动构建 `ConfScope-darwin-arm64.dmg` 与 `ConfScope-darwin-amd64.dmg`。
- `update.json` 增加 `darwin-arm64` / `darwin-amd64` 下载条目。
- Release workflow 支持 `workflow_dispatch` 手动试跑（只构建上传 artifact，不创建正式 Release）。

### Fixed
- 修复 macOS runner 上 Wails CLI 因缺少 `LC_UUID` 无法启动的问题（CI Go 1.24.x + darwin external link 安装 CLI）。

### Engineering
- DMG 打包改为动态定位 `.app`，`create-dmg` 失败时回退 `hdiutil`，失败不再被 `|| true` 吞掉。

## [1.6.4] - 2026-07-09

### Added
- Apollo 与 Consul 接入变更计划写入：此前两者只能只读浏览与对比，现在同一套计划链路也能预演与落笔。

## [1.6.3] - 2026-07-09

### Added
- 连接凭据真实迁入系统凭据库（`secretRef`），配置数据文件里不再保留明文密码与 token。

## [1.6.2] - 2026-07-08

### Added
- Windows 系统凭据库接入 PoC。

### Engineering
- 本地数据格式兼容护栏测试，为后续主数据迁出浏览器缓存做准备。
- 冒烟测试补齐容器化全量回归覆盖。

## [1.6.1] - 2026-07-08

### Added
- 审计导出字段增强并支持脱敏。

### Engineering
- 平台治理路线图与审计导出增强计划入库固化。

## [1.6.0] - 2026-07-08

### Added
- Apollo、Consul 只读适配：两类配置中心可作为浏览与对比的来源。
- 配置快照可同步到 WebDAV（与 1.5.0 的应用数据备份目标是两条不同链路）。

### Engineering
- 冒烟测试改用通用 WebDAV 容器；备份设置页布局重排。

## [1.5.0] - 2026-07-07

### Added
- 新增应用数据备份与恢复，覆盖连接、SSH 配置档案、设置、操作历史、变更计划、验证记录、界面与语言偏好。
- 支持本地 `.csbackup` 加密备份包导出、预览和完整恢复。
- 支持单个 WebDAV 备份目标，提供连接测试、上传、远端列表、下载预览和恢复。
- 恢复前自动创建加密恢复点，恢复点创建失败时阻止覆盖当前数据。

### Engineering
- 备份链路的加密包读写与 WebDAV 上传下载纳入自动化检查。
- 备份与恢复在 Windows 原生窗口和自建 WebDAV 环境下都跑通端到端验证。

## [1.4.2] - 2026-07-07

### Engineering
- Added reusable Windows native Wails WebView smoke automation.
- Native smoke now builds the real Wails exe, starts Docker Nacos, creates a Nacos connection through the UI form, reads seeded config, and archives PASS/NOT_RUN report rows.
- Added a smoke-only loopback control server enabled by `CONFSCOPE_NATIVE_SMOKE_CONTROL_PORT` after WebView2 CDP proved unavailable in the real Wails build.

## [1.4.1] - 2026-07-06

### Fixed
- 修复变更计划写入 Nacos 时默认命名空间被改写成 public、写完读回来对不上的问题。
- 修复 Nacos v1/v3 默认命名空间请求发送空 `tenant` / `namespaceId` 参数的风险。

### Engineering
- 新增 Docker Nacos 真实集成测试，覆盖直写拦截、沙箱应用、生产晋级、回退、历史读取和删除。
- 对比页与审计页入口的默认命名空间纳入自动化检查，避免再出现写入与读回不一致。

## [1.4.0] - 2026-07-06

### Added
- **应用计划执行闭环**: 新增 dry-run 审核、写入前备份、受保护目标确认与执行历史记录。
- **沙箱验证与生产晋级**: 支持成功应用记录标记沙箱验证后生成生产晋级计划。
- **安全回退计划**: 支持从应用/晋级历史基于 before 快照生成回退 dry-run。

### Fixed
- **写入入口安全**: 关闭发布、删除与历史页的直接回滚，真实写入只能从变更计划的确认步骤进入。
- **快照回退执行**: 回退计划执行时记住快照的来源连接，不再中途找不到快照。

### Engineering
- **端到端验证**: 主流程按真人操作走一遍，覆盖差异对比、沙箱应用、生产晋级与历史回退。
- **回归检查**: 补齐变更计划执行、安全备份、晋级、回退与旧入口禁用的自动化检查。

## [1.3.1] - 2026-07-05

### Fixed
- **更新检查**: 归一化 `v1.3.0`、`refs/tags/v1.3.0` 等标签格式，同版本不再误判为可更新。
- **关于页空态**: 无连接状态下仍可打开关于页，不再被连接空态拦截。
- **设置页导航**: 左侧索引跳转只滚动右侧设置面板，避免带动整个工作区滚动。

### Changed
- **设置页布局**: 重排设置页分组，左侧索引在设置页内部保持固定。
- **启动更新提示**: 将更新弹窗文案调整为 `1.3.1` 补丁版本说明。
- **发布物料许可证**: RPM metadata 与项目许可证统一为 AGPL-3.0-only。

## [1.3.0] - 2026-07-05

### Added
- 配置快照：把某一时刻的配置内容存成本地快照，支持快照管理并作为只读来源参与对比。
- 配置导出与任务中心。
- 操作历史记录与回滚。
- 备份快照跳转后自动对比，补上加载完成提示与批量对比失败提示。
- 启动时的版本提示弹窗。

### Fixed
- 收敛一批硬编码英文文案：错误中心、消息中心、历史与快照操作、校验与导出、连接测试链路、差异面板与通用控件。
- 内联错误补复制入口；无连接时导航不再被误标为「规划中」，关于页不再被连接空态拦住。

### Engineering
- README 增加配置中心支持状态表、自建与阿里云 MSE 说明、界面预览截图与致谢。

## [1.2.0] - 2026-07-03

### Added
- **配置矩阵**: 多环境一致性检查，支持 2-6 个环境对比
- **审计导出**: CSV/JSON 双格式导出，支持脱敏开关
- **过滤与排序**: 按状态过滤（不一致/缺失/解析失败）、隐藏已忽略、按列排序
- **矩阵行跳转对比**: 点击配置矩阵的行直接进入深度对比
- **操作历史**: 本地操作记录 + 配置中心历史拉取，支持筛选
- **侧边栏分组**: 配置管理/数据管理/系统设置三组，组间分隔线
- **配置矩阵界面美化**: 工具栏、矩阵表格与详情面板统一样式
- **配置对比页头部**: 项目选择与展开按钮移入页头，与其余页面一致
- **底部样式统一**: 消息中心和收起按钮融入导航风格

### Changed
- "审计矩阵"更名为"配置矩阵"
- "智能对比"更名为"配置对比"
- SSH 隧道移入系统设置组
- 操作历史筛选改为一行内展示
- 清空操作历史按钮移入设置页危险操作区

### Engineering
- 前后端提交代码前必须通过自动化检查，这条要求写进了项目规约。
- 界面与数据层的自动化检查扩展到导出、操作历史与配置矩阵等主流程。
- 配置矩阵跳转对比、操作历史筛选与导出格式都补了对应的自动化检查。

## [1.1.0] - 2026-07-02

### Added
- **多配置中心接入框架**: 后端按统一接口对接配置中心，新增一种配置中心不必改动主流程
- **阿里云 MSE Nacos**: 支持 AK/SK 签名认证
- **全局代理配置**: 设置页新增网络分组，支持 HTTP/HTTPS/NoProxy
- **连接表单代理开关**: 按连接选择是否走系统代理
- **应用检查更新**: 多个下载线路自动回退，后台低频静默检查
- **版本号来源发布标签**: 应用内显示的版本与发布记录始终一致
- **忽略此版本**: 检查更新可跳过某个版本，标记为必须更新时不允许跳过
- **连接管理项目/环境层级**: 项目分组 + 环境标签
- **本地快照目录来源**: 本地目录作为只读来源参与对比
- **全局消息中心**: 错误聚合、合并、复制、已读管理
- **SSH 配置档案**: 可复用 SSH 配置，连接引用 + 影响范围提示
- **智能对比容错**: 单侧故障不阻断，失败侧标记 + 重试
- **网络层重试**: 请求失败按退避间隔重试，自动跨过瞬时网络抖动
- **连接池优化**: 复用空闲连接，减少批量操作时重复建连的等待
- **批量对比失败内联展示**: 失败 dataId 列表 + 逐个重试
- **对比/浏览刷新按钮**: 一键刷新匹配列表和配置内容
- **连接测试进度提示**: 实时计时 + 超时黄色警告
- **本地快照对比标签**: 区分本地路径与远程 Nacos 连接
- **错误复制按钮**: 所有错误提示都能一键复制，方便贴给同事排查

### Changed
- 左侧主导航取代顶部双模式切换
- 无边框窗口，自绘主布局
- 连接管理表单按配置中心类型自适应字段
- 开发构建显示 dev 版本号，发布版本的号码来自发布标签
- 设置页按基础信息/认证/网络/安全/高级分组
- 所有 Go/TS 注释统一使用中文

### Fixed
- 连接池复用失效导致 `context deadline exceeded` 误报
- 对比页 A/B 侧同时加载失败时无重试入口
- 命名空间加载失败无复制按钮

### Engineering
- 前端代码接入规范校验与更严格的类型检查，未使用的变量与类型问题在提交前就能发现。
- 前后端编码规范文档化，跨平台改动按同一标准对照。
- 后端与前端各自补齐自动化检查，发布前统一跑一遍再出包。

## [1.0.0] - 2026-06-26

### Added
- 首个正式版本：配置浏览与搜索、历史版本查看、行级差异对比、多连接管理、智能认证与 Token 管理、深色 VSCode 风格界面整体定版。
- 关于页面与应用图标。

### Changed
- 暂时移除 macOS 构建目标（Wails CLI 在该平台的兼容性问题），发布产物为 Linux 与 Windows。

### Engineering
- GitHub Actions 出包链路跑通：pnpm 版本冲突、Wails 绑定文件保留、改用 Ubuntu 22.04 提供 webkit2gtk-4.0。

## [0.1.0] - 2026-06-24

### Added
- 从 Tauri 迁移到 **Wails 2** + **Go** 后端
- Nacos OpenAPI v1/v3 双版本自动探测
- 连接管理（多套 Nacos 服务器配置）
- 智能认证（Token 缓存、过期刷新、403 自动重试）
- 配置浏览（命名空间切换、模糊搜索）
- 历史版本查看
- 智能配置对比（LCS 行级 diff）
- 深色 VSCode 风格 UI
- 配置内容语法高亮（YAML/JSON/Properties/XML）

### Technical
- Go 后端直连 Nacos OpenAPI，零第三方依赖
- 纯前端 LCS diff 算法，无额外重依赖
- Wails 2 桌面应用框架，支持 Windows/macOS/Linux
