package ssh

// 通用主机密钥挑战快照的判据：任何真实拨号握手（隧道启动、测试连接等）只要在
// KnownHosts.HostKeyCallback 被拦下，就要留下完整、可展示、可直接交给
// TrustHostKey 的结构化挑战；信任成功后清理，失败保留；全程不碰凭据。

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"golang.org/x/crypto/ssh"
)

func mustChallengeJSON(t *testing.T, challenge *HostKeyChallenge) string {
	t.Helper()
	raw, err := json.Marshal(challenge)
	if err != nil {
		t.Fatalf("json.Marshal(challenge): %v", err)
	}
	return string(raw)
}

func assertChallengeJSONHasNoCredentials(t *testing.T, challenge *HostKeyChallenge) {
	t.Helper()
	text := mustChallengeJSON(t, challenge)
	for _, secret := range []string{
		"top-secret-pw-123", "secret-key-material", "secret-pass-456",
		`"password"`, `"privateKey"`, `"passphrase"`, `"username"`,
	} {
		if strings.Contains(text, secret) {
			t.Fatalf("挑战 JSON 泄漏了凭据/配置字段 %q: %s", secret, text)
		}
	}
}

// 未知主机：真实拨号路径（Tunnel.Start → 假 dialer → HostKeyCallback）被拦下时，
// KnownHosts 必须记下与 HostKeyError 同源、且能被 TrustHostKey 直接消费的挑战。
func TestHostKeyCallbackRecordsUnknownChallenge(t *testing.T) {
	khPath := filepath.Join(t.TempDir(), "known_hosts")
	kh := NewKnownHosts(khPath)
	serverKey, wire := testServerKey(t)
	keyB64 := base64.StdEncoding.EncodeToString(wire)
	cfg := hostKeyConfig("jump-a.example.com", 2223)

	tunnel := NewTunnel(cfg, kh)
	tunnel.dialer = (&keyPresentingDialer{host: cfg.Host, port: cfg.Port, key: serverKey}).dial

	port, err := tunnel.Start()
	if port != 0 {
		t.Fatalf("未知主机却拿到了端口 %d", port)
	}
	wantErrFingerprint := fingerprintOf(wire)
	var hke *HostKeyError
	if !asHostKeyError(err, &hke) || hke.Verdict != HostKeyUnknown {
		t.Fatalf("err = %v, want *HostKeyError(hostKeyUnknown)", err)
	}
	if hke.Fingerprint != wantErrFingerprint {
		t.Fatalf("HostKeyError.Fingerprint = %q, want %q", hke.Fingerprint, wantErrFingerprint)
	}

	challenge := kh.LastHostKeyChallenge()
	if challenge == nil {
		t.Fatal("hostKeyUnknown 后 LastHostKeyChallenge() = nil，挑战没有记录")
	}
	want := HostKeyChallenge{
		Verdict:        HostKeyUnknown,
		Host:           "jump-a.example.com",
		Port:           2223,
		RecordID:       "[jump-a.example.com]:2223",
		KeyType:        "ssh-ed25519",
		Fingerprint:    wantErrFingerprint,
		KeyBase64:      keyB64,
		KnownHostsPath: khPath,
	}
	if *challenge != want {
		t.Fatalf("challenge = %+v, want %+v", *challenge, want)
	}

	// KeyBase64 必须是服务端出示公钥 Marshal 后的标准 base64（TrustHostKey 期望的格式）。
	decoded, err := base64.StdEncoding.DecodeString(challenge.KeyBase64)
	if err != nil {
		t.Fatalf("challenge.KeyBase64 不是标准 base64: %v", err)
	}
	if !bytes.Equal(decoded, wire) {
		t.Fatalf("KeyBase64 解码后 = %x, want %x", decoded, wire)
	}
	parsed, err := ssh.ParsePublicKey(decoded)
	if err != nil {
		t.Fatalf("KeyBase64 解出的不是可解析公钥: %v", err)
	}
	if parsed.Type() != challenge.KeyType {
		t.Fatalf("KeyBase64 解出的算法 %q != KeyType %q", parsed.Type(), challenge.KeyType)
	}

	// JSON 契约：前端按这些字段名取值。
	text := mustChallengeJSON(t, challenge)
	for _, fragment := range []string{
		`"verdict":"hostKeyUnknown"`,
		`"host":"jump-a.example.com"`,
		`"port":2223`,
		`"recordId":"[jump-a.example.com]:2223"`,
		`"keyType":"ssh-ed25519"`,
		`"fingerprint":"` + wantErrFingerprint + `"`,
		`"keyBase64":"` + keyB64 + `"`,
		`"knownHostsPath":`,
	} {
		if !strings.Contains(text, fragment) {
			t.Fatalf("挑战 JSON 缺字段 %s: %s", fragment, text)
		}
	}
	for _, absent := range []string{`"hostname"`, `"recordFingerprint"`} {
		if strings.Contains(text, absent) {
			t.Fatalf("未知主机挑战不应带 %s: %s", absent, text)
		}
	}
	assertChallengeJSONHasNoCredentials(t, challenge)

	// 按 recordID 也应能查到同一份副本。
	byID := kh.HostKeyChallenge(want.RecordID)
	if byID == nil || *byID != want {
		t.Fatalf("HostKeyChallenge(%q) = %+v, want %+v", want.RecordID, byID, want)
	}

	// 未确认前绝不写 known_hosts。
	if _, err := os.Stat(khPath); !os.IsNotExist(err) {
		t.Fatalf("未确认信任却创建了 known_hosts（err=%v）", err)
	}

	// 直接拿挑战字段信任：必须被 Add 接受，并清理待确认挑战。
	if err := kh.Add(challenge.Host, challenge.Port, challenge.KeyType, challenge.KeyBase64); err != nil {
		t.Fatalf("用挑战字段 TrustHostKey 失败: %v", err)
	}
	if got := kh.LastHostKeyChallenge(); got != nil {
		t.Fatalf("信任成功后 LastHostKeyChallenge() = %+v, want nil", *got)
	}
	if got := kh.HostKeyChallenge(want.RecordID); got != nil {
		t.Fatalf("信任成功后 HostKeyChallenge = %+v, want nil", *got)
	}
	if got := kh.TakeHostKeyChallenge(want.RecordID); got != nil {
		t.Fatalf("信任成功后 TakeHostKeyChallenge = %+v, want nil", *got)
	}
	raw, err := os.ReadFile(khPath)
	if err != nil {
		t.Fatalf("信任成功后读取 known_hosts 失败: %v", err)
	}
	if n := strings.Count(string(raw), keyB64); n != 1 {
		t.Fatalf("known_hosts 里该公钥记录数 = %d, want 1: %s", n, raw)
	}

	// 确认信任后重试即可：同一条隧道再次 Start 应建连成功且不再产生挑战。
	port, err = tunnel.Start()
	if err != nil || port <= 0 {
		t.Fatalf("信任后重试 Start = (%d, %v), want 成功", port, err)
	}
	tunnel.Stop()
	if got := kh.LastHostKeyChallenge(); got != nil {
		t.Fatalf("已信任握手后仍有残留挑战: %+v", *got)
	}
}

