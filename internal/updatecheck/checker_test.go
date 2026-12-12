package updatecheck

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func newIPv4Server(t *testing.T, handler http.Handler) *httptest.Server {
	t.Helper()

	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen tcp4: %v", err)
	}

	server := httptest.NewUnstartedServer(handler)
	server.Listener = listener
	server.Start()
	t.Cleanup(server.Close)
	return server
}

func TestCheckReportsNoUpdateWhenLatestIsCurrent(t *testing.T) {
	server := newIPv4Server(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"version":"1.0.0",
			"notes":"current release",
			"downloadUrl":"https://example.com/ConfScope.exe",
			"publishedAt":"2026-06-28T00:00:00Z",
			"sha256":"abc",
			"mandatory":false
		}`))
	}))

	result := Check(context.Background(), Request{
		CurrentVersion: "1.0.0",
		Sources: []Source{
			{Name: "official", URL: server.URL + "/update.json"},
		},
	})

	if result.Error != "" {
		t.Fatalf("Error = %q", result.Error)
	}
	if result.HasUpdate {
		t.Fatal("HasUpdate = true, want false")
	}
	if result.LatestVersion != "1.0.0" || result.SourceName != "official" {
		t.Fatalf("unexpected result: %+v", result)
	}
}

func TestCheckReportsNoUpdateWhenManifestVersionUsesReleaseTagPrefix(t *testing.T) {
	server := newIPv4Server(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"version":"refs/tags/v1.3.0",
			"notes":"current release",
			"downloadUrl":"https://example.com/ConfScope.exe",
			"publishedAt":"2026-07-05T00:00:00Z",
			"sha256":"abc",
			"mandatory":false
		}`))
	}))

	result := Check(context.Background(), Request{
		CurrentVersion: "1.3.0",
		Sources: []Source{
			{Name: "GitHub", URL: server.URL + "/update.json"},
		},
	})

	if result.Error != "" {
		t.Fatalf("Error = %q", result.Error)
	}
	if result.HasUpdate {
		t.Fatal("HasUpdate = true, want false")
	}
	if result.LatestVersion != "refs/tags/v1.3.0" {
		t.Fatalf("LatestVersion = %q, want manifest version preserved", result.LatestVersion)
	}
}

func TestCheckReportsUpdateAndRequiresHTTPSDownloadURL(t *testing.T) {
	server := newIPv4Server(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"version":"1.1.0",
			"notes":"new release",
			"downloadUrl":"https://download.example.com/ConfScope.exe",
			"publishedAt":"2026-06-28T00:00:00Z",
			"sha256":"def",
			"mandatory":true
		}`))
	}))

	result := Check(context.Background(), Request{
		CurrentVersion: "1.0.0",
		Sources: []Source{
			{Name: "official", URL: server.URL + "/update.json"},
		},
	})

	if result.Error != "" {
		t.Fatalf("Error = %q", result.Error)
	}
	if !result.HasUpdate {
		t.Fatal("HasUpdate = false, want true")
	}
	if result.LatestVersion != "1.1.0" || result.ReleaseNotes != "new release" || !result.Mandatory {
		t.Fatalf("unexpected result: %+v", result)
	}
}

func TestCheckRejectsInsecureDownloadURL(t *testing.T) {
	server := newIPv4Server(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"version":"1.1.0",
			"downloadUrl":"http://download.example.com/ConfScope.exe"
		}`))
	}))

	result := Check(context.Background(), Request{
		CurrentVersion: "1.0.0",
		Sources: []Source{
			{Name: "official", URL: server.URL + "/update.json"},
		},
	})

	if result.Error == "" {
		t.Fatal("Error is empty, want HTTPS validation error")
	}
	if !strings.Contains(result.Error, "HTTPS") {
		t.Fatalf("Error = %q, want HTTPS hint", result.Error)
	}
}

func TestCheckReportsInvalidManifestError(t *testing.T) {
	server := newIPv4Server(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{bad json`))
	}))

	result := Check(context.Background(), Request{
		CurrentVersion: "1.0.0",
		Sources: []Source{
			{Name: "broken", URL: server.URL + "/update.json"},
		},
	})

	if result.Error == "" {
		t.Fatal("Error is empty, want manifest parse error")
	}
	if !strings.Contains(result.Error, "broken") {
		t.Fatalf("Error = %q, want source name", result.Error)
	}
}

func TestCheckFallsBackToDomesticMirrorSource(t *testing.T) {
	official := newIPv4Server(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "bad gateway", http.StatusBadGateway)
	}))
	mirror := newIPv4Server(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"version":"1.2.0",
			"notes":"mirror release",
			"downloadUrl":"https://mirror.example.com/ConfScope.exe"
		}`))
	}))

	result := Check(context.Background(), Request{
		CurrentVersion: "1.0.0",
		Sources: []Source{
			{Name: "GitHub", URL: official.URL + "/update.json"},
			{Name: "国内加速 1", URL: mirror.URL + "/update.json"},
		},
	})

	if result.Error != "" {
		t.Fatalf("Error = %q", result.Error)
	}
	if !result.HasUpdate || result.SourceName != "国内加速 1" {
		t.Fatalf("unexpected result: %+v", result)
	}
}

