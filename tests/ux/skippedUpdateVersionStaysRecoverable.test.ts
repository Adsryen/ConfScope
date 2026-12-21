/**
 * 「忽略此版本」必须看得见、也撤销得了（轮67 / R67-WP2；2026-12-17 收敛为关于页唯一入口）。
 *
 * 缺陷长什么样：About 页的「忽略此版本」把 `settings.update.skipVersion` 写盘后，
 * 界面只把状态切成「当前已是最新版本」。之后全站再没有任何地方显示这条记录，
 * 也没有任何入口能撤销——用户以为真的没有新版本，而新版本其实一直被这条记录挡着。
 *
 * 口径（2026-12-17 用户指出设置页「应用更新」与关于页重复，要求去掉）：
 * 1. 同一个事实源 `settings.update.skipVersion` 只在关于页显示与撤销：
 *    About 说「被谁挡住」，并提供「恢复提醒」按钮；
 * 2. 设置页不再有应用更新索引、小节、恢复按钮或跳转 prop；
 * 3. 写侧只有 About：忽略时写刚发现的版本号，恢复时空串清掉并同步本地状态；
 * 4. zh/en 两套文案都得有这几条键（漏一边就是切语言时掉字）。
 */
import { describe, expect, it } from "vitest";
import { loadLocale, readScannedSource } from "./scanUtils";

const ABOUT = "src/components/About.tsx";
const SETTINGS_VIEW = "src/components/SettingsView.tsx";
const STORE = "src/store/settings.ts";

const LOCALE_KEYS = [
  "settings.restoreUpdateReminder",
  "about.noUpdate",
  "about.noUpdateIgnored",
  "about.restoreUpdateReminder",
];

describe("被忽略的更新版本可恢复（轮67 R67-WP2）", () => {
  const about = readScannedSource(ABOUT);
  const settingsView = readScannedSource(SETTINGS_VIEW);

  it("About 的「已是最新」按有没有忽略过分流，并能当场恢复提醒", () => {
    expect(about, "About 读回了被忽略的版本，却没进渲染").toMatch(/useState\(\(\) => loadSettings\(\)\.update\.skipVersion\)/);
    expect(about, "忽略后仍说「当前已是最新版本」就是在骗人").toContain('t("about.noUpdateIgnored"');
    expect(about, "没忽略过时那条说法要留着").toContain('t("about.noUpdate")');
    expect(about, "恢复按钮要渲染出来").toContain('t("about.restoreUpdateReminder")');
    expect(
      about,
      "恢复提醒必须清盘上的 skipVersion 并同步本地状态，界面才会立刻改口"
    ).toMatch(/updateUpdateSettings\(\{ skipVersion: "" \}\);\s*setSkippedVersion\(""\);/);
  });

  it("设置页不再有应用更新章节、恢复按钮或关于页跳转 prop", () => {
    expect(settingsView, "索引里又出现了应用更新").not.toContain("settings-update");
    expect(settingsView, "设置页又处理 skipVersion").not.toContain("skipVersion");
    expect(settingsView, "设置页又出现了恢复提醒按钮").not.toMatch(/restoreUpdateReminder|updateReminderRestored/);
    expect(settingsView, "设置页又接回了 onOpenAbout").not.toContain("onOpenAbout");
  });

  it("只有 About 能写版本号、也只有 About 能清空", () => {
    // 写侧：About 只许写「刚发现的那个版本号」
    expect(about, "忽略的该是刚发现的版本，不是别的值").toMatch(/updateUpdateSettings\(\{ skipVersion: updateResult\.latestVersion \}\)/);
    // 清空侧：空串字面量只允许出现在 About 与 store 的默认值里
    const clearSites = [ABOUT, SETTINGS_VIEW, STORE].filter((file) => /skipVersion: ""/.test(readScannedSource(file)));
    expect(clearSites.sort(), "又长出一个悄悄清空 skipVersion 的地方").toEqual([ABOUT, STORE].sort());
  });

  it("zh / en 两套文案都有这些键", () => {
    for (const file of ["zh-CN.json", "en-US.json"]) {
      const flat = loadLocale(file);
      const missing = LOCALE_KEYS.filter((key) => !(key in flat));
      expect(missing, `${file} 缺键`).toEqual([]);
    }
  });
});