// path 为空的纯内存单测模式同样要记录挑战，path 字段为空串。
func TestHostKeyChallengePureMemoryMode(t *testing.T) {
	kh := NewKnownHosts("")
	key, wire := testServerKey(t)

	err := kh.HostKeyCallback("jump-a.example.com", 22)("jump-a.example.com", nil, key)
	var hke *HostKeyError
	if !asHostKeyError(err, &hke) || hke.Verdict != HostKeyUnknown {
		t.Fatalf("err = %v, want hostKeyUnknown", err)
	}

	challenge := kh.LastHostKeyChallenge()
	if challenge == nil {
		t.Fatal("内存模式没有记录挑战")
	}
	if challenge.Verdict != HostKeyUnknown || challenge.Host != "jump-a.example.com" ||
		challenge.Port != 22 || challenge.RecordID != "jump-a.example.com" ||
		challenge.KnownHostsPath != "" || challenge.KeyBase64 != base64.StdEncoding.EncodeToString(wire) ||
		challenge.Fingerprint != fingerprintOf(wire) {
		t.Fatalf("内存模式挑战字段不对: %+v", *challenge)
	}
	if err := kh.Add(challenge.Host, challenge.Port, challenge.KeyType, challenge.KeyBase64); err != nil {
		t.Fatalf("内存模式 Trust 失败: %v", err)
	}
	if got := kh.LastHostKeyChallenge(); got != nil {
		t.Fatalf("内存模式信任后挑战未清理: %+v", *got)
	}
}