func TestCheckReturnsAggregatedErrorWhenAllSourcesFail(t *testing.T) {
	official := newIPv4Server(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "bad gateway", http.StatusBadGateway)
	}))
	mirror := newIPv4Server(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
	}))

	result := Check(context.Background(), Request{
		CurrentVersion: "1.0.0",
		Sources: []Source{
			{Name: "GitHub", URL: official.URL + "/update.json"},
			{Name: "国内加速 1", URL: mirror.URL + "/update.json"},
		},
	})

	if result.Error == "" {
		t.Fatal("Error is empty, want aggregated source errors")
	}
	if !strings.Contains(result.Error, "GitHub") || !strings.Contains(result.Error, "国内加速 1") {
		t.Fatalf("Error = %q, want both source names", result.Error)
	}
}

func TestCheckUsesGlobalProxyConfig(t *testing.T) {
	target := newIPv4Server(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("request should go through proxy, not target directly")
	}))
	proxy := newIPv4Server(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.String() != target.URL+"/update.json" {
			t.Fatalf("proxy saw URL %q", r.URL.String())
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"version":"1.1.0",
			"downloadUrl":"https://download.example.com/ConfScope.exe"
		}`))
	}))

	result := Check(context.Background(), Request{
		CurrentVersion: "1.0.0",
		Sources: []Source{
			{Name: "official", URL: target.URL + "/update.json"},
		},
		Proxy: ProxyConfig{
			HTTPProxy: proxy.URL,
		},
	})

	if result.Error != "" {
		t.Fatalf("Error = %q", result.Error)
	}
	if !result.HasUpdate {
		t.Fatal("HasUpdate = false, want true")
	}
}

func TestCheckBypassesProxyWhenNoProxyMatches(t *testing.T) {
	target := newIPv4Server(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"version":"1.1.0",
			"downloadUrl":"https://download.example.com/ConfScope.exe"
		}`))
	}))
	proxy := newIPv4Server(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("request should bypass proxy for no_proxy host")
	}))

	result := Check(context.Background(), Request{
		CurrentVersion: "1.0.0",
		Sources: []Source{
			{Name: "official", URL: target.URL + "/update.json"},
		},
		Proxy: ProxyConfig{
			HTTPProxy: proxy.URL,
			NoProxy:   "127.0.0.1",
		},
	})

	if result.Error != "" {
		t.Fatalf("Error = %q", result.Error)
	}
	if !result.HasUpdate {
		t.Fatal("HasUpdate = false, want true")
	}
}

// TestUnreleasedBuildVersionComparesAsOldest 钉住「未注入版本号的产物被当成 0.0.0」这件事。
//
// parseVersion 对 "dev" 不报错：strconv.Atoi 失败后 parts 留在零值，等价 0.0.0。
// 这既是 v1.9.1 发布产物「永远提示有更新」的机理，也是它的防线该放在哪的理由——
// 版本号不可信 ≠ 版本很旧，调用侧必须先判可比性（前端 src/lib/appVersion.ts，
// 后台自动检查据此跳过），别指望这里抛错。哪天改了这个语义，这条测试会先红。
func TestUnreleasedBuildVersionComparesAsOldest(t *testing.T) {
	if got := CompareVersions("1.9.2", "dev"); got != 1 {
		t.Fatalf(`CompareVersions("1.9.2", "dev") = %d，当前语义是 dev 等价 0.0.0（改语义要同步改调用侧的跳过判据）`, got)
	}
	if got := CompareVersions("1.9.2", ""); got != 1 {
		t.Fatalf(`CompareVersions("1.9.2", "") = %d，空版本同样被当成 0.0.0`, got)
	}
}

func TestCompareVersionsHandlesVPrefixAndPrerelease(t *testing.T) {
	tests := []struct {
		a    string
		b    string
		want int
	}{
		{a: "v1.2.0", b: "1.1.9", want: 1},
		{a: "1.2.0", b: "1.2.0", want: 0},
		{a: "refs/tags/v1.3.0", b: "1.3.0", want: 0},
		{a: "ConfScope-v1.3.0", b: "1.3.0", want: 0},
		{a: "1.2.0-beta.1", b: "1.2.0", want: -1},
		{a: "1.10.0", b: "1.2.9", want: 1},
	}

	for _, tt := range tests {
		if got := CompareVersions(tt.a, tt.b); got != tt.want {
			t.Fatalf("CompareVersions(%q, %q) = %d, want %d", tt.a, tt.b, got, tt.want)
		}
	}
}

