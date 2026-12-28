/**
 * 操作历史「本次改动」的 diff 滚轮回归（静态契约守卫）。
 *
 * 真机缺陷（Chromium 实测）：`.udiff` 自己带 `overflow:auto; overscroll-behavior:contain`，
 * 但「本次改动」把它放进 auto-height 的 `.history-change-body`，没有任何高度上限 ⇒
 * `.udiff` 被撑成全文高度（scrollHeight === clientHeight），内层实际不可滚；滚轮压在正文上
 * 又被 contain 吞掉，外层 `.history-detail-panel` 也不动，用户只能把鼠标移到 diff 外面才能滚。
 *
 * 机制三件套缺一不可：
 * 1) 样式给 `.history-change-body .udiff` 一个视口内的高度上限（长文件成为真正的内层滚动容器，
 *    短文件不产生多余滚动条；行号/正文仍在同一个 .udiff 里同步滚动）；
 * 2) UnifiedDiff 在宿主打开 `wheelBoundaryChain` 时挂 `useWheelBoundaryChain(bodyRef, …)`，
 *    内层到边界/内容不足时把滚轮接力给最近的可滚祖先（换算/夹界只住在 wheelScroll.ts）；
 * 3) HistoryChangeDetailPanel 必须打开这个开关，并继续用 UnifiedDiff（不是另找一份滚动实现）。
 * 真浏览器行为由 tests/e2e/operation-history-diff-wheel.spec.ts 钉（jsdom 量不到原生滚动）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PROJECT_ROOT, readScannedSource } from "./scanUtils";

const CSS_PATH = join(PROJECT_ROOT, "src/styles.css");
const CHAIN_HOOK = "src/lib/useWheelBoundaryChain.ts";
const CORE = "src/lib/wheelScroll.ts";
const UNIFIED = "src/components/UnifiedDiff.tsx";
const HISTORY_CHANGE = "src/components/HistoryChangeDetailPanel.tsx";

interface CssBlock {
  selector: string;
  line: number;
  body: string[];
}

/** 按大括号配对切规则块（不展开 @media 内部的嵌套细节，这里只找顶层规则）。 */
function blocksOf(css: string): CssBlock[] {
  const lines = css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " ")).split("\n");
  const out: CssBlock[] = [];
  const stack: { start: number }[] = [];
  lines.forEach((raw, i) => {
    for (const ch of raw) {
      if (ch === "{") stack.push({ start: i });
      else if (ch === "}" && stack.length) {
        const { start } = stack.pop()!;
        if (start !== i - 1) {
          let sel = lines[start].trim().replace(/\{$/, "").trim();
          for (let k = start - 1; k >= 0 && !lines[k].includes("{") && !lines[k].includes("}"); k -= 1) {
            const t = lines[k].trim();
            if (!t || t.startsWith("@")) break;
            sel = `${t} ${sel}`.trim();
          }
          out.push({ selector: sel, line: start + 1, body: lines.slice(start + 1, i) });
        }
      }
    }
  });
  return out;
}

const css = readFileSync(CSS_PATH, "utf8");
const blocks = blocksOf(css);
const changeBodyRule = blocks.find((b) => b.selector.split(",").some((s) => s.trim() === ".history-change-body .udiff"));
const baseUdiffRule = blocks.find((b) => b.selector.split(",").some((s) => s.trim() === ".udiff"));

const maxHeightOf = (block: CssBlock | undefined): string | null => {
  const line = block?.body.find((l) => /^\s*max-height\s*:/.test(l));
  return line ? line.replace(/^\s*max-height\s*:\s*/, "").replace(/;\s*$/, "").trim() : null;
};

