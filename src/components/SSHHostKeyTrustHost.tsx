import { useSyncExternalStore } from "react";
import { useTranslation } from "../i18n";
import {
  cancelSSHHostKeyTrust,
  confirmSSHHostKeyTrust,
  getSSHHostKeyTrustSnapshot,
  subscribeSSHHostKeyTrust,
} from "../lib/sshHostKeyTrust";
import ConfirmModal from "./ConfirmModal";

/**
 * 全局 SSH 主机密钥信任确认宿主（挂在 App 顶层，与当前页面无关）。
 *
 * 任何经中央 call 触发的 Wails 调用遇到 hostKeyUnknown 时，coordinator 会把结构化挑战
 * 放进快照；这里复用共享 ConfirmModal 展示主机、算法、SHA256 指纹与 known_hosts 路径。
 * 确认 = 写记录并重试原操作；取消 / Esc / 遮罩 = 不信任、不重试、保留原错误。
 *
 * changed / mismatch 不进入 coordinator（直接 resolve(false) 并保留原错误），
 * 因此这里永远不会为它们渲染任何「信任/重试」按钮。
 * 本组件不新增 .modal / .modal-overlay 标记：ConfirmModal 自身已登记进弹层守卫。
 */
export default function SSHHostKeyTrustHost() {
  const { t } = useTranslation();
  const pending = useSyncExternalStore(subscribeSSHHostKeyTrust, getSSHHostKeyTrustSnapshot, getSSHHostKeyTrustSnapshot);
  if (!pending || pending.challenge.verdict !== "hostKeyUnknown") return null;
  const challenge = pending.challenge;
  return (
    <ConfirmModal
      title={t("ssh.hostKeyConfirmTitle")}
      message={t("ssh.hostKeyConfirmMessage")}
      details={[
        `${t("ssh.hostKeyDetailEndpoint")}: ${challenge.host}:${challenge.port}`,
        `${t("ssh.hostKeyDetailKeyType")}: ${challenge.keyType}`,
        `${t("ssh.hostKeyDetailFingerprint")}: ${challenge.fingerprint}`,
        `${t("ssh.hostKeyDetailKnownHostsPath")}: ${challenge.knownHostsPath}`,
      ]}
      confirmLabel={t("ssh.hostKeyConfirmButton")}
      onConfirm={confirmSSHHostKeyTrust}
      onCancel={cancelSSHHostKeyTrust}
    />
  );
}