// 指纹变更：记录 changed 挑战（含 RecordFingerprint），绝不写盘；用展示的公钥去
// Trust 会被拒绝且挑战保留。
func TestHostKeyCallbackRecordsChangedChallenge(t *testing.T) {
	khPath := filepath.Join(t.TempDir(), "known_hosts")
	kh := NewKnownHosts(khPath)
	recordedKey, recordedWire := testServerKey(t)
	if err := kh.Add("jump-a.example.com", 2223, recordedKey.Type(), base64.StdEncoding.EncodeToString(recordedWire)); err != nil {
		t.Fatalf("Add(recorded): %v", err)
	}
	before, err := os.ReadFile(khPath)
	if err != nil {
		t.Fatalf("ReadFile(before): %v", err)
	}
	attackerKey, attackerWire := testServerKey(t)
	attackerB64 := base64.StdEncoding.EncodeToString(attackerWire)

	callbackErr := kh.HostKeyCallback("jump-a.example.com", 2223)(
		net.JoinHostPort("jump-a.example.com", "2223"), nil, attackerKey,
	)
	var hke *HostKeyError
	if !asHostKeyError(callbackErr, &hke) || hke.Verdict != HostKeyChanged {
		t.Fatalf("err = %v, want hostKeyChanged", callbackErr)
	}

	challenge := kh.LastHostKeyChallenge()
	if challenge == nil {
		t.Fatal("hostKeyChanged 后没有记录挑战")
	}
	want := HostKeyChallenge{
		Verdict:           HostKeyChanged,
		Host:              "jump-a.example.com",
		Port:              2223,
		RecordID:          "[jump-a.example.com]:2223",
		KeyType:           attackerKey.Type(),
		Fingerprint:       fingerprintOf(attackerWire),
		KeyBase64:         attackerB64,
		RecordFingerprint: fingerprintOf(recordedWire),
		KnownHostsPath:    khPath,
	}
	if *challenge != want {
		t.Fatalf("changed challenge = %+v, want %+v", *challenge, want)
	}
	if hke.RecordFingerprint != challenge.RecordFingerprint || hke.Fingerprint != challenge.Fingerprint {
		t.Fatalf("HostKeyError 与 challenge 指纹不一致: err=%+v challenge=%+v", *hke, *challenge)
	}
	assertChallengeJSONHasNoCredentials(t, challenge)

	// 硬阻断：known_hosts 原样不动，新钥匙绝不被写入。
	after, err := os.ReadFile(khPath)
	if err != nil {
		t.Fatalf("ReadFile(after): %v", err)
	}
	if !bytes.Equal(before, after) {
		t.Fatalf("hostKeyChanged 改动了 known_hosts:\nbefore=%s\nafter=%s", before, after)
	}
	if strings.Contains(string(after), attackerB64) {
		t.Fatal("hostKeyChanged 把攻击者出示的公钥写进了 known_hosts")
	}

	// 想信任这把新钥匙：Add 拒绝（同一记录已有另一把），挑战保留。
	if err := kh.Add(challenge.Host, challenge.Port, challenge.KeyType, challenge.KeyBase64); err == nil {
		t.Fatal("hostKeyChanged 后 Add 新钥匙成功了，硬阻断被绕过")
	}
	if got := kh.HostKeyChallenge(want.RecordID); got == nil || got.Verdict != HostKeyChanged {
		t.Fatalf("失败的信任不应清理挑战: %+v", got)
	}
	// 幂等信任旧记录钥匙不会误清「另一把钥匙」的 changed 挑战。
	if err := kh.Add("jump-a.example.com", 2223, recordedKey.Type(), base64.StdEncoding.EncodeToString(recordedWire)); err != nil {
		t.Fatalf("幂等信任旧钥匙失败: %v", err)
	}
	if got := kh.HostKeyChallenge(want.RecordID); got == nil || got.Verdict != HostKeyChanged {
		t.Fatalf("幂等信任旧钥匙误清了 changed 挑战: %+v", got)
	}
	if got := kh.TakeHostKeyChallenge(want.RecordID); got == nil || *got != want {
		t.Fatalf("TakeHostKeyChallenge = %+v, want %+v", got, want)
	}
	if got := kh.LastHostKeyChallenge(); got != nil {
		t.Fatalf("取走唯一挑战后 Last = %+v, want nil", *got)
	}
	after, _ = os.ReadFile(khPath)
	if !bytes.Equal(before, after) {
		t.Fatalf("被拒的信任改动了 known_hosts:\nbefore=%s\nafter=%s", before, after)
	}
}

