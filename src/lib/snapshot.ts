// 快照工具库
import type { Snapshot, ConfigSnapshot } from "../api/snapshot";
import { formatDateTime } from "./formatDateTime";

/** 快照统计信息 */
export interface SnapshotStats {
  totalConfigs: number;
  totalGroups: number;
  totalNamespaces: number;
  latestUpdateTime: string | null;
}

/** 获取快照统计 */
export function getSnapshotStats(snapshot: Snapshot): SnapshotStats {
  const groups = new Set<string>();
  const namespaces = new Set<string>();
  let latestUpdateTime: string | null = null;

  // configs 可能是 null：WebDAV 导入或早期测试留下的快照 metadata 里就是 null
  // （真机实测：一个 restore_test 目录把整页「备份」打成崩溃屏）。
  // 统计口径按「没读到配置」处理，不能让一条坏记录炸掉整页。
  const configs = snapshot.configs ?? [];

  configs.forEach((cfg) => {
    groups.add(cfg.group);
    if (snapshot.source?.namespace) {
      namespaces.add(snapshot.source.namespace);
    }
    if (cfg.updateTime && (!latestUpdateTime || cfg.updateTime > latestUpdateTime)) {
      latestUpdateTime = cfg.updateTime;
    }
  });

  return {
    totalConfigs: configs.length,
    totalGroups: groups.size,
    totalNamespaces: namespaces.size,
    latestUpdateTime,
  };
}

/** 格式化快照名称 */
export function formatSnapshotName(snapshot: Snapshot): string {
  return snapshot.name || snapshot.id;
}

/** 格式化时间：列表只要分钟精度，显示口径统一收在 lib/formatDateTime（轮11 R41） */
export function formatTime(time: string | Date): string {
  return formatDateTime(time, { seconds: false });
}

/** 比较两个快照的差异 */
export function compareSnapshots(
  left: Snapshot,
  right: Snapshot
): Array<{
  dataId: string;
  group: string;
  leftContent: string;
  rightContent: string;
  diffType: "added" | "deleted" | "modified" | "unchanged";
}> {
  const leftMap = new Map<string, ConfigSnapshot>();
  const rightMap = new Map<string, ConfigSnapshot>();

  left.configs.forEach((cfg) => {
    const key = `${cfg.group}/${cfg.dataId}`;
    leftMap.set(key, cfg);
  });

  right.configs.forEach((cfg) => {
    const key = `${cfg.group}/${cfg.dataId}`;
    rightMap.set(key, cfg);
  });

  const allKeys = new Set([...leftMap.keys(), ...rightMap.keys()]);
  const diffs: Array<{
    dataId: string;
    group: string;
    leftContent: string;
    rightContent: string;
    diffType: "added" | "deleted" | "modified" | "unchanged";
  }> = [];

  allKeys.forEach((key) => {
    const leftCfg = leftMap.get(key);
    const rightCfg = rightMap.get(key);
    const [group, dataId] = key.split("/");

    if (!leftCfg && rightCfg) {
      diffs.push({
        dataId,
        group,
        leftContent: "",
        rightContent: rightCfg.content,
        diffType: "added",
      });
    } else if (leftCfg && !rightCfg) {
      diffs.push({
        dataId,
        group,
        leftContent: leftCfg.content,
        rightContent: "",
        diffType: "deleted",
      });
    } else if (leftCfg && rightCfg) {
      const diffType = leftCfg.content === rightCfg.content ? "unchanged" : "modified";
      diffs.push({
        dataId,
        group,
        leftContent: leftCfg.content,
        rightContent: rightCfg.content,
        diffType,
      });
    }
  });

  return diffs.sort((a, b) => a.dataId.localeCompare(b.dataId));
}
