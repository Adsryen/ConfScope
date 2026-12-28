# 忽略键规则 · 全局多预设 + 连接默认 + 行号加入当前预设（设计与实现方案）

> 2026-12-21 · 先设计后实现；本文件是设计稿说明与实施蓝图，应用代码尚未按本方案改动。
> 设计稿：`UI/UI.pen` 三个新帧 + `UI/measure/ignore-key-presets/` 导出图。

## 1. 设计稿索引

| 帧 | id | 页面 / 坐标 | 图 |
|---|---|---|---|
| 忽略键预设 · 独立页面（完整改版） | `CGKs3` | `qz9ai` 设计页 · x=1344,y=996 · 1280×900 | `UI/measure/ignore-key-presets/settings-preset-manager.png` |
| 忽略键预设 · 交互状态与校验（补充稿） | `d2KBL` | `qz9ai` 设计页 · x=4032,y=996 · 1280×900 | `UI/measure/ignore-key-presets/preset-interaction-states.png` |
| 连接管理 · 编辑连接 · 默认忽略键预设（表单局部） | `yvbau` | 连接管理 `O2D5iv` · x=1344,y=996 · 820×690 | `UI/measure/ignore-key-presets/connection-default-preset.png` |
| 配置对比 · 预设切换与行号加入当前预设（悬浮 / 右键） | `nDP4v` | 配置对比 `KDqnO` · x=8064,y=1992 · 1500×900 | `UI/measure/ignore-key-presets/compare-preset-and-line-add.png` |

### 1.1 全局预设管理（设置页）

- 设置 rail 新增一节「忽略键预设」；主区左右两栏：
  - 左：预设列表（新增「＋ 新建预设」、当前正在编辑的预设蓝条 + 蓝框、规则条数 / 被几个连接设为默认 / 全局默认 badge、内置「默认方案」不可删除）。下方写明默认解析顺序。
  - 右：选中预设详情——名称 / 规则数 / 被连接设为默认数量 / 当前用于对比；操作「重命名 / 复制 / 删除预设」；「设为全局默认」动作行（当前全局默认是「默认方案」）；规则卡片列表（沿用现有 pattern / onlyDataId / reason / enabled 规则模型）；添加规则表单（键名模式、仅限 dataId 可选、原因可选、添加规则）；「被连接设为默认」引用列表 + 说明「连接只存引用、不复制规则」。
- 文案明确：至少保留一个预设；删除被引用预设时要提示受影响连接并重置其默认预设；全局预设只影响对比/矩阵显示与统计，不改原始配置、不写远端。

### 1.2 连接管理：默认预设

- 连接编辑器「基础信息」之后新增「忽略键规则」字段组：
  - `默认忽略键预设` 下拉：`跟随全局默认` / 各全局预设（显示规则条数）/ `当前连接默认`/`全局默认` 等 badge；旁边 `管理预设…` 打开设置中的预设管理。
  - 展开态展示四个选项：跟随全局默认、生产通用（3 条规则，当前连接默认）、预发宽松、默认方案（全局默认）。
  - 说明文案写清解析顺序与边界：连接默认只在未手动选择预设时生效；对比取目标（右）连接 → 来源（左）连接 → 全局默认；矩阵各环境默认不一致时回退到全局默认；手动选择优先级最高。

### 1.3 配置对比：当前预设切换 + 行号加入当前预设

- 两层操作区沿用已确认的优化稿；右上触发器升级为 `忽略键规则 · 生产通用（3）▾`：显示**当前生效预设名 + 生效规则数**；点击打开预设切换菜单。
- 预设切换菜单（对比 / 矩阵共用）：
  - 首项 `跟随连接默认`（自动模式，带当前解析结果：`生产通用 · 来自目标连接「预发 / 云上公网」`）；
  - 分隔线后列出所有预设：名称、规则数、`目标连接默认` / `全局默认` badge；当前生效项打勾；
  - 底部 `管理预设…` → 设置页「忽略键预设」。
- 差异正文行号 gutter 新增交互：
  - **悬浮**行号：行高亮，行号旁出现小号 `＋` 按钮；点击弹出确认菜单（默认加入范围 `仅当前 dataId`，可切换 `全部配置`；确认后写入当前生效预设）。
  - **右键**行号（或右键当前行）：打开上下文菜单——标题 `加入忽略键规则`，下方显示解析出的完整键路径（如 `spring.datasource.password`）、行号 / dataId / 当前预设名；菜单项 `加入预设 · 仅 svc-gateway.yaml（默认）`、`加入预设 · 全部配置`、分隔线、`复制键名`。
  - 底部提示行：`悬停行号显示 ＋ 可加入当前预设；右键行号 / 该行可选择加入范围。键名从原始配置结构解析，不依赖当前文本搜索。`
  - 图中示例：YAML 第 11 行的 password 值（脱敏占位；嵌套在 `spring.datasource` 下）解析为 `spring.datasource.password`；当前自动解析预设为「生产通用」；右键菜单展示两种范围。`只有可解析出键路径的行显示操作；注释 / 空行 / 无法归属的行不显示。`

## 2. 数据模型

在 `src/store/settings.ts`（持久化于 `cs.settings`，随 app-data 文件同步）扩展：

