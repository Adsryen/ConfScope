// row7 UI 测量：设置 / 关于 / 启动弹窗。仅测量用脚手架，不进产品构建。
import { test, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installRetestBridge } from "../retest/bridge/installRetestBridge";
import { setRetestUpdateCheck } from "../retest/bridge/retestBinding";
import { loadRetestState } from "../retest/state";
import { navigate } from "../retest/specs/ui";

const OUT = "/home/ryen/Git/ConfScope/UI/measure";
const state = loadRetestState();

const STYLE_KEYS = [
  "fontSize", "fontWeight", "fontFamily", "lineHeight", "letterSpacing", "color", "backgroundColor",
  "backgroundImage", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
  "borderTopColor", "borderLeftColor", "borderRadius", "paddingTop", "paddingRight", "paddingBottom",
  "paddingLeft", "marginTop", "marginBottom", "rowGap", "columnGap", "display", "flexDirection",
  "alignItems", "justifyContent", "textAlign", "minWidth", "minHeight", "maxWidth", "maxHeight",
  "width", "height", "overflowX", "overflowY", "whiteSpace", "textOverflow", "boxShadow", "opacity",
  "outlineWidth", "outlineColor", "position", "flex",
];

async function capture(page: Page, rootSelector: string, extra?: string) {
  return page.evaluate(
    ({ rootSel, styleKeys, extraJs }) => {
      const round = (n: number) => Math.round(n * 10) / 10;
      const styles = (el: Element) => {
        const cs = getComputedStyle(el);
        const out: Record<string, string> = {};
        for (const k of styleKeys) out[k] = (cs as unknown as Record<string, string>)[k] ?? "";
        if (cs.borderTopStyle === "none" && cs.borderTopWidth !== "0px") out.borderTopWidth = "0px(none)";
        return out;
      };
      const box = (el: Element) => {
        const r = el.getBoundingClientRect();
        return [round(r.x), round(r.y), round(r.width), round(r.height)];
      };
      const text = (el: Element, lim = 140) =>
        ((el as HTMLElement).innerText || "").replace(/\s+/g, " ").trim().slice(0, lim);
      const meta = (el: Element) => ({
        tag: el.tagName.toLowerCase(),
        cls: (el.getAttribute("class") || "").slice(0, 140),
        box: box(el),
        style: styles(el),
        text: text(el) || undefined,
      });
      const controls = (el: Element) =>
        Array.from(el.querySelectorAll("button, input, select, textarea, code, a.btn"))
          .filter((c) => {
            const r = c.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })
          .map((c) => ({
            ...meta(c),
            type: (c as HTMLInputElement).type || undefined,
            checked: (c as HTMLInputElement).checked,
            value: (c as HTMLInputElement).value || undefined,
            disabled: (c as HTMLButtonElement).disabled || (c as HTMLInputElement).disabled || undefined,
          }));
      const root = document.querySelector(rootSel);
      const data: Record<string, unknown> = {
        viewport: [window.innerWidth, window.innerHeight],
        dpr: window.devicePixelRatio,
        root: root ? { ...meta(root), scroll: [(root as HTMLElement).scrollWidth, (root as HTMLElement).clientWidth] } : null,
        children: root
          ? Array.from(root.children).map((c) => ({
              ...meta(c),
              kids: Array.from(c.children).map((k) => ({
                ...meta(k),
                kids: Array.from(k.children).map((kk) => ({
                  ...meta(kk),
                  kids: Array.from(kk.children).map((kkk) => ({ ...meta(kkk), controls: controls(kkk) })),
                  controls: controls(kk),
                })),
                controls: controls(k),
              })),
              controls: controls(c),
            }))
          : [],
      };
      if (extraJs) {
        try {
          data.extra = new Function("root", "meta", "controls", "box", "text", extraJs)(root, meta, controls, box, text);
        } catch (e) {
          data.extra = { error: String(e) };
        }
      }
      return data;
    },
    { rootSel: rootSelector, styleKeys: STYLE_KEYS, extraJs: extra }
  );
}

async function dump(dir: string, name: string, data: unknown, page: Page) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(data, null, 1), "utf8");
  const txt = await page.evaluate(() => (document.querySelector("#root") as HTMLElement)?.innerText?.slice(0, 9000) || "");
  writeFileSync(join(dir, `${name}.txt`), txt, "utf8");
}

