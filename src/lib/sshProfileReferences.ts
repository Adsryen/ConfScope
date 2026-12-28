import {
  loadConnections,
  updateConnection,
  type Connection,
  type UpdateConnectionOptions,
} from "../store/connections";
import { deleteSSHProfile, loadSSHProfiles, type SSHProfile } from "../store/sshProfiles";
import { deleteLargeStoredSecret, type LargeSecretPointer } from "./credentialSecrets";

export type SSHProfileReferenceAction = "cancel" | "switch";

export type SSHProfileReferenceErrorCode =
  | "profileNotFound"
  | "targetNotFound"
  | "targetCurrent"
  | "updateFailed"
  | "deleteFailed";

/**
 * 引用处理失败。错误码由界面翻译，底层异常只是数据，不把日志原文直接当主文案。
 * rollbackFailures 记录回滚时仍未能恢复的连接数，便于界面明确告知残留风险。
 */
export class SSHProfileReferenceError extends Error {
  readonly code: SSHProfileReferenceErrorCode;
  readonly detail: unknown;
  readonly rollbackFailures: number;

  constructor(code: SSHProfileReferenceErrorCode, detail?: unknown, rollbackFailures = 0) {
    super(code);
    this.name = "SSHProfileReferenceError";
    this.code = code;
    this.detail = detail;
    this.rollbackFailures = rollbackFailures;
  }
}

export interface SSHProfileReferenceDeps {
  loadConnections?: () => Connection[];
  loadSSHProfiles?: () => SSHProfile[];
  updateConnection?: (
    id: string,
    patch: Partial<Omit<Connection, "id">>,
    options?: UpdateConnectionOptions
  ) => Connection[];
  deleteSSHProfile?: (id: string) => SSHProfile[];
  deleteConnectionSecret?: (pointer: LargeSecretPointer) => Promise<void>;
}

export type SSHProfileReferenceResult =
  | { action: "deleted"; affectedCount: 0; connections: Connection[] }
  | { action: "cancel"; affectedCount: number; connections: Connection[] }
  | {
      action: "switch";
      affectedCount: number;
      targetProfileId: string;
      targetName: string;
      connections: Connection[];
    };

export interface ResolveSSHProfileReferencesInput {
  profileId: string;
  action: SSHProfileReferenceAction;
  targetProfileId?: string;
  deps?: SSHProfileReferenceDeps;
}

function snapshotConnection(conn: Connection): Connection {
  return {
    ...conn,
    sshConfig: conn.sshConfig ? { ...conn.sshConfig } : undefined,
    sshSecretRefs: conn.sshSecretRefs ? { ...conn.sshSecretRefs } : undefined,
  };
}

function sameInlineTunnel(a: Connection, b: Connection): boolean {
  return JSON.stringify(a.sshConfig ?? null) === JSON.stringify(b.sshConfig ?? null)
    && JSON.stringify(a.sshSecretRefs ?? null) === JSON.stringify(b.sshSecretRefs ?? null);
}

/**
 * 尽力把已经写入的连接恢复到操作前的 SSH 字段。其它字段从未被 patch，不参与回滚。
 * 返回未能确认恢复的连接数。
 */
function rollbackConnections(
  touched: Connection[],
  update: NonNullable<SSHProfileReferenceDeps["updateConnection"]>
): number {
  let failures = 0;
  for (const original of [...touched].reverse()) {
    try {
      const list = update(original.id, {
        sshProfileId: original.sshProfileId,
        sshConfig: original.sshConfig,
        sshSecretRefs: original.sshSecretRefs,
      });
      const restored = list.find((conn) => conn.id === original.id);
      if (!restored || restored.sshProfileId !== original.sshProfileId || !sameInlineTunnel(restored, original)) {
        failures += 1;
      }
    } catch {
      failures += 1;
    }
  }
  return failures;
}

/**
 * 内联大凭据清理沿用 store 的约定：删除连接/档案后异步尽力清理，单项失败不阻断流程。
 * 只在连接更新与档案删除都成功后调用，避免回滚时误删仍被引用的凭据。
 */
