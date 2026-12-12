// MCP 服务「可访问的连接」批量选择的口径。
//
// 三条规则收在这里而不是组件里，是因为它们全是「作用范围」的判断，
// 一旦和渲染混在一起就只能靠点界面验证：
//   1. 批量操作只作用于**当前过滤出来的这些**（用户先搜「测试」再点全选，
//      意图是这几条都勾上，不是把没显示的也一起勾）；
//   2. 结果顺序稳定：先保留原有顺序，再加新勾的（界面按连接顺序渲染，跳来跳去很难认）；
//   3. 去重，且丢掉已经不存在于连接列表里的陈旧 id。

function dedupe(ids: string[]): string[] {
  return [...new Set(ids)];
}

/** 全选可见：把可见的追加到已选后面（已有的不动）。 */
export function selectAllVisible(allowed: string[], visible: string[]): string[] {
  return dedupe([...allowed, ...visible]);
}

/** 反选可见：可见里勾着的去掉、没勾的加上；可见范围外的一条都不动。 */
export function invertVisible(allowed: string[], visible: string[]): string[] {
  const visibleSet = new Set(visible);
  const kept = allowed.filter((id) => !visibleSet.has(id));
  const flipped = visible.filter((id) => !allowed.includes(id));
  return dedupe([...kept, ...flipped]);
}

/** 取消可见：只从已选里移除可见的，其余保持原样。 */
export function clearVisible(allowed: string[], visible: string[]): string[] {
  const visibleSet = new Set(visible);
  return allowed.filter((id) => !visibleSet.has(id));
}

/** 落盘前统一收口：去重、丢陈旧 id、保持已选顺序。 */
export function normalizeAllowed(allowed: string[], known: Iterable<string>): string[] {
  const knownSet = new Set(known);
  return dedupe(allowed).filter((id) => knownSet.has(id));
}