const RAIL_JS = `
  const rail = root.querySelector('.settings-rail');
  const panels = root.querySelector('.settings-panels');
  const items = Array.from(root.querySelectorAll('.settings-rail-item')).map((el) => ({
    ...meta(el),
    active: el.classList.contains('active'),
    ariaCurrent: el.getAttribute('aria-current'),
  }));
  const tasks = Array.from(root.querySelectorAll('.settings-panel')).map((sec) => {
    const head = sec.querySelector('.settings-panel-head');
    return {
      id: sec.id,
      box: box(sec),
      style: meta(sec).style,
      head: head ? { box: box(head), style: meta(head).style, h4: meta(head.querySelector('h4')), desc: meta(head.querySelector('.settings-panel-description')) } : null,
      children: Array.from(sec.children).filter((c) => !c.classList.contains('settings-panel-head')).map((c) => ({
        ...meta(c),
        controls: controls(c),
        innerRows: Array.from(c.children).map((k) => ({ ...meta(k), controls: controls(k) })),
      })),
      firstRowBorderTop: (() => {
        const rows = Array.from(sec.querySelectorAll(':scope > .settings-setting-row'));
        return rows.length ? getComputedStyle(rows[0]).borderTopWidth + ' ' + getComputedStyle(rows[0]).borderTopColor : '';
      })(),
    };
  });
  return {
    pageHeader: (() => { const h = root.closest('.page-surface').querySelector('.page-header'); return { box: box(h), style: meta(h).style, h3: meta(h.querySelector('h3')), subtitle: meta(h.querySelector('.page-subtitle')) }; })(),
    workbench: meta(root),
    workbenchStyle: meta(root).style,
    rail: { box: box(rail), style: meta(rail).style, items },
    panels: { box: box(panels), style: meta(panels).style, scrollTop: panels.scrollTop, scrollHeight: panels.scrollHeight, clientHeight: panels.clientHeight },
    tasks,
    vars: (() => { const cs = getComputedStyle(document.documentElement); return {
      bg: cs.getPropertyValue('--bg').trim(), bg2: cs.getPropertyValue('--bg2').trim(), bg3: cs.getPropertyValue('--bg3').trim(),
      border: cs.getPropertyValue('--border').trim(), text: cs.getPropertyValue('--text').trim(),
      textDim: cs.getPropertyValue('--text-dim').trim(), textHi: cs.getPropertyValue('--text-hi').trim(),
      accent: cs.getPropertyValue('--accent').trim(), accentText: cs.getPropertyValue('--accent-text').trim(),
      green: cs.getPropertyValue('--green').trim(), yellow: cs.getPropertyValue('--yellow').trim(),
      amberH: cs.getPropertyValue('--amber-h').trim(), bgHover: cs.getPropertyValue('--bg-hover').trim(),
    }; })(),
  };
`;

test.describe.configure({ mode: "serial" });

test("row7 settings · 8 sections", async ({ page }) => {
  await installRetestBridge(page, state);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await navigate(page, "设置");
  await page.waitForTimeout(1200);
  const dir = join(OUT, "row7-settings");
  mkdirSync(dir, { recursive: true });

  // 逐节：点左栏索引 → 截图（整屏，含左栏与页头）
  const items = page.locator(".settings-rail-item");
  const n = await items.count();
  const shots: { index: number; label: string; active: string | null; scrollTop: number }[] = [];
  for (let i = 0; i < n; i += 1) {
    const label = (await items.nth(i).innerText()).trim();
    await items.nth(i).click();
    await page.waitForTimeout(450);
    await page.screenshot({ path: join(dir, `settings-0${i + 1}-${label}.png`) });
    shots.push({
      index: i,
      label,
      active: await page.locator(".settings-rail-item.active").first().innerText().catch(() => null),
      scrollTop: await page.locator(".settings-panels").evaluate((el) => (el as HTMLElement).scrollTop),
    });
  }
  // 回到顶部再整体量一遍
  await page.locator(".settings-panels").evaluate((el) => ((el as HTMLElement).scrollTop = 0));
  await items.first().click();
  // 指针移开：.settings-rail-item.active:hover 是另一档底色（0.22 / 实线 accent），
  // 不挪开量到的就不是静息激活态。
  await page.mouse.move(1274, 4);
  await page.waitForTimeout(400);
  const data = await capture(page, ".settings-page", RAIL_JS);
  (data as Record<string, unknown>).shots = shots;
  await dump(dir, "settings-rail", data, page);
  await page.screenshot({ path: join(dir, "settings-00-top.png") });
});

