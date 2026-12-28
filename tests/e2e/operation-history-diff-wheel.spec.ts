import { expect, test, type Page } from "@playwright/test";

/**
 * 真浏览器回归：操作历史「本次改动」里，鼠标停在长 diff 内容区内部滚轮就能滚文件内容。
 *
 * 原缺陷：`.udiff` 有 `overflow:auto; overscroll-behavior:contain`，却放在 auto-height 的
 * `.history-change-body` 里被撑成全文高度（scrollHeight === clientHeight），内层滚不动，
 * 滚轮又被 contain 吞掉 ⇒ 外层 `.history-detail-panel` 也不动，必须把鼠标移到 diff 外面才能滚。
 *
 * 不依赖 Nacos/retest 容器：直接把一条带长文本的计划与操作记录播进 localStorage（纯 web 模式，
 * 主数据文档绑定缺席时前端走 localStorage 缓存），只验证本页的滚动布局与真实 wheel 事件。
 */

function makeRecord(id: string, ts: string, planId: string, dataId: string, before: string, after: string, trailing?: string) {
  const ref = {
    provider: "nacos",
    connectionId: "conn-b",
    namespace: "public",
    group: "DEFAULT_GROUP",
    dataId,
    key: "__document",
  };
  const snap = (text: string, fp: string) => ({
    exists: true,
    value: text,
    valueType: "text",
    format: "YAML",
    parseStatus: "ok",
    content: text,
    fingerprint: fp,
  });
  const plan = {
    schemaVersion: 1,
    id: planId,
    createdAt: ts,
    scope: "config",
    source: {
      envId: "conn-a",
      label: "Dev / public",
      provider: "nacos",
      connectionId: "conn-a",
      connectionName: "Dev Nacos",
      namespace: "public",
    },
    target: {
      envId: "conn-b",
      label: "Prod / public",
      provider: "nacos",
      connectionId: "conn-b",
      connectionName: "Prod Nacos",
      namespace: "public",
    },
    inputSummary: {
      sourceType: "diff",
      scope: "config",
      sourceLabel: "Dev / public",
      targetLabel: "Prod / public",
      selectedCount: 1,
    },
    items: [
      {
        id: `nacos|conn-b|public|DEFAULT_GROUP|${dataId}|__document`,
        ref,
        targetRef: ref,
        sourceValue: snap(after, "fp-source"),
        targetValue: snap(before, "fp-target"),
        afterValue: snap(after, "fp-after"),
        action: "overwrite",
        blocked: false,
        sourceFingerprint: "fp-source",
        targetFingerprint: "fp-target",
      },
    ],
    summary: { total: 1, create: 0, overwrite: 1, delete: 0, skip: 0, parse_error: 0, blocked: 0 },
  };
  const record: Record<string, unknown> = {
    id,
    type: "apply",
    result: "success",
    timestamp: ts,
    connectionId: "conn-b",
    connectionName: "Prod Nacos",
    namespace: "public",
    group: "DEFAULT_GROUP",
    dataId,
    planId,
    scopeIsWritten: true,
    appliedLocations: [ref],
    rollbackable: false,
    rollbackReason: "operationHistory.rollbackApplyRequiresPlan",
  };
  if (trailing) {
    // 让外层详情列在 diff 之后还有滚动余量（验证到边界/短内容后接力滚外层）
    record.content = trailing;
    record.error = trailing.replace(/content-/g, "error-");
  }
  return { plan, record };
}