```ts
export interface IgnoreKeyPreset {
  id: string;                 // 稳定唯一 id：内置默认 "preset-default"；用户新建 "preset_<...>"
  name: string;               // 非空、去首尾空格、忽略大小写去重；最长 40 字
  description?: string;       // 可选方案说明
  rules: IgnoreKeyRule[];     // 继续复用现有规则结构 { id, pattern, onlyDataId, reason, enabled }
  builtIn?: boolean;          // 仅迁移/首次创建的「默认方案」为 true；规则仍可编辑
}

export interface IgnoreKeySettings {
  presets: IgnoreKeyPreset[];
  defaultPresetId: string;    // 全局默认回退（必须指向存在预设）；初始/保底 "preset-default"
  activePresetId: string;     // "" = 跟随连接默认（自动）；非空 = 全局当前手动选择的预设 id
  showIgnored: boolean;       // 原样保留，两页共用
}
```

连接模型 `src/store/connections.ts` 的 `Connection` 新增：

```ts
defaultIgnorePresetId?: string; // 空 = 跟随全局默认；仅存预设 id，不复制规则
```

### 2.1 兼容迁移（不改 schemaVersion）

- `normalizeSettings` 读到旧结构（只有 `ignoreKeyRules.rules`、没有 `presets`）：
  - 旧 `rules` 非空 → 生成预设 `{ id: "preset-migrated", name: "我的规则", rules: 旧规则清洗结果, builtIn: false }`；`defaultPresetId = "preset-migrated"`；`activePresetId = ""`。旧版行为等价：自动解析回退到全局默认→「我的规则」，对比/矩阵立即生效。
  - 旧 `rules` 为空/缺失 → 生成内置 `{ id: "preset-default", name: "默认方案", rules: [], builtIn: true }`；`defaultPresetId = "preset-default"`。
- 新结构继续清洗：空 pattern 丢弃、缺 id 补稳定 id、enabled 默认 true、去重同 preset 内 `(pattern, onlyDataId)`；过滤非法 preset，保证 `defaultPresetId` 有效且至少一个 preset；`activePresetId` 指向不存在预设时归一为 `""`（自动），不阻断加载。
- `Connection.defaultIgnorePresetId`：在 `normalizeStoredConnection` 白名单中保留字符串（trim）；未知/已删除 id 不保留在有效解析中（resolver 跳过并回退）；editor 显示为「跟随全局默认」。
- 旧 `IgnoreKeySettings.rules` 不再作为运行时字段；升级后首次加载只写新结构，保持向后兼容回滚：可选在迁移期同时保留旧 rules 镜像只读，但推荐一次性迁移，因为 app-data 已有快照备份。

### 2.2 Store 操作

统一放在 `settings.ts` 导出函数（写后触发 `notifySettingsChanged`，`useSettings` 订阅更新）：

- `updateIgnoreKeySettings(patch)` 保留；
- `createIgnoreKeyPreset({ name, description?, rules? })`
- `renameIgnoreKeyPreset(id, name)` / `duplicateIgnoreKeyPreset(id)`
- `deleteIgnoreKeyPreset(id)`：禁止删内置 `preset-default`；若删的是 `defaultPresetId`，先要求设置新默认（UI 引导）或自动回退默认方案；同时用 `updateConnections`/批量更新清理所有 `Connection.defaultIgnorePresetId === id` 并置空；清空 `activePresetId`（若指向它）→ 自动。可返回受影响连接名单供 toast/确认弹窗。
- `setGlobalDefaultPreset(id)`
- `setActiveIgnorePreset(id | "")`（`""` = 跟随连接默认）
- `addRuleToPreset(presetId, { pattern, onlyDataId?, reason?, enabled? })`：重复键同范围时若已有 disabled 则启用并返回 existing，否则返回 duplicated；用于行号加入 / 旧快速忽略 / 添加表单统一走此函数。
- 尽量复用 `makeIgnoreKeyRule` 与 `effectiveIgnoreKeyRules`，不修改规则匹配语义。

## 3. 预设解析规则（纯函数 `src/lib/ignoreKeyPresets.ts`）

```ts
resolveIgnorePreset(settings, { right?: Connection; left?: Connection; connections?: Connection[] })
=> { preset: IgnoreKeyPreset; source: "manual" | "target-connection" | "source-connection" | "global-default" | "matrix-common" | "fallback"; effectiveRules: IgnoreKeyRule[] }
```

优先级：
1. `settings.activePresetId` 非空且在 `presets` 中存在 → **manual**（用户手动选择，全局跨 Diff/Audit 共用）。
2. 对比：`right?.defaultIgnorePresetId`（目标端）有效 → **target-connection**；否则 `left?.defaultIgnorePresetId` 有效 → **source-connection**。
3. 矩阵：取参与审计的环境连接上所有有效 `defaultIgnorePresetId`；若它们非空且**全部相同** → **matrix-common**；否则跳过（不猜测某一个环境）。
4. `settings.defaultPresetId` → **global-default**。
5. 内置 `preset-default` → **fallback**（保底永远存在）。

- 返回 `effectiveRules = effectiveIgnoreKeyRules(preset.rules)`（disabled 不参与、空 pattern 不参与）。
- 页面只把 `effectiveRules` 传给现有 DiffPanel / AuditView 统计；`ignoreKeySettings.showIgnored` 保持全局。
- 自动模式（`activePresetId === ""`）下修改预设或连接默认，立即重算生效；手动模式不受连接变更影响，直到用户在菜单选回「跟随连接默认」。
- 在自动模式加行号规则时，写入**解析出的生效 preset**，不改 `activePresetId`；toast 说明写入了哪个预设（避免用户以为写进「自动」这个虚拟项）。