function purgeInlineConnectionSSHSecrets(
  originals: Connection[],
  remove: (pointer: LargeSecretPointer) => Promise<void>
): void {
  const pointers: LargeSecretPointer[] = [];
  for (const original of originals) {
    if (!original.sshSecretRefs) continue;
    for (const pointer of Object.values(original.sshSecretRefs)) {
      if (pointer) pointers.push(pointer);
    }
  }
  if (pointers.length === 0) return;
  void (async () => {
    for (const pointer of pointers) {
      try {
        await remove(pointer);
      } catch {
        // 系统凭据库条目已无法使用也不把已成功的取消/切换回退成失败。
      }
    }
  })();
}

/**
 * 在当前真实存储上处理一个被引用 SSH 档案的删除：
 * - cancel：引用连接清隧道（sshProfileId 字段真正从落盘记录移除，同时清内联隧道配置与凭据指针），再删档案；
 * - switch：引用连接改指向目标档案并清旧内联隧道，再删档案；
 * - 执行时引用已为 0：直接普通删除。
 * 更新或删除抛错时，对已触及连接做尽力回滚并保留当前档案。
 */
export async function resolveSSHProfileReferences({
  profileId,
  action,
  targetProfileId,
  deps,
}: ResolveSSHProfileReferencesInput): Promise<SSHProfileReferenceResult> {
  const readConnections = deps?.loadConnections ?? loadConnections;
  const readProfiles = deps?.loadSSHProfiles ?? loadSSHProfiles;
  const update = deps?.updateConnection ?? updateConnection;
  const removeProfile = deps?.deleteSSHProfile ?? deleteSSHProfile;
  const removeConnectionSecret = deps?.deleteConnectionSecret ?? deleteLargeStoredSecret;

  const profiles = readProfiles();
  const current = profiles.find((profile) => profile.id === profileId);
  if (!current) throw new SSHProfileReferenceError("profileNotFound");

  const originals = readConnections()
    .filter((conn) => conn.sshProfileId === profileId)
    .map(snapshotConnection);

  if (originals.length === 0) {
    try {
      removeProfile(profileId);
    } catch (error) {
      throw new SSHProfileReferenceError("deleteFailed", error);
    }
    return { action: "deleted", affectedCount: 0, connections: readConnections() };
  }

  let target: SSHProfile | undefined;
  if (action === "switch") {
    if (targetProfileId === profileId) throw new SSHProfileReferenceError("targetCurrent");
    target = profiles.find((profile) => profile.id === targetProfileId);
    if (!target) throw new SSHProfileReferenceError("targetNotFound");
  }

  const touched: Connection[] = [];
  for (const original of originals) {
    touched.push(original);
    try {
      const list = update(
        original.id,
        action === "switch"
          ? { sshProfileId: target!.id, sshConfig: undefined, sshSecretRefs: undefined }
          : { sshProfileId: undefined, sshConfig: undefined, sshSecretRefs: undefined },
        action === "cancel" ? { omitEmptySSHProfileId: true } : undefined
      );
      const saved = list.find((conn) => conn.id === original.id);
      const profileCleared = action === "switch"
        ? saved?.sshProfileId === target!.id
        : !saved?.sshProfileId;
      if (!saved || !profileCleared || saved.sshConfig || saved.sshSecretRefs) {
        throw new SSHProfileReferenceError("updateFailed");
      }
    } catch (error) {
      const rollbackFailures = rollbackConnections(touched, update);
      const detail = error instanceof SSHProfileReferenceError ? error.detail : error;
      throw new SSHProfileReferenceError("updateFailed", detail, rollbackFailures);
    }
  }

  // 逐个更新完成后、真正删档案前再读一次最新存储，确保没有漏网的当前引用。
  const remaining = readConnections().filter((conn) => conn.sshProfileId === profileId);
  if (remaining.length > 0) {
    const rollbackFailures = rollbackConnections(touched, update);
    throw new SSHProfileReferenceError("updateFailed", undefined, rollbackFailures);
  }

  try {
    removeProfile(profileId);
  } catch (error) {
    const rollbackFailures = rollbackConnections(touched, update);
    throw new SSHProfileReferenceError("deleteFailed", error, rollbackFailures);
  }

  purgeInlineConnectionSSHSecrets(originals, removeConnectionSecret);
  const nextConnections = readConnections();

  if (action === "switch" && target) {
    return {
      action: "switch",
      affectedCount: originals.length,
      targetProfileId: target.id,
      targetName: target.name,
      connections: nextConnections,
    };
  }
  return { action: "cancel", affectedCount: originals.length, connections: nextConnections };
}
