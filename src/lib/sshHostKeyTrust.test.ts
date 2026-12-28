import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildSSHHostKeyTrustFailureError,
  cancelSSHHostKeyTrust,
  confirmSSHHostKeyTrust,
  extractSSHHostKeyRecordId,
  getSSHHostKeyTrustSnapshot,
  isSSHHostKeyUnknownError,
  parseTrustableSSHHostKeyChallenge,
  requestSSHHostKeyTrust,
  resetSSHHostKeyTrust,
  resolveSSHHostKeyTrust,
  subscribeSSHHostKeyTrust,
  type SSHHostKeyChallenge,
} from "./sshHostKeyTrust";

function makeChallenge(overrides: Partial<SSHHostKeyChallenge> = {}): SSHHostKeyChallenge {
  return {
    verdict: "hostKeyUnknown",
    host: "47.108.180.91",
    port: 22,
    recordId: "47.108.180.91",
    keyType: "ssh-ed25519",
    fingerprint: "SHA256:3W5UxeOXUQTdn6cFDV/NCQ3cRC5oLQNOA/ukyHSIYe0",
    keyBase64: "AAAAC3NzaC1lZDI1NTE5AAAAII169OLSMGVXq+oL8ZL3zeAUdxRAgc8eAQSXk/lrno5C",
    knownHostsPath: "/home/tester/.ssh/known_hosts",
    ...overrides,
  };
}

beforeEach(() => {
  resetSSHHostKeyTrust();
});

describe("isSSHHostKeyUnknownError", () => {
  it("识别中文未信任文案（含真实隧道错误前缀与 recordId 变体）", () => {
    expect(
      isSSHHostKeyUnknownError("failed to start tunnel for conn-1: SSH 主机密钥未信任：47.108.180.91:22 出示了 ssh-ed25519 钥匙")
    ).toBe(true);
    expect(isSSHHostKeyUnknownError("主机密钥未信任：[47.108.180.91]:2222")).toBe(true);
    expect(isSSHHostKeyUnknownError(new Error("ssh 主机密钥未信任"))).toBe(true);
    expect(isSSHHostKeyUnknownError({ message: "外层错误", cause: "SSH 主机密钥未信任" })).toBe(true);
  });

  it("识别 hostKeyUnknown 枚举名（大小写不敏感）", () => {
    expect(isSSHHostKeyUnknownError("dial failed: hostKeyUnknown for [10.0.0.1]:2222")).toBe(true);
    expect(isSSHHostKeyUnknownError(new Error("verdict=hostkeyunknown"))).toBe(true);
  });

  it("changed / mismatch / 身份不符一律不是 unknown，即使文本里混入未信任字样也按硬阻断处理", () => {
    for (const text of [
      "SSH 主机密钥已变更：47.108.180.91:22 记录的指纹是 SHA256:old，服务端现在出示的是 ssh-ed25519",
      "SSH 主机密钥身份不符：47.108.180.91:22",
      "hostKeyChanged: record mismatch",
      "hostKeyMismatch",
      "SSH 主机密钥已变更（不是主机密钥未信任）",
      "主机密钥已撤销",
    ]) {
      expect(isSSHHostKeyUnknownError(text), text).toBe(false);
    }
  });

  it("普通网络 / 认证 / 空错误不拦截", () => {
    for (const error of [
      "dial tcp 127.0.0.1:22: connectex: No connection could be made because the target machine actively refused it",
      "ssh: handshake failed: ssh: unable to authenticate, attempted methods [none], no supported methods remain",
      "read tcp 10.0.0.2:22: i/o timeout",
      "context deadline exceeded",
      new Error("connection reset by peer"),
      null,
      undefined,
      "",
      {},
      [],
    ]) {
      expect(isSSHHostKeyUnknownError(error), String(error)).toBe(false);
    }
  });
});