// 握手主机名与拨号目标不符：记录 mismatch 挑战（带 Hostname、不带 RecordFingerprint），
// 不写盘、不引导信任新钥匙；错误与挑战同时可用。
func TestHostKeyCallbackRecordsMismatchChallenge(t *testing.T) {
	khPath := filepath.Join(t.TempDir(), "known_hosts")
	kh := NewKnownHosts(khPath)
	recordedKey, recordedWire := testServerKey(t)
	recordedB64 := base64.StdEncoding.EncodeToString(recordedWire)
	if err := kh.Add("jump-a.example.com", 22, recordedKey.Type(), recordedB64); err != nil {
		t.Fatalf("Add: %v", err)
	}
	before, err := os.ReadFile(khPath)
	if err != nil {
		t.Fatalf("ReadFile(before): %v", err)
	}

	callbackErr := kh.HostKeyCallback("jump-a.example.com", 22)(
		net.JoinHostPort("other.example.com", "22"), nil, recordedKey,
	)
	var hke *HostKeyError
	if !asHostKeyError(callbackErr, &hke) || hke.Verdict != HostKeyMismatch {
		t.Fatalf("err = %v, want hostKeyMismatch", callbackErr)
	}

	challenge := kh.LastHostKeyChallenge()
	if challenge == nil {
		t.Fatal("hostKeyMismatch 后没有记录挑战")
	}
	want := HostKeyChallenge{
		Verdict:        HostKeyMismatch,
		Host:           "jump-a.example.com",
		Port:           22,
		RecordID:       "jump-a.example.com",
		Hostname:       "other.example.com",
		KeyType:        recordedKey.Type(),
		Fingerprint:    fingerprintOf(recordedWire),
		KeyBase64:      recordedB64,
		KnownHostsPath: khPath,
	}
	if *challenge != want {
		t.Fatalf("mismatch challenge = %+v, want %+v", *challenge, want)
	}
	if challenge.RecordFingerprint != "" {
		t.Fatalf("mismatch 不应带 RecordFingerprint: %q", challenge.RecordFingerprint)
	}
	text := mustChallengeJSON(t, challenge)
	if !strings.Contains(text, `"hostname":"other.example.com"`) {
		t.Fatalf("mismatch 挑战 JSON 缺 hostname: %s", text)
	}
	if strings.Contains(text, `"recordFingerprint"`) {
		t.Fatalf("mismatch 挑战 JSON 不应带 recordFingerprint: %s", text)
	}
	assertChallengeJSONHasNoCredentials(t, challenge)

	after, err := os.ReadFile(khPath)
	if err != nil {
		t.Fatalf("ReadFile(after): %v", err)
	}
	if !bytes.Equal(before, after) {
		t.Fatalf("hostKeyMismatch 改动了 known_hosts:\nbefore=%s\nafter=%s", before, after)
	}
	if got := kh.TakeHostKeyChallenge("jump-a.example.com"); got == nil || *got != want {
		t.Fatalf("TakeHostKeyChallenge = %+v, want %+v", got, want)
	}
}