test("row7 settings · path rows (8 条数据位置行)", async ({ page }) => {
  await installRetestBridge(page, state);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await navigate(page, "设置");
  await page.waitForTimeout(1000);
  await page.locator(".settings-rail-item", { hasText: "数据位置" }).first().click();
  await page.waitForTimeout(600);
  await page.mouse.move(1274, 4);
  await page.waitForTimeout(300);
  const dir = join(OUT, "row7-settings");
  const data = await page.evaluate(() => {
    const round = (n: number) => Math.round(n * 10) / 10;
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return [round(r.x), round(r.y), round(r.width), round(r.height)];
    };
    const pick = (el: Element | null, keys: string[]) => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      const out: Record<string, string> = {};
      for (const k of keys) out[k] = (cs as unknown as Record<string, string>)[k] ?? "";
      return out;
    };
    const TEXT_KEYS = ["fontSize", "fontWeight", "fontFamily", "lineHeight", "color", "backgroundColor", "borderRadius", "paddingTop", "paddingLeft", "rowGap", "columnGap", "display", "alignItems", "justifyContent", "borderTopWidth", "borderTopColor", "textOverflow", "whiteSpace", "overflowX", "minWidth", "height", "width"];
    const list = document.querySelector(".settings-data-locations") as HTMLElement | null;
    const rows = Array.from(document.querySelectorAll(".settings-data-locations > .settings-setting-row"));
    return {
      listBox: list ? box(list) : null,
      listStyle: pick(list, TEXT_KEYS),
      rows: rows.map((row) => {
        const labelCell = row.querySelector(":scope > div") as HTMLElement | null;
        const strong = row.querySelector("strong");
        const path = row.querySelector(".settings-data-location-path");
        const code = row.querySelector(".settings-data-location-path code");
        const actions = row.querySelector(".settings-data-location-actions");
        return {
          box: box(row),
          rowStyle: pick(row, TEXT_KEYS),
          labelText: (strong?.textContent || "").trim(),
          labelCellBox: labelCell ? box(labelCell) : null,
          strongBox: strong ? box(strong) : null,
          strongStyle: pick(strong, TEXT_KEYS),
          pathBox: path ? box(path) : null,
          pathStyle: pick(path, TEXT_KEYS),
          codeBox: code ? box(code) : null,
          codeStyle: pick(code, TEXT_KEYS),
          codeText: (code?.textContent || "").trim(),
          codeScrollW: code?.scrollWidth ?? null,
          codeClientW: code?.clientWidth ?? null,
          actionsBox: actions ? box(actions) : null,
          actionsStyle: pick(actions, TEXT_KEYS),
          buttons: Array.from(row.querySelectorAll(".settings-data-location-actions > *")).map((b) => ({
            tag: b.tagName.toLowerCase(),
            box: box(b),
            style: pick(b, TEXT_KEYS),
            text: (b.textContent || "").trim(),
            aria: b.getAttribute("aria-label"),
            disabled: (b as HTMLButtonElement).disabled,
          })),
        };
      }),
      runtimeRow: (() => {
        const row = document.querySelector(".settings-setting-row.settings-data-root-row");
        if (!row) return null;
        return {
          box: box(row),
          codes: Array.from(row.querySelectorAll("code")).map((c) => ({ box: box(c), style: pick(c, TEXT_KEYS), text: (c.textContent || "").trim() })),
          facts: Array.from(row.querySelectorAll(".settings-data-root-facts > span")).map((s) => ({ box: box(s), style: pick(s, TEXT_KEYS), text: (s.textContent || "").trim() })),
          buttons: Array.from(row.querySelectorAll("button")).map((b) => ({ box: box(b), title: b.getAttribute("aria-label"), text: (b.textContent || "").trim(), style: pick(b, TEXT_KEYS) })),
        };
      })(),
    };
  });
  await dump(dir, "settings-path-rows", data, page);
});

