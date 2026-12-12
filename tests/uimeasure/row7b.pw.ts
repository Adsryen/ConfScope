// row7 UI 测量（续）：关于页「有新版本」与下载进度态。仅测量用脚手架。
import { test } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installRetestBridge } from "../retest/bridge/installRetestBridge";
import { setRetestUpdateCheck } from "../retest/bridge/retestBinding";
import { loadRetestState } from "../retest/state";
import { navigate } from "../retest/specs/ui";

const OUT = "/home/ryen/Git/ConfScope/UI/measure/row7-about";
const state = loadRetestState();
const K = ["fontSize", "fontWeight", "fontFamily", "lineHeight", "color", "backgroundColor", "backgroundImage", "borderRadius", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "rowGap", "columnGap", "display", "marginTop", "marginBottom", "maxHeight", "overflowY", "whiteSpace", "borderTopWidth", "borderTopColor", "width", "height", "justifyContent"];

test.describe.configure({ mode: "serial" });

test("about · update available + downloading", async ({ page }) => {
  mkdirSync(OUT, { recursive: true });
  await installRetestBridge(page, state);
  // 导航前注入：关于页挂载那次自检不带 autoDownload → 停在 updateAvailable
  setRetestUpdateCheck({
    hasUpdate: true,
    latestVersion: "1.9.3",
    currentVersion: "1.9.2",
    sourceName: "GitHub Releases",
    releaseNotes:
      "## v1.9.3\n\n- 设置页索引跳转限定在右侧面板内\n- 关于页更新卡补上忽略此版本\n- 修复便携版数据根解析\n\n### 安装说明\n下载后替换程序目录内的可执行文件。",
    mandatory: false,
    error: "",
    platformKey: "linux-amd64",
    fileName: "confscope-linux-amd64.tar.gz",
    downloadUrl: "https://example.invalid/confscope-linux-amd64.tar.gz",
    handoff: "reveal",
    downgraded: false,
    reason: "",
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await navigate(page, "关于");
  await page.waitForTimeout(1800);
  await page.screenshot({ path: join(OUT, "about-update-available.png"), fullPage: true });
  const avail = await page.evaluate((keys) => {
    const round = (n: number) => Math.round(n * 10) / 10;
    const box = (el: Element) => { const r = el.getBoundingClientRect(); return [round(r.x), round(r.y), round(r.width), round(r.height)]; };
    const st = (el: Element) => { const cs = getComputedStyle(el); const o: Record<string, string> = {}; for (const k of keys) o[k] = (cs as unknown as Record<string, string>)[k] ?? ""; return o; };
    const body = document.querySelector(".update-body") as HTMLElement;
    const notes = body.querySelector(".update-release-notes") as HTMLElement | null;
    const msg = body.querySelector(".test-msg") as HTMLElement;
    return {
      body: { box: box(body), style: st(body) },
      msg: { box: box(msg), style: st(msg) },
      msgLines: Array.from(body.querySelectorAll(".test-msg-text > div")).map((d) => ({ box: box(d), style: st(d), text: (d.textContent || "").slice(0, 90) })),
      notes: notes ? { box: box(notes), style: st(notes), scrollH: notes.scrollHeight, clientH: notes.clientHeight, raw: notes.textContent } : null,
      actions: Array.from(body.querySelectorAll(".update-actions")).map((a) => ({ box: box(a), style: st(a), buttons: Array.from(a.querySelectorAll("button")).map((b) => ({ box: box(b), style: st(b), text: (b.textContent || "").trim() })) })),
    };
  }, K);
  writeFileSync(join(OUT, "about-update-available.json"), JSON.stringify(avail, null, 1), "utf8");
  writeFileSync(join(OUT, "about-update-available.txt"), await page.evaluate(() => (document.querySelector(".update-body") as HTMLElement)?.innerText || ""), "utf8");

  // 卡住下载 + 伪装 47% 进度，量真实渲染的进度条
  await page.evaluate(() => {
    const w = window as unknown as { go: { app: { App: Record<string, (...a: unknown[]) => unknown> } } };
    w.go.app.App.DownloadUpdate = () => new Promise(() => undefined);
    w.go.app.App.GetDownloadProgress = async () => ({ downloaded: 49_283_072, total: 104_857_600, percent: 47, done: false, error: "" });
  });
  await page.locator(".update-body .update-actions button").first().click();
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(OUT, "about-downloading.png"), fullPage: true });
  const prog = await page.evaluate((keys) => {
    const round = (n: number) => Math.round(n * 10) / 10;
    const box = (el: Element) => { const r = el.getBoundingClientRect(); return [round(r.x), round(r.y), round(r.width), round(r.height)]; };
    const st = (el: Element) => { const cs = getComputedStyle(el); const o: Record<string, string> = {}; for (const k of keys) o[k] = (cs as unknown as Record<string, string>)[k] ?? ""; return o; };
    const wrap = document.querySelector(".update-downloading") as HTMLElement | null;
    if (!wrap) return { missing: true, bodyText: (document.querySelector(".update-body") as HTMLElement)?.innerText };
    const bar = wrap.querySelector(".update-progress-bar") as HTMLElement;
    const fill = wrap.querySelector(".update-progress-fill") as HTMLElement;
    const pct = wrap.querySelector(".update-progress-pct") as HTMLElement;
    const textRow = pct.parentElement as HTMLElement;
    return {
      wrap: { box: box(wrap), style: st(wrap) },
      bar: { box: box(bar), style: st(bar), role: bar.getAttribute("role"), now: bar.getAttribute("aria-valuenow"), min: bar.getAttribute("aria-valuemin"), max: bar.getAttribute("aria-valuemax"), label: bar.getAttribute("aria-label") },
      fill: { box: box(fill), style: st(fill), inlineWidth: fill.style.width },
      textRow: { box: box(textRow), style: st(textRow), content: textRow.innerText.replace(/\n/g, " | ") },
      pct: { box: box(pct), style: st(pct), text: pct.textContent },
    };
  }, K);
  writeFileSync(join(OUT, "about-downloading.json"), JSON.stringify(prog, null, 1), "utf8");
  writeFileSync(join(OUT, "about-downloading.txt"), await page.evaluate(() => (document.querySelector(".update-body") as HTMLElement)?.innerText || ""), "utf8");
  setRetestUpdateCheck(null);
});
test("about · handoff panel (下载完成)", async ({ page }) => {
  mkdirSync(OUT, { recursive: true });
  await installRetestBridge(page, state);
  setRetestUpdateCheck({
    hasUpdate: true,
    latestVersion: "1.9.3",
    currentVersion: "1.9.2",
    sourceName: "GitHub Releases",
    releaseNotes: "## v1.9.3\n- 修一处索引跳转",
    mandatory: false,
    error: "",
    platformKey: "linux-amd64",
    fileName: "confscope-linux-amd64.tar.gz",
    downloadUrl: "https://example.invalid/confscope-linux-amd64.tar.gz",
    handoff: "reveal",
    downgraded: false,
    reason: "",
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await navigate(page, "关于");
  await page.waitForTimeout(1600);
  await page.locator(".update-body button").first().click();
  await page.waitForTimeout(1600);
  await page.screenshot({ path: join(OUT, "about-handoff.png"), fullPage: true });
  const data = await page.evaluate((keys) => {
    const round = (n: number) => Math.round(n * 10) / 10;
    const box = (el: Element) => { const r = el.getBoundingClientRect(); return [round(r.x), round(r.y), round(r.width), round(r.height)]; };
    const st = (el: Element) => { const cs = getComputedStyle(el); const o: Record<string, string> = {}; for (const k of keys) o[k] = (cs as unknown as Record<string, string>)[k] ?? ""; return o; };
    const q = (sel: string) => { const el = document.querySelector(sel); return el ? { box: box(el), style: st(el), text: (el.textContent || "").trim().slice(0, 80) } : null; };
    return {
      handoff: q(".update-handoff"),
      lines: Array.from(document.querySelectorAll(".update-handoff-line")).map((l) => ({ box: box(l), style: st(l), text: (l.textContent || "").trim().slice(0, 70) })),
      label: q(".update-handoff-label"),
      artifact: q(".update-artifact-path"),
      notes: Array.from(document.querySelectorAll(".update-handoff-note")).map((n) => ({ box: box(n), style: st(n), text: (n.textContent || "").trim().slice(0, 80) })),
      msg: q(".update-handoff .test-msg"),
      actions: q(".update-handoff .update-actions"),
      buttons: Array.from(document.querySelectorAll(".update-handoff button")).map((b) => ({ box: box(b), style: st(b), text: (b.textContent || "").trim() })),
      links: Array.from(document.querySelectorAll(".about-links a")).map((a) => ({ box: box(a), style: st(a), text: (a.textContent || "").trim() })),
    };
  }, K);
  writeFileSync(join(OUT, "about-handoff.json"), JSON.stringify(data, null, 1), "utf8");
  setRetestUpdateCheck(null);
});
