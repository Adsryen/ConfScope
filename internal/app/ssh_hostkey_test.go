package app

// SSH 主机密钥挑战的 App 侧接线：
// 前端在捕获 hostKeyUnknown / hostKeyChanged / hostKeyMismatch 错误后，通过
// SSHGetLastHostKeyChallenge / SSHGetHostKeyChallenge 取回结构化挑战；
// 确认信任走既有 TrustSSHHostKey，成功后待确认挑战被清理，失败保留。
// 这些方法只读内存：不触网、不写盘、不追加审计事件。

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"confscope/internal/audit"
	"confscope/internal/ssh"

	gossh "golang.org/x/crypto/ssh"
)

func newTestAppHostKey(t *testing.T) (gossh.PublicKey, []byte) {
	t.Helper()
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519.GenerateKey: %v", err)
	}
	key, err := gossh.NewPublicKey(pub)
	if err != nil {
		t.Fatalf("ssh.NewPublicKey: %v", err)
	}
	return key, key.Marshal()
}

// fingerprintForAppTest 与 internal/ssh 的 OpenSSH 指纹口径一致：
// SHA256: + 无填充标准 base64（SHA-256 over Marshal 后的公钥 wire 字节）。
func fingerprintForAppTest(wire []byte) string {
	sum := sha256.Sum256(wire)
	return "SHA256:" + base64.RawStdEncoding.EncodeToString(sum[:])
}

func newSSHChallengeTestApp(t *testing.T) (*App, string) {
	t.Helper()
	// TrustSSHHostKey 成功/失败都会写一条操作审计；把数据根指到临时目录，
	// 绝不触碰真实数据目录。读取挑战的绑定不得往这里追加任何内容。
	t.Setenv("CONFSCOPE_DATA_DIR", t.TempDir())
	khPath := filepath.Join(t.TempDir(), "known_hosts")
	return &App{sshMgr: ssh.NewManager(func() string { return khPath })}, khPath
}

func auditTrailLines(t *testing.T) []string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(os.Getenv("CONFSCOPE_DATA_DIR"), audit.TrailFileName))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatalf("读取审计文件失败: %v", err)
	}
	var lines []string
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.TrimSpace(line) != "" {
			lines = append(lines, line)
		}
	}
	return lines
}

