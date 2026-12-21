import { useState } from "react";
import { useTranslation } from "../i18n";
import IgnoreKeyPresetManager from "./IgnoreKeyPresetManager";

/** 侧边栏独立页面：全局忽略键预设管理。 */
export default function IgnorePresetsView() {
  const { t } = useTranslation();
  const [createRequest, setCreateRequest] = useState(0);
  return (
    <div className="page-surface ignore-presets-page">
      <div className="page-header">
        <div>
          <h3>{t("ignorePresets.managerTitle")}</h3>
          <div className="page-subtitle">{t("ignorePresets.managerSubtitle")}</div>
        </div>
        <button type="button" className="btn btn-primary ignore-presets-new-btn" onClick={() => setCreateRequest((n) => n + 1)}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M12 5v14M5 12h14" />
          </svg>
          {t("ignorePresets.newPreset")}
        </button>
      </div>
      <div className="ignore-presets-page-body">
        <IgnoreKeyPresetManager createRequest={createRequest} showCreateButton={false} />
      </div>
    </div>
  );
}
