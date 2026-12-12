# MCP 服务（本机）· 设计（L1 已实现，L2/L3 未编码）

> 命名（轮152 起）：界面上叫「MCP 服务」，不再叫「本机诊断通道」——它是一个标准 MCP 服务器，\n> 客户端是 Claude Desktop / Cursor / DeepSeek Harness 这类；「诊断」只是它当下的用途之一。\n>\n> 目的：在生产环境里定位「服务注册拿不到数据」，而用户**不能**把地址、凭据、响应原文发出来。
> 本文档定义这条通道的工具面、权限模型与脱敏规则。**默认关闭**，开启需要用户显式操作。

## 1. 为什么不是「把配置发给我」

一条 Nacos 连接里至少有四类敏感信息：内网主机名、命名空间 UUID、账号/密码或 AccessKey、
响应里可能夹带的业务配置正文。任何一项泄露都可能被用来做横向移动。
所以交换物只能是**派生物**：屏蔽了值、保留了形状与状态码的诊断文本。

## 2. 三层能力，按风险从低到高

| 层 | 形态 | 是否联网 | 敏感度 | 默认 |
|---|---|---|---|---|
| L1 | 「复制诊断信息」按钮 → 一段脱敏纯文本 | 否（只汇总本机已有的那次探测结果） | 低 | **开**（已实现） |
| L2 | 本机 MCP server，`stdio` 传输，由用户在自己终端拉起 | 否 | 中 | 关 |
| L3 | 本机 MCP server，`127.0.0.1` HTTP + Bearer token | 本机回环 | 中高 | 关，需显式开启并给出 token |

L2/L3 的工具面**完全相同**，只是传输不同。L3 存在的唯一理由是「远程助手要连过来」，
因此必须同时满足：只绑 `127.0.0.1`、每次启动生成一次性 token、token 只显示一次、关闭窗口即失效。

## 3. 工具面

**权限两档，切档即切工具面**（`readonly` 默认 / `full` 显式选择）：

| 档位 | 工具面 |
|---|---|
| `readonly`（默认） | 下面「读工具」表里的 10 个；`publish_*` / `delete_*` **在 tools/list 里根本不出现** |
| `full` | 读工具 + `publish_config` / `delete_config` |

写工具的两条硬约束（与 UI 的 ApplyPlan 流程同一条底线）：

1. 必须带**手敲确认串**：`WRITE <dataId>` / `DELETE <dataId>`，写错一个字都不执行；
2. 连接 `safetyLevel=production` 时必须 `allowProduction=true`，否则直接拒绝；
3. 每次写都先取 **before 快照**、写完 **回读比对**，结果一起返回。

### 3.1 读工具（10 个）

| 工具 | 输入 | 输出 | 说明 |
|---|---|---|---|
| `list_connections` | 无 | `[{id, name, provider, distribution, baseUrlMasked, namespaceDefault, hasCredentials}]` | **不含**凭据；地址按 `首字母***.域名后缀` 打码 |
| `diagnose_service_registry` | `connectionId, namespace, group` | 同 `DiagnoseServiceRegistry` 结构 | 主用工具：一次拿到「试了哪些路径、各自状态码、结论」 |
| `list_services` | `connectionId, namespace, group, pageSize≤50` | `[{name, group}]` | 只读枚举 |
| `get_service_detail` | `connectionId, namespace, group, serviceName` | 实例列表（IP 打码为 `10.*.*.41`） | 按段脱敏 |
| `list_namespaces` | `connectionId` | 命名空间列表 | 配置侧能力 |
| `list_configs` | `connectionId, namespace, group, dataId?, pageSize≤200` | 配置条目（不含正文） | |
| `get_config` | `connectionId, namespace, group, dataId, limit≤20000` | 配置正文（默认截断 8000 字符） | 验配置就靠它 |
| `get_app_info` | 无 | `{version, platform, runtimeMode}` | 用来判断「是不是还没更新到带 MSE 修复的版本」 |
| `tail_audit_events` | `limit≤50` | 最近的本机审计事件（已脱敏） | 回答「刚才那次操作到底打了哪个地址」 |

### 3.2 写工具（仅 `full`）

| 工具 | 输入 | 说明 |
|---|---|---|
| `publish_config` | `connectionId, namespace, group, dataId, content, confirm, allowProduction?` | 发布一份配置 |
| `delete_config` | `connectionId, namespace, group, dataId, confirm, allowProduction?` | 删除一份配置 |