// 无挑战 → nil,nil；有挑战 → 完整字段；Trust 成功后清理；重试同钥匙握手通过。
func TestSSHGetLastHostKeyChallengeLifecycle(t *testing.T) {
	app, khPath := newSSHChallengeTestApp(t)

	got, err := app.SSHGetLastHostKeyChallenge()
	if err != nil || got != nil {
		t.Fatalf("初始 SSHGetLastHostKeyChallenge() = (%+v, %v), want (nil, nil)", got, err)
	}
	got, err = app.SSHGetHostKeyChallenge("[jump-a.example.com]:2223")
	if err != nil || got != nil {
		t.Fatalf("初始 SSHGetHostKeyChallenge() = (%+v, %v), want (nil, nil)", got, err)
	}

	hostKeys, err := app.sshMgr.KnownHosts()
	if err != nil {
		t.Fatalf("KnownHosts: %v", err)
	}
	serverKey, wire := newTestAppHostKey(t)
	keyB64 := base64.StdEncoding.EncodeToString(wire)
	const host = "jump-a.example.com"
	const port = 2223
	dialAddr := net.JoinHostPort(host, strconv.Itoa(port))

	// 模拟真实握手失败：回调返回 HostKeyError，同时记录挑战。
	cbErr := hostKeys.HostKeyCallback(host, port)(dialAddr, nil, serverKey)
	if cbErr == nil {
		t.Fatal("未知主机回调应返回错误")
	}
	if _, ok := cbErr.(*ssh.HostKeyError); !ok {
		t.Fatalf("回调 err = %T, want *ssh.HostKeyError", cbErr)
	}
	if _, statErr := os.Stat(khPath); !os.IsNotExist(statErr) {
		t.Fatalf("未确认信任却创建了 known_hosts（err=%v）", statErr)
	}

	// 读取绑定不触网、不写盘、不追加审计。
	auditBefore := len(auditTrailLines(t))
	challenge, err := app.SSHGetLastHostKeyChallenge()
	if err != nil {
		t.Fatalf("SSHGetLastHostKeyChallenge: %v", err)
	}
	if challenge == nil {
		t.Fatal("hostKeyUnknown 后 SSHGetLastHostKeyChallenge() = nil")
	}
	want := ssh.HostKeyChallenge{
		Verdict:        ssh.HostKeyUnknown,
		Host:           host,
		Port:           port,
		RecordID:       "[jump-a.example.com]:2223",
		KeyType:        serverKey.Type(),
		Fingerprint:    fingerprintForAppTest(wire),
		KeyBase64:      keyB64,
		KnownHostsPath: khPath,
	}
	if !reflect.DeepEqual(*challenge, want) {
		t.Fatalf("challenge = %+v, want %+v", *challenge, want)
	}
	if _, statErr := os.Stat(khPath); !os.IsNotExist(statErr) {
		t.Fatalf("读取挑战却创建了 known_hosts（err=%v）", statErr)
	}
	if after := len(auditTrailLines(t)); after != auditBefore {
		t.Fatalf("读取挑战追加了审计事件: before=%d after=%d", auditBefore, after)
	}

	// 按 recordID 查询拿到同一份值。
	byID, err := app.SSHGetHostKeyChallenge(want.RecordID)
	if err != nil || byID == nil || !reflect.DeepEqual(*byID, want) {
		t.Fatalf("SSHGetHostKeyChallenge(%q) = (%+v, %v), want %+v", want.RecordID, byID, err, want)
	}
	if after := len(auditTrailLines(t)); after != auditBefore {
		t.Fatalf("按 recordID 读取挑战追加了审计事件: before=%d after=%d", auditBefore, after)
	}

	// 前端可直接消费的 JSON 契约：字段齐全、keyBase64 是 Marshal 后标准 base64、
	// 不含密码/私钥/口令等凭据字段。
	raw, err := json.Marshal(challenge)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	text := string(raw)
	for _, fragment := range []string{
		`"verdict":"hostKeyUnknown"`,
		`"host":"jump-a.example.com"`,
		`"port":2223`,
		`"recordId":"[jump-a.example.com]:2223"`,
		`"keyType":"ssh-ed25519"`,
		`"fingerprint":"` + want.Fingerprint + `"`,
		`"keyBase64":"` + keyB64 + `"`,
		`"knownHostsPath":`,
	} {
		if !strings.Contains(text, fragment) {
			t.Fatalf("挑战 JSON 缺字段 %s: %s", fragment, text)
		}
	}
	for _, absent := range []string{`"password"`, `"privateKey"`, `"passphrase"`, `"username"`} {
		if strings.Contains(text, absent) {
			t.Fatalf("挑战 JSON 含凭据字段 %s: %s", absent, text)
		}
	}
	decoded, err := base64.StdEncoding.DecodeString(challenge.KeyBase64)
	if err != nil || !bytes.Equal(decoded, wire) {
		t.Fatalf("keyBase64 解码后与服务端 Marshal 不一致: err=%v", err)
	}

	// 用户确认 → 现有 TrustSSHHostKey 落盘并清理挑战。
	if err := app.TrustSSHHostKey(challenge.Host, challenge.Port, challenge.KeyType, challenge.KeyBase64); err != nil {
		t.Fatalf("TrustSSHHostKey: %v", err)
	}
	if got, err := app.SSHGetLastHostKeyChallenge(); err != nil || got != nil {
		t.Fatalf("Trust 后 SSHGetLastHostKeyChallenge() = (%+v, %v), want (nil, nil)", got, err)
	}
	if got, err := app.SSHGetHostKeyChallenge(want.RecordID); err != nil || got != nil {
		t.Fatalf("Trust 后 SSHGetHostKeyChallenge() = (%+v, %v), want (nil, nil)", got, err)
	}
	fileRaw, err := os.ReadFile(khPath)
	if err != nil {
		t.Fatalf("Trust 后读取 known_hosts 失败: %v", err)
	}
	if n := strings.Count(string(fileRaw), keyB64); n != 1 {
		t.Fatalf("known_hosts 里该公钥记录数 = %d, want 1: %s", n, fileRaw)
	}

	// 确认后重试：同一把钥匙现在被放行，不再产生挑战。
	if err := hostKeys.HostKeyCallback(host, port)(dialAddr, nil, serverKey); err != nil {
		t.Fatalf("信任后重试同一把钥匙被拒: %v", err)
	}
	if got, err := app.SSHGetLastHostKeyChallenge(); err != nil || got != nil {
		t.Fatalf("重试成功后 SSHGetLastHostKeyChallenge() = (%+v, %v), want (nil, nil)", got, err)
	}

	// 第二个未知 host：Last 切到最新，按 recordID 各自隔离。
	otherKey, otherWire := newTestAppHostKey(t)
	if cbErr := hostKeys.HostKeyCallback("jump-b.example.com", 22)("jump-b.example.com", nil, otherKey); cbErr == nil {
		t.Fatal("jump-b 未知主机回调应返回错误")
	}
	latest, err := app.SSHGetLastHostKeyChallenge()
	if err != nil || latest == nil || latest.Host != "jump-b.example.com" || latest.RecordID != "jump-b.example.com" ||
		latest.KeyBase64 != base64.StdEncoding.EncodeToString(otherWire) {
		t.Fatalf("第二个 host 的 Last 挑战不对: (%+v, %v)", latest, err)
	}
	if old, _ := app.SSHGetHostKeyChallenge(want.RecordID); old != nil {
		t.Fatalf("已信任的旧 host 挑战不应复现: %+v", *old)
	}
	if err := app.TrustSSHHostKey(latest.Host, latest.Port, latest.KeyType, latest.KeyBase64); err != nil {
		t.Fatalf("Trust jump-b: %v", err)
	}
	if got, _ := app.SSHGetLastHostKeyChallenge(); got != nil {
		t.Fatalf("Trust jump-b 后 Last 应为 nil, got %+v", *got)
	}
}