## 4. 界面与组件拆解

### 4.1 新组件

- `src/components/IgnoreKeyPresetManager.tsx`：设置页全局预设管理（左列表/右详情/规则表单/引用列表/设为全局默认）。可复用现有 `IgnoreKeyRulesPanel` 的规则卡片与新增表单视觉，抽成受控组件。
- `src/components/IgnorePresetSwitcher.tsx`：弹出菜单（当前预设 / 跟随连接默认 / 预设列表 / 管理预设…）；DiffView 与 AuditView 共用。触发器显示生效 preset 名 + 生效规则数 + `▾`。
- `src/components/KeyLineActions.tsx`（或并入 DiffPanel）：行号 gutter `＋` 按钮 + 锚定添加菜单/右键菜单 + toast；管理菜单打开、Escape/外部点击关闭、键盘操作与焦点回收，遵守现有 popoverBus/useEscape 约定。
- `IgnoreKeyRulesPanel` 改造：不再自己读写整份 rules，而是接收 `preset` + `onRulesChange` + `onPresetChange` + resolver source；顶部嵌入预设切换/当前来源说明；`showIgnored` 仍写全局 settings。

### 4.2 SettingsView

- `SECTION_NAV` 增加 `settings-ignore-presets` 节（顺序建议放在「智能对比」之后）。
- `settings.ts` 的类型扩展需同步清理所有直接构造 `AppSettings`/`IgnoreKeySettings` 的测试夹具（`settings.test`、`startupDialog.test` 等）。

### 4.3 ConnectionManager

- `Draft` 已基于 `Connection`，自动获得字段；`emptyDraft` 初始 `defaultIgnorePresetId: ""/undefined`。
- 在基础信息的环境角色/写入确认策略之后新增「默认忽略键预设」字段（Select 或原生 select 与其他字段一致；订阅 `useSettings()` 获取预设列表）。
- 保存时传 `defaultIgnorePresetId: draft.defaultIgnorePresetId || undefined`；连接列表/图标可选显示小 badge（非本轮重点）。
- 预设删除时清理连接引用（store helper），如仍有旧值 resolver 回退并提示。

### 4.4 DiffView / AuditView

- 用 resolver 计算当前生效 preset / rules，替换目前直接取 `settings.ignoreKeyRules.rules` 的位置；keep `showIgnored`。
- 2026-12-25 行为修正：`showIgnored` 仅保留为旧数据兼容字段，不再驱动隐藏；配置对比与配置矩阵中被忽略的行始终保留原文并显示灰显「已忽略」徽标，DiffView/矩阵面板移除「显示已忽略的行」开关。
- 工具栏触发器：`忽略键规则 · {preset.name}（{enabledRuleCount}）`；点击打开 `IgnorePresetSwitcher`；自动模式显示来源小提示（目标连接默认 / 来源连接默认 / 全局默认 / 矩阵共同默认）；手动模式不显示自动来源。
- 选择预设写 `setActiveIgnorePreset(id)`；选「跟随连接默认」写 `""`；修改规则调用 addRuleToPreset/updatePresetRules；矩阵继续原有的本地重算 effect，依赖 effective rules。
- AuditView 的旧「忽略此键」快捷动作迁移到当前生效 preset（保持只本地重算、不重取数）。
- DiffView 批量逐文件统计/命中数：resolver 的 preset 变化后从原始 raw/format 重新标注，保持已有按模式行为。

### 4.5 行号 → 键路径解析（基础层 `ignoreKeyRules.ts` 扩展）

当前 `annotateStructuredLines` 已按 YAML/JSON/Properties/TOML/TEXT 计算每行路径，只输出命中了哪条规则；把它拆成：

```ts
export interface ResolvedLineKey {
  key: string;          // 原始配置里的完整键路径，如 spring.datasource.password
  kind: "key" | "container" | "list-item" | "continuation";
}
export function resolveRawLineKeys(raw: string, format: Format): Array<ResolvedLineKey | undefined>;
export function resolvePreparedLineKeys(raw, format, mode, rules, dataId): { rulesByLine: LineIgnoreRule[]; keysByLine: (string | undefined)[] };
```

- 与现有 `annotateRawLines` / `annotatePreparedLines` 共用同一套路径栈，避免新增解析器和现有匹配口径分叉；`annotatePreparedLines` 可基于新结果映射规则。
- text：原始行顺序；lines：路径随排序行一起移动；key：keysDoc 每行本身即键。
- YAML：嵌套 key 路径 `spring.datasource.password`；父容器行是 `spring`/`spring.datasource`；列表项、块标量续行归父键；注释/空行返回 undefined（不显示操作）。JSON：按缩进/括号栈输出 `spring.datasource.password`；单行压缩 JSON 退化为整行（无可定位行操作）。Properties/TOML：点分 key / section.key。TEXT：`key:` / `key=` 行可解析，其余无。
- DiffPanel 行渲染需要同时拿到 `leftKeysByLine/rightKeysByLine`（与行号一一对应）；对某行优先取鼠标所在侧，否则右侧优先、左侧兜底；路径为空不出现 ＋/右键菜单。
- 已经命中当前预设的行：gutter 不显示 ＋（或显示已忽略勾，不可重复加）；右键菜单显示「已在当前预设中」。已忽略行默认不参与新添加。

