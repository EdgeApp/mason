package uiautomator2

// evalWebViewScript and runWebViewScript (U3), in Chromium where the page
// matters, and against a scripted DevTools end for what goes wrong; and a
// step the driver has no case for (U4).

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/launcher"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/device"
	browser "github.com/devicelab-dev/maestro-runner/pkg/driver/browser/cdp"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// chromiumDriver is a driver whose app in front is a headless Chromium
// showing html.
func chromiumDriver(t *testing.T, html string) *Driver {
	t.Helper()
	if err := browser.EnsureBrowser(browser.Config{Headless: true}); err != nil {
		t.Fatalf("no Chromium: %v", err)
	}
	// EnsureBrowser keeps one revision in this directory.
	installed, _ := filepath.Glob(filepath.Join(launcher.DefaultBrowserDir, "chromium-*"))
	if len(installed) == 0 {
		t.Fatalf("no Chromium in %s", launcher.DefaultBrowserDir)
	}
	b := launcher.NewBrowser()
	b.RootDir = launcher.DefaultBrowserDir
	if _, err := fmt.Sscanf(filepath.Base(installed[len(installed)-1]), "chromium-%d", &b.Revision); err != nil {
		t.Fatal(err)
	}
	l := launcher.New().Bin(b.BinPath()).Headless(true).Leakless(false).NoSandbox(true)
	control, err := l.Launch()
	if err != nil {
		t.Fatalf("launch Chromium: %v", err)
	}
	t.Cleanup(func() { l.Kill(); l.Cleanup() })

	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, html)
	}))
	t.Cleanup(site.Close)
	u, err := url.Parse(control)
	if err != nil {
		t.Fatal(err)
	}
	req, _ := http.NewRequest(http.MethodPut, "http://"+u.Host+"/json/new?"+site.URL, nil)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()

	p := &fakePhone{front: shopPkg, ps: "41 " + shopPkg + "\n", names: []string{"webview_devtools_remote_41"}}
	d := New(&MockUIA2Client{}, nil, p)
	d.SetWebPages(func(context.Context, string) (*device.SocketForward, error) {
		return device.NewSocketForward("tcp", u.Host, nil), nil
	})
	t.Cleanup(d.CloseWebPages)
	// The browser starts with an empty page of its own.
	deadline := time.Now().Add(20 * time.Second)
	for {
		res := eval(d, "return document.title")
		if res.Success && res.Data == "Fixture" {
			return d
		}
		if time.Now().After(deadline) {
			t.Fatalf("the page did not come up: %+v", res)
		}
		time.Sleep(50 * time.Millisecond)
		d.CloseWebPages()
	}
}

func eval(d *Driver, script string) *core.CommandResult {
	return d.Execute(&flow.EvalWebViewScriptStep{Script: script})
}