// 多 host：按 recordID 各自保留、Last 指向最新；清理最新的一条要回退到其余里最新的。
func TestHostKeyChallengesTrackMultipleHosts(t *testing.T) {
	kh := NewKnownHosts("")
	keyA, wireA := testServerKey(t)
	keyB, wireB := testServerKey(t)

	if err := kh.HostKeyCallback("a.example.com", 2223)(net.JoinHostPort("a.example.com", "2223"), nil, keyA); err == nil {
		t.Fatal("a 未知主机应被拦下")
	}
	if err := kh.HostKeyCallback("b.example.com", 22)("b.example.com", nil, keyB); err == nil {
		t.Fatal("b 未知主机应被拦下")
	}
	idA := "[a.example.com]:2223"
	idB := "b.example.com"

	gotB := kh.LastHostKeyChallenge()
	if gotB == nil || gotB.Host != "b.example.com" || gotB.KeyBase64 != base64.StdEncoding.EncodeToString(wireB) {
		t.Fatalf("Last 应为 b 主机的挑战, got %+v", gotB)
	}
	gotA := kh.HostKeyChallenge(idA)
	if gotA == nil || gotA.Host != "a.example.com" || gotA.KeyBase64 != base64.StdEncoding.EncodeToString(wireA) {
		t.Fatalf("HostKeyChallenge(%q) = %+v", idA, gotA)
	}
	if got := kh.HostKeyChallenge("missing.example.com"); got != nil {
		t.Fatalf("未记录的 recordID 应返回 nil, got %+v", *got)
	}

	// Take 只取走指定记录，Last 仍是更新的那一条。
	taken := kh.TakeHostKeyChallenge(idA)
	if taken == nil || taken.Host != "a.example.com" {
		t.Fatalf("TakeHostKeyChallenge(%q) = %+v", idA, taken)
	}
	if again := kh.TakeHostKeyChallenge(idA); again != nil {
		t.Fatalf("第二次 Take 应返回 nil, got %+v", *again)
	}
	if last := kh.LastHostKeyChallenge(); last == nil || last.RecordID != idB {
		t.Fatalf("取走较旧记录后 Last 应仍为 b, got %+v", last)
	}

	// a 再次失败成为最新；此时信任 a（Add）后 Last 应回退到 b。
	if err := kh.HostKeyCallback("a.example.com", 2223)(net.JoinHostPort("a.example.com", "2223"), nil, keyA); err == nil {
		t.Fatal("a 未知主机应被拦下")
	}
	if last := kh.LastHostKeyChallenge(); last == nil || last.Host != "a.example.com" {
		t.Fatalf("a 再次失败后 Last 应为 a, got %+v", last)
	}
	if err := kh.Add("a.example.com", 2223, keyA.Type(), base64.StdEncoding.EncodeToString(wireA)); err != nil {
		t.Fatalf("信任 a 失败: %v", err)
	}
	if got := kh.HostKeyChallenge(idA); got != nil {
		t.Fatalf("信任 a 后其挑战应被清理, got %+v", *got)
	}
	if last := kh.LastHostKeyChallenge(); last == nil || last.RecordID != idB {
		t.Fatalf("清理最新 a 后 Last 应回退到 b, got %+v", last)
	}
	if err := kh.Add("b.example.com", 22, keyB.Type(), base64.StdEncoding.EncodeToString(wireB)); err != nil {
		t.Fatalf("信任 b 失败: %v", err)
	}
	if last := kh.LastHostKeyChallenge(); last != nil {
		t.Fatalf("全部清理后 Last 应为 nil, got %+v", *last)
	}
}

