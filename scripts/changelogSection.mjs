// changelogSection.mjs — CHANGELOG 段落解析的唯一出口（轮58）。
//
// 为什么要单独一个模块：同一份发布说明有两个消费方——
//   - scripts/extract-release-notes.mjs 出**纯文本**，进 update.json 的 notes，
//     最后落在应用内更新面板（white-space: pre-wrap，带 markdown 记号就是噪点）；
//   - scripts/sync-github-release-notes.mjs 出 **markdown**，进 GitHub Release 正文。
// 两边解析的是同一个段落。以前者已经有一套被守卫钉住的判据（段落头必须带日期、
// 剥 HTML 注释、正文为空即失败），若第二份自己再写一遍 parse，两边一旦漂移，
// 就会出现「应用里说 A，GitHub 上说 B」——正是本轮要修的毛病。
//
// 本模块只做定位与取原文，不改写：记号处理留给各自的渲染层。

/** 去掉 tag/参数上的 v 前缀；不是 x.y.z 形态一律返回 null（调用方据此判失败）。 */
export function normalizeVersion(version) {
  const normalized = String(version || "").replace(/^v/i, "");
  return /^\d+\.\d+\.\d+/.test(normalized) ? normalized : null;
}

/** Keep a Changelog 的小节标题按中文界面口径给出；没见过的标题原样保留，
 *  免得将来新增一节就把守卫自红。两个消费方共用这张表。 */
export const SECTION_LABELS = {
  added: "新增",
  changed: "变更",
  deprecated: "废弃",
  removed: "移除",
  fixed: "修复",
  security: "安全",
  engineering: "工程",
  technical: "技术",
};

/**
 * 定位某个版本的段落。
 * 返回 null 表示段落不存在（含「版本没写日期」这种半成品形态）；
 * 命中时 body 是该段落的原始 markdown（不含段落头，不含下一段落的头）。
 * previousVersion 取 CHANGELOG 里紧跟其下的那一段——本文件按时间倒序排列，
 * 下面那段就是上一个发布版本，compare 链接据此拼，不需要读 git tag 列表（CI 里可能是浅克隆）。
 */
export function findChangelogSection(markdown, version) {
  const normalized = normalizeVersion(version);
  if (!normalized) return null;
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const heading = new RegExp(`^## \\[${escaped}\\] - (\\d{4}-\\d{2}-\\d{2})[ \\t]*$`, "m");
  const found = heading.exec(markdown);
  if (!found) return null;
  const rest = markdown.slice(found.index + found[0].length);
  const next = /^## \[([^\]]+)\](?: - (\d{4}-\d{2}-\d{2}))?[ \t]*$/m.exec(rest);
  const body = next ? rest.slice(0, next.index) : rest;
  const previousVersion = next ? normalizeVersion(next[1]) : null;
  return {
    version: normalized,
    date: found[1],
    body,
    previousVersion,
  };
}

/** 列出 CHANGELOG 里所有带日期的段落（版本倒序，即文件顺序）。 */
export function listChangelogVersions(markdown) {
  const out = [];
  const pattern = /^## \[([^\]]+)\] - (\d{4}-\d{2}-\d{2})[ \t]*$/gm;
  for (const match of markdown.matchAll(pattern)) {
    const version = normalizeVersion(match[1]);
    if (version) out.push({ version, date: match[2] });
  }
  return out;
}

/** 段落正文里的 bullet 条数——用来判断某段是不是「有内容的正式说明」。 */
export function countBullets(body) {
  return body.split("\n").filter((line) => /^[-*] \S/.test(line.trimStart())).length;
}

// ── 行尾「仓库指针」────────────────────────────────────────────────────────────
// 约定（轮150 起）：CHANGELOG 里每条功能 bullet 行尾带一层括号，内部是该改动的 GitHub 出处，
// 形态如 （[825e9d8](https://github.com/OWNER/REPO/commit/825e9d8) · src/lib/yamlCompat.ts）。
// 两个消费方对它的处理刻意不同：
//   - GitHub Release 正文按 markdown 原样渲染 ⇒ 哈希/PR 号可点，用户能顺着说明走到代码；
//   - 应用内更新面板是 white-space: pre-wrap 的纯文本，没有链接能力 ⇒ 留一串裸哈希只是噪点，
//     抽取时整组剥掉。
// 判定「是指针」的硬条件是括号里至少出现一个 github.com 的 commit/pull/issues/compare 链接：
// 写 `[825e9d8]` 这种反引号短哈希、或 （825e9d8） 这种纯文本，都不算指针，也就不会被剥掉——
// 这样漏接线或写错形态时，应用里会直接看见那串哈希，而不是静默丢信息。