### 4.6 行号交互实现细节

- DiffPanel props 新增 `leftLineKeys?: (string|undefined)[]`、`rightLineKeys?: ...`、`onAddKeyToPreset?: (payload) => void`（或 `onRequestAddIgnoreKey` 返回 anchor rect）。
- gutter 原本只是数字 `div`；包裹为 button / 带 `tabIndex` 的触发区，悬浮（`:hover` / `:focus-within`）显示 `＋`，`aria-label="将 {key} 加入忽略预设"`。点击打开 `AddKeyMenu`（锚点定位到按钮 getBoundingClientRect，fixed + portal，参考现有 Select / Popover 的位置计算与 Escape/外部点击处理）。
- `onContextMenu` 只挂在行号 gutter（和可选整行空白处），避免覆盖正文选择/浏览器复制菜单；`contextmenu` 里 `preventDefault()` 后打开同一个菜单组件，key/行号/侧边由 row.lineNo + keysByLine 决定。
- 菜单项行为：
  - `加入预设 · 仅 {dataId}（默认）`：`addRuleToPreset(effectivePreset.id, { pattern: key, onlyDataId: dataId, reason: "", enabled: true })`；
  - `加入预设 · 全部配置`：`onlyDataId: ""`；
  - `复制键名`：`navigator.clipboard.writeText(key)`（不自动忽略）。
  - 成功后关闭菜单 + 置 toast `已将 {key} 加入「{preset.name}」· {范围}`，DiffPanel 立即重算统计/灰显（无需重取配置）；重复则提示已存在；若已有同键同范围但 disabled，则启用它并提示。
- 键盘：gutter 按钮 Tab 可达、Enter/Space 打开，菜单上下键与 Escape 关闭焦点回到按钮；遵守 UX guard 最小命中区（≥24px）、aria、截图/截断 title 要求。
- 批量/单文件共用：DiffPanel 收到的 keysByLine 来自 DiffView 当前 selectedBatchItem 或 single的 raw/format；切模式/切文件/编辑右侧 tune 后重新计算。merge preview 改写过右侧行时，以预览文本的结构解析或按行数失效（实现时验证）。
- 键名必须是原始配置键路径而非仅行内叶子键的文本；确保嵌套 YAML 的 `password` 能命中 `spring.datasource.password` 与 `*.password`。

## 5. 实施顺序

1. **数据层**：`settings.ts` 新模型 + normalize 迁移 + store helper；`connections.ts` 字段 + 归一化；`ignoreKeyPresets.ts` resolver；补单测（含旧数据迁移、删除清理、解析优先级）。
2. **设置页**：`IgnoreKeyPresetManager` + `SettingsView` 新 section/rail；中英 i18n。
3. **连接管理**：默认预设下拉 + 管理预设入口；保存/回读/删除预设后的引用清理。
4. **DiffView / AuditView 预设接入**：resolver + `IgnorePresetSwitcher`；旧规则读写切到当前生效 preset；保留 all-modes ignore 标注与矩阵本地重算。
5. **行号解析与交互**：重构 `ignoreKeyRules` 路径解析并输出 keysByLine；DiffPanel gutter ＋ / 右键菜单 / 添加菜单；DiffView 把回调写到生效 preset；toast 与重复/启用处理。
6. **回归与验收**：新增组件与 resolver 测试，更新现有忽略键规则/设置/连接/Compare/Audit 测试，跑 `pnpm typecheck`、直接相关 vitest、UX guards、`build:web`+bundle；本机预览验证旧规则迁移、连接默认生效、多预设切换、行号加键；随后再实现已确认的两层操作区 UI（与预设触发器一起落地）。

## 6. 验收清单

- 旧版只有单份 rules 的用户升级后规则不丢：自动归入「我的规则」并继续生效（全局默认）。
- 设置页可新建 / 重命名 / 复制 / 删除多个预设；可设全局默认；内置默认方案不可删；删除被引用预设提示并清理连接默认。
- 连接编辑表单可为连接选默认预设或跟随全局；保存/重载/同步后值保留；连接引用只存 id。
- 对比页手动选预设优先于连接默认；选「跟随连接默认」时，目标连接 > 来源连接 > 全局默认；矩阵多环境默认相同则采用、不同则回退全局默认。
- 对比 / 矩阵所有模式（text/lines/key）按生效预设灰显忽略行并统计；切换预设即时生效不重取数。
- 行号悬浮出现 ＋、点击可确认添加；右键行号出现加入当前预设（仅当前 dataId / 全部配置）与复制键名；嵌套键路径正确；注释/空行不显示；添加后立即灰显并计入当前预设；不改远端配置。
- 键盘可达/可关闭，焦点回收，aria 文本完整；无新增 UX guard 违例。

## 6.1 追加调整（2026-12-21 下午）

