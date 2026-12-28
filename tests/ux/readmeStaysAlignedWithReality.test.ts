/**
 * README 必须与仓库现实对齐（轮59）。
 *
 * 起因：README.md 停在 2026-07-15、三张界面截图停在 2026-07-03，半年里加的行号、命中词标红、
 * 缩略图、Ctrl+F 查找、批量对比跨项内容搜索一条都没写；文字里还留着「localStorage 本地持久化」
 * （主数据早已迁到 app-data/confscope-data.json）和 Go >= 1.22（go.mod 是 1.25.0）。
 * 更要紧的是旧截图是**人手工截的真实环境**：明文 redis 密码、mongodb 连接串、192.168 内网 IP
 * 直接挂在公开仓库首屏。
 *
 * 所以这里钉四件事：
 *   1. README 引用的本地文件必须存在（图裂了、链接指空都算红）；
 *   2. 界面截图必须由 tests/retest/shots/ 的取证脚本产出，且双向对齐——README 用到的每张图都要
 *      有对应的 shoot()，脚本产出的每张图都必须被 README 引用（防「手工塞一张真环境截图」这条
 *      根因回潮，也防留下没人看的产物）；
 *   3. 版本号只能有一份事实源：Go / Wails 取自 go.mod，pnpm 取自 package.json 的 packageManager，
 *      Node 取自 release.yml 的 setup-node；取 README 里的**全部**出现处逐一对齐，
 *      只判「某处出现过正确版本」不够——同一版本写两处，改掉一处照样绿；
 *   4. 发布产物名必须能在 release.yml 里找到，不能凭印象写。
 *
 * 另加一条过期口径不得回潮。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findChangelogSection, listChangelogVersions } from "../../scripts/changelogSection.mjs";
import { PROJECT_ROOT } from "./scanUtils";

const readme = readFileSync(join(PROJECT_ROOT, "README.md"), "utf-8");
const changelog = readFileSync(join(PROJECT_ROOT, "CHANGELOG.md"), "utf-8");
const goMod = readFileSync(join(PROJECT_ROOT, "go.mod"), "utf-8");
const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, "package.json"), "utf-8")) as {
  packageManager?: string;
};
const workflow = readFileSync(join(PROJECT_ROOT, ".github/workflows/release.yml"), "utf-8");
const shotsSpec = readFileSync(join(PROJECT_ROOT, "tests/retest/shots/readmeShots.spec.ts"), "utf-8");

/** README 里的相对引用（img src、a href 与 markdown 链接），去掉锚点与外链。 */
function localRefs(text: string): string[] {
  const raw = [
    ...[...text.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]),
    ...[...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]),
  ];
  return raw
    .map((ref) => ref.split("#")[0])
    .filter((ref) => ref.length > 0 && !/^(https?:|mailto:)/.test(ref));
}

