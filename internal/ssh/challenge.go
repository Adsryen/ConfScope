package ssh

// HostKeyChallenge 是一次真实拨号握手被主机密钥校验拦下时的完整挑战快照。
//
// 它由 KnownHosts.HostKeyCallback 在裁决未通过（hostKeyUnknown / hostKeyChanged /
// hostKeyMismatch）时就地记录，供界面在任何 SSH 建连路径（隧道启动、测试连接等）
// 捕获到 *HostKeyError 之后取回统一信任确认窗所需的字段。
//
// 字段纪律：只含主机身份、算法、指纹与公钥本身——只够展示指纹和调用
// TrustHostKey；密码、私钥、口令与任何配置内容都不在此结构里。
type HostKeyChallenge struct {
	Verdict           HostKeyVerdict `json:"verdict"`
	Host              string         `json:"host"`
	Port              int            `json:"port"`
	RecordID          string         `json:"recordId"`
	Hostname          string         `json:"hostname,omitempty"`
	KeyType           string         `json:"keyType"`
	Fingerprint       string         `json:"fingerprint"`
	KeyBase64         string         `json:"keyBase64"`
	RecordFingerprint string         `json:"recordFingerprint,omitempty"`
	KnownHostsPath    string         `json:"knownHostsPath"`
}

// hostKeyChallengeEntry 给每条待确认挑战一个单调序号：
// 某个 recordID 的挑战被清理后，还能回退到其余待确认挑战里最新的那一条。
type hostKeyChallengeEntry struct {
	seq       uint64
	challenge HostKeyChallenge
}

// recordHostKeyChallenge 记下某个 (host, port) 最近一次未通过的裁决。
// 调用方可以持有 k.mu：锁序固定为 k.mu → k.challengeMu，二者互不反向嵌套。
func (k *KnownHosts) recordHostKeyChallenge(challenge HostKeyChallenge) {
	k.challengeMu.Lock()
	defer k.challengeMu.Unlock()

	k.challengeSeq++
	entry := hostKeyChallengeEntry{seq: k.challengeSeq, challenge: challenge}
	if k.pendingChallenges == nil {
		k.pendingChallenges = make(map[string]hostKeyChallengeEntry)
	}
	k.pendingChallenges[challenge.RecordID] = entry
	k.lastChallenge = &entry
}

// clearHostKeyChallenge 丢弃某个 recordID 的待确认挑战；
// 若它正是最新的一条，Last 回退到其余待确认挑战里最新的一条（没有则 nil）。
// 调用方需持有 k.challengeMu。
func (k *KnownHosts) clearHostKeyChallengeLocked(recordID string) {
	entry, ok := k.pendingChallenges[recordID]
	if !ok {
		return
	}
	delete(k.pendingChallenges, recordID)
	if k.lastChallenge == nil || k.lastChallenge.seq != entry.seq {
		return
	}
	var newest *hostKeyChallengeEntry
	for _, pending := range k.pendingChallenges {
		if newest == nil || pending.seq > newest.seq {
			copied := pending
			newest = &copied
		}
	}
	k.lastChallenge = newest
}

// clearHostKeyChallenge 丢弃某个 recordID 的待确认挑战。
func (k *KnownHosts) clearHostKeyChallenge(recordID string) {
	k.challengeMu.Lock()
	defer k.challengeMu.Unlock()
	k.clearHostKeyChallengeLocked(recordID)
}

// clearHostKeyChallengeForKey 只在该记录当前待确认的正是这把钥匙时才清理：
// 「信任了这把出示的钥匙」才让对应挑战失效；拿着旧记录钥匙的幂等信任
// 不会把另一把（变更/不符的）待确认挑战顺手抹掉。
func (k *KnownHosts) clearHostKeyChallengeForKey(recordID, keyBase64 string) {
	k.challengeMu.Lock()
	defer k.challengeMu.Unlock()
	entry, ok := k.pendingChallenges[recordID]
	if !ok || entry.challenge.KeyBase64 != keyBase64 {
		return
	}
	k.clearHostKeyChallengeLocked(recordID)
}

// LastHostKeyChallenge 返回最近一次未通过的主机密钥裁决快照（副本）；没有则 nil。
// 只读内存，不触网、不写盘、不记审计。
func (k *KnownHosts) LastHostKeyChallenge() *HostKeyChallenge {
	if k == nil {
		return nil
	}
	k.challengeMu.Lock()
	defer k.challengeMu.Unlock()
	if k.lastChallenge == nil {
		return nil
	}
	challenge := k.lastChallenge.challenge
	return &challenge
}

// HostKeyChallenge 按 recordID 查询待确认挑战（副本）；没有则 nil。
func (k *KnownHosts) HostKeyChallenge(recordID string) *HostKeyChallenge {
	if k == nil {
		return nil
	}
	k.challengeMu.Lock()
	defer k.challengeMu.Unlock()
	entry, ok := k.pendingChallenges[recordID]
	if !ok {
		return nil
	}
	challenge := entry.challenge
	return &challenge
}

// TakeHostKeyChallenge 取出并清除某个 recordID 的待确认挑战；没有则 nil。
func (k *KnownHosts) TakeHostKeyChallenge(recordID string) *HostKeyChallenge {
	if k == nil {
		return nil
	}
	k.challengeMu.Lock()
	defer k.challengeMu.Unlock()
	entry, ok := k.pendingChallenges[recordID]
	if !ok {
		return nil
	}
	k.clearHostKeyChallengeLocked(recordID)
	challenge := entry.challenge
	return &challenge
}

// ClearHostKeyChallenge 丢弃某个 recordID 的待确认挑战（不存在时无操作）。
func (k *KnownHosts) ClearHostKeyChallenge(recordID string) {
	if k == nil {
		return
	}
	k.clearHostKeyChallenge(recordID)
}

// LastHostKeyChallenge 转发到本管理器当前使用的 known_hosts 实例；没有挑战则 nil。
func (m *Manager) LastHostKeyChallenge() *HostKeyChallenge {
	hostKeys := m.currentKnownHosts()
	if hostKeys == nil {
		return nil
	}
	return hostKeys.LastHostKeyChallenge()
}

// HostKeyChallenge 按 recordID 查询本管理器当前实例上的待确认挑战。
func (m *Manager) HostKeyChallenge(recordID string) *HostKeyChallenge {
	hostKeys := m.currentKnownHosts()
	if hostKeys == nil {
		return nil
	}
	return hostKeys.HostKeyChallenge(recordID)
}

// TakeHostKeyChallenge 取出并清除本管理器当前实例上指定 recordID 的待确认挑战。
func (m *Manager) TakeHostKeyChallenge(recordID string) *HostKeyChallenge {
	hostKeys := m.currentKnownHosts()
	if hostKeys == nil {
		return nil
	}
	return hostKeys.TakeHostKeyChallenge(recordID)
}

// ClearHostKeyChallenge 丢弃本管理器当前实例上指定 recordID 的待确认挑战。
func (m *Manager) ClearHostKeyChallenge(recordID string) {
	hostKeys := m.currentKnownHosts()
	if hostKeys == nil {
		return
	}
	hostKeys.ClearHostKeyChallenge(recordID)
}

// currentKnownHosts 返回当前已就位的 known_hosts 实例（尚未建立过时 nil）。
// 只读指针，不解析路径、不创建实例。
func (m *Manager) currentKnownHosts() *KnownHosts {
	if m == nil {
		return nil
	}
	m.khMu.Lock()
	defer m.khMu.Unlock()
	return m.kh
}
