import { useEffect, type RefObject } from "react";
import { chainWheelToScrollableAncestor } from "./wheelScroll";

/**
 * 给一块「自己有界、自己会滚」的正文装边界接力：内层在当前方向还有余量时完全不接管（原生滚），
 * 内层已经到边界、或者内容短到没有溢出时，把这一格滚轮交给最近一个还能滚的祖先。
 *
 * 只给嵌在可滚详情列里的那种宿主打开（操作历史「本次改动」的 UnifiedDiff）：宿主外层 `.data-detail`
 * 自己会滚，`.udiff` 的 `overscroll-behavior: contain` 原本会在短内容/边界处把滚轮吞掉。
 * 换算、夹界和「谁还能滚」的判断都在 wheelScroll.ts，那一份实现不在这里复制；
 * 页面级兜底解析器（useWheelColumnResolver）的 passive:false 注册也只留在它自己那一处。
 */
export function useWheelBoundaryChain(containerRef: RefObject<HTMLElement | null>, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (event.defaultPrevented) return;
      chainWheelToScrollableAncestor(event, el);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [containerRef, enabled]);
}
