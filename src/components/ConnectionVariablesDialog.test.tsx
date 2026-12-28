/**
 * @vitest-environment jsdom
 *
 * 连接全局变量弹层测试：走真实 src/lib/connectionVariables.ts + 真实 settings 存储，
 * 只把系统凭据库（api/secureStore → Wails 绑定）换成内存假实现，
 * 这样「密钥不落 localStorage / 只显示已保存状态」验证的是真实落盘路径。
 */
import { clickOverlay, fireEvent, render, screen, waitFor } from "../test/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { translate } from "../locales";
import ConnectionVariablesDialog from "./ConnectionVariablesDialog";
import ConnectionManager from "./ConnectionManager";
import { saveConnectionVariable } from "../lib/connectionVariables";
import { loadSettings } from "../store/settings";

const secureMocks = vi.hoisted(() => ({
  writeSecureSecret: vi.fn(),
  readSecureSecret: vi.fn(),
  deleteSecureSecret: vi.fn(),
}));

vi.mock("../api/secureStore", () => secureMocks);

// credentialSecrets 还会静态 import 这三个大凭据绑定；本组件不触碰大凭据，给空实现即可。
vi.mock("../../wailsjs/go/app/App", () => ({
  WriteLargeSecret: vi.fn(),
  ReadLargeSecret: vi.fn(),
  DeleteLargeSecret: vi.fn(),
  WriteSecureSecret: vi.fn(),
  ReadSecureSecret: vi.fn(),
  DeleteSecureSecret: vi.fn(),
}));

// ConnectionManager 集成用例所需：连接探测/应用目录/剪贴板都换成桩，避免触碰真实 Wails 绑定。
const apiMocks = vi.hoisted(() => ({
  clearToken: vi.fn(),
  listNamespaces: vi.fn(),
  probeServiceForConnection: vi.fn(),
  testConnection: vi.fn(),
}));
vi.mock("../api/nacos", () => apiMocks);

const appApiMocks = vi.hoisted(() => ({
  selectLocalSnapshotDirectory: vi.fn(),
  validateLocalSnapshotDirectory: vi.fn(),
}));
vi.mock("../api/app", () => appApiMocks);

vi.mock("../lib/clipboard", () => ({ copyText: vi.fn() }));

interface SecretRefLike {
  namespace: string;
  ownerId: string;
  field: string;
}

const vault = new Map<string, string>();
const vaultKey = (ref: SecretRefLike) => `${ref.namespace}/${ref.ownerId}/${ref.field}`;

const tr = (key: string, params?: Record<string, string | number>) => translate(key, params);

function settingsRaw(): string {
  return localStorage.getItem("cs.settings") ?? "";
}

function storedVariables() {
  return loadSettings().connectionVariables;
}

function renderDialog(props: Partial<Parameters<typeof ConnectionVariablesDialog>[0]> = {}) {
  const onClose = vi.fn();
  const onChanged = vi.fn();
  const utils = render(
    <I18nProvider>
      <ConnectionVariablesDialog open onClose={onClose} onChanged={onChanged} {...props} />
    </I18nProvider>
  );
  return { ...utils, onClose, onChanged };
}

const keyInput = () => screen.getByLabelText(tr("connection.varsKeyLabel")) as HTMLInputElement;
const valueInput = () => screen.getByLabelText(tr("connection.varsValueLabel")) as HTMLInputElement;
const descInput = () => screen.getByLabelText(tr("connection.varsDescLabel")) as HTMLInputElement;
const editButton = (key: string) => screen.getByRole("button", { name: `${tr("common.edit")} ${key}` });
const deleteButton = (key: string) => screen.getByRole("button", { name: `${tr("common.delete")} ${key}` });

function fill(key: string, value: string, description = "") {
  fireEvent.change(keyInput(), { target: { value: key } });
  fireEvent.change(valueInput(), { target: { value } });
  if (description) fireEvent.change(descInput(), { target: { value: description } });
}