const longBefore = Array.from({ length: 220 }, (_, i) => `key${String(i).padStart(3, "0")}: old-value-${i}`).join("\n");
const longAfter = Array.from({ length: 220 }, (_, i) => `key${String(i).padStart(3, "0")}: new-value-${i}`).join("\n");
const trailing = Array.from({ length: 12 }, (_, i) => `content-${i}: ${"x".repeat(120)}`).join("\n");
const longRec = makeRecord("rec-long", "2026-12-25T10:05:00.000Z", "plan-long", "long-diff.yaml", longBefore, longAfter, trailing);
const shortRec = makeRecord(
  "rec-short",
  "2026-12-25T09:05:00.000Z",
  "plan-short",
  "short-diff.yaml",
  "a: 1\nb: 2\nc: 3",
  "a: 1\nb: 22\nc: 3",
  trailing
);
const connA = {
  id: "conn-a",
  name: "Dev Nacos",
  projectName: "Demo",
  environmentName: "Development",
  sourceName: "Dev Nacos",
  sourceType: "nacos",
  provider: "nacos",
  distribution: "opensource",
  authType: "none",
  baseUrl: "http://127.0.0.1:19848/nacos",
  username: "",
  password: "",
  defaultNamespace: "public",
  defaultGroup: "DEFAULT_GROUP",
};
const storage: Record<string, string> = {
  locale: "zh-CN",
  "cs.settings": JSON.stringify({
    proxy: { httpProxy: "", httpsProxy: "", noProxy: "127.0.0.1,localhost" },
    update: { skipVersion: "", lastCheckAt: "2026-08-28T00:00:00.000Z", lastSeenVersion: "1.9.2" },
    compare: { sortConnections: true, sortNamespaces: true },
    startup: { lastOpenedVersion: "1.9.2", lastShownWelcomeVersion: "1.9.2", lastShownChangelogVersion: "1.9.2" },
  }),
  "cs.ui": JSON.stringify({ connId: "conn-a", mode: "history", sidebarCollapsed: false }),
  "cs.connections": JSON.stringify([connA]),
  "cs.sshProfiles": JSON.stringify([]),
  "cs.operationHistory": JSON.stringify([longRec.record, shortRec.record]),
  "cs.applyPlans": JSON.stringify([longRec.plan, shortRec.plan]),
  "cs.applyVerifications": JSON.stringify([]),
  "cs.diffViewPreferences": JSON.stringify({}),
};

interface Reading {
  outer: number;
  outerRoom: number;
  inner: number;
  innerRoom: number;
  innerHeight: number;
}

const read = (page: Page): Promise<Reading> =>
  page.evaluate(() => {
    const outer = document.querySelector(".history-detail-panel") as HTMLElement;
    const inner = document.querySelector(".history-change-body .udiff") as HTMLElement;
    return {
      outer: Math.round(outer.scrollTop),
      outerRoom: Math.round(outer.scrollHeight - outer.clientHeight),
      inner: Math.round(inner.scrollTop),
      innerRoom: Math.round(inner.scrollHeight - inner.clientHeight),
      innerHeight: Math.round(inner.getBoundingClientRect().height),
    };
  });

/** 把指针放到 `.udiff` 内部（并确认 elementFromPoint 真的落在 .udiff 正文上）。 */
async function pointInsideDiff(page: Page): Promise<{ x: number; y: number }> {
  const box = await page.locator(".history-change-body .udiff").boundingBox();
  expect(box, "找不到可见的 .udiff 容器").not.toBeNull();
  const x = Math.round(box!.x + box!.width / 2);
  const y = Math.round(box!.y + Math.min(box!.height / 2, 80));
  const hit = await page.evaluate(
    ([px, py]) => {
      const el = document.elementFromPoint(px, py);
      return !!el && !!el.closest(".udiff");
    },
    [x, y]
  );
  expect(hit, `落点 (${x},${y}) 不在 .udiff 内部，探针无效`).toBe(true);
  await page.mouse.move(x, y);
  await page.waitForTimeout(80);
  return { x, y };
}

async function wheelInsideDiff(page: Page, deltaY: number): Promise<void> {
  await pointInsideDiff(page);
  await page.mouse.wheel(0, deltaY);
  await page.waitForTimeout(350);
}

async function dismissStartupOverlay(page: Page): Promise<void> {
  const overlay = page.locator(".startup-overlay");
  if ((await overlay.count()) === 0) return;
  await overlay.waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
  const btn = overlay.locator("button").first();
  if ((await btn.count()) > 0) await btn.click({ timeout: 5_000 }).catch(() => undefined);
  await overlay.waitFor({ state: "detached", timeout: 3_000 }).catch(() => undefined);
}

async function openRecord(page: Page, nth: number): Promise<void> {
  const rec = page.locator(".op-history-item").nth(nth);
  await expect(rec).toBeVisible({ timeout: 30_000 });
  if (!((await rec.getAttribute("class")) ?? "").split(/\s+/).includes("active")) {
    await rec.click();
    await page.waitForTimeout(400);
  }
  const item = page.locator(".history-change-item").first();
  await expect(item).toBeVisible({ timeout: 15_000 });
  if ((await item.getAttribute("aria-expanded")) !== "true") {
    await item.click();
    await page.waitForTimeout(400);
  }
  await expect(page.locator(".history-change-body .udiff")).toBeVisible({ timeout: 15_000 });
  // 先把外层详情列滚到能看见 diff 的位置（用户实际路径）
  await page.evaluate(() => {
    const panel = document.querySelector(".history-detail-panel") as HTMLElement;
    const udiff = document.querySelector(".history-change-body .udiff") as HTMLElement;
    panel.scrollTop = udiff.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop - 120;
  });
  await page.waitForTimeout(300);
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript((items) => {
    for (const [key, value] of Object.entries(items)) window.localStorage.setItem(key, value);
  }, storage);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await expect(page.locator(".op-history-item").first()).toBeVisible({ timeout: 30_000 });
  await dismissStartupOverlay(page);
});

