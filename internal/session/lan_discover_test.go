package session

import (
	"net/http"
	"os"
	"testing"
	"time"
)

func TestClassifyLanWebServiceFingerprints(t *testing.T) {
	// 1. OpenWrt LuCI
	owSnap := httpProbeSnapshot{
		ok:        true,
		status:    200,
		headers:   http.Header{},
		title:     "OpenWrt - LuCI",
		bodyLower: `<meta http-equiv="refresh" content="0; url=cgi-bin/luci/" />`,
	}
	svc, ok := classifyLanWebService("192.168.8.199", 80, "http", true, owSnap)
	if !ok || svc.Vendor != "openwrt" || svc.Name != "OpenWrt 路由后台" || !svc.IsGateway {
		t.Fatalf("unexpected OpenWrt classification: ok=%v svc=%+v", ok, svc)
	}

	// 2. iKuai router via headers
	ikHdr := http.Header{}
	ikHdr.Set("X-Enterprise", "0")
	ikHdr.Set("X-Arch", "x86")
	ikHdr.Set("X-Sysbit", "x64")
	ikSnap := httpProbeSnapshot{
		ok:        true,
		status:    302,
		headers:   ikHdr,
		bodyLower: `<link rel="shortcut icon" href=/favicon64.ico><script>var qimoClientId = {};</script>`,
	}
	svc2, ok := classifyLanWebService("192.168.8.200", 80, "http", false, ikSnap)
	if !ok || svc2.Vendor != "ikuai" || svc2.Name != "爱快 (iKuai) 路由后台" || svc2.IsGateway {
		t.Fatalf("unexpected iKuai classification: ok=%v svc=%+v", ok, svc2)
	}

	// 3. Random unknown HTTP server on non-gateway IP should be filtered out (zero noise!)
	noiseSnap := httpProbeSnapshot{
		ok:        true,
		status:    200,
		headers:   http.Header{},
		title:     "Welcome to nginx!",
		bodyLower: "<html><body>hello</body></html>",
	}
	if _, ok := classifyLanWebService("192.168.8.55", 80, "http", false, noiseSnap); ok {
		t.Fatalf("expected non-router nginx server to be filtered out")
	}
}

func TestLiveDiscoverLanWebServices(t *testing.T) {
	if testing.Short() || os.Getenv("CI") != "" {
		t.Skip("skip live local LAN discovery probe in short/CI mode")
	}
	t0 := time.Now()
	svcs := discoverLanWebServices([]string{"192.168.8.198", "192.168.122.1", "100.104.199.96"}, "192.168.8.199")
	t.Logf("Discovered %d LAN service(s) in %s:", len(svcs), time.Since(t0).Round(time.Millisecond))
	for _, s := range svcs {
		t.Logf("  - [%s/%s] %s -> %s://%s:%d (gw=%v)", s.Kind, s.Vendor, s.Name, s.Proto, s.Host, s.Port, s.IsGateway)
	}
}
