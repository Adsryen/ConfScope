/**
 * @vitest-environment jsdom
 *
 * 中央 call 的 SSH 主机密钥信任拦截链：直接 mock 原始 window.go.app.App 方法，
 * 覆盖 App.ts 里 `const api = window.go?.app?.App` / `invokeRaw` 的真实取法。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CreateSSHTunnel,
  GetAppInfo,
  MissingNativeBindingError,
  SSHGetLastHostKeyChallenge,
  TrustSSHHostKey,
} from "../../wailsjs/go/app/App";
import { cancelSSHHostKeyTrust, confirmSSHHostKeyTrust, getSSHHostKeyTrustSnapshot, resetSSHHostKeyTrust } from "./sshHostKeyTrust";

const goApp = {
  GetAppInfo: vi.fn(),
  CreateSSHTunnel: vi.fn(),
  SSHGetHostKeyChallenge: vi.fn(),
  SSHGetLastHostKeyChallenge: vi.fn(),
  TrustSSHHostKey: vi.fn(),
};

function makeChallenge(overrides: Record<string, unknown> = {}) {
  return {
    verdict: "hostKeyUnknown",
    host: "47.108.180.91",
    port: 22,
    recordId: "47.108.180.91",
    keyType: "ssh-ed25519",
    fingerprint: "SHA256:3W5UxeOXUQTdn6cFDV/NCQ3cRC5oLQNOA/ukyHSIke0",
    keyBase64: "AAAAC3NzaC1lZDI1NTE5AAAAII169OLSMGVXq+oL8ZL3zeAUdxRAgc8eAQSXk/lrno5C",
    knownHostsPath: "C:\\Users\\tester\\.ssh\\known_hosts",
    ...overrides,
  };
}

function unknownError() {
  return new Error("failed to start tunnel for conn-1: SSH 主机密钥未信任：47.108.180.91:22 出示了 ssh-ed25519 钥匙");
}

async function waitForPrompt() {
  await vi.waitFor(() => {
    expect(getSSHHostKeyTrustSnapshot()).not.toBeNull();
  });
}

beforeEach(() => {
  localStorage.setItem("locale", "zh-CN");
  resetSSHHostKeyTrust();
  for (const fn of Object.values(goApp)) fn.mockReset();
  vi.stubGlobal("go", { app: { App: goApp } });
});

describe("中央 call：SSH 主机密钥未信任的确认 / 信任 / 重试", () => {
  it("确认后调用 TrustSSHHostKey 保存并自动重试原方法一次（参数原样）", async () => {
    const challenge = makeChallenge();
    goApp.CreateSSHTunnel.mockRejectedValueOnce(unknownError()).mockResolvedValueOnce(43210);
    goApp.SSHGetLastHostKeyChallenge.mockResolvedValue(challenge);
    goApp.TrustSSHHostKey.mockResolvedValue(undefined);
    const config = { host: "47.108.180.91", port: 22, username: "jump", authType: "password", password: "secret" };

    const result = CreateSSHTunnel("conn-1", config);

    await waitForPrompt();
    expect(getSSHHostKeyTrustSnapshot()?.challenge.fingerprint).toBe(challenge.fingerprint);
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(goApp.CreateSSHTunnel).toHaveBeenCalledTimes(1);

    confirmSSHHostKeyTrust();

    await expect(result).resolves.toBe(43210);
    expect(goApp.SSHGetLastHostKeyChallenge).toHaveBeenCalledTimes(1);
    expect(goApp.SSHGetLastHostKeyChallenge).toHaveBeenCalledWith();
    expect(goApp.TrustSSHHostKey).toHaveBeenCalledTimes(1);
    expect(goApp.TrustSSHHostKey).toHaveBeenCalledWith("47.108.180.91", 22, "ssh-ed25519", challenge.keyBase64);
    expect(goApp.CreateSSHTunnel).toHaveBeenCalledTimes(2);
    expect(goApp.CreateSSHTunnel.mock.calls[0]).toEqual(["conn-1", config]);
    expect(goApp.CreateSSHTunnel.mock.calls[1]).toEqual(["conn-1", config]);
    expect(goApp.CreateSSHTunnel.mock.calls[1][1]).toBe(config);
    expect(goApp.TrustSSHHostKey.mock.calls[0][3]).toBe(challenge.keyBase64);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("取消：不调用 Trust、不重试，reject 原错误对象", async () => {
    const original = unknownError();
    goApp.CreateSSHTunnel.mockRejectedValueOnce(original);
    goApp.SSHGetLastHostKeyChallenge.mockResolvedValue(makeChallenge());

    const result = CreateSSHTunnel("conn-1", { host: "47.108.180.91" });
    await waitForPrompt();
    expect(getSSHHostKeyTrustSnapshot()?.id).toBe(1);

    // 通过 cancel 路径（Global Host 的取消按钮 / Esc / 遮罩最终都会走到这里）
    cancelSSHHostKeyTrust();

    await expect(result).rejects.toBe(original);
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(goApp.CreateSSHTunnel).toHaveBeenCalledTimes(1);
    expect(goApp.SSHGetLastHostKeyChallenge).toHaveBeenCalledTimes(1);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("TrustSSHHostKey 失败：不重试，最终错误保留信任失败原因与原始错误", async () => {
    const original = unknownError();
    goApp.CreateSSHTunnel.mockRejectedValueOnce(original);
    goApp.SSHGetLastHostKeyChallenge.mockResolvedValue(makeChallenge());
    goApp.TrustSSHHostKey.mockRejectedValueOnce(new Error("open known_hosts: permission denied"));

    const result = CreateSSHTunnel("conn-1", { host: "47.108.180.91" });
    await waitForPrompt();
    confirmSSHHostKeyTrust();

    const error = await result.then(
      () => {
        throw new Error("expected rejection");
      },
      (reason: unknown) => reason as Error
    );
    expect(error.message).toContain("SSH 主机密钥保存失败：open known_hosts: permission denied");
    expect(error.message).toContain("SSH 主机密钥未信任");
    expect(error.message).not.toContain(makeChallenge().keyBase64);
    expect(goApp.CreateSSHTunnel).toHaveBeenCalledTimes(1);
    expect(goApp.TrustSSHHostKey).toHaveBeenCalledTimes(1);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("重试再次 hostKeyUnknown：直接 reject 第二次错误，不二次弹窗、不无限循环", async () => {
    const first = unknownError();
    const second = new Error("failed to start tunnel again: SSH 主机密钥未信任：47.108.180.91:22 出示了另一把钥匙");
    goApp.CreateSSHTunnel.mockRejectedValueOnce(first).mockRejectedValueOnce(second);
    goApp.SSHGetLastHostKeyChallenge.mockResolvedValue(makeChallenge());
    goApp.TrustSSHHostKey.mockResolvedValue(undefined);

    const result = CreateSSHTunnel("conn-1", { host: "47.108.180.91" });
    await waitForPrompt();
    confirmSSHHostKeyTrust();

    await expect(result).rejects.toBe(second);
    expect(goApp.CreateSSHTunnel).toHaveBeenCalledTimes(2);
    expect(goApp.SSHGetLastHostKeyChallenge).toHaveBeenCalledTimes(1);
    expect(goApp.TrustSSHHostKey).toHaveBeenCalledTimes(1);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("重试再次因普通错误失败：直接 reject，不再拦截", async () => {
    const second = new Error("dial tcp 127.0.0.1:43210: connectex: connection refused");
    goApp.CreateSSHTunnel.mockRejectedValueOnce(unknownError()).mockRejectedValueOnce(second);
    goApp.SSHGetLastHostKeyChallenge.mockResolvedValue(makeChallenge());
    goApp.TrustSSHHostKey.mockResolvedValue(undefined);

    const result = CreateSSHTunnel("conn-1", { host: "47.108.180.91" });
    await waitForPrompt();
    confirmSSHHostKeyTrust();

    await expect(result).rejects.toBe(second);
    expect(goApp.CreateSSHTunnel).toHaveBeenCalledTimes(2);
    expect(goApp.TrustSSHHostKey).toHaveBeenCalledTimes(1);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("普通错误不触碰挑战接口、不弹窗，原样 reject", async () => {
    const networkError = new Error("dial tcp 47.108.180.91:22: i/o timeout");
    goApp.CreateSSHTunnel.mockRejectedValueOnce(networkError);

    await expect(CreateSSHTunnel("conn-1", { host: "47.108.180.91" })).rejects.toBe(networkError);
    expect(goApp.SSHGetLastHostKeyChallenge).not.toHaveBeenCalled();
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("错误文本命中但结构化裁决为 hostKeyChanged：不信任、不重试、保留原错误", async () => {
    const original = unknownError();
    goApp.CreateSSHTunnel.mockRejectedValueOnce(original);
    goApp.SSHGetLastHostKeyChallenge.mockResolvedValue(makeChallenge({ verdict: "hostKeyChanged", recordFingerprint: "SHA256:old" }));

    const result = CreateSSHTunnel("conn-1", { host: "47.108.180.91" });
    await expect(result).rejects.toBe(original);
    expect(goApp.SSHGetLastHostKeyChallenge).toHaveBeenCalledTimes(1);
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(goApp.CreateSSHTunnel).toHaveBeenCalledTimes(1);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("结构化裁决为 hostKeyMismatch 同样硬阻断", async () => {
    const original = unknownError();
    goApp.CreateSSHTunnel.mockRejectedValueOnce(original);
    goApp.SSHGetLastHostKeyChallenge.mockResolvedValue(makeChallenge({ verdict: "hostKeyMismatch" }));

    await expect(CreateSSHTunnel("conn-1", {})).rejects.toBe(original);
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(goApp.CreateSSHTunnel).toHaveBeenCalledTimes(1);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("挑战字段不全（缺 keyBase64）回退原错误，不信任", async () => {
    const original = unknownError();
    goApp.CreateSSHTunnel.mockRejectedValueOnce(original);
    goApp.SSHGetLastHostKeyChallenge.mockResolvedValue(makeChallenge({ keyBase64: "" }));

    await expect(CreateSSHTunnel("conn-1", {})).rejects.toBe(original);
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(goApp.CreateSSHTunnel).toHaveBeenCalledTimes(1);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("后端返回 null 挑战回退原错误，不弹窗", async () => {
    const original = unknownError();
    goApp.CreateSSHTunnel.mockRejectedValueOnce(original);
    goApp.SSHGetLastHostKeyChallenge.mockResolvedValue(null);

    await expect(CreateSSHTunnel("conn-1", {})).rejects.toBe(original);
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(goApp.CreateSSHTunnel).toHaveBeenCalledTimes(1);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("后端没有 SSHGetLastHostKeyChallenge 方法时回退原错误，不信任", async () => {
    const original = unknownError();
    goApp.CreateSSHTunnel.mockRejectedValueOnce(original);
    vi.stubGlobal("go", { app: { App: { ...goApp, SSHGetLastHostKeyChallenge: undefined } } });

    await expect(CreateSSHTunnel("conn-1", {})).rejects.toBe(original);
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(goApp.CreateSSHTunnel).toHaveBeenCalledTimes(1);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("挑战接口 reject 时回退原错误", async () => {
    const original = unknownError();
    goApp.CreateSSHTunnel.mockRejectedValueOnce(original);
    goApp.SSHGetLastHostKeyChallenge.mockRejectedValueOnce(new Error("challenge store unavailable"));

    await expect(CreateSSHTunnel("conn-1", {})).rejects.toBe(original);
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("优先按错误文本里的 recordId 取对应挑战（并发多主机时不串台）", async () => {
    const original = new Error("failed to start tunnel: SSH 主机密钥未信任：[jump-b.example.com]:2222 出示了 ssh-ed25519 钥匙");
    const challenge = makeChallenge({ host: "jump-b.example.com", port: 2222, recordId: "[jump-b.example.com]:2222" });
    goApp.CreateSSHTunnel.mockRejectedValueOnce(original).mockResolvedValueOnce(5000);
    goApp.SSHGetHostKeyChallenge.mockResolvedValue(challenge);
    goApp.SSHGetLastHostKeyChallenge.mockResolvedValue(makeChallenge({ host: "jump-a.example.com", recordId: "jump-a.example.com" }));
    goApp.TrustSSHHostKey.mockResolvedValue(undefined);

    const result = CreateSSHTunnel("conn-b", {});
    await waitForPrompt();
    expect(getSSHHostKeyTrustSnapshot()?.challenge.host).toBe("jump-b.example.com");
    confirmSSHHostKeyTrust();

    await expect(result).resolves.toBe(5000);
    expect(goApp.SSHGetHostKeyChallenge).toHaveBeenCalledWith("[jump-b.example.com]:2222");
    expect(goApp.SSHGetLastHostKeyChallenge).not.toHaveBeenCalled();
    expect(goApp.TrustSSHHostKey).toHaveBeenCalledWith("jump-b.example.com", 2222, "ssh-ed25519", challenge.keyBase64);
  });

  it("按 recordId 取不到挑战时退回最近一次挑战", async () => {
    const challenge = makeChallenge();
    goApp.CreateSSHTunnel.mockRejectedValueOnce(unknownError()).mockResolvedValueOnce(6000);
    goApp.SSHGetHostKeyChallenge.mockResolvedValue(null);
    goApp.SSHGetLastHostKeyChallenge.mockResolvedValue(challenge);
    goApp.TrustSSHHostKey.mockResolvedValue(undefined);

    const result = CreateSSHTunnel("conn-1", {});
    await waitForPrompt();
    confirmSSHHostKeyTrust();

    await expect(result).resolves.toBe(6000);
    expect(goApp.SSHGetHostKeyChallenge).toHaveBeenCalledWith("47.108.180.91:22");
    expect(goApp.SSHGetLastHostKeyChallenge).toHaveBeenCalledTimes(1);
  });

  it("原方法成功路径零改变：不读挑战、不弹窗、返回值原样", async () => {
    const info = { name: "ConfScope", version: "1.15.0-local.23" };
    goApp.GetAppInfo.mockResolvedValue(info);

    await expect(GetAppInfo()).resolves.toBe(info);
    expect(goApp.GetAppInfo).toHaveBeenCalledTimes(1);
    expect(goApp.SSHGetLastHostKeyChallenge).not.toHaveBeenCalled();
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("原生绑定缺失仍抛 MissingNativeBindingError（带方法名）", async () => {
    vi.stubGlobal("go", { app: { App: {} } });
    const error = await GetAppInfo().then(
      () => {
        throw new Error("expected rejection");
      },
      (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(MissingNativeBindingError);
    expect((error as MissingNativeBindingError).binding).toBe("GetAppInfo");
  });

  it("TrustSSHHostKey 包装自身不进入拦截（失败照原样 reject）", async () => {
    const trustError = new Error("SSH 主机密钥未信任：写入被拒绝");
    goApp.TrustSSHHostKey.mockRejectedValueOnce(trustError);

    await expect(TrustSSHHostKey("47.108.180.91", 22, "ssh-ed25519", "AAAA")).rejects.toBe(trustError);
    expect(goApp.SSHGetLastHostKeyChallenge).not.toHaveBeenCalled();
    expect(goApp.TrustSSHHostKey).toHaveBeenCalledTimes(1);
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("SSHGetLastHostKeyChallenge 包装自身不进入拦截", async () => {
    const challenge = makeChallenge();
    goApp.SSHGetLastHostKeyChallenge.mockResolvedValueOnce(challenge);
    await expect(SSHGetLastHostKeyChallenge()).resolves.toBe(challenge);

    const getterError = new Error("hostKeyUnknown while reading challenge");
    goApp.SSHGetLastHostKeyChallenge.mockRejectedValueOnce(getterError);
    await expect(SSHGetLastHostKeyChallenge()).rejects.toBe(getterError);
    expect(goApp.SSHGetLastHostKeyChallenge).toHaveBeenCalledTimes(2);
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });
});