// 并发：多 host 同时握手失败 + 并发读取/取走挑战，不得 panic/数据竞争（-race 可验）。
func TestHostKeyChallengeConcurrentAccess(t *testing.T) {
	kh := NewKnownHosts("")
	key, wire := testServerKey(t)
	keyB64 := base64.StdEncoding.EncodeToString(wire)
	const workers = 12

	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			host := fmt.Sprintf("host-%d.example.com", index)
			id := fmt.Sprintf("[%s]:2223", host)
			dialAddr := net.JoinHostPort(host, "2223")
			for round := 0; round < 15; round++ {
				if err := kh.HostKeyCallback(host, 2223)(dialAddr, nil, key); err == nil {
					t.Errorf("%s 未知主机握手不应放行", host)
					return
				}
				got := kh.LastHostKeyChallenge()
				if got == nil || got.KeyBase64 != keyB64 || got.Verdict != HostKeyUnknown {
					t.Errorf("LastHostKeyChallenge = %+v, want hostKeyUnknown/%s", got, host)
					return
				}
				if byID := kh.HostKeyChallenge(id); byID == nil || byID.Host != host || byID.KeyBase64 != keyB64 {
					t.Errorf("HostKeyChallenge(%q) = %+v", id, byID)
					return
				}
				if round%4 == 0 {
					kh.TakeHostKeyChallenge(id)
				}
				if round%7 == 0 {
					kh.ClearHostKeyChallenge(id)
				}
			}
			// 收尾：每条记录再留一份待确认挑战，供最后逐条核对。
			if err := kh.HostKeyCallback(host, 2223)(dialAddr, nil, key); err == nil {
				t.Errorf("%s 末尾握手不应放行", host)
			}
		}(i)
	}
	wg.Wait()

	if t.Failed() {
		return
	}
	last := kh.LastHostKeyChallenge()
	if last == nil || last.Verdict != HostKeyUnknown || last.KeyBase64 != keyB64 {
		t.Fatalf("并发后 LastHostKeyChallenge = %+v", last)
	}
	for i := 0; i < workers; i++ {
		host := fmt.Sprintf("host-%d.example.com", i)
		id := fmt.Sprintf("[%s]:2223", host)
		got := kh.TakeHostKeyChallenge(id)
		if got == nil || got.Host != host || got.KeyBase64 != keyB64 {
			t.Fatalf("并发后 TakeHostKeyChallenge(%q) = %+v", id, got)
		}
	}
	if got := kh.LastHostKeyChallenge(); got != nil {
		t.Fatalf("全部取走后 Last = %+v, want nil", *got)
	}
}