test("row7 settings · data locations detail", async ({ page }) => {
  await installRetestBridge(page, state);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await navigate(page, "设置");
  await page.waitForTimeout(1200);
  await page.locator(".settings-rail-item", { hasText: "数据位置" }).first().click();
  await page.waitForTimeout(600);
  const dir = join(OUT, "row7-settings");
  const data = await capture(
    page,
    "#settings-data-locations",
    `
    const rows = Array.from(root.querySelectorAll(':scope > .settings-setting-row'));
    const list = root.querySelector('.settings-data-locations');
    return {
      section: meta(root),
      panelScroll: (() => { const p = root.closest('.settings-panels'); return { scrollTop: p.scrollTop, clientHeight: p.clientHeight }; })(),
      list: list ? meta(list) : null,
      rows: rows.map((row) => {
        const labelCell = row.querySelector(':scope > div');
        const strong = row.querySelector('strong');
        const path = row.querySelector('.settings-data-location-path');
        const code = row.querySelector('.settings-data-location-path code');
        const actions = row.querySelector('.settings-data-location-actions');
        return {
          box: box(row),
          style: meta(row).style,
          labelCellBox: labelCell ? box(labelCell) : null,
          labelCellWidth: labelCell ? box(labelCell)[2] : null,
          strong: strong ? { box: box(strong), style: meta(strong).style, text: text(strong) } : null,
          path: path ? { box: box(path), style: meta(path).style } : null,
          code: code ? { box: box(code), style: meta(code).style, text: text(code, 90), scrollW: code.scrollWidth, clientW: code.clientWidth } : null,
          actions: actions ? { box: box(actions), style: meta(actions).style, controls: controls(actions) } : null,
        };
      }),
      rootFacts: Array.from(root.querySelectorAll('.settings-data-root-facts')).map((f) => ({ box: box(f), style: meta(f).style, items: Array.from(f.children).map((c) => ({ ...meta(c), codeStyle: c.querySelector('code') ? meta(c.querySelector('code')).style : null })) })),
      copyBtn: (() => { const b = Array.from(root.querySelectorAll('button')).find((x) => x.getAttribute('aria-label')?.startsWith('复制')); return b ? { ...meta(b), aria: b.getAttribute('aria-label') } : null; })(),
      openBtn: (() => { const b = Array.from(root.querySelectorAll('button')).find((x) => x.getAttribute('aria-label')?.startsWith('在')); return b ? { ...meta(b), aria: b.getAttribute('aria-label') } : null; })(),
    };
  `
  );
  await dump(dir, "settings-datalocations", data, page);
  await page.locator("#settings-data-locations").screenshot({ path: join(dir, "settings-datalocations.png") }).catch(() => undefined);
});