- **忽略键预设改为侧边栏独立页面**（配置管理组：配置浏览 / 配置对比 / 配置矩阵 / 忽略键预设），不再放在设置页 rail / section 中。实现：`src/components/IgnorePresetsView.tsx` + `App.tsx` 新 mode `ignorePresets` 与 navIconPath / navGroups / render 分支；`openIgnorePresetSettings()` 保留旧函数名但派发到 `ignorePresets` 独立页；SettingsView 移除新的 section 与事件监听（恢复 8 节 / 8 个保存徽章守卫）。设计帧 `opklY` 已重命名并更新为独立页面（侧栏新增高亮「忽略键预设」，移除设置内 rail，内容居中）。
- **行号悬浮/右键菜单快速添加通配符**：`wildcardSuggestionsForKey(key)` 从解析出的键路径生成：
  - 同名叶子通配：`spring.datasource.password → *.password`（根级键 → `*password*`）；
  - 父节点通配：`spring.datasource.password → spring.datasource.*`（仅存在父路径时）。
  菜单在精确添加（仅当前 dataId / 全部配置）之后新增「快速通配（全部配置）」区，通配规则按 `onlyDataId=""` 写入当前生效预设；`AddKeyToPresetRequest` 增加可选 `pattern`，DiffView 写入/回执使用实际 pattern。设计帧 `nDP4v` 菜单已更新并导出新预览图。
- 测试：新增 `wildcardSuggestionsForKey` 单测、DiffPanel gutter 菜单回调测试、DiffView 写 store + 零重取数 + toast 集成测试、`IgnorePresetsView.test.tsx`；2026-12-21 重跑受影响 15 文件 / 321 tests 全通过，UX guards 128/1057 全通过，`pnpm typecheck` 通过。

## 6.2 视觉与交互补全（2026-12-21 下午第二次调整，仅设计）

用户觉得独立页旧版偏丑、要求「补全设计稿，完善每一个细节与用户交互」。已将旧独立页 `opklY` 移到 `x=2688,y=996` 保留为「旧版对照」，并新建两帧：

- **主页面 `CGKs3`**「忽略键预设 · 独立页面（完整改版）」`qz9ai` · x=1344,y=996 · 1280×900：
  - 页头 84px：左侧标题 22/650 + 一句价值说明；右侧唯一主按钮「＋ 新建预设」。
  - 主区全宽 1052px 两栏：左 300px「预设方案库」/ 右 736px「预设详情」，贴齐页头边距。
  - 左栏：标题「预设方案」+ 数量胶囊 + 搜索预设输入；4 张预设卡片（当前选中蓝框 + 左侧 3px 指示条 + `当前生效` 绿 badge；`默认方案` 带 `全局默认`/`内置` badge）；下方灰卡「生效优先级」4 步编号说明 + 矩阵回退说明，避免空洞留白。
  - 右栏：20px 预设标题 + 当前生效 badge + `3 条规则 · 被 2 个连接设为默认` 摘要；右上 `重命名 / 复制 / 删除预设` 次级操作；全局默认横条带星标、当前默认说明与「设为全局默认」描边按钮；规则区 3 张等高规则卡（pattern mono、范围胶囊、原因、开关、删除图标）；添加规则表单三输入 + 按钮同一行不再换行，附通配提示；底部「被连接设为默认」带计数 + `前往连接管理 →` 链接 + 两行连接引用（env badge / 连接名 / 项目环境 Nacos / 右箭头）与引用说明。
  - 侧边栏重绘：忽略键预设高亮在配置管理第 4 项，底部消息中心与版本 `v1.13.5-local.10` 正常排布。
- **交互状态补充稿 `d2KBL`**「忽略键预设 · 交互状态与校验（补充稿）」`qz9ai` · x=4032,y=996 · 1280×900，6 张状态卡：
  1. 新建预设：输入态（焦点蓝描边 + 下划线、创建/取消、Enter/Esc/点击其他预设丢弃）与重名错误态（红描边、创建禁用、`名称已存在，请换一个`）。
  2. 重命名：空名/重名错误保持编辑态显示原因，不覆盖原名称；正常编辑态 Enter 保存 / Esc 取消。
  3. 删除被引用预设：二次确认弹窗，列 2 个受影响连接标签、回退全局默认/规则不可恢复说明、取消/危险删除按钮；内置默认删除禁用、删除单条规则不弹窗。
  4. 规则行：停用态（dim、开关关闭、`已停用` + 不参与匹配/不计生效规则数）；行内编辑原因（输入框 + 保存/取消、开关/删除）。
  5. 空预设状态：图标 + `还没有规则` + 引导文案 + `添加第一条规则 ↓` 按钮；新预设自动选中空态，复制不继承默认/引用。
  6. 操作反馈：`已设为全局默认` / `已复制预设` / `已删除预设，2 个连接回退` 三条 toast 示例 + 键盘、Tab 顺序、命中区 ≥24px、可访问名约定。
- 导出图：`UI/measure/ignore-key-presets/settings-preset-manager.png`（替换为 CGKs3）、`UI/measure/ignore-key-presets/preset-interaction-states.png`（新增）。本轮仅更新设计稿与文档，代码未随视觉稿重排；后续可按 CGKs3 扩展 `IgnorePresetsView` / `IgnoreKeyPresetManager` 页头、搜索、详情布局与状态反馈。

## 7. 落地记录（2026-12-21）