func TestScripts_InChromium(t *testing.T) {
	d := chromiumDriver(t, `<!doctype html><title>Fixture</title><script>window.runs = 0</script>`)

	for _, c := range []struct{ script, want string }{
		{`return "plain é"`, "plain é"},
		{`return ""`, ""},
		{`return 1234567890`, "1234567890"},
		{`return 1734900000123`, "1734900000123"},
		{`return 0.1`, "0.1"},
		{`return true`, "true"},
		{`return false`, "false"},
		{`return NaN`, "NaN"},
		{`return -Infinity`, "-Infinity"},
		{`return -0`, "-0"},
		{`return 12n`, "12n"},
		{`return {b: 1, a: [true, null, "<é😀\n\"\\u00e9>"], id: 1734900000123}`,
			`{"b":1,"a":[true,null,"<é😀\n\"\\u00e9>"],"id":1734900000123}`},
		{`return [1, "two"]`, `[1,"two"]`},
		{`return`, ""},
		{`return undefined`, ""},
		{`return null`, ""},
		{`return 7 // comment`, "7"},
		{`return await new Promise(r => setTimeout(() => r("later"), 50))`, "later"},
		{`return navigator.userActivation.isActive`, "true"},
	} {
		res := eval(d, c.script)
		if !res.Success {
			t.Errorf("%s: %v", c.script, res.Error)
			continue
		}
		if res.Data != c.want {
			t.Errorf("%s: %q, want %q", c.script, res.Data, c.want)
		}
	}

	for _, c := range []struct{ script, want string }{
		{`throw new TypeError("boom")`, "TypeError: boom"},
		{`throw "just text"`, "just text"},
		{`throw {code: 7}`, "Object"},
		{`throw undefined`, "Uncaught"},
		{`await Promise.reject(new Error("rejected"))`, "Error: rejected"},
		{`return (`, "SyntaxError"},
		{`const a = {}; a.a = a; return a`, "Object reference chain is too long"},
	} {
		res := eval(d, c.script)
		if res.Success || !strings.HasPrefix(res.Error.Error(), c.want) || strings.Contains(res.Message, "\n    at ") {
			t.Errorf("%s: %v, want %q", c.script, res.Error, c.want)
		}
	}

	file := filepath.Join(t.TempDir(), "script.js")
	if err := os.WriteFile(file, []byte("return window.__env.NAME + window.__env.OTHER // end"), 0o600); err != nil {
		t.Fatal(err)
	}
	res := d.Execute(&flow.RunWebViewScriptStep{File: file, Env: map[string]string{"NAME": `a"b`, "OTHER": "</script>"}})
	if !res.Success || res.Data != `a"b</script>` {
		t.Errorf("%+v", res)
	}

	// Scripts that never end, one busy and one waiting.
	for _, script := range []string{`window.runs++; for (;;) {}`, `window.runs++; await new Promise(() => {})`} {
		start := time.Now()
		res := d.Execute(&flow.EvalWebViewScriptStep{BaseStep: flow.BaseStep{TimeoutMs: 800}, Script: script})
		if res.Success || !strings.Contains(res.Error.Error(), "did not finish within 800ms") {
			t.Errorf("%s: %v", script, res.Error)
		}
		if took := time.Since(start); took > 2*time.Second {
			t.Errorf("%s: took %v", script, took)
		}
	}
	if res := eval(d, "return window.runs"); res.Data != "2" {
		t.Errorf("the two scripts ran %v times: %v", res.Data, res.Error)
	}

	res = eval(d, `location.href = "about:blank"; await new Promise(() => {})`)
	if res.Success || !strings.Contains(res.Error.Error(), "the page navigated or closed while the script ran") {
		t.Errorf("a navigation: %v", res.Error)
	}
}

// Chrome names the end of a busy script in two ways.
func TestScriptCallError_Overdue(t *testing.T) {
	internal := &cdp.Error{Code: -32603, Message: "Internal error"}
	if err := scriptCallError(internal, true, time.Second); !strings.Contains(err.Error(), "did not finish within 1s") {
		t.Error(err)
	}
	if err := scriptCallError(internal, false, time.Second); err.Error() != "Internal error" {
		t.Error(err)
	}
}

// evalWithin runs a script with the step's timeout set.
func evalWithin(d *Driver, ms int) *core.CommandResult {
	return d.Execute(&flow.EvalWebViewScriptStep{BaseStep: flow.BaseStep{TimeoutMs: ms}, Script: "return 1"})
}

func answers(value string) func(string) string {
	return func(string) string { return `{"id":$ID,"result":{"result":{"type":"x","value":` + value + `}}}` }
}

func TestScripts_WaitForAPage(t *testing.T) {
	page := tab("a", "hidden")
	page.answer = answers(`"ran"`)
	p, s := chromePhone(t, page)
	d := p.driver(t)
	time.AfterFunc(time.Second, func() { s.update(func() { page.state = "visible" }) })
	start := time.Now()
	if res := evalWithin(d, 6000); !res.Success || res.Data != "ran" {
		t.Fatalf("%+v", res)
	}
	if took := time.Since(start); took < time.Second || took > 4*time.Second {
		t.Errorf("took %v", took)
	}

	// None appears: the step's timeout, with the reason.
	p.update(func() { p.front = shopPkg })
	start = time.Now()
	res := evalWithin(d, 700)
	if res.Success || !strings.HasPrefix(res.Error.Error(), "no page to run the script in after 700ms: "+shopPkg) ||
		!strings.Contains(res.Message, "setWebContentsDebuggingEnabled") {
		t.Errorf("%v", res.Error)
	}
	if took := time.Since(start); took < 650*time.Millisecond || took > 2*time.Second {
		t.Errorf("took %v", took)
	}

	// The reason of a look-up the deadline cut short is not the last word.
	p.update(func() { p.front = chromePkg })
	s.update(func() { page.state = "hidden" })
	time.AfterFunc(500*time.Millisecond, func() { p.update(func() { p.frontHang = true }) })
	if res := evalWithin(d, 1500); res.Success || !strings.Contains(res.Error.Error(), "no page is visible among the 1") {
		t.Errorf("%v", res.Error)
	}
}

