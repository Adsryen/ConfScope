// row7 UI 测量（续）：启动弹窗 welcome 档。仅测量用脚手架。
import { test } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installRetestBridge } from "../retest/bridge/installRetestBridge";
import { loadRetestState } from "../retest/state";

const OUT = "/home/ryen/Git/ConfScope/UI/measure/row7-about";
const state = loadRetestState();

test("startup · welcome kind", async ({ page }) => {
  mkdirSync(OUT, { recursive: true });
  await installRetestBridge(page, state);
  // 在 bridge 播种之后（同一 document-start 批次、后装先执行不了，所以用 marker 之后的一次性钩子）：
  // 清掉 cs.* 键，让 hasExistingStartupData() 为 false → welcome 档。
  await page.addInitScript(() => {
    try {
      for (const k of Object.keys(window.localStorage)) {
        if (k.startsWith("cs.")) window.localStorage.removeItem(k);
      }
    } catch {
      /* ignore */
    }
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  const dialog = page.locator(".startup-dialog");
  const cls = (await dialog.count()) > 0 ? await dialog.getAttribute("class") : null;
  writeFileSync(join(OUT, "startup-welcome-kind.txt"), `class=${cls}\n`, "utf8");
  if (!cls) {
    writeFileSync(join(OUT, "startup-welcome-missing.txt"), "no .startup-dialog", "utf8");
    return;
  }
  await page.screenshot({ path: join(OUT, "startup-welcome.png") });
  const data = await page.evaluate(() => {
    const round = (n: number) => Math.round(n * 10) / 10;
    const box = (el: Element) => { const r = el.getBoundingClientRect(); return [round(r.x), round(r.y), round(r.width), round(r.height)]; };
    const st = (el: Element, keys: string[]) => { const cs = getComputedStyle(el); const o: Record<string, string> = {}; for (const k of keys) o[k] = (cs as unknown as Record<string, string>)[k] ?? ""; return o; };
    const K = ["fontSize", "fontWeight", "lineHeight", "color", "backgroundColor", "backgroundImage", "borderRadius", "borderTopWidth", "borderTopColor", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "marginTop", "marginBottom", "rowGap", "display", "justifyContent", "alignItems", "letterSpacing", "textTransform", "boxShadow", "width", "height", "backdropFilter"];
    const overlay = document.querySelector(".startup-overlay") as HTMLElement;
    const d = document.querySelector(".startup-dialog") as HTMLElement;
    const list = d.querySelector(".startup-dialog-list") as HTMLElement;
    const h2 = d.querySelector("h2") as HTMLElement;
    const btn = d.querySelector(".startup-dialog-actions button") as HTMLElement;
    return {
      viewport: [window.innerWidth, window.innerHeight],
      overlay: { box: box(overlay), style: st(overlay, K) },
      dialog: { box: box(d), style: st(d, K), cls: d.className },
      canvas: d.querySelector("canvas") ? { box: box(d.querySelector("canvas") as Element), style: st(d.querySelector("canvas") as Element, K), attrW: (d.querySelector("canvas") as HTMLCanvasElement).width, attrH: (d.querySelector("canvas") as HTMLCanvasElement).height } : null,
      body: { box: box(d.querySelector(".startup-dialog-body") as Element), style: st(d.querySelector(".startup-dialog-body") as Element, K) },
      kicker: { box: box(d.querySelector(".startup-dialog-kicker") as Element), style: st(d.querySelector(".startup-dialog-kicker") as Element, K), text: (d.querySelector(".startup-dialog-kicker") as HTMLElement).innerText },
      h2: { box: box(h2), style: st(h2, K), text: h2.innerText, id: h2.id },
      list: { box: box(list), style: st(list, K) },
      items: Array.from(list.children).map((li) => ({
        box: box(li),
        style: st(li, K),
        text: (li as HTMLElement).innerText,
        bullet: (() => { const cs = getComputedStyle(li, "::before"); return { w: cs.width, h: cs.height, radius: cs.borderRadius, bg: cs.backgroundColor, top: cs.top, left: cs.left }; })(),
      })),
      actions: { box: box(d.querySelector(".startup-dialog-actions") as Element), style: st(d.querySelector(".startup-dialog-actions") as Element, K) },
      button: { box: box(btn), style: st(btn, K), text: btn.innerText },
      innerText: d.innerText,
    };
  });
  writeFileSync(join(OUT, "startup-welcome.json"), JSON.stringify(data, null, 1), "utf8");
  writeFileSync(join(OUT, "startup-welcome.txt"), (data as { innerText: string }).innerText, "utf8");
});