// hostKeyChanged 硬阻断：挑战带 RecordFingerprint；想信任新钥匙失败、挑战保留、
// 文件原样不动；不泄漏凭据。
func TestSSHGetLastHostKeyChallengeChangedKeepsBlockAndChallenge(t *testing.T) {
	app, khPath := newSSHChallengeTestApp(t)
	hostKeys, err := app.sshMgr.KnownHosts()
	if err != nil {
		t.Fatalf("KnownHosts: %v", err)
	}
	recordedKey, recordedWire := newTestAppHostKey(t)
	recordedB64 := base64.StdEncoding.EncodeToString(recordedWire)
	if err := hostKeys.Add("jump-a.example.com", 2223, recordedKey.Type(), recordedB64); err != nil {
		t.Fatalf("Add(recorded): %v", err)
	}
	before, err := os.ReadFile(khPath)
	if err != nil {
		t.Fatalf("ReadFile(before): %v", err)
	}
	attackerKey, attackerWire := newTestAppHostKey(t)

	cbErr := hostKeys.HostKeyCallback("jump-a.example.com", 2223)(
		net.JoinHostPort("jump-a.example.com", "2223"), nil, attackerKey,
	)
	if cbErr == nil {
		t.Fatal("指纹变更应被阻断")
	}

	challenge, err := app.SSHGetLastHostKeyChallenge()
	if err != nil || challenge == nil {
		t.Fatalf("SSHGetLastHostKeyChallenge() = (%+v, %v), want changed 挑战", challenge, err)
	}
	if challenge.Verdict != ssh.HostKeyChanged ||
		challenge.Fingerprint != fingerprintForAppTest(attackerWire) ||
		challenge.RecordFingerprint != fingerprintForAppTest(recordedWire) ||
		challenge.KeyBase64 != base64.StdEncoding.EncodeToString(attackerWire) ||
		challenge.RecordID != "[jump-a.example.com]:2223" ||
		challenge.KnownHostsPath != khPath {
		t.Fatalf("changed 挑战字段不对: %+v", *challenge)
	}

	// 失败信任：错误返回、挑战保留、known_hosts 保持原样（仍是旧钥匙）。
	if err := app.TrustSSHHostKey(challenge.Host, challenge.Port, challenge.KeyType, challenge.KeyBase64); err == nil {
		t.Fatal("hostKeyChanged 后 TrustSSHHostKey(新钥匙) 应失败")
	}
	kept, err := app.SSHGetLastHostKeyChallenge()
	if err != nil || kept == nil || kept.Verdict != ssh.HostKeyChanged {
		t.Fatalf("Trust 失败后挑战应保留: (%+v, %v)", kept, err)
	}
	after, err := os.ReadFile(khPath)
	if err != nil {
		t.Fatalf("ReadFile(after): %v", err)
	}
	if !bytes.Equal(before, after) {
		t.Fatalf("hostKeyChanged 期间 known_hosts 被改动:\nbefore=%s\nafter=%s", before, after)
	}
	if strings.Contains(string(after), challenge.KeyBase64) {
		t.Fatal("hostKeyChanged 的新钥匙被写进了 known_hosts")
	}
}

// 没有 Manager 的 App（未初始化/收尾后）调用读取绑定也不应 panic。
func TestSSHGetLastHostKeyChallengeNilManager(t *testing.T) {
	var nilApp *App
	if got, err := nilApp.SSHGetLastHostKeyChallenge(); err != nil || got != nil {
		t.Fatalf("nil App SSHGetLastHostKeyChallenge() = (%+v, %v), want (nil, nil)", got, err)
	}
	if got, err := nilApp.SSHGetHostKeyChallenge("h"); err != nil || got != nil {
		t.Fatalf("nil App SSHGetHostKeyChallenge() = (%+v, %v), want (nil, nil)", got, err)
	}
	empty := &App{}
	if got, err := empty.SSHGetLastHostKeyChallenge(); err != nil || got != nil {
		t.Fatalf("空 App SSHGetLastHostKeyChallenge() = (%+v, %v), want (nil, nil)", got, err)
	}
	if got, err := empty.SSHGetHostKeyChallenge("[jump-a.example.com]:2223"); err != nil || got != nil {
		t.Fatalf("空 App SSHGetHostKeyChallenge() = (%+v, %v), want (nil, nil)", got, err)
	}
}