/** 单个 GitHub 仓库对象链接（commit / pull / issues / compare），不含嵌套括号。 */
const REPO_LINK_SOURCE = String.raw`\[[^\]]*\]\(\s*https?:\/\/github\.com\/[^()\s]+\/(?:commit|pull|issues|compare)\/[^()\s]+\s*\)`;
const REPO_LINK_TEST = new RegExp(REPO_LINK_SOURCE, "g");
/** 指针括号内允许的原子：仓库链接，或不含括号/方括号的普通文字（路径、` · ` 分隔符等）。 */
const POINTER_ATOM = `(?:${REPO_LINK_SOURCE}|[^（）()\\[\\]])+`;
/** 行尾的一层括号（全角或半角），允许尾随一个句号。 */
const TRAILING_POINTER = new RegExp(`[（(](${POINTER_ATOM})[）)][。.]?\\s*$`);

/** 这行文字里是否含 GitHub 仓库对象链接。 */
export function hasRepoLink(text) {
  REPO_LINK_TEST.lastIndex = 0;
  return REPO_LINK_TEST.test(String(text ?? ""));
}

/** 抽出某行的行尾仓库指针（不含外层括号）；不是指针形态就返回 null。 */
export function repoPointerOf(line) {
  const match = TRAILING_POINTER.exec(String(line ?? "").replace(/\s+$/, ""));
  if (!match) return null;
  return hasRepoLink(match[1]) ? match[1] : null;
}

/** 列出某行行尾指针里的仓库对象引用（`commit/825e9d8` → `825e9d8`），用于守卫判据。 */
export function repoReferencesOf(line) {
  const pointer = repoPointerOf(line);
  if (!pointer) return [];
  const out = [];
  for (const match of pointer.matchAll(new RegExp(REPO_LINK_SOURCE, "g"))) {
    const url = /\(([^)]*)\)/.exec(match[0])?.[1] ?? "";
    const ref = /\/(?:commit|pull|issues|compare)\/([^/?\s]+)/.exec(url)?.[1];
    if (ref) out.push(ref);
  }
  return out;
}

/** 剥掉行尾仓库指针，并收拾剥完留下的悬空连接符/空括号。 */
export function stripRepoPointers(line) {
  const raw = String(line ?? "");
  const stripped = raw.replace(TRAILING_POINTER, (whole, inner) => (hasRepoLink(inner) ? "" : whole));
  if (stripped === raw) return raw;
  return stripped.replace(/[（(]\s*[）)]\s*$/, "").replace(/\s[·,，、-]\s*$/, "").replace(/\s+$/, "");
}

/**
 * 只在 GitHub 侧出现的小节：致谢是给人看的署名，应用内更新面板那几行只讲"这版改了什么"；
 * 而且面板是纯文本，`@970023688` 这种 mention 点不动，留着只是占地方。
 * 口径按标题文本匹配（中英都收），CHANGELOG 里写 `### 致谢` 即可。
 */
export const GITHUB_ONLY_HEADINGS = ["致谢", "感谢", "acknowledgments", "acknowledgement", "thanks", "credits"];

/** 这行是不是"GitHub 专有小节"的标题（### 致谢 / ## Thanks 之类）。 */
export function isGithubOnlyHeading(line) {
  const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*$/.exec(String(line ?? ""));
  if (!heading) return false;
  return GITHUB_ONLY_HEADINGS.includes(heading[1].trim().toLowerCase());
}

/**
 * 把 Release 侧的 markdown 收敛成应用侧口径：整段丢掉 GitHub 专有小节，其余行剥掉行尾仓库指针。
 * 两个消费方的"同源"就是这么定义的——同一份 CHANGELOG，差的就是这两类只有网页能承载的东西，
 * 守卫（releaseChainContractStaysAligned）拿这个函数归一化后再比 bullet，不许各写一套。
 */
export function toAppFacingMarkdown(text) {
  const out = [];
  let skipping = false;
  for (const line of String(text ?? "").split("\n")) {
    if (/^\s{0,3}#{1,6}\s+/.test(line)) {
      skipping = isGithubOnlyHeading(line);
      if (skipping) continue;
    }
    if (skipping) continue;
    const stripped = stripRepoPointers(line);
    // 整行只有仓库指针 ⇒ 连行一起丢掉，否则会在上一条 bullet 后多出一行空白
    if (line.trim() && !stripped.trim()) continue;
    out.push(stripped);
  }
  return out.join("\n");
}
