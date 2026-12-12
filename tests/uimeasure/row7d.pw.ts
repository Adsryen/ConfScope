// row7 UI 测量（续）：备份面板字段。仅测量用脚手架。
import { test } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installRetestBridge } from "../retest/bridge/installRetestBridge";
import { loadRetestState } from "../retest/state";
import { navigate } from "../retest/specs/ui";

const OUT = "/home/ryen/Git/ConfScope/UI/measure/row7-settings";
const state = loadRetestState();

test("settings · backup panel fields", async ({ page }) => {
  mkdirSync(OUT, { recursive: true });
  await installRetestBridge(page, state);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await navigate(page, "设置");
  await page.waitForTimeout(1200);
  await page.locator(".settings-rail-item", { hasText: "备份" }).first().click();
  await page.waitForTimeout(600);
  await page.mouse.move(1274, 4);
  const data = await page.evaluate(() => {
    const round = (n: number) => Math.round(n * 10) / 10;
    const box = (el: Element) => { const r = el.getBoundingClientRect(); return [round(r.x), round(r.y), round(r.width), round(r.height)]; };
    const K = ["fontSize", "fontWeight", "lineHeight", "color", "backgroundColor", "borderRadius", "paddingTop", "paddingLeft", "rowGap", "columnGap", "display", "borderTopWidth", "borderTopColor", "marginTop", "marginBottom", "height", "width", "textOverflow"];
    const st = (el: Element) => { const cs = getComputedStyle(el); const o: Record<string, string> = {}; for (const k of K) o[k] = (cs as unknown as Record<string, string>)[k] ?? ""; return o; };
    const meta = (el: Element) => ({ tag: el.tagName.toLowerCase(), cls: (el.getAttribute("class") || "").slice(0, 90), box: box(el), style: st(el), text: ((el as HTMLElement).innerText || "").replace(/\s+/g, " ").trim().slice(0, 90) });
    const panel = document.querySelector(".app-data-backup-panel") as HTMLElement;
    const sections = Array.from(panel.querySelectorAll("h5")).map((h) => {
      const head = h.closest(".settings-subsection-head") || h;
      const wrap = head.parentElement as HTMLElement;
      return {
        title: meta(h),
        headBox: box(head),
        rows: Array.from(wrap.children).filter((c) => c !== head).map((c) => ({
          ...meta(c),
          controls: Array.from(c.querySelectorAll("button, input, select")).map((x) => ({ ...meta(x), type: (x as HTMLInputElement).type, disabled: (x as HTMLButtonElement).disabled })),
        })),
        text: ((wrap as HTMLElement).innerText || "").replace(/\s+/g, " ").trim().slice(0, 260),
      };
    });
    return {
      panel: meta(panel),
      sections,
      fieldLabels: Array.from(panel.querySelectorAll("label.field > span")).map((s) => ({ box: box(s), style: st(s), text: (s.textContent || "").trim() })),
      allButtons: Array.from(panel.querySelectorAll("button")).map((b) => ({ box: box(b), style: st(b), text: (b.textContent || "").trim(), disabled: b.disabled })),
    };
  });
  writeFileSync(join(OUT, "settings-backup-panel.json"), JSON.stringify(data, null, 1), "utf8");
  writeFileSync(join(OUT, "settings-backup-panel.txt"), await page.evaluate(() => (document.querySelector(".app-data-backup-panel") as HTMLElement)?.innerText || ""), "utf8");
});
