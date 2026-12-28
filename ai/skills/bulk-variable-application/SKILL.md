---
name: bulk-variable-application
title: 批量应用全局变量
description: 把已有全局变量安全绑定到多条连接的多个字段，并清理旧凭据指针
when_to_use: 用户要求把某个全局变量批量绑定/应用到多条连接，或把多条连接里重复的硬编码地址、账号、密码、Token 改为 ${KEY} 引用时
permissions: readonly, full
---

## 适用场景

- 已有一个全局变量（普通或敏感），希望让多条连接的多个字段统一引用它。
- 把连接里重复的 Base URL、用户名、密码、AccessKey、Token 等改为 `${KEY}` 形式。
- 需要预览逐连接逐字段的变更、确认旧系统凭据清理结果，并能回退。

## 步骤

1. 先调用 `list_connections` 与 `list_connection_variables`（必要时 `get_connection`）获取目标连接、现有变量 key 与字段现状；不读取或复述敏感明文。
2. 与用户确定唯一的 `variableKey`、每条目标连接 `connectionId` 及每个要绑定的字段；字段必须属于白名单（username、password、baseUrl、serviceBaseUrl、accessKeyId、accessKeySecret、securityToken、apolloToken、consulToken、apolloEnv、apolloAppId、apolloCluster、apolloNamespaceName、consulDatacenter、consulKeyPrefix）。
3. 生成逐连接逐字段预览：每条连接、每个字段的旧值 → 新值 `${KEY}`。敏感字段/旧敏感值只显示“将引用变量”或“将清理旧凭据引用”，不显示明文；同时指出哪些字段原本挂着 `secretRefs`、会被清理旧密文。
4. 在写入前提醒用户：绑定会用 `${KEY}` 覆盖目标字段，并删除这些字段原有的系统凭据指针/旧密文；其它字段保持不变。建议使用产品现有的配置快照/备份能力保留回退点（执行前记录快照），便于回退。
5. 只读权限下只能输出预览与方案；完全权限下也必须等用户在界面明确确认后才调用 `bind_variable_to_connections`。
6. 调用后根据返回的每连接结果报告：updated（更新了哪些字段、清理了哪些旧 secretRef）、skipped（原本已是 `${KEY}` 且无需清理）、failed/errors（连接不存在、字段不支持、清理旧密文失败等）。整体失败或部分失败时不得宣称全部成功。
7. 若旧密文清理失败，明确报告失败字段与原因，不重复盲试，不手动伪造成功；提示用户检查系统凭据库后重试。

## 安全边界

- 写入前必须完成全量校验：未知变量、未知连接、未知/非法字段要在执行前汇总报错，不产生部分静默修改。
- 不把敏感变量值或旧凭据明文写入预览、回复、审计或日志；敏感值只通过系统凭据库读取/保存。
- 不改动目标字段以外的任何连接字段；不修改 `secretRefs` 中未涉及的其它字段凭据指针。
- 不自动创建新变量；变量必须已存在。需要新变量时先用全局变量流程创建并取得确认。
- 没有用户确认不执行绑定；没有权限时只给预览，不声称已保存。

## 输出要求

- 预览与结果使用表格：连接（id/名称）→ 字段 → 变更（`${KEY}` / 跳过 / 失败原因）。
- 总结给出更新数、跳过数、失败数，以及旧凭据清理结果与回退建议。
- 明确区分“建议方案（未执行）”与“已执行结果（附实际工具返回）”。
