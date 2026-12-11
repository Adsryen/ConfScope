# 设计稿复现规则（pen）

这份文档记录「用手上这套 pen MCP 画图时，哪些属性必须写、哪些写了会坏」。
踩过的坑都在这儿，新增画板照此执行，别再靠猜。

## 1. 属性白名单与语义

| 属性 | 说明 |
|---|---|
| `layout` | pen 默认是 **horizontal**；`"vertical"` 会存盘，`"horizontal"` 读回是 `undefined`（等价）。**纵向容器必须显式写 `"vertical"`**，漏写会被横排。 |
| `width` / `height` | `number` / `"fill_container"` / `"fit_content"`（可带 fallback：`fit_content(280)`）。**文本不能用 `fit_content`**，要单行贴近内容用 `textGrowth:"auto"` 且不设 width。 |
| `textGrowth` | `"auto"`（按内容，单行） / `"fixed-width"`（按宽度换行） / `"fixed-width-height"`（按宽度并裁切高度，**单行不换行**）。删了它，长文本会横撑出去，视觉上就是压字。 |
| `textAlign` / `textAlignVertical` | 文本在自身框内的水平/垂直对齐。不写就贴左上角 —— 「文字没居中」的根因。 |
| `padding` | `[v,h]` 或 `[t,r,b,l]`。 |
| `clip` | 滚动区/裁切区必须开，否则内容溢出会盖到邻居上。 |

**禁止**：`margin`（不存在）、`strokeWidth` 写对象、`cornerRadius` 写数组、`justifyContent:"space_between"`（连字符是 `space-between`）、`width:null`（删不掉已有宽度，只能删节点重建）。

## 2. 文本三条硬规矩

1. **单行类**（按钮、胶囊、标签、单元格）：不设 width + `textGrowth:"auto"`；父容器 `alignItems:"center"`（横排）或 `justifyContent:"center"`（定高竖排）。
2. **正文类**（说明、段落）：`width:"fill_container"` + `textGrowth:"fixed-width"`。
3. **定宽定高类**（表格单元格、步骤名）：数值 width + `textGrowth:"fixed-width-height"` + `textAlignVertical:"middle"`。
   ❌ 反例：给步骤胶囊的标签写 `width:"fill_container" + fixed-width` → 五步均分宽度 → 长标签折行（2026-12-11 实际踩过）。

## 3. 验证：pen-audit

`UI/measure/pen-audit.js` 在 execute 里跑，自己解一遍版式（fill/fit、padding、gap、align、绝对定位），
叶子两两求交报重叠，同时查父容器越界。**交付标准：重叠 0，越界只允许出现在 `clip` 容器内。**

只靠 `Get` 读不到计算坐标（返回的是声明值），只看截图又无法自动判定，所以必须自己算。

## 4. 自适应状态要说清楚

步骤条这类组件在窄宽度下会**换形态**（隐藏文字 → 只留序号 → 只留 `4 / 5`），
设计稿要单独给一块画板画出这些形态，否则等于只画了一种宽度下的样子。

## 5. 已知的审计器限制

- `pen-audit` 手算版式，**不会**读 pen 的真实计算值；文本宽度用字体度量估算（CJK 1.0em / 西文 0.55em / 等宽 0.6em），误差 ±8%；
- 一次跑全文档会超时（叶子两两求交是 O(n²)，34 块板 ≈ 4000 叶子）。**按画板分批跑**，每批 ≤8 块；
- 带 `clip:true` 的容器内的越界属于设计意图（滚动区），审计时应先把叶子矩形裁到 clip 矩形再比。

## 6. 画板与实现对齐的节奏

实现变了，画板要跟着变，否则设计稿会变成"上一版的想象"。当前对齐点是 1.13.1：

| 实现里的东西 | 画板上的落点 |
|---|---|
| 服务列表「刷新于 时刻」+ 刷新按钮加载态 | `服务页签 · 服务 → 实例 → 节点` 与 `只选到服务` 的列 1 第二行；`数据可得性` 右栏补了「刷新中按钮禁用」一条 |
| 测试连接分两条链路 | 新增 `连接管理 · 测试连接的两条链路（四种结果）`（y=2988 x=5376）：两条都通 / 配置通服务不通 / 配置都不通 / 来源不支持 |
| 服务发现基址三档 | `连接管理 · 高级里的服务发现基址`（y=2988 x=4032） |

改实现后回来改这几块时，先用 `pen-audit` 扫一遍，重叠必须为 0 再落盘。

## 7. `width:0` 不是「按内容宽」

pen 的 `width` 只接受 number / `fill_container` / `fit_content`。写 `width:0` 会得到**真的 0 宽**元素：
文字会被裁掉、相邻元素会叠在一起（tab、按钮最容易踩）。
要「按内容撑开」就写 `fit_content`，或干脆不写 width（配合 `textGrowth:"auto"`）。

## 8. 弹层类画板怎么摆

弹层（微调、确认、错误）不要挂在主列里：主列内宽只有 1052，而弹层宽 1248，会压到侧栏上。
正确做法是挂到**画板根**上，`layoutPosition:"absolute"` + `x:0,y:0,width:1280,height:900` 当遮罩，
弹层居中放在遮罩里。审计时遮罩本身会被算成"压在一切之上"，按约定**跳过 `遮罩` 节点**再统计。

## 9. `fill:""` 也是非法的

空字符串和 `null` 一样会被 pen 拒收。空行文本要写 `" "`（一个空格）并给一个合法 fill（通常是 `$text`）。