test("row7 about · idle + update available", async ({ page }) => {
  await installRetestBridge(page, state);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await navigate(page, "关于");
  await page.waitForTimeout(1200);
  const dir = join(OUT, "row7-about");
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, "about-idle.png"), fullPage: true });
  const idle = await capture(
    page,
    ".about-page",
    `
    const q = (sel, parent) => { const el = (parent || root).querySelector(sel); return el ? meta(el) : null; };
    const qa = (sel, parent) => Array.from((parent || root).querySelectorAll(sel));
    return {
      header: (() => { const h = root.querySelector('.about-header'); return { ...meta(h), icon: q('.about-icon', h) || q('.about-icon-fallback', h), h2: q('h2', h), tagline: q('.about-tagline', h), version: q('.about-version', h) }; })(),
      content: q('.about-content'),
      sections: qa('.about-section').map((s) => ({
        ...meta(s),
        h3: q('h3', s),
        h3Before: (() => { const h = s.querySelector('h3'); if (!h) return null; const cs = getComputedStyle(h, '::before'); return { width: cs.width, height: cs.height, bg: cs.backgroundColor, radius: cs.borderRadius, marginRight: cs.marginRight }; })(),
        items: qa('li', s).slice(0, 8).map((li) => ({ ...meta(li), before: (() => { const cs = getComputedStyle(li, '::before'); return { content: cs.content, left: cs.left, top: cs.top, fontSize: cs.fontSize, color: cs.color }; })() })),
        paras: qa(':scope > p', s).map((p) => meta(p)),
        controls: controls(s),
      })),
      footer: q('.about-footer'),
      footerP: q('.about-footer p'),
      updateBody: q('.update-body'),
      updateSourceList: q('.update-source-list'),
      badges: qa('.badge').slice(0, 8).map((b) => ({ ...meta(b), title: b.getAttribute('title') })),
      feedbackEnv: q('.feedback-env'),
      rootScroll: { scrollTop: root.scrollTop, scrollHeight: root.scrollHeight, clientHeight: root.clientHeight, scrollW: root.scrollWidth, clientW: root.clientWidth },
      pageBox: box(root),
    };
  `
  );
  await dump(dir, "about-idle", idle, page);

  // 注入「有新版本」后重新检查
  setRetestUpdateCheck({
    hasUpdate: true,
    latestVersion: "1.9.3",
    currentVersion: "1.9.2",
    sourceName: "GitHub Releases",
    releaseNotes:
      "## v1.9.3\n- 设置页索引跳转限定在右侧面板内\n- 关于页更新卡补上忽略此版本\n- 修复便携版数据根解析",
    mandatory: false,
    error: "",
    platformKey: "linux-amd64",
    fileName: "confscope-linux-amd64.tar.gz",
    downloadUrl: "https://example.invalid/confscope-linux-amd64.tar.gz",
    handoff: "reveal",
    downgraded: false,
    reason: "",
  });
  const checkBtn = page.locator(".update-body button", { hasText: "检查更新" }).first();
  await checkBtn.click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: join(dir, "about-update.png"), fullPage: true });
  const upd = await capture(
    page,
    ".about-page",
    `
    const body = root.querySelector('.update-body');
    const notes = root.querySelector('.update-release-notes');
    return {
      updateBody: { box: box(body), style: meta(body).style },
      msg: (() => { const m = body.querySelector('.test-msg'); return m ? { ...meta(m), texts: Array.from(m.querySelectorAll('.test-msg-text > div, .test-msg-text')) .map((d) => ({ ...meta(d) })) } : null; })(),
      releaseNotes: notes ? { box: box(notes), style: meta(notes).style, raw: notes.textContent, scrollH: notes.scrollHeight, clientH: notes.clientHeight } : null,
      actions: Array.from(body.querySelectorAll('.update-actions')).map((a) => ({ ...meta(a), controls: controls(a) })),
      sourceList: (() => { const s = root.querySelector('.update-source-list'); return s ? { ...meta(s), badges: Array.from(s.children).map((b) => ({ ...meta(b), title: b.getAttribute('title') })) } : null; })(),
      allButtons: controls(root),
    };
  `
  );
  await dump(dir, "about-update", upd, page);
  setRetestUpdateCheck(null);
});