明确**不提供**：下线/改权重、导出凭据的工具、任意 URL 抓取（防止 MCP 变 SSRF 跳板）。

## 4. 权限与生命周期

1. 开启位置：设置 → 高级 →「本机诊断通道」，默认关；
2. 开启时弹出**逐条列出**上面六个工具的确认框，用户点「我明白」才生效；
3. L3 额外要求：显示 token（只显示一次）、显示端口、显示「仅本机可连」；
4. 每次调用写一条审计（工具名、入参摘要、结果条数、耗时）；入参里的 namespace / 服务名照实记
   （定位问题的最小必要信息），地址与凭据不记；
5. 关闭通道或退出应用即撤销 token，不落盘。

## 5. 脱敏规则（唯一事实源）

| 字段 | 规则 |
|---|---|
| URL | 保留协议、`首字母***.域名后缀`、端口、路径；查询串只留键名 + `（值已省略）` |
| AccessKey / 密码 / token | **永不输出**，只报布尔：`hasAccessKey / hasPassword / hasToken` |
| 命名空间 / 分组 / 服务名 | 保留（定位必需） |
| 实例 IP | 保留网段与末段：`10.*.*.41` |
| 响应正文 | 只留前 200 字符，且先过键名白名单（`code/message/status/error`），其余字段丢弃 |

## 6. 远程接入的现实约束

L3 只绑回环，远程助手**连不上**，除非用户自己建通道（SSH 反代 / cloudflared）。
这是刻意的：把「暴露给公网」的决定留给用户，而不是应用偷偷做。
本文档不提供任何公网暴露方案，只说明「若用户自行建隧道，token 仍是第二道闸」。

## 7. 落地状态

- **L1 已实现**：`internal/app/service_diagnostics.go` + 服务页签错误态的「复制诊断信息」按钮；
  实测输出示例（脱敏后）：
  ```
  ConfScope 1.13.1-beta-r1 · 服务注册诊断
  来源：nacos / aliyun-mse / 认证=aliyun-aksk
  主地址：https://m***.aliyuncs.com:8848/nacos?accessToken&x（值已省略）
  服务发现基址：（复用主地址）
  命名空间："7f7d…" 分组："DEFAULT_GROUP" API：v1
  凭据：AccessKey=true SecurityToken=false MSE实例ID=false 地域=""
  探测：
    - listServices https://m***.aliyuncs.com:8848/nacos → 0 这条连接是阿里云 MSE，但没填「MSE 实例 ID」…
  结论：这是 MSE 连接但没填实例 ID：去连接管理 → 高级，填上 MSE 实例 ID 与地域。
  ```
- **L3 已实现**（`internal/mcpdiag`）：
  - `POST /mcp`，JSON-RPC 2.0，stateless；支持 `initialize` / `ping` / `tools/list` / `tools/call`
  - 监听地址只接受 `127.0.0.1`（默认）与 `0.0.0.0`（用户显式选择，界面二次提示）
  - 令牌：64 位十六进制，常量时间比较，可重置（重置后旧客户端立刻 401）
  - `Host` / `Origin` 白名单挡 DNS rebinding；`/mcp` 只收 POST；请求体上限 1MB
  - 六个工具全部只读；`get_service_detail` 的实例 IP 按段打码（`10.*.*.41`）、
    元数据只回键名
  - 每次调用写一条审计（远端、方法、耗时、结果），`tail_call_log` 可查
- **跨机可用**：绑定 `0.0.0.0` 时 Host 白名单会放行本机**所有网卡地址**（`192.168.x.x`），
  只拒域名形态的 Host（那才是 DNS rebinding）；`/mcp` 每分钟 60 次上限，超了 429
- **设置持久化**：`bind / port / permission / token / enabled` 存在 `cs.settings`，
  启动时若 `enabled=true` 自动恢复监听（不需要用户先点开设置页）
- 界面上在「设置 → 本机诊断通道」：选监听地址/端口 → 启动 → 复制令牌或客户端配置 JSON →
  随时重置令牌。默认关，切 `0.0.0.0` 会显示「谁能连到你」的警告。
- L2（stdio）仍**未做**：本机 HTTP 已经够用，stdio 版要额外处理子进程生命周期，收益不大。