// Manager 转发：CreateTunnel 真实拨号路径遇到的未知挑战可通过 Manager 取到，
// 并且用的就是 Manager.KnownHosts() 返回的同一实例；信任后清理、重试成功。
func TestManagerLastHostKeyChallengeUnknown(t *testing.T) {
	khPath := filepath.Join(t.TempDir(), "known_hosts")
	manager := NewManager(func() string { return khPath })
	if got := manager.LastHostKeyChallenge(); got != nil {
		t.Fatalf("尚未拨号时 LastHostKeyChallenge = %+v, want nil", *got)
	}
	if got := manager.HostKeyChallenge("[jump-a.example.com]:2223"); got != nil {
		t.Fatalf("尚未拨号时 HostKeyChallenge = %+v, want nil", *got)
	}
	if got := manager.TakeHostKeyChallenge("missing"); got != nil {
		t.Fatalf("TakeHostKeyChallenge(missing) = %+v, want nil", *got)
	}

	serverKey, wire := testServerKey(t)
	cfg := hostKeyConfig("jump-a.example.com", 2223)
	dialer := &keyPresentingDialer{host: cfg.Host, port: cfg.Port, key: serverKey}
	var passedKnownHosts *KnownHosts
	manager.newTunnel = func(config Config, hostKeys *KnownHosts) *Tunnel {
		passedKnownHosts = hostKeys
		tunnel := NewTunnel(config, hostKeys)
		tunnel.dialer = dialer.dial
		return tunnel
	}

	if _, err := manager.CreateTunnel("conn-a", cfg); err == nil {
		t.Fatal("未知主机首连应被拦下")
	}
	shared, err := manager.KnownHosts()
	if err != nil {
		t.Fatalf("KnownHosts: %v", err)
	}
	if passedKnownHosts != shared {
		t.Fatal("CreateTunnel 使用的 KnownHosts 不是 Manager 共享实例")
	}

	challenge := manager.LastHostKeyChallenge()
	if challenge == nil {
		t.Fatal("CreateTunnel 未知主机后 Manager.LastHostKeyChallenge() = nil")
	}
	if challenge.Verdict != HostKeyUnknown || challenge.Host != cfg.Host || challenge.Port != cfg.Port ||
		challenge.RecordID != "[jump-a.example.com]:2223" || challenge.KeyType != serverKey.Type() ||
		challenge.Fingerprint != fingerprintOf(wire) || challenge.KeyBase64 != base64.StdEncoding.EncodeToString(wire) ||
		challenge.KnownHostsPath != khPath {
		t.Fatalf("Manager 挑战字段不对: %+v", *challenge)
	}
	if byID := manager.HostKeyChallenge(challenge.RecordID); byID == nil || !reflect.DeepEqual(byID, challenge) {
		t.Fatalf("Manager.HostKeyChallenge(%q) = %+v, want %+v", challenge.RecordID, byID, challenge)
	}
	if _, err := os.Stat(khPath); !os.IsNotExist(err) {
		t.Fatalf("未确认信任却创建了 known_hosts（err=%v）", err)
	}

	if err := manager.TrustHostKey(challenge.Host, challenge.Port, challenge.KeyType, challenge.KeyBase64); err != nil {
		t.Fatalf("TrustHostKey: %v", err)
	}
	if got := manager.LastHostKeyChallenge(); got != nil {
		t.Fatalf("TrustHostKey 后 LastHostKeyChallenge = %+v, want nil", *got)
	}
	if got := manager.HostKeyChallenge(challenge.RecordID); got != nil {
		t.Fatalf("TrustHostKey 后 HostKeyChallenge = %+v, want nil", *got)
	}

	port, err := manager.CreateTunnel("conn-a", cfg)
	if err != nil || port <= 0 {
		t.Fatalf("信任后重试 CreateTunnel = (%d, %v), want 成功", port, err)
	}
	manager.StopAll()

	// 同一份 Manager 的 known_hosts 文件已经落盘该公钥。
	raw, err := os.ReadFile(khPath)
	if err != nil || !strings.Contains(string(raw), challenge.KeyBase64) {
		t.Fatalf("信任后 known_hosts 未落盘该公钥: err=%v content=%s", err, raw)
	}
}