// 「包含预览版」打开时，要从 Release 列表里挑版本号最高的那条（含 prerelease），
// 而不是看 releases/latest —— GitHub 的 latest 永远跳过 prerelease。
func TestIncludePrereleasePicksHighestRelease(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`[
			{"tag_name":"v1.13.0","prerelease":true,"assets":[{"name":"update.json","browser_download_url":"` + "" + `"}]},
			{"tag_name":"v1.13.0-beta-r2","prerelease":true,"assets":[{"name":"update.json","browser_download_url":"PLACEHOLDER"}]},
			{"tag_name":"v1.12.0","prerelease":false,"assets":[{"name":"update.json","browser_download_url":"STABLE"}]}
		]`))
	}))
	defer api.Close()

	old := prereleaseAPIURL
	prereleaseAPIURL = api.URL
	defer func() { prereleaseAPIURL = old }()

	client := api.Client()
	url, err := prereleaseManifestURL(context.Background(), client)
	if err != nil {
		t.Fatalf("prereleaseManifestURL: %v", err)
	}
	if url != "PLACEHOLDER" {
		t.Fatalf("应挑中 1.13.0-beta-r2 的资产，实际 %q", url)
	}
}

// 预发布通道不可用时不能把整次检查搞挂：照旧回落到稳定源，并把原因写进说明。
func TestPrereleaseFailureFallsBackToStable(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer api.Close()
	oldAPI := prereleaseAPIURL
	prereleaseAPIURL = api.URL
	defer func() { prereleaseAPIURL = oldAPI }()
	// atom 也要指到同一个会失败的服务：否则它会去打真网络，测试就不稳定了。
	oldAtom := prereleaseAtomURL
	prereleaseAtomURL = api.URL
	defer func() { prereleaseAtomURL = oldAtom }()

	manifest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"version":"1.13.0","notes":"x","publishedAt":"2026-12-11T00:00:00Z","platforms":{"linux-amd64":{"downloadUrl":"https://example.com/a.deb","sha256":"aa","fileName":"a.deb"}}}`))
	}))
	defer manifest.Close()

	result := Check(context.Background(), Request{
		CurrentVersion:    "1.12.0",
		Sources:           []Source{{Name: "稳定源", URL: manifest.URL}},
		IncludePrerelease: true,
		PackageFormat:     "deb",
	})
	if result.LatestVersion != "1.13.0" {
		t.Fatalf("应回落稳定源，实际 %+v", result)
	}
	if !strings.Contains(result.SelectionNote, "预发布通道不可用") {
		t.Fatalf("说明里要写清回落原因: %q", result.SelectionNote)
	}
}

// atom 订阅里取版本号最高的 tag：不依赖 GitHub API 限额。
func TestLatestPrereleaseTagFromAtom(t *testing.T) {
	body := `<feed>
	<entry><title>v1.13.1-beta-r2</title></entry>
	<entry><title>v1.13.1-beta-r10</title></entry>
	<entry><title>v1.12.0</title></entry>
	</feed>`
	if got := latestPrereleaseTagFromAtom(body); got != "v1.13.1-beta-r10" {
		t.Fatalf("应挑 r10（不是字典序最大的 r2）: %s", got)
	}
}

// 未认证 API 会被打满（实测 60 次/小时）；atom 失败时不能把整次检查搞挂。
func TestPrereleaseDiscoveryFallsBackWhenAtomFails(t *testing.T) {
	atom := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer atom.Close()
	oldAtom := prereleaseAtomURL
	prereleaseAtomURL = atom.URL
	defer func() { prereleaseAtomURL = oldAtom }()

	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`[{"tag_name":"v1.13.1-beta-r9","assets":[{"name":"update.json","browser_download_url":"https://example.com/u.json"}]}]`))
	}))
	defer api.Close()
	oldAPI := prereleaseAPIURL
	prereleaseAPIURL = api.URL
	defer func() { prereleaseAPIURL = oldAPI }()

	url, err := prereleaseManifestViaAtom(context.Background(), atom.Client())
	if err == nil {
		t.Fatal("atom 失败应报错")
	}
	_ = url
	apiURL, apiErr := prereleaseManifestURL(context.Background(), api.Client())
	if apiErr != nil || !strings.Contains(apiURL, "u.json") {
		t.Fatalf("API 兜底应可用: %v %s", apiErr, apiURL)
	}
}
