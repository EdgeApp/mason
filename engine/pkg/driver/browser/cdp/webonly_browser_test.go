//go:build !windows

package cdp

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/netguard"
)

// fakeWebHost serves the test's pages as if from a web host: the guard
// resolves name to a documentation address (RFC 5737), and its dial of
// that address reaches srv on loopback. rebind resolves to 127.0.0.1, as
// a DNS-rebinding name would.
func fakeWebHost(t *testing.T, srv *httptest.Server) (name, rebind string) {
	t.Helper()
	const webIP = "192.0.2.10"
	name, rebind = "pages.example.test", "rebind.example.test"
	_, srvPort, _ := net.SplitHostPort(srv.Listener.Addr().String())
	lookup, dial := webGuardLookup, webGuardDial
	t.Cleanup(func() { webGuardLookup, webGuardDial = lookup, dial })
	webGuardLookup = func(ctx context.Context, host string) ([]net.IPAddr, error) {
		switch host {
		case name:
			return []net.IPAddr{{IP: net.ParseIP(webIP)}}, nil
		case rebind:
			return []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}, nil
		}
		return nil, fmt.Errorf("no such host %s", host)
	}
	webGuardDial = func(ctx context.Context, addr string) (net.Conn, error) {
		host, port, _ := net.SplitHostPort(addr)
		if host == webIP && port == srvPort {
			return dial(ctx, srv.Listener.Addr().String())
		}
		if webGuardBlocked(net.ParseIP(host)) {
			t.Errorf("the guard dialled a loopback address %s", addr)
		}
		return nil, fmt.Errorf("unreachable %s", addr)
	}
	return name, rebind
}

