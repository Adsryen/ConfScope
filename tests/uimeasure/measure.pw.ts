import { test } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installRetestBridge } from "../retest/bridge/installRetestBridge";
import { loadRetestState } from "../retest/state";
import { dismissStartupDialog, navigate } from "../retest/specs/ui";

const OUT = "/home/ryen/Git/ConfScope/UI/measure";
const state = loadRetestState();

const TARGETS = [
  { row: "row1-browse", name: "browse", label: "配置浏览" },
  { row: "row2-diff", name: "diff", label: "配置对比" },
  { row: "row4-connections", name: "connections", label: "连接管理" },
  { row: "row4-ssh", name: "ssh", label: "SSH 隧道" },
  { row: "row5-audit", name: "audit", label: "配置矩阵" },
  { row: "row5-history", name: "history", label: "操作历史" },
  { row: "row5-backup", name: "backup", label: "备份快照" },
  { row: "row6-tasks", name: "tasks", label: "任务中心" },
  { row: "row6-log", name: "logviewer", label: "审计日志" },
  { row: "row7-settings", name: "settings", label: "设置" },
  { row: "row7-about", name: "about", label: "关于" },
];

test.describe.configure({ mode: "serial" });

for (const t of TARGETS) {
  test(`${t.row} · ${t.name}`, async ({ page }) => {
    await installRetestBridge(page, state);
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await dismissStartupDialog(page);
    await navigate(page, t.label);
    await page.waitForTimeout(1500);
    const dir = join(OUT, t.row);
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: join(dir, `${t.name}.png`) });
    const spec = await page.evaluate(() => {
      type Node = {
        tag: string;
        cls: string;
        aria?: string;
        text?: string;
        box: [number, number, number, number];
        style: Record<string, string>;
        kids: Node[];
      };
      const pick = (el: Element): Node => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        const own = Array.from(el.childNodes)
          .filter((n) => n.nodeType === 3)
          .map((n) => (n.textContent || "").trim())
          .join(" ")
          .slice(0, 60);
        const kids = Array.from(el.children)
          .filter((c) => {
            const rr = c.getBoundingClientRect();
            return rr.width > 0 && rr.height > 0;
          })
          .slice(0, 24)
          .map(pick);
        return {
          tag: el.tagName.toLowerCase(),
          cls: (el.getAttribute("class") || "").slice(0, 120),
          aria: el.getAttribute("aria-label") || undefined,
          text: own || undefined,
          box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
          style: {
            font: cs.fontSize + "/" + cs.fontWeight,
            color: cs.color,
            bg: cs.backgroundColor,
            radius: cs.borderRadius,
            pad: cs.padding,
            gap: cs.gap,
            border: cs.borderWidth + " " + cs.borderColor,
            display: cs.display,
          },
          kids,
        };
      };
      const root = document.querySelector("#root") || document.body;
      return pick(root as Element);
    });
    writeFileSync(join(dir, `${t.name}.json`), JSON.stringify(spec, null, 1), "utf8");
    const txt = await page.evaluate(() => (document.querySelector("#root") as HTMLElement)?.innerText?.slice(0, 4000) || "");
    writeFileSync(join(dir, `${t.name}.txt`), txt, "utf8");
  });
}