describe("操作历史「本次改动」的长 diff 滚轮可达（根因：内层 auto-height + contain 吞滚轮）", () => {
  it("`.udiff` 仍是按 R46 收口的自滚动容器（overflow:auto + overscroll-behavior:contain 不许删）", () => {
    expect(baseUdiffRule, "读不到 .udiff 的基础规则").toBeDefined();
    expect(baseUdiffRule!.body.some((l) => /^\s*overflow\s*:\s*auto\s*;\s*$/.test(l))).toBe(true);
    expect(baseUdiffRule!.body.some((l) => /^\s*overscroll-behavior\s*:\s*contain\s*;\s*$/.test(l))).toBe(true);
  });

  it("`.history-change-body .udiff` 必须有明确的高度上限，不能退回自动撑开全文", () => {
    expect(changeBodyRule, "缺少 .history-change-body .udiff 的有界高度规则：内层又会被撑成全文高度").toBeDefined();
    const maxHeight = maxHeightOf(changeBodyRule);
    expect(maxHeight, "没有 max-height：.udiff 的 scrollHeight === clientHeight，内层滚不动").not.toBeNull();
    expect(maxHeight, "max-height: none 等于没封顶").not.toMatch(/^(none|initial|unset|revert)$/i);
    expect(maxHeight, "高度上限要用视口/像素表达，不能是百分比（父级是 auto-height，百分比解析不出上限）").not.toMatch(/%/);
    // 自检：把 max-height 删掉必须判红
    const mutated = { ...changeBodyRule!, body: changeBodyRule!.body.filter((l) => !/^\s*max-height\s*:/.test(l)) };
    expect(maxHeightOf(mutated), "删掉 max-height 还能过，这条守卫就是空转").toBeNull();
  });

  it("UnifiedDiff 把 .udiff 的 ref 交给共享接力 hook；HistoryChangeDetailPanel 必须打开这个开关", () => {
    const unified = readScannedSource(UNIFIED);
    expect(unified, "UnifiedDiff 没有接 useWheelBoundaryChain").toMatch(/useWheelBoundaryChain\(bodyRef,\s*wheelBoundaryChain\)/);
    expect(unified, "开关入参保底存在").toMatch(/wheelBoundaryChain\?:\s*boolean/);
    const change = readScannedSource(HISTORY_CHANGE);
    expect(change, "操作历史「本次改动」必须渲染 UnifiedDiff").toContain("<UnifiedDiff");
    expect(change, "操作历史「本次改动」没有打开 wheelBoundaryChain：短 diff / 到边界会吞滚轮").toMatch(
      /<UnifiedDiff[^>]*\bwheelBoundaryChain\b/
    );
  });

  it("接力机制复用 wheelScroll.ts 的唯一换算/夹界实现，UnifiedDiff 不自己搓第二份 wheel 监听", () => {
    const core = readScannedSource(CORE);
    expect(core, "接力 helper 不见了").toMatch(/export function chainWheelToScrollableAncestor\(/);
    expect(core, "接力写祖先必须复用 consumeWheel（换算/夹界唯一出处）").toMatch(/return consumeWheel\(event,\s*cur\)/);
    const hook = readScannedSource(CHAIN_HOOK);
    expect(hook, "接力 hook 不见了").toMatch(/export function useWheelBoundaryChain\(/);
    expect(hook, "接力 hook 没调用 wheelScroll 的 helper").toMatch(/chainWheelToScrollableAncestor\(event,\s*el\)/);
    expect(hook, "接力监听必须是非 passive 的原生监听（否则 preventDefault 无效、外层会双滚）").toMatch(
      /addEventListener\("wheel", onWheel, \{ passive: false \}\)/
    );
    expect(hook, "接力 hook 不许自己算 deltaMode/换算").not.toMatch(/deltaMode|wheelPixelDelta/);
    const unified = readScannedSource(UNIFIED);
    expect(unified, "UnifiedDiff 自己写 addEventListener('wheel') = 第二份监听/换算").not.toMatch(/addEventListener\(\s*["']wheel["']/);
    expect(unified, "UnifiedDiff 不允许自己算 deltaMode").not.toContain("deltaMode");
  });
});
