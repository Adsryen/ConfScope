/**
 * @vitest-environment jsdom
 *
 * 操作历史「本次改动」的滚轮回归（UnifiedDiff + 外层可滚详情列）。
 *
 * 根因（真机 Chromium 复现）：`.udiff` 声明了 `overflow: auto` + `overscroll-behavior: contain`，
 * 但「本次改动」把它放在 auto-height 的 `.history-change-body` 里，没有高度上限 ⇒ 内层被撑成全文
 * 高度（scrollHeight === clientHeight），根本滚不动；滚轮压在正文上被 contain 吞掉，外层
 * `.history-detail-panel` 也不动，只能把鼠标移到 diff 外面才能滚详情。修法有两条腿：
 * 1) 样式给 `.history-change-body .udiff` 一个有界高度（长文件成为真正的内层滚动容器，
 *    原生滚动/惯性/行号同步都留给浏览器；见 tests/ux/historyChangeDiffWheelScrollable.test.ts）；
 * 2) 内层到边界或短内容没有溢出时，由 `useWheelBoundaryChain` 把这一格滚轮接力给最近的可滚祖先
 *    （本文件钉接力行为；内层有余量时绝不 preventDefault，那条原生路径由 tests/e2e 的真浏览器用例钉）。
 */
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../i18n";
import { render } from "../test/react";
import UnifiedDiff from "./UnifiedDiff";

const LONG_OLD = Array.from({ length: 40 }, (_, i) => `key${i}: old-${i}`).join("\n");
const LONG_NEW = Array.from({ length: 40 }, (_, i) => `key${i}: new-${i}`).join("\n");
const SHORT_OLD = "a: 1\nb: 2\nc: 3";
const SHORT_NEW = "a: 1\nb: 22\nc: 3";

interface ScrollSetup {
  scrollHeight: number;
  clientHeight: number;
  top?: number;
}

/** jsdom 没有布局：给一块元素装可写的 scrollTop 与两个高度（夹界与真实浏览器一致）。 */
function installScrollMetrics(el: HTMLElement, { scrollHeight, clientHeight, top = 0 }: ScrollSetup): void {
  let current = top;
  const max = Math.max(0, scrollHeight - clientHeight);
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => current,
    set: (value: number) => {
      current = Math.min(max, Math.max(0, value));
    },
  });
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => scrollHeight });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => clientHeight });
}

function renderInScrollHost({
  wheelBoundaryChain,
  oldText = LONG_OLD,
  newText = LONG_NEW,
}: {
  wheelBoundaryChain?: boolean;
  oldText?: string;
  newText?: string;
} = {}) {
  const view = render(
    <I18nProvider>
      <div className="data-detail history-detail-panel" data-testid="host">
        <div className="history-change-body">
          <UnifiedDiff oldText={oldText} newText={newText} format="YAML" wheelBoundaryChain={wheelBoundaryChain} />
        </div>
      </div>
    </I18nProvider>
  );
  const host = view.getByTestId("host");
  host.style.overflowY = "auto";
  const udiff = view.container.querySelector(".udiff") as HTMLElement;
  expect(udiff, "读不到 .udiff 滚动面").not.toBeNull();
  return { view, host, udiff };
}

/** 在正文文本节点上发一格真滚轮（冒泡经过 .udiff 上的原生监听）。 */
function wheelOnText(udiff: HTMLElement, deltaY: number): WheelEvent {
  const text = udiff.querySelector(".udiff-text") as HTMLElement;
  expect(text, "diff 正文节点不存在").not.toBeNull();
  const event = new WheelEvent("wheel", { cancelable: true, bubbles: true, deltaY, deltaMode: 0 });
  act(() => {
    text.dispatchEvent(event);
  });
  return event;
}

describe("UnifiedDiff 嵌在可滚详情列里的滚轮接力（操作历史「本次改动」）", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("locale", "zh-CN");
  });

  afterEach(() => {
    cleanup();
  });

  it("内层还有余量：不抢原生（不取消默认动作、不写外层），让浏览器自己滚 .udiff", () => {
    const { host, udiff } = renderInScrollHost({ wheelBoundaryChain: true });
    installScrollMetrics(udiff, { scrollHeight: 600, clientHeight: 100, top: 0 });
    installScrollMetrics(host, { scrollHeight: 600, clientHeight: 100, top: 0 });

    const event = wheelOnText(udiff, 120);
    expect(event.defaultPrevented, "内层还能滚时接力器不许 preventDefault").toBe(false);
    expect(host.scrollTop, "内层还有余量时外层不许跟着动").toBe(0);
  });

  it("内层滚到底继续向下：接力滚外层，内层停在底部不回跳；再向上恢复交给原生", () => {
    const { host, udiff } = renderInScrollHost({ wheelBoundaryChain: true });
    installScrollMetrics(udiff, { scrollHeight: 600, clientHeight: 100, top: 500 });
    installScrollMetrics(host, { scrollHeight: 800, clientHeight: 100, top: 0 });

    const down = wheelOnText(udiff, 120);
    expect(down.defaultPrevented, "到边界后必须由接力器接管，否则外层收不到这一格").toBe(true);
    expect(udiff.scrollTop, "内层停在最大偏移，不许跳回 0").toBe(500);
    expect(host.scrollTop, "外层详情列要真的往下滚").toBe(120);

    const up = wheelOnText(udiff, -50);
    expect(up.defaultPrevented, "向上时内层还有余量，应交给原生滚内层").toBe(false);
    expect(host.scrollTop, "内层能滚时外层不许跟着动").toBe(120);
  });

  it("短内容（内层没有溢出、不产生滚动条）：滚轮直接滚外层，不许变成死区", () => {
    const { host, udiff } = renderInScrollHost({
      wheelBoundaryChain: true,
      oldText: SHORT_OLD,
      newText: SHORT_NEW,
    });
    installScrollMetrics(udiff, { scrollHeight: 100, clientHeight: 100, top: 0 });
    installScrollMetrics(host, { scrollHeight: 800, clientHeight: 100, top: 0 });
    expect(udiff.scrollHeight - udiff.clientHeight, "短 diff 的 .udiff 不许有多余的纵向滚动余量").toBe(0);

    const down = wheelOnText(udiff, 120);
    expect(down.defaultPrevented).toBe(true);
    expect(udiff.scrollTop).toBe(0);
    expect(host.scrollTop, "滚轮压在短 diff 上也要能滚外层详情列").toBe(120);
  });

  it("内层在顶部继续向上：接力滚外层且夹在 0", () => {
    const { host, udiff } = renderInScrollHost({ wheelBoundaryChain: true });
    installScrollMetrics(udiff, { scrollHeight: 600, clientHeight: 100, top: 0 });
    installScrollMetrics(host, { scrollHeight: 800, clientHeight: 100, top: 200 });

    const up = wheelOnText(udiff, -50);
    expect(up.defaultPrevented).toBe(true);
    expect(host.scrollTop).toBe(150);
  });

  it("没开 wheelBoundaryChain 的宿主保持原样：不代写外层（历史版本页等整块正文不受影响）", () => {
    const { host, udiff } = renderInScrollHost({ wheelBoundaryChain: false });
    installScrollMetrics(udiff, { scrollHeight: 600, clientHeight: 100, top: 500 });
    installScrollMetrics(host, { scrollHeight: 800, clientHeight: 100, top: 0 });

    const down = wheelOnText(udiff, 120);
    expect(down.defaultPrevented).toBe(false);
    expect(host.scrollTop).toBe(0);
    expect(udiff.scrollTop).toBe(500);
  });
});