已按本方案实现并安装本机预览 `v1.13.5-local.9`：
- 数据层：`settings.ts` 的 `IgnoreKeyPreset` 多预设模型/旧 rules 无损迁移/CRUD helpers；`connections.ts` 的 `defaultIgnorePresetId` 与 `clearIgnorePresetReferences`；`ignoreKeyPresets.ts` resolver（手动 > 矩阵共同默认 / 目标连接默认 > 来源连接默认 > 全局默认 > 保底）。
- UI：`IgnoreKeyPresetManager.tsx` + SettingsView 新节 `settings-ignore-presets`（rail 第 4 项，9 节 guard 同步）；Set `IgnorePresetSwitcher.tsx`（DiffView / AuditView 共用）；`KeyLineActions.tsx` + DiffPanel 行号 gutter ＋/右键菜单；ConnectionManager 默认预设下拉。
- 行为：DiffView / AuditView 按生效预设计算忽略与统计，自动/手动切换即时本地重算，不重新请求网络；自动模式行号加键解析完整键路径写入解析出的生效 preset，默认仅当前 dataId，也可全部配置；连接默认不一致时矩阵回退全局默认；连接的默认预设清理由 manager 删除预设时触发。
- 验证：受影响 17 文件 / 399 tests 全通过；UX guards 128 文件 / 1057 tests 全通过；typecheck、build:web + check:bundle、wails build 通过。


### 7.1 视觉稿落地（2026-12-21）

按 `CGKs3` 主页面与 `d2KBL` 状态稿正式实现（本机预览 `v1.13.5-local.12`）：
- `IgnorePresetsView` 页头新增唯一主按钮「＋ 新建预设」，经 `createRequest` 驱动管理器左栏行内创建表单；独立页传 `showCreateButton=false`，管理器单测默认保留内部按钮。
- `IgnoreKeyPresetManager` 重做：预设搜索与空匹配提示；卡片两行信息 + 当前/全局/内置 badge；优先级卡片（4 步编号 + 矩阵回退说明）；预设详情 20px 标题、操作按钮、全局默认星标行、规则范围胶囊/原因/停用态/开关/垃圾桶删除、行内原因编辑、空预设引导与聚焦添加表单、连接引用可点击跳转（`openConnectionsManager` 事件 + App 路由）。
- 新建：空名/重名即时校验 `名称已存在，请换一个`，创建按钮禁用，Enter 创建、Esc 取消、点击其他预设丢弃输入；重命名失败保持编辑态；成功后 toast（新建/重命名/复制/设为全局默认/删除）。
- 删除：由原生 confirm 改为应用内确认弹窗（复用 `.modal-overlay` + `useOverlayDismiss` 三层手势防误关），列出受影响连接，回退说明指向届时真正生效的保底预设；Esc/取消/确认按钮键盘可达。
- `styles.css` 重写 manager 全宽 300px/1fr 网格、卡片/规则/表单/引用/空态/弹窗/搜索/优先级样式，并补足焦点态、hover tone 与 ≥24px 命中区；UX guards 需求的特异度、无死类、自定义属性、fixed 层白名单、遮罩单一出口与遮罩站点登记全部同步。
- 测试：`IgnoreKeyPresetManager.test.tsx` 更新搜索、创建重名校验、Esc 取消、空态、自定义弹窗取消/确认、引用清理；`IgnorePresetsView.test.tsx` 验证页头按钮触发创建并聚焦。受影响测试 + typecheck + full UX guards（128/1057）+ build:web/check:bundle/wails build 通过。


### 7.2 导航归组调整（2026-12-21）

- 用户拍板：忽略键预设从「配置管理」移到左侧「系统设置」组。
- 侧边栏顺序：配置管理（配置浏览 / 配置对比 / 配置矩阵）→ 数据管理 → 系统设置（连接管理 / SSH 隧道 / 忽略键预设 / 设置 / 关于）。
- 代码：`App.tsx` navGroups 将 `ignorePresets` 条目由 config 移到 system（SSH 隧道之后、设置之前）。
- 设计：`CGKs3` 侧边栏同步移动并重新导出 `UI/measure/ignore-key-presets/settings-preset-manager.png`；页面与交互不变。


### 6.3 行号菜单优化与实现对齐（2026-12-21 下午）

- 设计优化：`nDP4v` 的行号右键菜单重建为结构化弹出卡片（392px）：
  - 头部：key 圆形图标 + 「加入忽略键规则」+ 右侧 `Esc` 键帽；
  - 键信息块：深色代码槽展示完整键路径（mono 14/600）+ 行号 / dataId / 当前预设副文案；
  - 「精确匹配」：默认蓝底聚焦项「仅当前 dataId」（加号圆形图标、副文案、右侧「当前文件」badge）；「全部配置」（副文案、右侧「全局」badge）；
  - 分隔线 + 「快速通配 / 自动生成 · 全部配置」：两行带 accent pattern chip（`*.password` / `spring.datasource.*`）+ 说明 + 不限 dataId 副文案；
  - 底部：复制键名行（图标 + Ctrl+C）+ 键盘提示「↑ ↓ 选择 · Enter 确认 · Esc 关闭」。
- 实现对齐：
  - `KeyLineActions.tsx` 重写为同样的 DOM 结构、图标、键槽、分组、pattern chip、badge、footer 键帽提示；i18n 新增 exactSection/currentDataIdTitle 等中英 key；可访问名改为与新可见标题/说明一致，键盘导航/外部点击/Esc 回焦行为保持。
  - DiffView 批量合并预览工具栏按 `Qng5k`/`nDP4v` 重排为两层：`.diff-loadbar.result-actions.merge-v2-loadbar` → `.merge-v2-top`（左：标题+草稿状态 pill+说明；右：箭头范围、重置预览、忽略预设切换器） + `.merge-v2-bottom`（左：← 返回文件选择、计数、显示已忽略行；右：普通仅显示变更 checkbox、中性导出差异、唯一实心主按钮进入计划；保留 `merge-plan-blocker`）；`.ignore-presets-page` 等保持既有。
  - CSS 添加 `.merge-v2-*` 和 `.diff-key-menu-*` 新样式；清理旧 `.diff-key-menu-item*` 与 `.merge-workbench-copy` 死类；保持 UX 守卫。