test("row7 startup · updated + welcome", async ({ page }) => {
  const dir = join(OUT, "row7-about");
  mkdirSync(dir, { recursive: true });
  await installRetestBridge(page, state);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(600);
  // 播种里 lastShown*Version 已等于当前版本 → 默认不弹；改成空串让「已更新」档出现
  await page.evaluate(() => {
    const raw = window.localStorage.getItem("cs.settings");
    const s = raw ? JSON.parse(raw) : {};
    s.startup = { ...(s.startup || {}), lastShownWelcomeVersion: "", lastShownChangelogVersion: "" };
    window.localStorage.setItem("cs.settings", JSON.stringify(s));
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1200);
  const dialog = page.locator(".startup-dialog");
  const kindUpdated = (await dialog.count()) > 0 ? await dialog.getAttribute("class") : null;
  if ((await dialog.count()) > 0) {
    await page.screenshot({ path: join(dir, "startup-updated.png") });
    const upd = await capture(
      page,
      ".startup-overlay",
      `
      const d = root.querySelector('.startup-dialog');
      const h2 = d.querySelector('h2');
      const list = d.querySelector('.startup-dialog-list');
      return {
        overlay: meta(root),
        dialog: meta(d),
        canvas: d.querySelector('canvas') ? meta(d.querySelector('canvas')) : null,
        body: meta(d.querySelector('.startup-dialog-body')),
        kicker: meta(d.querySelector('.startup-dialog-kicker')),
        h2: meta(h2),
        list: { box: box(list), style: meta(list).style },
        items: Array.from(list.children).map((li) => ({ ...meta(li), bullet: (() => { const cs = getComputedStyle(li, '::before'); return { w: cs.width, h: cs.height, radius: cs.borderRadius, bg: cs.backgroundColor, top: cs.top, left: cs.left }; })() })),
        actions: meta(d.querySelector('.startup-dialog-actions')),
        button: meta(d.querySelector('.startup-dialog-actions button')),
        kind: d.className,
      };
    `
    );
    await dump(dir, "startup-updated", { kindAtLoad: kindUpdated, ...(upd as object) }, page);
  } else {
    writeFileSync(join(dir, "startup-updated-missing.txt"), "no .startup-dialog after reload", "utf8");
  }

  // welcome 档：清掉 cs.* 键（保留 bridge marker，避免重新播种）后重载
  await page.evaluate(() => {
    for (const k of Object.keys(window.localStorage)) {
      if (k.startsWith("cs.")) window.localStorage.removeItem(k);
    }
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1200);
  const kindWelcome = (await dialog.count()) > 0 ? await dialog.getAttribute("class") : null;
  if ((await dialog.count()) > 0) {
    await page.screenshot({ path: join(dir, "startup-welcome.png") });
    const wel = await page.evaluate(() => {
      const round = (n: number) => Math.round(n * 10) / 10;
      const styleOf = (el: Element) => {
        const cs = getComputedStyle(el);
        const out: Record<string, string> = {};
        for (const k of ["fontSize", "fontWeight", "lineHeight", "color", "backgroundColor", "backgroundImage", "borderRadius", "borderTopWidth", "borderTopColor", "paddingTop", "paddingLeft", "marginTop", "marginBottom", "rowGap", "columnGap", "display", "flexDirection", "letterSpacing", "boxShadow", "width", "height", "textTransform"]) out[k] = (cs as unknown as Record<string, string>)[k] ?? "";
        return out;
      };
      const box = (el: Element) => { const r = el.getBoundingClientRect(); return [round(r.x), round(r.y), round(r.width), round(r.height)]; };
      const d = document.querySelector(".startup-dialog") as HTMLElement;
      const list = d.querySelector(".startup-dialog-list") as HTMLElement;
      const h2 = d.querySelector("h2") as HTMLElement;
      return {
        viewport: [window.innerWidth, window.innerHeight],
        overlay: { box: box(document.querySelector(".startup-overlay") as Element), style: styleOf(document.querySelector(".startup-overlay") as Element), backdropFilter: getComputedStyle(document.querySelector(".startup-overlay") as Element).backdropFilter },
        dialog: { box: box(d), style: styleOf(d), cls: d.className },
        canvas: d.querySelector("canvas") ? { box: box(d.querySelector("canvas") as Element), style: styleOf(d.querySelector("canvas") as Element) } : null,
        body: { box: box(d.querySelector(".startup-dialog-body") as Element), style: styleOf(d.querySelector(".startup-dialog-body") as Element) },
        kicker: { box: box(d.querySelector(".startup-dialog-kicker") as Element), style: styleOf(d.querySelector(".startup-dialog-kicker") as Element), text: (d.querySelector(".startup-dialog-kicker") as HTMLElement).innerText },
        h2: { box: box(h2), style: styleOf(h2), text: h2.innerText },
        list: { box: box(list), style: styleOf(list) },
        items: Array.from(list.children).map((li) => ({
          box: box(li),
          style: styleOf(li),
          text: (li as HTMLElement).innerText,
          bullet: (() => { const cs = getComputedStyle(li, "::before"); return { w: cs.width, h: cs.height, radius: cs.borderRadius, bg: cs.backgroundColor, top: cs.top, left: cs.left }; })(),
        })),
        actions: { box: box(d.querySelector(".startup-dialog-actions") as Element), style: styleOf(d.querySelector(".startup-dialog-actions") as Element) },
        button: { box: box(d.querySelector(".startup-dialog-actions button") as Element), style: styleOf(d.querySelector(".startup-dialog-actions button") as Element), text: (d.querySelector(".startup-dialog-actions button") as HTMLElement).innerText },
        innerText: (d as HTMLElement).innerText,
      };
    });
    await dump(dir, "startup-welcome", { kindAtLoad: kindWelcome, ...(wel as object) }, page);
  } else {
    writeFileSync(join(dir, "startup-welcome-missing.txt"), "no .startup-dialog after clearing cs.*", "utf8");
  }
});
