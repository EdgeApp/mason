package cdp

import (
	"net"
	"net/url"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/netguard"
)

// A web-only browser refuses the address a device listing carries (a
// shared phone's Wi-Fi address, where its WebDriverAgent listens), and the
// web guard refuses to dial it; a neighbour no listing names stays open.
func TestWebOnlyURLRefusesListedDevice(t *testing.T) {
	phone := net.ParseIP("192.0.2.80")
	netguard.SetDeviceAddrs("cdp test", func() []net.IP { return []net.IP{phone} })
	t.Cleanup(func() { netguard.SetDeviceAddrs("cdp test", nil) })
	if err := WebOnlyURL("http://192.0.2.80:8100/status"); err == nil {
		t.Fatal("a listed phone's WebDriverAgent opened")
	}
	if !webGuardBlocked(phone) {
		t.Fatal("the web guard dials a listed phone")
	}
	if err := WebOnlyURL("http://192.0.2.81:8100/status"); err != nil {
		t.Fatalf("an unlisted LAN address refused: %v", err)
	}
}

// A web-only browser opens http, https and about:blank, and nothing else.
func TestWebOnlyURL(t *testing.T) {
	for _, ok := range []string{"https://example.com/", "http://192.0.2.10:8080/x", "HTTPS://example.com", "about:blank", " https://example.com ", "http://[2001:db8::1]/"} {
		if err := WebOnlyURL(ok); err != nil {
			t.Errorf("%q refused: %v", ok, err)
		}
	}
	for _, bad := range []string{"file:///etc/passwd", "FILE:///C:/x", "chrome://settings", "chrome-extension://abc/x", "devtools://devtools/x",
		"view-source:https://example.com", "javascript:alert(1)", "data:text/html,hi", "blob:https://example.com/x", "about:config",
		"https:///no-host", "example.com", "/etc/passwd", "",
		// The host's loopback, by address or by name.
		"http://127.0.0.1:8080/x", "http://127.9.9.9/", "http://[::1]:9222/json/version", "http://0.0.0.0:9222/", "http://0.1.2.3/",
		"http://[::ffff:127.0.0.1]/", "http://localhost:3000/", "HTTP://LOCALHOST./", "https://app.localhost/",
		// Link-local, the cloud metadata addresses.
		"http://169.254.169.254/latest/meta-data/", "http://169.254.0.1/", "http://[fe80::1]/", "http://[fe80::1%25en0]:8100/",
		"http://[fd00:ec2::254]/latest/meta-data/", "http://100.100.100.200/latest/meta-data/",
		// Tailscale's quad-100, which the host's own tailscaled answers.
		"http://100.100.100.100/", "http://[fd7a:115c:a1e0::53]/"} {
		if err := WebOnlyURL(bad); err == nil {
			t.Errorf("%q allowed", bad)
		}
	}
	// The host's own LAN address, as a page under test would name it.
	if ip := hostLANAddr(t); ip != nil {
		u := "http://" + net.JoinHostPort(ip.String(), "8100") + "/status"
		if err := WebOnlyURL(u); err == nil || !strings.Contains(err.Error(), "its own host") {
			t.Errorf("%q: %v", u, err)
		}
	} else {
		t.Log("this host has no LAN address to check")
	}
}

// A web-only driver refuses its initial URL before it launches, and
// launchApp, openLink and openBrowser to a non-web address before they
// touch the page (the driver has none here); without WebOnly nothing is
// checked.
func TestWebOnlyNavigation(t *testing.T) {
	if _, err := New(Config{WebOnly: true, URL: "file:///etc/hosts", ChromeBin: "/nonexistent"}); err == nil || !strings.Contains(err.Error(), "http and https") {
		t.Fatalf("New with a file: URL = %v", err)
	}
	d := &Driver{config: Config{WebOnly: true}}
	for name, res := range map[string]func() bool{
		"launchApp":   func() bool { return d.launchApp(&flow.LaunchAppStep{AppID: "file:///etc/hosts"}).Success },
		"openLink":    func() bool { return d.openLink(&flow.OpenLinkStep{Link: "chrome://version"}).Success },
		"openBrowser": func() bool { return d.openBrowser(&flow.OpenBrowserStep{URL: "file:///"}).Success },
		// d has no browser: a tab that got past the check would panic.
		"openTab file":        func() bool { return d.openTab(&flow.OpenTabStep{URL: "file:///etc/passwd"}).Success },
		"openTab view-source": func() bool { return d.openTab(&flow.OpenTabStep{URL: "view-source:https://example.com"}).Success },
		"openTab chrome":      func() bool { return d.openTab(&flow.OpenTabStep{URL: "chrome://settings"}).Success },
	} {
		if res() {
			t.Errorf("%s opened a non-web address", name)
		}
	}
	if err := (&Driver{}).checkNavigation("file:///etc/hosts"); err != nil {
		t.Fatalf("a driver that is not web-only checked: %v", err)
	}
}

