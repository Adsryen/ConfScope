// 快照列表排序：按快照真实创建时间（createdAt）比较，不依赖后端返回顺序。
import type { Snapshot } from "../api/snapshot";

/** 快照列表的展示顺序。 */
export type SnapshotSortOrder = "newest" | "oldest";

/**
 * 取快照可比较的时间戳（毫秒）。Go 侧 createdAt 是 RFC3339 字符串（带时区偏移），
 * 导入/旧数据里也可能是 ISO 8601；空值、非法字符串、NaN 一律返回 null。
 */
export function snapshotTimestamp(snapshot: Pick<Snapshot, "createdAt">): number | null {
  const raw = typeof snapshot?.createdAt === "string" ? snapshot.createdAt.trim() : "";
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 按 createdAt 排序并返回新数组（不修改入参、不修改快照对象）。
 * - newest：时间戳降序（最新在前）；oldest：升序（最早在前）。
 * - 缺失/非法时间戳不参与比较，两种顺序下都沉到末尾。
 * - 时间相同（或都非法）时保持输入中的相对顺序（稳定排序）。
 */
export function sortSnapshots<T extends Pick<Snapshot, "createdAt">>(snapshots: readonly T[], order: SnapshotSortOrder): T[] {
  const direction = order === "oldest" ? 1 : -1;
  return snapshots
    .map((snapshot, index) => ({ snapshot, index, time: snapshotTimestamp(snapshot) }))
    .sort((a, b) => {
      if (a.time === null || b.time === null) {
        if (a.time === null && b.time === null) return a.index - b.index;
        return a.time === null ? 1 : -1;
      }
      if (a.time !== b.time) return (a.time - b.time) * direction;
      return a.index - b.index;
    })
    .map((entry) => entry.snapshot);
}