describe("extractSSHHostKeyRecordId", () => {
  it("从后端未信任文案提取 recordId（22 端口裸主机 / 非 22 端口 [host]:port）", () => {
    expect(
      extractSSHHostKeyRecordId(
        "failed to start tunnel for conn-1: SSH 主机密钥未信任：47.108.180.91 出示了 ssh-ed25519 钥匙（指纹 SHA256:x）"
      )
    ).toBe("47.108.180.91");
    expect(extractSSHHostKeyRecordId("SSH 主机密钥未信任：[jump.example.com]:2222 出示了 ssh-ed25519 钥匙")).toBe(
      "[jump.example.com]:2222"
    );
    expect(extractSSHHostKeyRecordId(new Error("hostKeyUnknown: jump-a presented ssh-rsa key"))).toBe("jump-a");
  });

  it("无标记 / 普通错误 / 变更文案返回 null", () => {
    for (const error of [
      "dial tcp 127.0.0.1:22: connection refused",
      "SSH 主机密钥已变更：47.108.180.91 记录的指纹是 SHA256:old",
      "SSH 主机密钥未信任（没有 recordId 与出示了）",
      "hostKeyUnknown",
      null,
    ]) {
      expect(extractSSHHostKeyRecordId(error), String(error)).toBeNull();
    }
  });
});

describe("parseTrustableSSHHostKeyChallenge", () => {
  it("接受 verdict=hostKeyUnknown 且字段齐全的挑战并补齐 recordId", () => {
    const parsed = parseTrustableSSHHostKeyChallenge({
      verdict: "hostKeyUnknown",
      host: " 10.0.0.8 ",
      port: 2222,
      keyType: "ssh-ed25519",
      fingerprint: "SHA256:abc",
      keyBase64: " AAAA ",
      knownHostsPath: "/tmp/known_hosts",
    });
    expect(parsed).toMatchObject({
      verdict: "hostKeyUnknown",
      host: "10.0.0.8",
      port: 2222,
      recordId: "[10.0.0.8]:2222",
      keyType: "ssh-ed25519",
      fingerprint: "SHA256:abc",
      keyBase64: "AAAA",
      knownHostsPath: "/tmp/known_hosts",
    });
  });

  it("changed / mismatch / trusted 一律拒绝", () => {
    for (const verdict of ["hostKeyChanged", "hostKeyMismatch", "trusted", "", undefined, 123]) {
      expect(parseTrustableSSHHostKeyChallenge(makeChallenge({ verdict: verdict as never }))).toBeNull();
    }
  });

  it("缺 host / port / keyType / keyBase64 或端口非法时拒绝", () => {
    const broken: unknown[] = [
      null,
      "hostKeyUnknown",
      [],
      makeChallenge({ host: "" }),
      makeChallenge({ port: 0 }),
      makeChallenge({ port: -1 }),
      makeChallenge({ port: 70000 }),
      makeChallenge({ port: 22.5 }),
      makeChallenge({ port: "22" as never }),
      makeChallenge({ keyType: " " }),
      makeChallenge({ keyBase64: "" }),
    ];
    for (const item of broken) {
      expect(parseTrustableSSHHostKeyChallenge(item), JSON.stringify(item)).toBeNull();
    }
  });
});

