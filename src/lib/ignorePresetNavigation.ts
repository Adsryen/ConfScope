/** 独立页面模式值（兼容旧命名 IGNORE_PRESETS_SETTINGS_SECTION：现在不再是设置页里的一节）。 */
export const IGNORE_PRESETS_PAGE_MODE = "ignorePresets";
export const IGNORE_PRESETS_SETTINGS_SECTION = IGNORE_PRESETS_PAGE_MODE;
export const OPEN_SETTINGS_SECTION_EVENT = "confscope:open-settings-section";
export const AI_SETTINGS_SECTION_ID = "settings-ai";
let pendingSection: string | null = null;

/** 从对比 / 矩阵 / 连接表单跳到侧边栏独立页面「忽略键预设」。 */
export function openIgnorePresetSettings(): void {
  // 模块级一次性意图：App 收到事件后切到设置页，SettingsView 挂载/事件到达时消费；
  // 不写 sessionStorage，遵守全仓视图状态唯一实现的守卫。
  pendingSection = IGNORE_PRESETS_PAGE_MODE;
  window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_SECTION_EVENT, { detail: IGNORE_PRESETS_PAGE_MODE }));
}

/** 从预设的引用列表跳到连接管理页（用于修改连接的默认预设）。 */
export function openConnectionsManager(): void {
  pendingSection = "connections";
  window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_SECTION_EVENT, { detail: "connections" }));
}

/** 从 AI 助手空态跳到设置页的 AI 设置章节。 */
export function openAISettingsSection(): void {
  pendingSection = AI_SETTINGS_SECTION_ID;
  window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_SECTION_EVENT, { detail: AI_SETTINGS_SECTION_ID }));
}

export function consumePendingSettingsSection(): string | null {
  const section = pendingSection;
  pendingSection = null;
  return section;
}
