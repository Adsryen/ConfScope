/**
 * @vitest-environment jsdom
 */
import { act, clickOverlay, fireEvent, render, screen } from "../test/react";
import { beforeEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../i18n";
import SSHHostKeyTrustHost from "./SSHHostKeyTrustHost";
import ConfirmModal from "./ConfirmModal";
import { getSSHHostKeyTrustSnapshot, requestSSHHostKeyTrust, resetSSHHostKeyTrust, type SSHHostKeyChallenge } from "../lib/sshHostKeyTrust";

function makeChallenge(overrides: Partial<SSHHostKeyChallenge> = {}): SSHHostKeyChallenge {
  return {
    verdict: "hostKeyUnknown",
    host: "47.108.180.91",
    port: 2222,
    recordId: "[47.108.180.91]:2222",
    keyType: "ssh-ed25519",
    fingerprint: "SHA256:3W5UxeOXUQTdn6cFDV/NCQ3cRC5oLQNOA/ukyHSIYe0",
    keyBase64: "AAAAC3NzaC1lZDI1NTE5AAAAII169OLSMGVXq+oL8ZL3zeAUdxRAgc8eAQSXk/lrno5C",
    knownHostsPath: "/home/tester/.ssh/known_hosts",
    ...overrides,
  };
}

function renderHost() {
  return render(
    <I18nProvider>
      <SSHHostKeyTrustHost />
    </I18nProvider>
  );
}

/** 在 act 中发起确认请求并返回 Promise；组件会在同一轮渲染出 ConfirmModal。 */
function requestPrompt(overrides: Partial<SSHHostKeyChallenge> = {}): Promise<boolean> {
  let decision!: Promise<boolean>;
  act(() => {
    decision = requestSSHHostKeyTrust(makeChallenge(overrides));
  });
  return decision;
}

beforeEach(() => {
  localStorage.setItem("locale", "zh-CN");
  resetSSHHostKeyTrust();
});

describe("SSHHostKeyTrustHost", () => {
  it("hostKeyUnknown 时渲染共享 ConfirmModal，展示主机:端口 / 算法 / SHA256 指纹 / 记录文件", () => {
    renderHost();
    requestPrompt();

    expect(screen.getByText("首次连接：确认主机密钥")).toBeInTheDocument();
    expect(
      screen.getByText(
        "该主机还没有信任记录。请核对下面的 SHA256 指纹确实属于你要连接的跳板机；确认后会把记录写入 known_hosts 文件并继续连接。"
      )
    ).toBeInTheDocument();
    expect(screen.getByText("主机:端口: 47.108.180.91:2222")).toBeInTheDocument();
    expect(screen.getByText("密钥算法: ssh-ed25519")).toBeInTheDocument();
    expect(screen.getByText("SHA256 指纹: SHA256:3W5UxeOXUQTdn6cFDV/NCQ3cRC5oLQNOA/ukyHSIYe0")).toBeInTheDocument();
    expect(screen.getByText("记录文件: /home/tester/.ssh/known_hosts")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确认并连接" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "取消" })).toBeInTheDocument();

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.getAttribute("aria-labelledby")).toBe(screen.getByText("首次连接：确认主机密钥").id);
    // 焦点陷阱默认落在「确认并连接」上
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "确认并连接" }));
  });

  it("点击「确认并连接」resolve(true) 并关闭弹窗", async () => {
    renderHost();
    const decision = requestPrompt();

    fireEvent.click(screen.getByRole("button", { name: "确认并连接" }));

    await expect(decision).resolves.toBe(true);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("点击「取消」resolve(false) 并关闭弹窗", async () => {
    renderHost();
    const decision = requestPrompt();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    await expect(decision).resolves.toBe(false);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });

  it("按 Esc resolve(false)（沿用 ConfirmModal 的分层 Esc 语义）", async () => {
    renderHost();
    const decision = requestPrompt();

    fireEvent.keyDown(window, { key: "Escape" });

    await expect(decision).resolves.toBe(false);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("点击遮罩 resolve(false)（沿用 ConfirmModal 的完整遮罩手势判定）", async () => {
    renderHost();
    const decision = requestPrompt();
    const overlay = screen.getByText("首次连接：确认主机密钥").closest(".modal-overlay");
    expect(overlay).not.toBeNull();

    clickOverlay(overlay as Element);

    await expect(decision).resolves.toBe(false);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("hostKeyChanged / hostKeyMismatch 不显示信任按钮，也不弹确认窗（resolve(false)）", async () => {
    renderHost();
    for (const verdict of ["hostKeyChanged", "hostKeyMismatch"]) {
      let decision!: Promise<boolean>;
      act(() => {
        decision = requestSSHHostKeyTrust(makeChallenge({ verdict }));
      });
      await expect(decision).resolves.toBe(false);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "确认并连接" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "取消" })).not.toBeInTheDocument();
      expect(getSSHHostKeyTrustSnapshot()).toBeNull();
    }
  });

  it("多个不同主机的挑战顺序展示，同一时刻只有一个弹窗", async () => {
    renderHost();
    const first = requestPrompt({ host: "10.0.0.1", recordId: "10.0.0.1", port: 22 });
    const second = requestPrompt({ host: "10.0.0.2", recordId: "10.0.0.2", port: 22 });

    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByText("主机:端口: 10.0.0.1:22")).toBeInTheDocument();
    expect(screen.queryByText("主机:端口: 10.0.0.2:22")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "确认并连接" }));
    await expect(first).resolves.toBe(true);

    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByText("主机:端口: 10.0.0.2:22")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await expect(second).resolves.toBe(false);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("宿主页面自己的 ConfirmModal 打开时全局 host 不渲染、不抢焦点（probe 流程不触发 coordinator）", () => {
    render(
      <I18nProvider>
        <ConfirmModal title="页面自己的确认" message="SSH 管理页的探测流程" onConfirm={() => undefined} onCancel={() => undefined} />
        <SSHHostKeyTrustHost />
      </I18nProvider>
    );

    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByText("页面自己的确认")).toBeInTheDocument();
    expect(screen.queryByText("首次连接：确认主机密钥")).not.toBeInTheDocument();
    expect(getSSHHostKeyTrustSnapshot()).toBeNull();
  });
});