describe("SSH 主机密钥信任协调器", () => {
  it("确认：展示快照、通知订阅者、resolve(true) 后清空", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSSHHostKeyTrust(listener);
    const decision = requestSSHHostKeyTrust(makeChallenge());

    expect(getSSHHostKeyTrustSnapshot()).toMatchObject({ id: 1, challenge: { host: "47.108.180.91", keyType: "ssh-ed25519" } });
    expect(listener).toHaveBeenCalledTimes(1);

    confirmSSHHostKeyTrust();

    await expect(decision).resolves.toBe(true);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    confirmSSHHostKeyTrust();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("取消 / 关闭：resolve(false) 并清空，不残留待确认状态", async () => {
    const decision = requestSSHHostKeyTrust(makeChallenge());
    cancelSSHHostKeyTrust();
    await expect(decision).resolves.toBe(false);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
    // 没有活动挑战时再次 resolve 是 no-op
    resolveSSHHostKeyTrust(true);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("非 hostKeyUnknown 或字段不全的挑战立即 resolve(false)，不展示快照", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSSHHostKeyTrust(listener);
    await expect(requestSSHHostKeyTrust(makeChallenge({ verdict: "hostKeyChanged" }))).resolves.toBe(false);
    await expect(requestSSHHostKeyTrust(makeChallenge({ verdict: "hostKeyMismatch" }))).resolves.toBe(false);
    await expect(requestSSHHostKeyTrust(makeChallenge({ keyBase64: "" }))).resolves.toBe(false);
    await expect(requestSSHHostKeyTrust(null)).resolves.toBe(false);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("同一把钥匙的并发请求共享同一个确认与结果", async () => {
    const first = requestSSHHostKeyTrust(makeChallenge());
    const second = requestSSHHostKeyTrust(makeChallenge());
    const snapshot = getSSHHostKeyTrustSnapshot();
    expect(snapshot?.id).toBe(1);

    confirmSSHHostKeyTrust();
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("不同主机顺序排队：前一个结束才露出下一个，不会叠加多个待确认弹窗", async () => {
    const a = requestSSHHostKeyTrust(makeChallenge({ host: "10.0.0.1", recordId: "10.0.0.1" }));
    const b = requestSSHHostKeyTrust(makeChallenge({ host: "10.0.0.2", recordId: "10.0.0.2" }));
    const c = requestSSHHostKeyTrust(makeChallenge({ host: "10.0.0.3", recordId: "10.0.0.3" }));
    // 排队的 B 被再次请求：合并进同一条排队项，不新开弹窗
    const bAgain = requestSSHHostKeyTrust(makeChallenge({ host: "10.0.0.2", recordId: "10.0.0.2" }));

    expect(getSSHHostKeyTrustSnapshot()?.challenge.host).toBe("10.0.0.1");
    expect(getSSHHostKeyTrustSnapshot()?.id).toBe(1);

    confirmSSHHostKeyTrust();
    await expect(a).resolves.toBe(true);
    expect(getSSHHostKeyTrustSnapshot()?.challenge.host).toBe("10.0.0.2");
    expect(getSSHHostKeyTrustSnapshot()?.id).toBe(2);

    cancelSSHHostKeyTrust();
    await expect(Promise.all([b, bAgain])).resolves.toEqual([false, false]);
    expect(getSSHHostKeyTrustSnapshot()?.challenge.host).toBe("10.0.0.3");
    expect(getSSHHostKeyTrustSnapshot()?.id).toBe(3);

    confirmSSHHostKeyTrust();
    await expect(c).resolves.toBe(true);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("reset 丢弃当前与排队的挑战，全部 resolve(false)，之后可以重新开始", async () => {
    const first = requestSSHHostKeyTrust(makeChallenge({ host: "10.0.0.1", recordId: "10.0.0.1" }));
    const second = requestSSHHostKeyTrust(makeChallenge({ host: "10.0.0.2", recordId: "10.0.0.2" }));
    resetSSHHostKeyTrust();
    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();

    const next = requestSSHHostKeyTrust(makeChallenge());
    expect(getSSHHostKeyTrustSnapshot()?.id).toBe(1);
    confirmSSHHostKeyTrust();
    await expect(next).resolves.toBe(true);
  });
});

describe("buildSSHHostKeyTrustFailureError", () => {
  it("保留信任失败原因与原始错误，且不带密钥原文", () => {
    const original = new Error("failed to start tunnel: SSH 主机密钥未信任：47.108.180.91:22");
    const trust = new Error("open known_hosts: permission denied");
    const error = buildSSHHostKeyTrustFailureError(trust, original);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain("SSH 主机密钥保存失败");
    expect(error.message).toContain("open known_hosts: permission denied");
    expect(error.message).toContain("SSH 主机密钥未信任");
    expect(error.message).not.toContain("AAAAC3NzaC1lZDI1NTE5");
    expect((error as Error & { cause?: unknown }).cause).toBe(trust);
  });
});