- 测试：DiffPanelKeyActions/DiffView.presets 更新为新菜单可访问名和文案；DiffView 原 95 测试含批量结果条全部通过（3 files / 114 tests）。



### 6.4 用户实测问题修正（2026-12-21 下午）

- **行号不在同一列**：`.diff-gutter-add` 原为 flex 流内元素，有按钮的行占 18px、无按钮的行不占，导致数字左右漂移；且 flex 居中使字号 11 的数字与 12.5 正文基线略偏。修正：`.diff-gutter-with-action` 改为 `display:block; padding:0 20px 0 2px; text-align:right`，所有行统一预留右侧 20px；＋ 按钮改 `position:absolute; right:1px; top:50%; transform:translateY(-50%)`，不占布局、不改变行高与基线；`.diff-gutter-no` 回归 inline，全部行号（含无 key / 有 key 行）同一右对齐线。
- **菜单文字/卡片溢出**：
  - 长通配 pattern（如 `spring.datasource.dynamic.datasource.slave.*`）chip：`flex:0 1 auto; min-width:0; max-width:190px; display:inline-block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap`，完整 pattern 挂 `title`，组件与设计同步去掉复制功能后菜单更紧凑；
  - 菜单锚定尺寸旧估算 360×260 严重偏小：`clampLineMenuPosition` 改为 408×500 余量，靠右/靠下时整张卡片收回 viewport；新增 DiffPanelKeyActions 测试覆盖靠右/下夹取。
- **去掉「复制键名」**：按用户要求从设计稿 `nDP4v` 与实现 `KeyLineActions.tsx` 删除复制行/快捷键行与剪贴板逻辑；保留底部键盘操作提示；菜单高度从 478 → 456（设计稿），实现紧凑并增加长 chip 省略保护；移除旧 `.diff-key-menu-copy*` CSS。
- 验证：DiffPanelKeyActions/DiffPanel/DiffView(.presets/.test) 4 files / 142 tests 通过；全 UX guards 通过；typecheck 通过。


### 6.5 删除操作二次确认审计（2026-12-21）

用户指出「方案里面的规则删除也要二次确认」，要求顺带检查其它破坏性交互。已审计并补齐：

- **忽略键预设 · 规则行删除**（`IgnoreKeyPresetManager`）：垃圾桶按钮不再直接 `removeRule`，改为设置 `pendingDeleteRuleId` → 复用通用 `ConfirmModal`（danger，默认焦点取消，Esc/遮罩取消，确认后移除并 toast「已删除规则…」）。确认文案展示 pattern + 范围（仅 dataId / 全部配置）并说明该键恢复为正常差异显示且不可撤销。
- **配置矩阵规则编辑面板 · 删除规则**（`IgnoreKeyRulesPanel`，由 AuditView「编辑规则」使用）：同步改为点击 × 只挂起 `pendingRemoveId`，弹同一个 ConfirmModal 二次确认后才从当前生效预设移除；取消/遮罩/Esc 不改规则。
- **配置矩阵 · 名称归一化规则删除**（`AuditView.removeNormalizeRule`）：同页面同类可删规则原先一点 × 即删除，现加 `pendingNormalizeRemove` + ConfirmModal，确认框展示 `describeNormalizeRule` 的可读规则文本；确认后删除并重算，取消保持不变。
- **已确认无需再加确认的路径**：
  - 删除整个预设已有自定义确认弹窗（列出受影响连接与回退全局默认说明）；
  - 规则开关启用/停用可逆、即时生效，不加打断式确认；
  - 快速忽略撤销是紧接上一动作的 Undo，针对刚创建的规则，可逆语义明确，不加二次确认；
  - 连接管理器删除连接本身已有两段确认（`conn-item-del confirm`），不在本功能改动范围。
- 设计稿 `d2KBL` 中卡片 03/04 的说明同步改为「删除预设与删除单条规则都必须二次确认」，更新导出 `UI/measure/ignore-key-presets/preset-interaction-states.png`。
- 测试：Manager 更新删除规则取消/确认流程；AuditView 假 i18n 增补新 key，更新忽略规则删除取消/确认与归一化规则删除确认流程。`IgnoreKeyPresetManager` + `AuditView` 55 tests 通过。


### 6.6 临时关闭忽略规则（2026-12-21）

用户指出配置对比「能开就要能临时关闭」。已实现页面会话级总开关，不修改预设、规则或连接默认：

- **预设切换器**（`IgnorePresetSwitcher`）新增可选 props `rulesEnabled`（默认 true）/ `onToggleRulesEnabled`：
  - 菜单顶部首项为 `role=menuitemcheckbox` 的「启用忽略规则」总开关（视觉是 accent switch 轨道 + 滑块）；
  - 开：提示「预设生效中；关闭后仅本次页面不应用，不删除规则」；关：提示「已临时关闭；预设与规则保持原样，打开即恢复」；
  - 关闭后触发器文案改为 `忽略键规则 · 已关闭`（英文 `Ignore key rules · Off`），加 `.is-disabled` 灰显，title 为「忽略规则已临时关闭」；重新打开恢复 `忽略键规则 · 预设名（N）`；
  - 菜单仍可查看/选择预设；总开关点击不关闭菜单，便于来回切换。
