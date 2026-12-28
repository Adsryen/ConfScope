/**
 * @vitest-environment jsdom
 *
 * 集成：业务 API wrapper（配置中心连接测试）→ wailsjs 中央 call → 全局弹窗 host → 确认 → Trust → 重试成功。
 */
import { cleanup, fireEvent, render, screen } from "../test/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import SSHHostKeyTrustHost from "../components/SSHHostKeyTrustHost";
import { resetSSHHostKeyTrust } from "../lib/sshHostKeyTrust";
import { testConnection, type ConnectionProfile } from "./configCenter";

const goApp = {
  ConfigCenterTestConnection: vi.fn(),
  SSHGetHostKeyChallenge: vi.fn(),
  SSHGetLastHostKeyChallenge: vi.fn(),
  TrustSSHHostKey: vi.fn(),
};

const profile: ConnectionProfile = {
  id: "conn-1",
  name: "dev",
  provider: "nacos",
  distribution: "opensource",
  authType: "nacos-password",
  baseUrl: "http://127.0.0.1:8848/nacos",
  accessToken: "token",
  apiVersion: "v3",
  accessKeyId: "",
  accessKeySecret: "",
  securityToken: "",
  environment: "dev",
  safetyLevel: "test",
  useProxy: false,
  apolloEnv: "",
  apolloAppId: "",
  apolloCluster: "",
  apolloNamespaceName: "",
  consulDatacenter: "",
  consulKeyPrefix: "",
};

function makeChallenge() {
  return {
    verdict: "hostKeyUnknown",
    host: "47.108.180.91",
    port: 22,
    recordId: "47.108.180.91",
    keyType: "ssh-ed25519",
    fingerprint: "SHA256:3W5UxeOXUQTdn6cFDV/NCQ3cRC5oLQNOA/ukyHSIYe0",
    keyBase64: "AAAAC3NzaC1lZDI1NTE5AAAAII169OLSMGVXq+oL8ZL3zeAUdxRAgc8eAQSXk/lrno5C",
    knownHostsPath: "/home/tester/.ssh/known_hosts",
  };
}

function renderHost() {
  return render(
    <I18nProvider>
      <SSHHostKeyTrustHost />
    </I18nProvider>
  );
}

beforeEach(() => {
  localStorage.setItem("locale", "zh-CN");
  resetSSHHostKeyTrust();
  for (const fn of Object.values(goApp)) fn.mockReset();
  vi.stubGlobal("go", { app: { App: goApp } });
});

afterEach(() => {
  cleanup();
  resetSSHHostKeyTrust();
});

describe("SSH 主机密钥信任：业务 API 经中央 call 的集成链路", () => {
  it("配置中心连接测试首次报未信任 → 全局弹窗 → 确认后写 known_hosts 并自动重试成功", async () => {
    const challenge = makeChallenge();
    goApp.ConfigCenterTestConnection.mockRejectedValueOnce(
      new Error("failed to start tunnel for conn-1: SSH 主机密钥未信任：47.108.180.91 出示了 ssh-ed25519 钥匙（指纹 SHA256:x）")
    ).mockResolvedValueOnce(undefined);
    goApp.SSHGetHostKeyChallenge.mockResolvedValue(null);
    goApp.SSHGetLastHostKeyChallenge.mockResolvedValue(challenge);
    goApp.TrustSSHHostKey.mockResolvedValue(undefined);

    renderHost();
    const pending = testConnection(profile);

    expect(await screen.findByText("首次连接：确认主机密钥")).toBeInTheDocument();
    expect(screen.getByText("主机:端口: 47.108.180.91:22")).toBeInTheDocument();
    expect(screen.getByText(`SHA256 指纹: ${challenge.fingerprint}`)).toBeInTheDocument();
    expect(screen.getByText("记录文件: /home/tester/.ssh/known_hosts")).toBeInTheDocument();
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(goApp.ConfigCenterTestConnection).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "确认并连接" }));

    await expect(pending).resolves.toBeUndefined();
    expect(goApp.TrustSSHHostKey).toHaveBeenCalledTimes(1);
    expect(goApp.TrustSSHHostKey).toHaveBeenCalledWith("47.108.180.91", 22, "ssh-ed25519", challenge.keyBase64);
    expect(goApp.ConfigCenterTestConnection).toHaveBeenCalledTimes(2);
    expect(goApp.ConfigCenterTestConnection.mock.calls[0][0]).toBe(profile);
    expect(goApp.ConfigCenterTestConnection.mock.calls[1][0]).toBe(profile);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("取消：业务调用 reject 原错误，不写信任、不重试", async () => {
    const originalError = new Error("failed to start tunnel for conn-1: SSH 主机密钥未信任：47.108.180.91 出示了 ssh-ed25519 钥匙");
    goApp.ConfigCenterTestConnection.mockRejectedValueOnce(originalError);
    goApp.SSHGetHostKeyChallenge.mockResolvedValue(null);
    goApp.SSHGetLastHostKeyChallenge.mockResolvedValue(makeChallenge());

    renderHost();
    const pending = testConnection(profile);

    expect(await screen.findByText("首次连接：确认主机密钥")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    await expect(pending).rejects.toBe(originalError);
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(goApp.ConfigCenterTestConnection).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("非主机密钥错误直接透传，不弹窗、不读取挑战", async () => {
    const networkError = new Error("dial tcp 47.108.180.91:22: i/o timeout");
    goApp.ConfigCenterTestConnection.mockRejectedValueOnce(networkError);

    renderHost();
    await expect(testConnection(profile)).rejects.toBe(networkError);
    expect(goApp.SSHGetHostKeyChallenge).not.toHaveBeenCalled();
    expect(goApp.SSHGetLastHostKeyChallenge).not.toHaveBeenCalled();
    expect(goApp.TrustSSHHostKey).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