// A refusal names the URL without its userinfo, query and fragment, which
// may hold a password or a token; an address that does not parse is not
// quoted at all.
func TestWebOnlyURLRedactsSecrets(t *testing.T) {
	const secret = "s3cret-9b1"
	for _, raw := range []string{
		"http://tester:" + secret + "@localhost:3000/app?t=" + secret + "#" + secret,
		"http://tester:" + secret + "@192.0.2.1:8100/x",
		"http://127.0.0.1/?t=" + secret,
		"https://tester:" + secret + "@/no-host?t=" + secret,
		"file://tester:" + secret + "@host/etc/hosts?t=" + secret,
		"http://[::1%zz" + secret + "/?t=" + secret,
	} {
		if raw == "http://tester:"+secret+"@192.0.2.1:8100/x" {
			netguard.SetDeviceAddrs("redact test", func() []net.IP { return []net.IP{net.ParseIP("192.0.2.1")} })
		}
		err := WebOnlyURL(raw)
		netguard.SetDeviceAddrs("redact test", nil)
		if err == nil {
			t.Errorf("%q allowed", raw)
			continue
		}
		if strings.Contains(err.Error(), secret) {
			t.Errorf("the refusal names a secret: %v", err)
		}
	}
	err := WebOnlyURL("http://tester:" + secret + "@localhost:3000/app?t=" + secret)
	if err == nil || !strings.Contains(err.Error(), `"http://localhost:3000/app"`) {
		t.Errorf("the refusal does not name the redacted URL: %v", err)
	}
	for in, want := range map[string]string{
		"https://u:p@example.test/a/b?t=x#f": "https://example.test/a/b",
		"https://example.test/?":             "https://example.test/",
		"http://[::1%zz/":                    "(unparseable url)",
	} {
		if got := RedactedURL(in); got != want {
			t.Errorf("RedactedURL(%q) = %q, want %q", in, got, want)
		}
	}
}

// A start URL the browser fails to open is named redacted in New's error.
func TestNewNavigationFailureRedactsURL(t *testing.T) {
	const secret = "s3cret-4c2"
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	l.Close() // nothing listens: the navigation is refused.
	d, err := New(Config{Headless: true, URL: "http://tester:" + secret + "@" + addr + "/app?t=" + secret + "#" + secret, ViewportW: 800, ViewportH: 600})
	if err == nil {
		d.Close()
		t.Fatal("a refused navigation succeeded")
	}
	if strings.Contains(err.Error(), secret) || !strings.Contains(err.Error(), "http://"+addr+"/app") {
		t.Fatalf("New's error: %v", err)
	}
}

// urlPort is a URL's port, or its scheme's default, which the host guard
// checks the test switch's ports against.
func TestURLPort(t *testing.T) {
	for raw, want := range map[string]int{
		"http://192.0.2.1/":          80,
		"https://192.0.2.1/":         443,
		"HTTPS://192.0.2.1/":         443,
		"http://192.0.2.1:61561/":    61561,
		"https://[2001:db8::1]:8443": 8443,
	} {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		if got := urlPort(u); got != want {
			t.Errorf("%s: %d, want %d", raw, got, want)
		}
	}
}

// U15: openLink and the other navigations reach 127.0.0.1 at the browser's
// own lease's forward port, as its connections do (TestWebGuardForwardAllow),
// and nothing else on the host.
func TestCheckNavigationForwardAllow(t *testing.T) {
	netguard.AllowForward("lease-nav", 41240)
	driver := func(dir string) *Driver { return &Driver{config: Config{WebOnly: true, UserDataDir: dir}} }
	own, other, none := driver("/p/browsers/lease-nav"), driver("/p/browsers/lease-two"), driver("")
	if err := own.checkNavigation("http://127.0.0.1:41240/index.html?x=1"); err != nil {
		t.Errorf("the lease's own forward: %v", err)
	}
	for _, c := range []struct {
		d   *Driver
		url string
	}{
		{own, "http://127.0.0.1:41241/"},
		{own, "http://127.0.0.1/"},
		{own, "http://localhost:41240/"},
		{own, "http://[::1]:41240/"},
		{own, "http://169.254.169.254:41240/"},
		{own, "file:///etc/hosts"},
		{other, "http://127.0.0.1:41240/"},
		{none, "http://127.0.0.1:41240/"},
	} {
		if err := c.d.checkNavigation(c.url); err == nil {
			t.Errorf("%q in %q was opened", c.url, c.d.config.UserDataDir)
		}
	}
	// A start URL is checked before its lease has a forward: never allowed.
	if err := WebOnlyURL("http://127.0.0.1:41240/"); err == nil {
		t.Error("WebOnlyURL allowed a forward's port")
	}
	netguard.RemoveForward("lease-nav", 41240)
	if err := own.checkNavigation("http://127.0.0.1:41240/"); err == nil {
		t.Error("the allow outlived its forward")
	}
}