function clickSave() {
  fireEvent.click(screen.getByRole("button", { name: tr("connection.varsSave") }));
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("locale", "zh-CN");
  vault.clear();
  secureMocks.writeSecureSecret.mockImplementation(async (ref: SecretRefLike, value: string) => {
    vault.set(vaultKey(ref), value);
    return { ref, targetName: "test-vault", valueSize: value.length, verified: true };
  });
  secureMocks.readSecureSecret.mockImplementation(async (ref: SecretRefLike) => {
    const value = vault.get(vaultKey(ref));
    if (value === undefined) throw new Error("secret not found");
    return value;
  });
  secureMocks.deleteSecureSecret.mockImplementation(async (ref: SecretRefLike) => {
    vault.delete(vaultKey(ref));
  });
});

describe("ConnectionVariablesDialog", () => {
  it("open=false 时不渲染、不响应 Esc、不抢焦点", () => {
    const onClose = vi.fn();
    render(
      <I18nProvider>
        <ConnectionVariablesDialog open={false} onClose={onClose} />
      </I18nProvider>
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("空列表显示空态；dialog 语义、标题/说明关联、关闭按钮、遮罩与 Esc 都能关闭", () => {
    const { onClose } = renderDialog();
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    const title = screen.getByText(tr("connection.varsTitle"));
    expect(dialog).toHaveAttribute("aria-labelledby", title.id);
    const desc = screen.getByText(tr("connection.varsDescription"));
    expect(dialog).toHaveAttribute("aria-describedby", desc.id);
    expect(screen.getByText(tr("connection.varsEmpty"))).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: tr("common.close") })[0]);
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);

    clickOverlay(screen.getByRole("dialog").closest(".modal-overlay") as Element);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("新建普通变量：写入设置、列表刷新、表单清空并通知宿主", async () => {
    const { onChanged, onClose } = renderDialog();

    fill("NACOS_USER", "nacos-user", "登录用户名");
    clickSave();

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));

    expect(storedVariables()).toHaveLength(1);
    expect(storedVariables()[0]).toMatchObject({
      key: "NACOS_USER",
      value: "nacos-user",
      secret: false,
      description: "登录用户名",
    });
    expect(screen.getByText("${NACOS_USER}")).toBeInTheDocument();
    expect(screen.getByText("登录用户名")).toBeInTheDocument();
    expect(screen.getByText("nacos-user")).toBeInTheDocument();
    expect(screen.queryByText(tr("connection.varsEmpty"))).not.toBeInTheDocument();
    // 表单回到新建态并清空
    expect(keyInput().value).toBe("");
    expect(valueInput().value).toBe("");
    expect(descInput().value).toBe("");
    expect(screen.getByRole("status")).toHaveTextContent(tr("connection.varsSaved"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("变量名为空 / 非法 / 保留字时拦截并显示原因，不落盘、不通知宿主", async () => {
    const { onChanged } = renderDialog();
    const cases: [string, string][] = [
      ["", tr("connection.varsKeyEmpty")],
      ["   ", tr("connection.varsKeyEmpty")],
      ["1ABC", tr("connection.varsKeyInvalid")],
      ["A.B", tr("connection.varsKeyInvalid")],
      ["A B", tr("connection.varsKeyInvalid")],
      ["true", tr("connection.varsKeyReserved")],
      ["NULL", tr("connection.varsKeyReserved")],
    ];
    for (const [key, message] of cases) {
      fireEvent.change(keyInput(), { target: { value: key } });
      fireEvent.change(valueInput(), { target: { value: "v" } });
      clickSave();
      expect(screen.getByRole("alert")).toHaveTextContent(message);
      expect(storedVariables()).toEqual([]);
    }
    // 修正输入后错误提示即时消失
    fireEvent.change(keyInput(), { target: { value: "GOOD_KEY" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await Promise.resolve();
    expect(onChanged).not.toHaveBeenCalled();
    expect(secureMocks.writeSecureSecret).not.toHaveBeenCalled();
  });

  it("重复变量名在提交前被拦下；编辑自身保留原变量名不算重复", async () => {
    await saveConnectionVariable({ key: "NACOS_USER", value: "first", secret: false });
    const { onChanged } = renderDialog();

    fill("NACOS_USER", "second");
    clickSave();
    expect(screen.getByRole("alert")).toHaveTextContent(tr("connection.varsKeyDuplicate", { key: "NACOS_USER" }));
    expect(storedVariables()).toHaveLength(1);
    expect(storedVariables()[0].value).toBe("first");
    expect(onChanged).not.toHaveBeenCalled();

    // 编辑原变量：回填非密钥明文，改值后用同名保存应通过
    fireEvent.click(editButton("NACOS_USER"));
    expect(keyInput().value).toBe("NACOS_USER");
    expect(valueInput().value).toBe("first");
    fireEvent.change(valueInput(), { target: { value: "updated" } });
    clickSave();
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(storedVariables()).toHaveLength(1);
    expect(storedVariables()[0]).toMatchObject({ key: "NACOS_USER", value: "updated" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("新建密钥变量：值进系统凭据库，localStorage 与界面都不出现明文", async () => {
    const { onChanged } = renderDialog();
    const secretValue = "s3cr3t-Value-ForTest!";

    fireEvent.change(keyInput(), { target: { value: "NACOS_PASSWORD" } });
    fireEvent.click(screen.getByRole("checkbox", { name: tr("connection.varsSecretLabel") }));
    // 密钥开启后值是 password 类型（PasswordField），不显示明文
    expect(valueInput()).toHaveAttribute("type", "password");
    expect(screen.getByText(tr("connection.varsSecretHint"))).toBeInTheDocument();
    fireEvent.change(valueInput(), { target: { value: secretValue } });
    clickSave();

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));

    // 值只进了系统凭据库
    expect(vault.size).toBe(1);
    expect([...vault.values()]).toEqual([secretValue]);
    const saved = storedVariables()[0];
    expect(saved).toMatchObject({ key: "NACOS_PASSWORD", value: "", secret: true });
    expect(saved.secretRef).toMatchObject({
      namespace: "connection-variable",
      ownerId: saved.id,
      field: "value",
      status: "stored",
    });
    // 本地设置原始串里没有明文
    expect(settingsRaw()).not.toContain(secretValue);
    expect(settingsRaw()).not.toContain("s3cr3t");
    // 界面：badge + 已保存状态，没有明文；输入框已清空并回到普通值输入
    expect(screen.getByText(tr("connection.varsSecretBadge"))).toBeInTheDocument();
    expect(screen.getByText(tr("connection.varsStoredInKeychain"))).toBeInTheDocument();
    expect(screen.queryByText(secretValue)).not.toBeInTheDocument();
    expect(valueInput().value).toBe("");
    expect(screen.queryByRole("checkbox", { name: tr("connection.varsSecretLabel") })).not.toBeChecked();
  });

  it("编辑密钥时留空保留原值；输入新值则替换；全程不回显明文", async () => {
    const seeded = await saveConnectionVariable({ key: "NACOS_PASSWORD", value: "old-secret", secret: true });
    const { onChanged } = renderDialog();
    expect(screen.queryByText("old-secret")).not.toBeInTheDocument();
    expect(valueInput().value).toBe("");

    // 第一次编辑：值留空 + 改说明 → 原密钥保留
    fireEvent.click(editButton("NACOS_PASSWORD"));
    expect(keyInput().value).toBe("NACOS_PASSWORD");
    expect(valueInput()).toHaveAttribute("type", "password");
    expect(valueInput().value).toBe("");
    expect(valueInput()).toHaveAttribute("placeholder", tr("connection.varsSecretKeepPlaceholder"));
    fireEvent.change(descInput(), { target: { value: "Nacos 登录密码" } });
    clickSave();
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));

    expect(vault.size).toBe(1);
    expect([...vault.values()]).toEqual(["old-secret"]);
    const afterKeep = storedVariables()[0];
    expect(afterKeep).toMatchObject({
      id: seeded.id,
      key: "NACOS_PASSWORD",
      value: "",
      secret: true,
      description: "Nacos 登录密码",
    });
    expect(afterKeep.secretRef?.ref).toBe(seeded.secretRef?.ref);
    expect(settingsRaw()).not.toContain("old-secret");
    expect(screen.getByText(tr("connection.varsStoredInKeychain"))).toBeInTheDocument();
    expect(screen.getByText("Nacos 登录密码")).toBeInTheDocument();

    // 第二次编辑：填新值 → 凭据库更新
    fireEvent.click(editButton("NACOS_PASSWORD"));
    expect(valueInput().value).toBe("");
    fireEvent.change(valueInput(), { target: { value: "new-secret" } });
    clickSave();
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));

    expect(vault.size).toBe(1);
    expect([...vault.values()]).toEqual(["new-secret"]);
    expect(storedVariables()[0].value).toBe("");
    expect(settingsRaw()).not.toContain("new-secret");
    expect(screen.queryByText("new-secret")).not.toBeInTheDocument();
  });

  it("把已有密钥改成普通变量：提示旧密钥会被清除，保存后凭据库清空、明文只留在设置里", async () => {
    await saveConnectionVariable({ key: "NACOS_PASSWORD", value: "was-secret", secret: true });
    const { onChanged } = renderDialog();

    fireEvent.click(editButton("NACOS_PASSWORD"));
    fireEvent.click(screen.getByRole("checkbox", { name: tr("connection.varsSecretLabel") }));
    expect(screen.getByText(tr("connection.varsUnsecretHint"))).toBeInTheDocument();
    expect(valueInput()).toHaveAttribute("type", "text");
    fireEvent.change(valueInput(), { target: { value: "now-plain" } });
    clickSave();

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(vault.size).toBe(0);
    const saved = storedVariables()[0];
    expect(saved).toMatchObject({ key: "NACOS_PASSWORD", value: "now-plain", secret: false });
    expect(saved.secretRef).toBeUndefined();
    expect(screen.getByText("now-plain")).toBeInTheDocument();
    expect(screen.queryByText(tr("connection.varsSecretBadge"))).not.toBeInTheDocument();
  });

  it("删除需要二次确认：可取消；Esc 先撤销确认再关弹层；确认后删元数据与凭据并通知宿主", async () => {
    await saveConnectionVariable({ key: "NACOS_PASSWORD", value: "to-delete", secret: true });
    await saveConnectionVariable({ key: "OTHER", value: "keep-me", secret: false });
    const { onChanged, onClose } = renderDialog();
    expect(vault.size).toBe(1);

    // 第一次点击：只进入确认态，不删除
    fireEvent.click(deleteButton("NACOS_PASSWORD"));
    expect(screen.getByText(tr("connection.varsDeletePrompt", { key: "NACOS_PASSWORD" }))).toBeInTheDocument();
    expect(storedVariables()).toHaveLength(2);
    expect(vault.size).toBe(1);
    expect(onChanged).not.toHaveBeenCalled();

    // 取消：回到普通行，数据不动
    fireEvent.click(screen.getByRole("button", { name: tr("common.cancel") }));
    expect(screen.queryByText(tr("connection.varsDeletePrompt", { key: "NACOS_PASSWORD" }))).not.toBeInTheDocument();
    expect(storedVariables()).toHaveLength(2);

    // 再次进入确认态，Esc 只撤销确认，不关闭整个变量弹层
    fireEvent.click(deleteButton("NACOS_PASSWORD"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByText(tr("connection.varsDeletePrompt", { key: "NACOS_PASSWORD" }))).not.toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(storedVariables()).toHaveLength(2);

    // 没有确认态时 Esc 才关闭弹层
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 第三次进入确认态并确认删除
    // 先点「编辑」让该变量处于编辑态，验证删除后表单复位
    fireEvent.click(editButton("NACOS_PASSWORD"));
    expect(keyInput().value).toBe("NACOS_PASSWORD");
    fireEvent.click(deleteButton("NACOS_PASSWORD"));
    fireEvent.click(screen.getByRole("button", { name: tr("connection.varsDeleteConfirm") }));

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(storedVariables()).toHaveLength(1);
    expect(storedVariables()[0]).toMatchObject({ key: "OTHER", value: "keep-me" });
    expect(vault.size).toBe(0);
    expect(secureMocks.deleteSecureSecret).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("${NACOS_PASSWORD}")).not.toBeInTheDocument();
    expect(screen.getByText("${OTHER}")).toBeInTheDocument();
    // 被删变量原本在编辑态：表单复位为新建
    expect(keyInput().value).toBe("");
    expect(valueInput().value).toBe("");
    expect(screen.getByRole("status")).toHaveTextContent(tr("connection.varsDeleted"));
  });

  it("保存失败时显示原因、保留用户输入且不通知宿主", async () => {
    secureMocks.writeSecureSecret.mockRejectedValueOnce(new Error("keyring locked"));
    const { onChanged } = renderDialog();

    fireEvent.change(keyInput(), { target: { value: "NACOS_PASSWORD" } });
    fireEvent.click(screen.getByRole("checkbox", { name: tr("connection.varsSecretLabel") }));
    fireEvent.change(valueInput(), { target: { value: "cannot-store" } });
    clickSave();

    await waitFor(() => expect(screen.getByText(tr("connection.varsSaveFailed", { error: "keyring locked" }))).toBeInTheDocument());
    expect(onChanged).not.toHaveBeenCalled();
    expect(storedVariables()).toEqual([]);
    expect(keyInput().value).toBe("NACOS_PASSWORD");
    expect(valueInput().value).toBe("cannot-store");
    expect(screen.getByRole("checkbox", { name: tr("connection.varsSecretLabel") })).toBeChecked();
    expect(settingsRaw()).not.toContain("cannot-store");
  });

  it("底部关闭按钮关闭弹层", () => {
    const { onClose } = renderDialog();
    const buttons = screen.getAllByRole("button", { name: tr("common.close") });
    expect(buttons.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(buttons[buttons.length - 1]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("ConnectionManager 集成 · 全局变量入口", () => {
  it("左栏按钮带数量并打开弹层；表单顶部有变量提示；保存后刷新连接列表并清理所有连接令牌", async () => {
    localStorage.setItem(
      "cs.connections",
      JSON.stringify([
        {
          id: "conn-1",
          name: "网关",
          projectName: "默认项目",
          environmentName: "开发",
          sourceName: "云端来源",
          sourceType: "nacos",
          provider: "nacos",
          baseUrl: "https://a.example.com/nacos",
          username: "nacos",
          password: "",
        },
        {
          id: "conn-2",
          name: "订单",
          projectName: "默认项目",
          environmentName: "开发",
          sourceName: "云端来源",
          sourceType: "nacos",
          provider: "nacos",
          baseUrl: "https://b.example.com/nacos",
          username: "nacos",
          password: "",
        },
      ])
    );
    const onChange = vi.fn();
    render(
      <I18nProvider>
        <ConnectionManager onClose={vi.fn()} onChange={onChange} embedded />
      </I18nProvider>
    );

    // 表单顶部的提示行
    expect(document.querySelector(".conn-form .conn-vars-hint")).toHaveTextContent(tr("connection.varsHint"));

    // 左栏入口按钮：类名 + 数量 + 位于连接列表内
    const entry = screen.getByRole("button", { name: tr("connection.varsButton", { count: 0 }) });
    expect(entry).toHaveClass("btn", "btn-ghost", "btn-sm", "conn-variables-btn");
    expect(entry.closest(".conn-list")).not.toBeNull();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.click(entry);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText(tr("connection.varsEmpty"))).toBeInTheDocument();

    fill("NACOS_USER", "nacos-user");
    clickSave();

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    // 两条连接全部清 token（即便它们并不引用该变量）
    expect(apiMocks.clearToken).toHaveBeenCalledTimes(2);
    expect(apiMocks.clearToken).toHaveBeenCalledWith("conn-1", "https://a.example.com/nacos");
    expect(apiMocks.clearToken).toHaveBeenCalledWith("conn-2", "https://b.example.com/nacos");
    // 数量已刷新、列表里出现新变量
    expect(screen.getByRole("button", { name: tr("connection.varsButton", { count: 1 }) })).toBeInTheDocument();
    expect(screen.getByText("${NACOS_USER}")).toBeInTheDocument();

    // 关闭弹层：左栏按钮仍在，数量保持 1
    const closeButtons = screen.getAllByRole("button", { name: tr("common.close") });
    fireEvent.click(closeButtons[closeButtons.length - 1]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: tr("connection.varsButton", { count: 1 }) })).toBeInTheDocument();
  });
});
