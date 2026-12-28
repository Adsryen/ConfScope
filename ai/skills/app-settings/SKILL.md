---
name: app-settings
title: 应用设置白名单管理
description: 只读摘要并安全更新 ConfScope 白名单应用设置（对比排序、忽略预设选择、重复检查）
when_to_use: 用户要求查看或修改对比排序、默认/当前忽略预设、重复检查开关或忽略键模式，或询问应用当前设置摘要时
permissions: readonly, full
---

## 适用场景

- 查看 compare 排序、ignoreKeyRules 预设摘要、duplicateCheck 重复检查设置与 AI 服务摘要。
- 修改白名单应用设置：compare.sortConnections/sortNamespaces、ignoreKeyRules.defaultPresetId/activePresetId、duplicateCheck.keyDupEnabled/exactBodyEnabled/ignoredKeyPatterns。
- 核对哪些忽略预设是全局默认、当前生效以及各有几条规则。

## 步骤

1. 先调用只读工具 `list_app_settings` 获取当前摘要；涉及 AI 服务时用 `get_ai_settings`，不读取 API Key。
2. 明确用户的修改意图，定位到白名单字段；对预设 id 先用只读摘要确认存在（`defaultPresetId` 必须指向已存在预设，`activePresetId` 为空串表示跟随连接默认，非空必须存在）。
3. 只读权限下只输出摘要与修改方案，不调用写入工具；完全权限下先展示字段级预览：字段 → 旧值 → 新值、影响范围（如对比视图排序/忽略规则/重复检查显示）。
4. 等待用户在界面明确确认后，才调用 `update_app_settings`，把改动放进 `patch` 的 `compare` / `ignoreKeyRules` / `duplicateCheck` 对应对象。
5. 执行后根据返回的 `changes` 报告实际变更字段与前后值；未变化或部分失败要如实说明。

## 安全边界

- 仅允许白名单字段：不接受任意 localStorage 键、代理设置、MCP 设置/令牌、更新设置、启动设置、原始设置对象或 AI API Key。
- 工具拒绝未知字段、错误类型、不存在的预设 id；不要绕过工具直接改存储或伪造设置写入。
- 写入前必须预览并等待用户确认；不把系统设置、令牌或凭据放入回复或审计。
- 预设规则内容（增删规则/重命名/创建预设）不在本工具白名单内，遇到此类需求只给方案并说明需在设置界面操作。

## 输出要求

- 摘要用紧凑清单/表格展示当前值；变更用“字段：旧值 → 新值”列表。
- 明确说明是否已执行、实际生效的字段，以及用户如何在界面中验证或恢复原设置。