- **DiffView（配置对比）**：
  - 本地 state `ignoreRulesEnabled` 默认 true；`ignoreRules = enabled ? presetResolution.rules : []`，关闭后解析/灰显/统计/矩阵均按无规则重算，不重取数；
  - 批量两层工具栏与单对比工具栏共用同一 `presetSwitcherControl`；
  - 用户在行号菜单显式添加规则时自动恢复启用（`setIgnoreRulesEnabled(true)`），避免「加了规则却因临时关闭看不到效果」。
- **AuditView（配置矩阵）**：同样接入本地 `ignoreRulesEnabled`，`effectiveIgnoreRules = enabled ? presetResolution.rules : []`；快速忽略成功写入规则时自动恢复启用；规则面板仍展示原规则可编辑。
- i18n：zh-CN / en-US 新增 triggerDisabled、enableRules、enableRulesHintOn/Off、disabledHint。
- 设计：`UI.pen` `nDP4v` 的预设下拉菜单顶部新增「启用忽略规则」开关行（带说明与 accent 开关），菜单高度 310→378，重新导出 `compare-preset-and-line-add.png`。
- 测试：IgnorePresetSwitcher 新增开关状态单测；DiffView.presets 新增临时关闭→恢复不重取数/不改规则单测；AuditView 新增矩阵临时关闭→恢复不重取数单测；共 3 文件 69 tests 通过，全 UX guards 128/1057 通过。


### 6.7 忽略注释（2026-12-21 下午）

- 设计稿：新增独立设计帧 `Xh767`「配置对比 · 忽略注释（三态 / 灰显 / 边界）」，在 `KDqnO` 页；四张卡片：01 入口与三态菜单（工具栏忽略键预设旁 `# 忽略注释 · 纯注释行 ▾` + 三态菜单）、02 忽略后的差异展示（纯注释/行尾注释灰显带标签、URL 中 # 不当注释）、03 状态与边界（参与对比默认、激活态、Key 模式禁用、JSON 禁用、与启用忽略规则独立）、04 批量预览与偏好（两层工具栏、显示已忽略行控制、导出分类、偏好持久化）。导出 `UI/measure/ignore-key-presets/ignore-comments-design.png`。
- 实现：
  - 新增 `src/lib/ignoreComments.ts`：`IgnoreCommentMode = off | pure | all`；`analyzeCommentLine`（YAML/TOML `#`、Properties `#`/`!`、XML/HTML `<!-- -->`、TEXT `#`/`//`、JSON 不支持；引号/URL 内的 `#` 不当注释）；`prepareCommentSide`（pureRules/inlineFlags/normalizedText/originalLines）；`filterIgnoredComments`（批量统计同口径）。
  - 新增 `IgnoreCommentsControl.tsx`：配置对比工具栏 `# 注释处理 ▾` 触发器 + 三态 `menuitemradio` popover（参与对比 / 忽略纯注释行 / 忽略注释（含行尾注释） + 说明与 footer 口径）；触发器和菜单可访问名、Esc/外部点击收起与回焦；禁用时由 wrapper title 提示原因（Key 模式/JSON）。
  - `DiffPanel.tsx`：新增 `ignoreComments` prop；all 模式按去行尾注释后的 normalizedText 做 diff，再按行号映射回原文展示；纯注释行以 `__ignore_comment_pure__` 合成规则标灰，仅行尾注释不同（normalized 相等但原文不同）以 `__ignore_comment_inline__` 标灰；`Cell` 对合成规则渲染 `data-ignore-kind` 与 `注释`/`行尾注释` 标签；`ignoreView` 统一统计忽略项、过滤后 diff 数量；全部仅注释不同 → 两侧内容完全一致。
  - `DiffView.tsx`：新增本地/持久化偏好 `ignoreComments`（`store/diffPreferences.ts` schema 增加字段，默认 off，旧数据自动回退）；单文件工具栏与批量两层工具栏都渲染 `IgnoreCommentsControl` 并传 `ignoreComments` 给 DiffPanel；批量 `batchResultStatsMap` 在 key 规则过滤后按左右格式追加 `filterIgnoredComments`；导出分类按同一 stats map。
  - `AuditView` 配置矩阵基于解析后的 key/value，注释本来不参与，故不加该控制；`IgnorePresetSwitcher` 的「启用忽略规则」总开关与注释处理互相独立。
  - i18n：zh-CN / en-US 新增 `ignoreComments.*`（title/trigger/triggerPure/triggerAll/option.*/tagPure/tagInline/scopeNote/disabled*）。
  - 测试：新增 `src/lib/ignoreComments.test.ts`（纯/行尾/引号/URL/JSON）；`DiffView.presets.test.tsx` 新增「注释处理三态」集成测试（不忽略 ~2 修改 → pure ~1 修改 + ignored 1 带注释标签 → all 两侧一致 + ignored 2 带行尾注释标签 + 偏好持久化 → 恢复 off，全程不重取数）。DiffView/DiffPanel 回归与新增共 137 tests 通过；全 UX guards 128/1057 通过（ignore-comment CSS 已过 dead/specificity/disabled title/type floor/selectable 等）。