test("长 diff：正文内滚轮直接滚 .udiff；到边界接力外层；向上/短内容不死区", async ({ page }) => {
  await openRecord(page, 0);
  const initial = await read(page);
  expect(initial.innerRoom, "长文件必须给 .udiff 留出真实可滚余量").toBeGreaterThan(1000);
  expect(initial.innerHeight, "内层高度必须被视口封顶，而不是摊成全文高度").toBeLessThanOrEqual(480);
  expect(initial.inner, "起点应在 diff 顶部").toBe(0);

  const outerBeforeInnerWheel = initial.outer;
  await wheelInsideDiff(page, 240);
  const afterDown = await read(page);
  expect(afterDown.inner, "鼠标停在长 diff 内部向下滚，内层 scrollTop 必须实际变化").toBeGreaterThanOrEqual(200);
  expect(afterDown.outer, "内层还有余量时外层不该跟着滚").toBe(outerBeforeInnerWheel);

  await wheelInsideDiff(page, -120);
  const afterUp = await read(page);
  expect(afterUp.inner, "向上滚同样要落在内层，且数值下降").toBeLessThan(afterDown.inner);
  expect(afterUp.outer).toBe(outerBeforeInnerWheel);

  // 行号 gutter 与正文在同一行网格里同步滚动：偏移差恒为 0
  const rowDelta = await page.evaluate(() => {
    const udiff = document.querySelector(".history-change-body .udiff") as HTMLElement;
    const box = udiff.getBoundingClientRect();
    for (const row of Array.from(udiff.querySelectorAll(".udiff-row"))) {
      const r = row.getBoundingClientRect();
      if (r.top >= box.top + 4 && r.bottom <= box.bottom - 4) {
        const g = row.querySelector(".udiff-gutter")!.getBoundingClientRect();
        const t = row.querySelector(".udiff-text")!.getBoundingClientRect();
        return Math.round(Math.abs(t.top - g.top));
      }
    }
    return null;
  });
  expect(rowDelta, "滚动后找不到完整可见行").not.toBeNull();
  expect(rowDelta, "行号与代码正文滚动后必须保持同一水平线").toBeLessThanOrEqual(1);

  // 内层滚到底：继续向下滚 → 外层详情列接力滚动，内层停在底部不回跳
  await wheelInsideDiff(page, 99_999);
  const atBottom = await read(page);
  expect(atBottom.inner, "一次大剂量滚轮应把内层滚到最大偏移").toBe(atBottom.innerRoom);
  expect(atBottom.outerRoom, "外层详情列在 diff 之后还要有滚动余量（测试夹具前提）").toBeGreaterThan(100);
  await wheelInsideDiff(page, 200);
  const afterRelay = await read(page);
  expect(afterRelay.inner, "内层到边界后不许跳回顶部").toBe(atBottom.innerRoom);
  expect(afterRelay.outer, "内层到边界后继续滚，滚轮要接力滚外层详情列").toBeGreaterThan(atBottom.outer);

  // 再向上：内层从底部往上仍有余量 → 恢复原生滚内层，外层不动
  const outerBeforeUp = afterRelay.outer;
  await wheelInsideDiff(page, -120);
  const afterUpAgain = await read(page);
  expect(afterUpAgain.inner, "到边界后向上滚，内层应能重新向下减").toBeLessThan(atBottom.innerRoom);
  expect(afterUpAgain.outer, "内层还有余量时向上不许带着外层动").toBe(outerBeforeUp);
});

test("短 diff：不产生多余纵向滚动条，滚轮压在短 diff 上也能滚外层详情列", async ({ page }) => {
  await openRecord(page, 1);
  const initial = await read(page);
  expect(initial.innerRoom, "短内容不许在 .udiff 里攒出多余滚动余量/滚动条").toBeLessThanOrEqual(1);
  expect(initial.inner, "短内容不应有内层滚动偏移").toBe(0);
  expect(initial.outerRoom, "短 diff 记录的外层详情列要有滚动余量（测试夹具前提）").toBeGreaterThan(100);

  await wheelInsideDiff(page, 160);
  const after = await read(page);
  expect(after.inner).toBe(0);
  expect(after.outer, "短 diff 不能把滚轮吞掉：外层详情列必须实际滚动").toBeGreaterThan(initial.outer);
});