/** 取证脚本里 shoot(page, "<name>") 产出的图名（不含扩展名）。 */
function shotNames(text: string): string[] {
  return [...text.matchAll(/shoot\(page,\s*"([^"]+)"\)/g)].map((m) => m[1]);
}

describe("README 引用的本地文件必须存在", () => {
  it("图片与文档链接都指得到实体文件", () => {
    const refs = [...new Set(localRefs(readme))];
    expect(refs.length, "README 一条本地引用都没抽到，多半是引用写法改了").toBeGreaterThan(0);
    const missing = refs.filter((ref) => !existsSync(join(PROJECT_ROOT, ref)));
    expect(missing, `README 引用了不存在的文件：${missing.join(", ")}`).toEqual([]);
  });

  it("界面预览确实引用了 .github/assets 下的截图", () => {
    const assets = localRefs(readme).filter((ref) => ref.startsWith(".github/assets/"));
    expect(assets.length).toBeGreaterThanOrEqual(3);
  });
});

describe("界面截图必须由取证脚本产出（双向对齐）", () => {
  const produced = shotNames(shotsSpec);
  const referenced = localRefs(readme)
    .filter((ref) => ref.startsWith(".github/assets/"))
    .map((ref) => ref.replace(/^\.github\/assets\//, "").replace(/\.png$/, ""));

  it("取证脚本声明了产出的图", () => {
    expect(produced.length).toBeGreaterThanOrEqual(3);
  });

  it("README 用到的每张图都能由脚本重跑出来，而不是手工截的", () => {
    const handmade = referenced.filter((name) => !produced.includes(name));
    expect(
      handmade,
      `这些截图没有取证脚本兜着，只能手工截（手工截极易带进真实环境数据）：${handmade.join(", ")}`
    ).toEqual([]);
  });

  it("脚本产出的每张图都被 README 引用，不留没人看的产物", () => {
    const orphan = produced.filter((name) => !referenced.includes(name));
    expect(orphan, `取证脚本产出了 README 没用到的图：${orphan.join(", ")}`).toEqual([]);
  });
});

describe("README 的版本口径与工程文件同源", () => {
  const goVersion = /(^|\n)go (\d+\.\d+)/.exec(goMod)?.[2];
  const wailsVersion = /github\.com\/wailsapp\/wails\/v2 (v\d+\.\d+)/.exec(goMod)?.[1];
  const pnpmMajor = /^pnpm@(\d+)/.exec(pkg.packageManager ?? "")?.[1];
  const nodeVersion = /node-version:\s*["']?(\d+)/.exec(workflow)?.[1];

  it("解析得到四组版本号（解析不到说明上游格式变了，守卫要跟着改）", () => {
    expect(goVersion, "go.mod 的 go 指令").toBeTruthy();
    expect(wailsVersion, "go.mod 的 wails v2 版本").toBeTruthy();
    expect(pnpmMajor, "package.json 的 packageManager").toBeTruthy();
    expect(nodeVersion, "release.yml 的 setup-node node-version").toBeTruthy();
  });

  /** 取 README 里某类版本的全部出现处，必须只剩期望的那一个写法。 */
  function mentionsAreAll(label: string, pattern: RegExp, expected: string | undefined): void {
    const found = [...readme.matchAll(pattern)].map((m) => m[1]);
    expect(found.length, `README 里一处 ${label} 版本都没写`).toBeGreaterThan(0);
    expect([...new Set(found)], `README 里 ${label} 的版本写法`).toEqual([expected]);
  }

  it("Go / Wails / Node 每一处都等于事实源", () => {
    mentionsAreAll("Go", /(?:^|[\s>(`])Go (v?\d+\.\d+)/g, goVersion);
    mentionsAreAll("Wails", /(?:^|[\s>(`])Wails (?:CLI )?(v\d+\.\d+)/g, wailsVersion);
    mentionsAreAll("Node", /(?:^|[\s>(`])Node\.js (\d+)/g, nodeVersion);
  });

  // README 允许写大版本（pnpm 10）或完整版本（pnpm 10.33.2），两种都必须落在 packageManager 上；
  // 单独拆出来是因为通用 helper 只能比字符串全等，这里要做「前缀也算对」的宽松匹配。
  it("pnpm 每一处都等于 packageManager 的事实源", () => {
    const found = [...readme.matchAll(/(?:^|[\s>(`])pnpm[ @]*(\d+(?:\.\d+){0,2})/g)].map((m) => m[1]);
    expect(found.length, "README 里一处 pnpm 版本都没写").toBeGreaterThan(0);
    for (const mention of [...new Set(found)]) {
      const exact = pkg.packageManager === `pnpm@${mention}`;
      expect(
        mention === pnpmMajor || exact,
        `README 里的 pnpm ${mention} 既不是 packageManager 的大版本 ${pnpmMajor}，也不等于完整版本 ${pkg.packageManager}`
      ).toBe(true);
    }
  });
});

describe("发布产物名与 release.yml 一致", () => {
  it("README 提到的每个资产名都在 workflow 里出现", () => {
    const assets = [
      "confscope-windows-amd64-portable.exe",
      // 轮62：安装版是 Windows 的推荐形态，产物名跟着 update.json 的 windows-amd64-installer 条目
      "confscope-windows-amd64-installer.exe",
      "confscope-linux-amd64.tar.gz",
      "confscope-linux-amd64.deb",
      "confscope-linux-amd64.rpm",
      "confscope-macos-arm64.dmg",
      "confscope-macos-amd64.dmg",
    ];
    for (const asset of assets) {
      expect(readme, `README 少了产物 ${asset}`).toContain(asset);
      expect(workflow, `release.yml 里没有 ${asset}`).toContain(asset);
    }
  });
});

describe("CHANGELOG 每个已发布版本的能力都要在 README 有据可查", () => {
  /**
   * 轮83 的起因：README 特性表停在 1.9.11，1.9.12 的「逐条回退 + 只看可回退」和 1.9.13 的
   * 「本次改动 + 晋级收进第5步」一条都没写——CHANGELOG 是发布说明的事实源，但用户翻仓库
   * 先看 README。上一轮的漂移是手工补的，这一轮把它变成必须过的门。
   *
   * 登记方式：版本 -> 该版引入的、README 里**确实出现**的能力关键词（短语，不是整句，
   * 免得改一个字就把守卫打红）。空数组表示「这版没有面向用户的新能力」，且必须人工确认过
   * CHANGELOG 段落里确实没有 Added/Changed 条目，否则视为漏登记。
   *
   * 门是从 COVERAGE_FLOOR 往后生效的：更早的版本已经发过，回改 README 登记表只会制造假阳性。
   */
  const README_COVERAGE: Record<string, string[]> = {
    "1.9.12": ["生成回退计划", "只看可回退"],
    // 1.9.13 原本登记的是「点名生产命名空间」。写后晋级入口整块撤除之后，README 不再描述
    // 那条能力（继续登记就成了「README 必须留着过期设计」的反向要求），这条关键词随之下架；
    // 换成同一版 CHANGELOG 里另一条至今仍在 README 出现的能力：记录详情直接显示沙箱验证状态。
    "1.9.13": ["本次改动", "沙箱验证状态"],
    "1.9.14": ["反馈问题"],
    "1.9.15": ["右下角", "未读角标"],
    "1.9.16": ["改用服务端最新内容"],
    "1.9.17": ["复制草稿"],
    "1.9.18": ["跳过这一项，继续剩下的", "没有需要写入的内容"],
    "1.9.19": ["每配置保留版数", "钉住", "哪一个配置没写成", "让到一边"],
    // 1.9.20 只有 Fixed 与工程条目，README 核心特性表没有新增行可登记——空数组的前提是
    // CHANGELOG 那一段里没有 Added/Changed 条目，这条判据由下面那个用例钉着。
    "1.9.20": [],
    // 1.10.0 三项面向用户的新能力：SSH 主机密钥校验、凭据进系统凭据库、审计页跨配置重复检查。
    // 关键词取 README 表格里确实出现的短语，改字不会把守卫打红，漏登记会。
    "1.10.0": ["主机密钥", "系统凭据库", "跨配置重复检查"],
    // 1.10.1 的用户可见改动是「第三步微调与第四步编辑目标内容改成全屏弹窗、保存即收起、
    // 取消不再销毁字迹」＋两条交互修复（编辑态光标恒偏左、只想复制一侧却两侧一起选中）。
    // 关键词取 README 配置对比／变更计划两节里确实出现的短语。
    "1.10.1": ["微调右侧", "编辑目标内容", "保存并重新校验"],
    // 1.11.0 的用户可见能力只有一件：配置矩阵的项目级跨环境内容搜索。
    // 关键词取 README 配置矩阵那节与特性表里确实出现的短语。
    "1.11.0": ["跨环境内容搜索", "只看命中行", "环境列头命中数"],
    // 1.11.1 的用户可见改动：矩阵行内快速忽略与换行档、审计日志页重排、SSH 档案凭据回显、
    // 页面随窗口伸缩、Windows 安装器装完打开程序。关键词取 README 里确实出现的短语。
    "1.11.1": ["单元格自动换行", "事件时间轴", "读回表单", "是否现在启动", "随窗口伸缩"],
    // 1.11.2 的用户可见改动：编辑连接保存后停在原连接并原地回执、拦截理由可见、目录写法等价、
    // 凭据库失败不再连带保存、连点只落一次，以及本地快照一套自己的表单与只读标识。
    "1.11.2": ["快照来源", "只读标识", "原地回执"],
    // 1.11.3 只有一条行为修正：对比页把写不回去的来源挡在变更计划入口之外，
    // README 核心特性表没有新增能力可登记，按空数组处理（那一段确实没有 Added/Changed 条目）。
    "1.11.3": [],
    // 1.12.0 的用户可见能力：编辑态换 CodeMirror 6（折叠 + 缩进引导线 + 查找栏接回）、
    // YAML 校验口径对齐运行端、校验失败后的「仍然生成变更计划」出口。
    // 关键词取 README 配置浏览那一行确实出现的短语。
    "1.12.0": ["按层级折叠", "缩进引导线", "仍然生成变更计划"],
    // 1.13.0 的用户可见能力：配置浏览多了「服务」页签（服务 → 实例 → 节点三列，只读），
    // 且只有 Nacos 连接出现入口。关键词取 README 核心特性与配置中心表里确实出现的短语。
    "1.13.1-beta-r5": ["MCP 服务", "只读", "包含预览版",
      "服务」页签", "服务发现基址", "两条链路", "刷新于"],
    "1.13.1-beta-r4": ["MCP 服务", "只读", "包含预览版",
      "服务」页签", "服务发现基址", "两条链路", "刷新于"],
    "1.13.1-beta-r3": ["MCP 服务", "只读", "包含预览版",
      "服务」页签", "服务发现基址", "两条链路", "刷新于"],
    "1.13.1-beta-r2": ["MCP 服务", "只读", "包含预览版",
      "服务」页签", "服务发现基址", "两条链路", "刷新于"],
    // 1.13.1 面向用户的能力：MCP 服务页的权限卡片、连接白名单全选与反选、令牌打码与配置复制，
    // 以及「检查更新只报不下载」。关键词取 README 核心特性表里确实出现的短语。
    "1.13.1": ["MCP 服务", "全选与反选", "令牌默认打码", "客户端配置可整段复制", "检查更新只报不下载"],
    // 1.13.2 面向用户的能力：服务列表每行显示健康实例数与实例总数（关键词取 README 核心特性表里确实出现的短语）。
    "1.13.2": ["服务列表每行显示健康/总数"],
    // 1.13.3 面向用户的能力：数据管理四页改版（远端备份抽屉与打包密码弹层、真实指标卡、失败横幅与摘要卡、回退结论提示条）。
    "1.13.3": ["远端备份", "打包密码", "真实指标卡", "失败横幅", "回退结论做成提示条"],
    // 1.13.4 面向用户的能力：SSH 隧道页自动选中第一条、档案搜索、未保存修改守卫与吸底动作条。
    "1.13.4": ["自动选中第一条已有档案", "按名称 / 主机 / 用户名搜索", "有未保存的修改", "未引用档案删除前先确认", "动作条吸底"],
    // 1.14.0：全局忽略键预设、行号快捷忽略、三态注释处理、MCP/操作持久审计与审计日志表格。
    // 1.15.0：内置 AI 助手与工具调用、历史会话、自管应用凭据库、自动备份与本地/云端双标签、SSH 主机密钥通用确认。
    "1.15.0": ["内置 AI 助手", "获取上游模型列表", "历史会话", "自动备份", "本地备份", "云端备份", "应用凭据库", "主机密钥"],
    "1.14.0": ["忽略键预设", "行号悬浮", "忽略注释", "MCP 调用", "操作审计", "全宽表格"],
    "1.13.1-beta-r1": ["包含预览版", "预发布", "服务发现基址","包含预览版", "预发布","服务」页签", "实例与节点详情", "不下线不改权重", "服务发现基址", "两条链路", "刷新于"],
  };
  const COVERAGE_FLOOR = "1.9.12";

  const released = listChangelogVersions(changelog).map((entry) => entry.version);

  /** 只比大小，够用即可：CHANGELOG 里的版本都是 x.y.z。 */
  function isAtLeast(version: string, floor: string): boolean {
    const left = version.split(".").map(Number);
    const right = floor.split(".").map(Number);
    for (let index = 0; index < 3; index += 1) {
      if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) > (right[index] ?? 0);
    }
    return true;
  }

  /** 段落里面向用户的条目数：Added/Changed（兼容中文标题）下的 bullet。 */
  function userVisibleBulletCount(body: string): number {
    let counting = false;
    let count = 0;
    for (const line of body.split("\n")) {
      const heading = /^#{3,4}\s+([A-Za-z\u4e00-\u9fa5]+)\s*$/.exec(line.trim());
      if (heading) {
        const label = heading[1].toLowerCase();
        counting = ["added", "changed", "deprecated", "removed", "新增", "变更", "废弃", "移除"].includes(label);
        continue;
      }
      if (counting && /^[-*] \S/.test(line.trimStart())) count += 1;
    }
    return count;
  }

  it("登记的版本都在 CHANGELOG 里（不留指向不存在的版本的登记）", () => {
    for (const version of Object.keys(README_COVERAGE)) {
      expect(released, `README_COVERAGE 里的 ${version} 在 CHANGELOG 没有对应段落`).toContain(version);
    }
  });

  it("底线起每个已发布版本都必须登记，发版时看一眼 README 才算完", () => {
    const untracked = released.filter(
      (version) => isAtLeast(version, COVERAGE_FLOOR) && !(version in README_COVERAGE)
    );
    expect(
      untracked,
      `这些版本没在 README_COVERAGE 登记：${untracked.join(", ")}。` +
        "面向用户的新能力要写进 README 核心特性表，并在这里登记至少一个 README 里确实出现的关键词；" +
        "确实没有新能力就登记成空数组，前提是那一段 CHANGELOG 里没有 Added/Changed 条目。"
    ).toEqual([]);
  });

  it("登记的关键词必须真的出现在 README 里", () => {
    for (const [version, keywords] of Object.entries(README_COVERAGE)) {
      for (const keyword of keywords) {
        expect(readme, `README 里没有「${keyword}」，而它被登记为 ${version} 的能力`).toContain(keyword);
      }
    }
  });

  it("登记为空必须与 CHANGELOG 一致：有用户可见条目就不许写空数组", () => {
    for (const [version, keywords] of Object.entries(README_COVERAGE)) {
      if (keywords.length > 0) continue;
      const section = findChangelogSection(changelog, version);
      const visible = section ? userVisibleBulletCount(section.body) : 0;
      expect(
        visible,
        `${version} 登记为空数组，但 CHANGELOG 段落里有 ${visible} 条 Added/Changed 条目——这是漏登记`
      ).toBe(0);
    }
  });
});

describe("过期口径不得回潮", () => {
  it("主数据口径已经不是 localStorage，README 不得再把它写成持久化主语", () => {
    expect(readme).toContain("app-data/confscope-data.json");
    expect(readme).not.toContain("localStorage 本地持久化");
  });

  it("开发链路分平台，不得只留 Windows 那一条命令", () => {
    expect(readme).toContain("dev-portable-data.ps1");
    expect(readme).toContain("build-latest.sh");
    expect(readme).toContain("CONFSCOPE_DATA_DIR");
  });
});