func TestScripts_DefaultTimeout(t *testing.T) {
	if testing.Short() {
		t.Skip("waits ten seconds")
	}
	p := &fakePhone{front: shopPkg}
	start := time.Now()
	res := eval(p.driver(t), "return 1")
	if res.Success || !strings.Contains(res.Error.Error(), "after 10s: ") {
		t.Errorf("%v", res.Error)
	}
	if took := time.Since(start); took < 9*time.Second || took > 12*time.Second {
		t.Errorf("took %v", took)
	}
}

func TestScripts_SentOnce(t *testing.T) {
	page := tab("a", "visible")
	page.answer = func(string) string { return "" } // the connection breaks
	p, s := chromePhone(t, page)
	d := p.driver(t)
	res := evalWithin(d, 3000)
	if res.Success || !strings.Contains(res.Error.Error(), "the connection to the page broke while the script ran") {
		t.Errorf("%v", res.Error)
	}
	if n := len(s.seen(&s.scripts)); n != 1 {
		t.Errorf("the script was sent %d times", n)
	}

	// DevTools' own refusals, and an exception with no value.
	for reply, want := range map[string]string{
		`{"id":$ID,"error":{"code":-32000,"message":"Inspected target navigated or closed"}}`: "the page navigated or closed",
		`{"id":$ID,"error":{"code":-32000,"message":"Execution was terminated"}}`:             "did not finish within 3s",
		`{"id":$ID,"error":{"code":-32000,"message":"Promise was collected"}}`:                "Promise was collected",
		`{"id":$ID,"result":{"result":{},"exceptionDetails":{"text":"Uncaught"}}}`:            "Uncaught",
	} {
		s.update(func() { page.answer = func(string) string { return reply } })
		if res := evalWithin(d, 3000); res.Success || !strings.Contains(res.Error.Error(), want) {
			t.Errorf("%s: %v", reply, res.Error)
		}
	}
}

func TestScripts_Cancelled(t *testing.T) {
	page := tab("a", "visible") // its script never answers
	p, _ := chromePhone(t, page)
	d := p.driver(t)
	for _, front := range []string{chromePkg, shopPkg} {
		p.update(func() { p.front = front })
		ctx, cancel := context.WithCancel(context.Background())
		d.SetContext(ctx)
		time.AfterFunc(300*time.Millisecond, cancel)
		start := time.Now()
		res := eval(d, "return 1")
		if res.Success || res.Error.Error() != "context canceled" {
			t.Errorf("%s: %v", front, res.Error)
		}
		if took := time.Since(start); took > 2*time.Second {
			t.Errorf("%s: a cancelled step took %v", front, took)
		}
	}
}

func TestScripts_RefusedBeforeAPage(t *testing.T) {
	p, s := chromePhone(t, tab("a", "visible"))
	d := p.driver(t)
	missing := filepath.Join(t.TempDir(), "none.js")
	for want, step := range map[string]flow.Step{
		"script is empty":  &flow.EvalWebViewScriptStep{},
		"file is required": &flow.RunWebViewScriptStep{},
		"open " + missing:  &flow.RunWebViewScriptStep{File: missing},
	} {
		if res := d.Execute(step); res.Success || !strings.HasPrefix(res.Error.Error(), want) {
			t.Errorf("%v, want %s", res.Error, want)
		}
	}
	if len(p.opened) != 0 || len(s.seen(&s.paths)) != 0 {
		t.Error("a page was looked for")
	}
	bare := New(&MockUIA2Client{}, nil, nil)
	if res := eval(bare, "return 1"); res.Success || !strings.Contains(res.Error.Error(), "no DevTools route") {
		t.Errorf("%v", res.Error)
	}
}

func TestReadableJSON(t *testing.T) {
	for in, want := range map[string]string{
		`"\u00e9\ud83d\ude00"`:      `"é😀"`,
		`"\\u00e9\n\"\u0007\u0022"`: `"\\u00e9\n\"\u0007\u0022"`,
		`"\ud83d x \ude00"`:         `"\ud83d x \ude00"`,
	} {
		if got := readableJSON([]byte(in)); got != want {
			t.Errorf("%s: %s, want %s", in, got, want)
		}
	}
	if _, err := (remoteObject{Value: []byte(`{`)}).text(); err == nil {
		t.Error("broken JSON was taken")
	}
}

// noSuchStep is a step type no driver has a case for.
type noSuchStep struct{ flow.BaseStep }

func TestExecute_UnknownStepNamesItsType(t *testing.T) {
	res := New(&MockUIA2Client{}, nil, nil).Execute(&noSuchStep{})
	if res.Success || res.Error == nil || res.Error.Error() != "unknown step type: *uiautomator2.noSuchStep" {
		t.Errorf("%+v", res)
	}
}