// Manager 转发 changed：硬阻断、不写盘；想信任新钥匙会失败且挑战保留。
func TestManagerLastHostKeyChallengeChangedIsHardBlocked(t *testing.T) {
	khPath := filepath.Join(t.TempDir(), "known_hosts")
	recordedKey, recordedWire := testServerKey(t)
	recordedB64 := base64.StdEncoding.EncodeToString(recordedWire)
	seed := NewKnownHosts(khPath)
	if err := seed.Add("jump-a.example.com", 2223, recordedKey.Type(), recordedB64); err != nil {
		t.Fatalf("seed Add: %v", err)
	}
	before, err := os.ReadFile(khPath)
	if err != nil {
		t.Fatalf("ReadFile(before): %v", err)
	}

	manager := NewManager(func() string { return khPath })
	attackerKey, attackerWire := testServerKey(t)
	cfg := hostKeyConfig("jump-a.example.com", 2223)
	dialer := &keyPresentingDialer{host: cfg.Host, port: cfg.Port, key: attackerKey}
	manager.newTunnel = func(config Config, hostKeys *KnownHosts) *Tunnel {
		tunnel := NewTunnel(config, hostKeys)
		tunnel.dialer = dialer.dial
		return tunnel
	}

	_, createErr := manager.CreateTunnel("conn-a", cfg)
	var hke *HostKeyError
	if !asHostKeyError(createErr, &hke) || hke.Verdict != HostKeyChanged {
		t.Fatalf("CreateTunnel err = %v, want hostKeyChanged", createErr)
	}

	challenge := manager.LastHostKeyChallenge()
	if challenge == nil {
		t.Fatal("hostKeyChanged 后 Manager 没有记录挑战")
	}
	if challenge.Verdict != HostKeyChanged || challenge.RecordFingerprint != fingerprintOf(recordedWire) ||
		challenge.Fingerprint != fingerprintOf(attackerWire) ||
		challenge.KeyBase64 != base64.StdEncoding.EncodeToString(attackerWire) {
		t.Fatalf("Manager changed 挑战字段不对: %+v", *challenge)
	}

	if err := manager.TrustHostKey(challenge.Host, challenge.Port, challenge.KeyType, challenge.KeyBase64); err == nil {
		t.Fatal("changed 挑战的新钥匙不应被 TrustHostKey 接受")
	}
	if got := manager.LastHostKeyChallenge(); got == nil || got.Verdict != HostKeyChanged {
		t.Fatalf("TrustHostKey 失败后挑战应保留, got %+v", got)
	}
	after, err := os.ReadFile(khPath)
	if err != nil {
		t.Fatalf("ReadFile(after): %v", err)
	}
	if !bytes.Equal(before, after) {
		t.Fatalf("changed 硬阻断期间 known_hosts 被改动:\nbefore=%s\nafter=%s", before, after)
	}
	if got := manager.GetTunnel("conn-a"); got != nil {
		t.Fatal("hostKeyChanged 却留下了隧道实例")
	}

	// 用户手工清理记录后，旧挑战也应能通过 Clear 明确丢弃。
	manager.ClearHostKeyChallenge(challenge.RecordID)
	if got := manager.LastHostKeyChallenge(); got != nil {
		t.Fatalf("ClearHostKeyChallenge 后 Last = %+v, want nil", *got)
	}
}

// 同一实例上已经信任成功的握手，不应再把之前同记录的未知挑战留在 Last 上。
func TestTrustedHandshakeClearsStaleChallenge(t *testing.T) {
	kh := NewKnownHosts("")
	key, wire := testServerKey(t)
	keyB64 := base64.StdEncoding.EncodeToString(wire)

	cb := kh.HostKeyCallback("jump-a.example.com", 2223)
	if err := cb(net.JoinHostPort("jump-a.example.com", "2223"), nil, key); err == nil {
		t.Fatal("未知主机应先被拦下")
	}
	if kh.LastHostKeyChallenge() == nil {
		t.Fatal("未知主机应记录挑战")
	}
	if err := kh.Add("jump-a.example.com", 2223, key.Type(), keyB64); err != nil {
		t.Fatalf("Add: %v", err)
	}
	if kh.LastHostKeyChallenge() != nil {
		t.Fatal("Add 后旧未知挑战应清理")
	}
	if err := cb(net.JoinHostPort("jump-a.example.com", "2223"), nil, key); err != nil {
		t.Fatalf("已信任主机握手被拒: %v", err)
	}
	if got := kh.LastHostKeyChallenge(); got != nil {
		t.Fatalf("已信任握手后 Last = %+v, want nil", *got)
	}
}