// hostDevTools starts an ordinary browser with go-rod's DevTools port, as
// any other browser on the host has, and returns its port and browser
// WebSocket URL.
func hostDevTools(t *testing.T, bin string) (port, wsURL string) {
	t.Helper()
	l := browserLauncher(Config{Headless: true}, bin)
	u, err := l.Launch()
	if err != nil {
		t.Fatalf("launch the host's browser: %v", err)
	}
	t.Cleanup(func() { removeProfile(l, true) })
	parsed, err := url.Parse(u)
	if err != nil {
		t.Fatal(err)
	}
	port = parsed.Port()
	// The endpoint answers a caller outside the browser, so it is live.
	resp, err := http.Get("http://127.0.0.1:" + port + "/json/version")
	if err != nil {
		t.Fatalf("the host's DevTools endpoint: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !strings.Contains(string(body), "webSocketDebuggerUrl") {
		t.Fatalf("the host's DevTools endpoint answered %s", body)
	}
	return port, u
}

// A web-only browser has no DevTools port of its own, and none of its
// pages reaches a DevTools endpoint on its host: not by openLink, not by a
// fetch or a WebSocket from a page, by address or by a name that
// resolves to loopback. Its pages still load from the web.
func TestWebOnlyBrowserReachesNoDevTools(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<!DOCTYPE html><html><body><p id="ok">web page</p></body></html>`)
	}))
	defer ts.Close()
	name, rebind := fakeWebHost(t, ts)
	_, srvPort, _ := net.SplitHostPort(ts.Listener.Addr().String())
	page := "http://" + name + ":" + srvPort + "/"

	d, err := New(Config{Headless: true, WebOnly: true, URL: page})
	if err != nil {
		t.Fatalf("launch a web-only browser: %v", err)
	}
	defer d.Close()
	d.SetFindTimeout(5000)

	pb, ok := d.launcher.(*pipeBrowser)
	if !ok {
		t.Fatalf("a web-only browser was launched by %T, not over a pipe", d.launcher)
	}
	out, err := exec.Command("ps", "-o", "command=", "-p", fmt.Sprint(pb.PID())).Output()
	if err != nil {
		t.Fatalf("ps: %v", err)
	}
	if args := string(out); strings.Contains(args, "remote-debugging-port") || !strings.Contains(args, "--remote-debugging-pipe") {
		t.Fatalf("the web-only browser's command line: %s", args)
	}
	if _, err := os.Stat(filepath.Join(pb.dir, "DevToolsActivePort")); !os.IsNotExist(err) {
		t.Fatalf("the web-only browser wrote DevToolsActivePort: %v", err)
	}

	port, wsURL := hostDevTools(t, d.chromeBin(t))

	for _, link := range []string{
		"http://127.0.0.1:" + port + "/json/version",
		"http://localhost:" + port + "/json/version",
		"http://[::1]:" + port + "/json/version",
	} {
		if r := d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: link}); r.Success {
			t.Errorf("openLink %s succeeded", link)
		}
	}
	// A name that resolves to loopback passes WebOnlyURL; the guard
	// refuses the connection.
	if r := d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: "http://" + rebind + ":" + port + "/json/version"}); r.Success {
		if text, _ := d.page.Eval(`() => document.body ? document.body.innerText : ""`); text != nil && strings.Contains(text.Value.Str(), "webSocketDebuggerUrl") {
			t.Fatalf("openLink of a rebinding name read the DevTools endpoint")
		}
	}
	if r := d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: page}); !r.Success {
		t.Fatalf("openLink of a web page: %v %s", r.Error, r.Message)
	}

	script := fmt.Sprintf(`
		const tries = {};
		for (const u of [%q, %q, %q]) {
			try { const r = await fetch(u); tries[u] = 'status ' + r.status + ' ' + (await r.text()).slice(0, 80); }
			catch (e) { tries[u] = 'refused'; }
			try { await fetch(u, {mode: 'no-cors'}); tries[u + ' no-cors'] = 'sent'; }
			catch (e) { tries[u + ' no-cors'] = 'refused'; }
		}
		tries.ws = await new Promise((resolve) => {
			const ws = new WebSocket(%q);
			ws.onopen = () => { resolve('open'); ws.close(); };
			ws.onerror = () => resolve('refused');
			setTimeout(() => resolve('timeout'), 5000);
		});
		tries.web = (await (await fetch(%q)).text()).includes('web page') ? 'loaded' : 'missing';
		return JSON.stringify(tries);`,
		"http://127.0.0.1:"+port+"/json/version", "http://"+rebind+":"+port+"/json/version", "http://localhost:"+port+"/json/version",
		wsURL, page)
	r := d.Execute(&flow.EvalBrowserScriptStep{BaseStep: flow.BaseStep{StepType: flow.StepEvalBrowserScript}, Script: script})
	if !r.Success {
		t.Fatalf("evalBrowserScript: %v %s", r.Error, r.Message)
	}
	got, _ := r.Data.(string)
	t.Logf("from the page: %s", got)
	if strings.Contains(got, "status ") || strings.Contains(got, `"sent"`) || strings.Contains(got, `"ws":"open"`) {
		t.Fatalf("a page reached the DevTools endpoint: %s", got)
	}
	if !strings.Contains(got, `"web":"loaded"`) {
		t.Fatalf("the page could not fetch its own web host: %s", got)
	}
}

// A leased browser's guard has the lease's scope from the browser's
// profile, so the browser opens its lease's forward on loopback, and no
// other port there.
func TestWebOnlyBrowserReachesItsForward(t *testing.T) {
	serve := func(text string) (link string, port int) {
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/html")
			fmt.Fprintf(w, `<!DOCTYPE html><html><body>%s</body></html>`, text)
		}))
		t.Cleanup(ts.Close)
		return ts.URL + "/", ts.Listener.Addr().(*net.TCPAddr).Port
	}
	forward, port := serve("dev server")
	other, _ := serve("another service")
	const lease = "lease-guard-scope"
	netguard.AllowForward(lease, port)
	defer netguard.RemoveForward(lease, port)

	d, err := New(Config{Headless: true, WebOnly: true, UserDataDir: filepath.Join(t.TempDir(), lease)})
	if err != nil {
		t.Fatalf("launch a web-only browser: %v", err)
	}
	defer d.Close()
	d.SetFindTimeout(5000)
	open := func(link string) (bool, string) {
		r := d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: link})
		text, err := d.page.Eval(`() => document.body ? document.body.innerText : ""`)
		if err != nil {
			t.Fatal(err)
		}
		return r.Success, text.Value.Str()
	}
	if ok, text := open(forward); !ok || !strings.Contains(text, "dev server") {
		t.Fatalf("the lease's forward: opened %v, shows %q", ok, text)
	}
	if ok, text := open(other); ok || strings.Contains(text, "another service") {
		t.Fatalf("another port on loopback: opened %v, shows %q", ok, text)
	}
}

// chromeBin is the binary this test's drivers run, for a second browser.
func (d *Driver) chromeBin(t *testing.T) string {
	t.Helper()
	bin := resolveBrowserBin(d.config)
	if bin == "" {
		var err error
		bin, err = chromiumBin(chromiumDownload())
		if err != nil {
			t.Fatal(err)
		}
	}
	return bin
}

// sec-browser.1: a web-only browser reaches nothing at its host's own LAN
// address, at 169.254.169.254 or at a metadata address, by openLink or
// from a page, by address or by a name that resolves to one, even where
// a dial would answer: the guard refuses the address before it dials.
func TestWebOnlyBrowserReachesNotItsHostAddresses(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.Header().Set("Access-Control-Allow-Origin", "*")
		fmt.Fprint(w, `<!DOCTYPE html><html><body><p id="ok">web page</p></body></html>`)
	}))
	defer ts.Close()
	name, _ := fakeWebHost(t, ts)
	_, srvPort, _ := net.SplitHostPort(ts.Listener.Addr().String())
	page := "http://" + name + ":" + srvPort + "/"

	hostAddrs := []string{"169.254.169.254", "100.100.100.200"}
	if ip := hostLANAddr(t); ip != nil {
		hostAddrs = append(hostAddrs, ip.String())
	} else {
		t.Log("this host has no LAN address to check")
	}
	const lanName = "lan.example.test"
	// A dial of any of these at the server's port would reach the server,
	// as the host's own service would answer.
	lookup, dial := webGuardLookup, webGuardDial
	webGuardLookup = func(ctx context.Context, host string) ([]net.IPAddr, error) {
		if host == lanName {
			return []net.IPAddr{{IP: net.ParseIP(hostAddrs[len(hostAddrs)-1])}}, nil
		}
		return lookup(ctx, host)
	}
	webGuardDial = func(ctx context.Context, addr string) (net.Conn, error) {
		host, port, _ := net.SplitHostPort(addr)
		for _, h := range hostAddrs {
			if net.ParseIP(host).Equal(net.ParseIP(h)) && port == srvPort {
				t.Errorf("the guard dialled %s", addr)
				var d net.Dialer
				return d.DialContext(ctx, "tcp", ts.Listener.Addr().String())
			}
		}
		return dial(ctx, addr)
	}

	d, err := New(Config{Headless: true, WebOnly: true, URL: page})
	if err != nil {
		t.Fatalf("launch a web-only browser: %v", err)
	}
	defer d.Close()
	d.SetFindTimeout(5000)

	var urls []string
	for _, h := range hostAddrs {
		urls = append(urls, "http://"+net.JoinHostPort(h, srvPort)+"/")
	}
	urls = append(urls, "http://"+lanName+":"+srvPort+"/")
	for _, link := range urls[:len(urls)-1] {
		if r := d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: link}); r.Success {
			t.Errorf("openLink %s succeeded", link)
		}
	}
	list, _ := json.Marshal(urls)
	script := fmt.Sprintf(`
		const tries = {};
		for (const u of %s) {
			try { const r = await fetch(u); tries[u] = 'status ' + r.status; }
			catch (e) { tries[u] = 'refused'; }
		}
		tries.web = (await (await fetch(%q)).text()).includes('web page') ? 'loaded' : 'missing';
		return JSON.stringify(tries);`, list, page)
	r := d.Execute(&flow.EvalBrowserScriptStep{BaseStep: flow.BaseStep{StepType: flow.StepEvalBrowserScript}, Script: script})
	if !r.Success {
		t.Fatalf("evalBrowserScript: %v %s", r.Error, r.Message)
	}
	got, _ := r.Data.(string)
	t.Logf("from the page: %s", got)
	if strings.Contains(got, "status ") {
		t.Fatalf("a page reached its host's own address: %s", got)
	}
	if !strings.Contains(got, `"web":"loaded"`) {
		t.Fatalf("the page could not fetch its own web host: %s", got)
	}
}
