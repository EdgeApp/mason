package uiautomator2

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/uiautomator2"
)

// The Galaxy S23 (Android 16) fixtures: the UiAutomator2 server's /source of
// the Settings main screen, and an uncompressed `uiautomator dump` of the
// same screen.
func fixture(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("fixtures", name))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// uiDumpRefusedOutput is what the dump answers on the Galaxy S23 while the
// UiAutomator2 server holds UiAutomation: its process dies on "UiAutomationService
// … already registered!" (logged to logcat only) and the shell reports it.
const uiDumpRefusedOutput = "Killed \nuiautomator dump exit 137\n"

const uiDumpOKOutput = "UI hierchary dumped to: /data/local/tmp/mason-uidump.xml\nuiautomator dump exit 0\n"

// dumpShell answers the fallback's shell commands: the dump with each of
// dumps in turn (the last repeats), cat with the fixture, and the rest with
// nothing. It records every command.
type dumpShell struct {
	commands []string
	dumps    []string
	dumpErr  error
	catOut   string
	catErr   error
}

func (s *dumpShell) Shell(cmd string) (string, error) {
	s.commands = append(s.commands, cmd)
	switch {
	case strings.HasPrefix(cmd, "uiautomator dump"):
		if s.dumpErr != nil {
			return "", s.dumpErr
		}
		out := s.dumps[0]
		if len(s.dumps) > 1 {
			s.dumps = s.dumps[1:]
		}
		return out, nil
	case strings.HasPrefix(cmd, "cat "):
		return s.catOut, s.catErr
	}
	return "", nil
}

func sealedErr() error {
	return &uiautomator2.SealedSourceError{Retries: 4, Elapsed: 3900 * time.Millisecond,
		Err: errors.New("unknown error: Cannot set AccessibilityNodeInfo's field 'mSealed' to 'true'")}
}

// logToTemp points pkg/logger at a temp file and returns its reader.
func logToTemp(t *testing.T) func() string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "daemon.log")
	if err := logger.Init(path); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(logger.Close)
	return func() string {
		data, _ := os.ReadFile(path)
		return string(data)
	}
}

func sealedDriver(shell ShellExecutor) *Driver {
	return New(&MockUIA2Client{sourceErr: sealedErr()}, &core.PlatformInfo{Platform: "android"}, shell)
}

func TestPageSourceFallsBackToUIDumpOnSealed(t *testing.T) {
	read := logToTemp(t)
	shell := &dumpShell{dumps: []string{uiDumpOKOutput}, catOut: fixture(t, "galaxyS23-settings-uidump.xml")}
	d := sealedDriver(shell)
	hooks := 0
	d.SetSessionRecovery(func() error { hooks++; return nil })

	src, err := d.pageSource()
	if err != nil {
		t.Fatalf("pageSource: %v", err)
	}
	want := []string{
		"uiautomator dump /data/local/tmp/mason-uidump.xml 2>&1; echo \"uiautomator dump exit $?\"",
		"cat /data/local/tmp/mason-uidump.xml",
		"rm -f /data/local/tmp/mason-uidump.xml",
	}
	if strings.Join(shell.commands, "\n") != strings.Join(want, "\n") {
		t.Errorf("commands = %q, want %q", shell.commands, want)
	}
	for _, c := range shell.commands {
		if strings.Contains(c, "--compressed") {
			t.Errorf("dump ran with --compressed: %q", c)
		}
	}
	if hooks != 1 {
		t.Errorf("session recovery ran %d times, want 1", hooks)
	}
	if strings.Contains(src, "<node") || !strings.Contains(src, "<android.widget.FrameLayout ") {
		t.Errorf("converted source keeps <node> tags: %.300s", src)
	}
	if !strings.Contains(read(), "source: mSealed gave up after 4 retries in 3.9s; read the hierarchy with uiautomator dump") {
		t.Errorf("log lacks the give-up line:\n%s", read())
	}
}

// Every id and text the server's /source gives for the app's window is in
// the converted dump of the same screen, with the same bounds and class. The
// dump reads the active window only, so systemui's windows (status and
// navigation bars) that the multi-window /source holds are left out.
func TestConvertUIDumpMatchesServerSource(t *testing.T) {
	converted, err := convertUIDump(fixture(t, "galaxyS23-settings-uidump.xml"))
	if err != nil {
		t.Fatal(err)
	}
	fromDump, err := ParsePageSource(converted)
	if err != nil {
		t.Fatal(err)
	}
	fromServer, err := ParsePageSource(fixture(t, "galaxyS23-settings-source.xml"))
	if err != nil {
		t.Fatal(err)
	}
	serverPkgs := packagesOf(t, fixture(t, "galaxyS23-settings-source.xml"))
	key := func(e *ParsedElement) string { return fmt.Sprintf("%+v|%s", e.Bounds, e.ClassName) }
	type lookup struct{ kind, value string }
	dumpIndex := map[lookup]map[string]*ParsedElement{}
	for _, e := range fromDump {
		for _, l := range []lookup{{"id", e.ResourceID}, {"text", e.Text}, {"desc", e.ContentDesc}} {
			if l.value == "" {
				continue
			}
			if dumpIndex[l] == nil {
				dumpIndex[l] = map[string]*ParsedElement{}
			}
			dumpIndex[l][key(e)] = e
		}
	}
	checked := 0
	for i, e := range fromServer {
		if serverPkgs[i] != "com.android.settings" {
			continue
		}
		for _, l := range []lookup{{"id", e.ResourceID}, {"text", e.Text}, {"desc", e.ContentDesc}} {
			if l.value == "" {
				continue
			}
			got, ok := dumpIndex[l][key(e)]
			if !ok {
				t.Errorf("%s %q at %+v (%s) is not in the converted dump", l.kind, l.value, e.Bounds, e.ClassName)
				continue
			}
			if !got.Displayed || got.Enabled != e.Enabled || got.Clickable != e.Clickable || got.Scrollable != e.Scrollable {
				t.Errorf("%s %q: dump element %+v differs from the server's %+v", l.kind, l.value, got, e)
			}
			checked++
		}
	}
	if checked < 10 {
		t.Errorf("only %d lookups compared; the fixtures do not overlap", checked)
	}
}

// packagesOf lists each element's package attribute in ParsePageSource's
// order (document order, the hierarchy root skipped).
func packagesOf(t *testing.T, src string) []string {
	t.Helper()
	var pkgs []string
	rest := src
	for {
		i := strings.Index(rest, "<")
		if i < 0 {
			break
		}
		rest = rest[i+1:]
		if strings.HasPrefix(rest, "/") || strings.HasPrefix(rest, "?") || strings.HasPrefix(rest, "hierarchy") {
			continue
		}
		end := strings.Index(rest, ">")
		tag := rest[:end]
		pkg := ""
		if j := strings.Index(tag, ` package="`); j >= 0 {
			pkg = tag[j+10:]
			pkg = pkg[:strings.Index(pkg, `"`)]
		}
		pkgs = append(pkgs, pkg)
	}
	return pkgs
}

func TestConvertUIDumpShapes(t *testing.T) {
	got, err := convertUIDump(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node index="0" class="a.B$Inner" text="x &amp; y" bounds="[0,0][10,10]"><node class="" displayed="false" bounds="[1,1][2,2]" /></node></hierarchy>`)
	if err != nil {
		t.Fatal(err)
	}
	want := `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><a.B_Inner index="0" class="a.B$Inner" text="x &amp; y" bounds="[0,0][10,10]" displayed="true"><node class="" displayed="false" bounds="[1,1][2,2]"></node></a.B_Inner></hierarchy>`
	if got != want {
		t.Errorf("convertUIDump =\n%s\nwant\n%s", got, want)
	}
	for _, bad := range []string{"", "not xml <", "<node></node>", "<hierarchy></node>"} {
		if _, err := convertUIDump(bad); err == nil {
			t.Errorf("convertUIDump(%q) succeeded", bad)
		}
	}
}

func TestPageSourceNonSealedErrorDoesNotDump(t *testing.T) {
	shell := &dumpShell{dumps: []string{uiDumpOKOutput}}
	d := New(&MockUIA2Client{sourceErr: errors.New("unknown error: boom")}, nil, shell)
	d.SetSessionRecovery(func() error { t.Error("hook ran"); return nil })
	if _, err := d.pageSource(); err == nil || err.Error() != "unknown error: boom" {
		t.Errorf("pageSource error = %v", err)
	}
	if len(shell.commands) != 0 {
		t.Errorf("a non-sealed error ran %q", shell.commands)
	}
}

func TestPageSourceDumpFailures(t *testing.T) {
	t.Run("dump fails", func(t *testing.T) {
		shell := &dumpShell{dumps: []string{"ERROR: null root node returned by UiTestAutomationBridge.\nuiautomator dump exit 0\n"}}
		d := sealedDriver(shell)
		hooks := 0
		d.SetSessionRecovery(func() error { hooks++; return nil })
		_, err := d.pageSource()
		var sealed *uiautomator2.SealedSourceError
		if err == nil || !errors.As(err, &sealed) || !strings.Contains(err.Error(), "mSealed") || !strings.Contains(err.Error(), "null root node") {
			t.Errorf("error = %v, want the mSealed give-up and the dump's error", err)
		}
		if hooks != 1 {
			t.Errorf("hook ran %d times, want 1", hooks)
		}
	})
	t.Run("shell error", func(t *testing.T) {
		shell := &dumpShell{dumpErr: errors.New("adb: device offline")}
		_, err := sealedDriver(shell).pageSource()
		if err == nil || !strings.Contains(err.Error(), "mSealed") || !strings.Contains(err.Error(), "device offline") {
			t.Errorf("error = %v", err)
		}
	})
	t.Run("cat fails", func(t *testing.T) {
		shell := &dumpShell{dumps: []string{uiDumpOKOutput}, catErr: errors.New("No such file")}
		_, err := sealedDriver(shell).pageSource()
		if err == nil || !strings.Contains(err.Error(), "No such file") {
			t.Errorf("error = %v", err)
		}
		if last := shell.commands[len(shell.commands)-1]; !strings.HasPrefix(last, "rm -f ") {
			t.Errorf("the dump file is not removed: %q", shell.commands)
		}
	})
	t.Run("no shell", func(t *testing.T) {
		_, err := sealedDriver(nil).pageSource()
		var sealed *uiautomator2.SealedSourceError
		if !errors.As(err, &sealed) || err != error(sealed) {
			t.Errorf("error = %#v, want the SealedSourceError as is", err)
		}
	})
	t.Run("no hook", func(t *testing.T) {
		shell := &dumpShell{dumps: []string{uiDumpOKOutput}, catOut: fixture(t, "galaxyS23-settings-uidump.xml")}
		if _, err := sealedDriver(shell).pageSource(); err != nil {
			t.Errorf("pageSource without a hook: %v", err)
		}
	})
	t.Run("hook error is logged", func(t *testing.T) {
		read := logToTemp(t)
		shell := &dumpShell{dumps: []string{uiDumpOKOutput}, catOut: fixture(t, "galaxyS23-settings-uidump.xml")}
		d := sealedDriver(shell)
		d.SetSessionRecovery(func() error { return errors.New("restart failed") })
		if _, err := d.pageSource(); err != nil {
			t.Errorf("pageSource: %v", err)
		}
		if !strings.Contains(read(), "session recovery after uiautomator dump failed: restart failed") {
			t.Errorf("log:\n%s", read())
		}
	})
}

func TestPageSourceRefusedDumpStopsUIAutomator2Once(t *testing.T) {
	read := logToTemp(t)
	shell := &dumpShell{dumps: []string{uiDumpRefusedOutput, uiDumpOKOutput}, catOut: fixture(t, "galaxyS23-settings-uidump.xml")}
	d := sealedDriver(shell)
	var order []string
	d.SetSessionRecovery(func() error { order = append(order, "hook"); return nil })
	src, err := d.pageSource()
	if err != nil {
		t.Fatalf("pageSource: %v", err)
	}
	if !strings.Contains(src, "Connections") {
		t.Errorf("source is not the second dump's: %.200s", src)
	}
	want := []string{
		"uiautomator dump",
		"am force-stop io.appium.uiautomator2.server",
		"am force-stop io.appium.uiautomator2.server.test",
		"uiautomator dump",
		"cat /data/local/tmp/mason-uidump.xml",
		"rm -f /data/local/tmp/mason-uidump.xml",
	}
	if len(shell.commands) != len(want) {
		t.Fatalf("commands = %q", shell.commands)
	}
	for i, w := range want {
		if !strings.HasPrefix(shell.commands[i], w) || (w == "am force-stop io.appium.uiautomator2.server" && shell.commands[i] != w) {
			t.Errorf("command %d = %q, want %q", i, shell.commands[i], w)
		}
	}
	if len(order) != 1 {
		t.Errorf("hook ran %d times, want 1", len(order))
	}
	if !strings.Contains(read(), "source: uiautomator dump refused, UiAutomation held by UiAutomator2; stopping it for one dump") {
		t.Errorf("log:\n%s", read())
	}
}

func TestPageSourceRefusedTwice(t *testing.T) {
	shell := &dumpShell{dumps: []string{uiDumpRefusedOutput}}
	d := sealedDriver(shell)
	hooks := 0
	d.SetSessionRecovery(func() error { hooks++; return nil })
	_, err := d.pageSource()
	if err == nil || !strings.Contains(err.Error(), "mSealed") || !strings.Contains(err.Error(), "uiautomator dump refused") {
		t.Errorf("error = %v", err)
	}
	dumps := 0
	for _, c := range shell.commands {
		if strings.HasPrefix(c, "uiautomator dump") {
			dumps++
		}
	}
	if dumps != 2 || hooks != 1 {
		t.Errorf("%d dumps and %d hook calls, want 2 and 1: %q", dumps, hooks, shell.commands)
	}
}

func TestPageSourceRefusedWithoutHook(t *testing.T) {
	for _, out := range []string{uiDumpRefusedOutput, "java.lang.IllegalStateException: UiAutomationService x already registered!\nuiautomator dump exit 1\n"} {
		shell := &dumpShell{dumps: []string{out}}
		_, err := sealedDriver(shell).pageSource()
		if err == nil || !strings.Contains(err.Error(), "mSealed") || !strings.Contains(err.Error(), "refused") {
			t.Errorf("error = %v", err)
		}
		if len(shell.commands) != 1 {
			t.Errorf("a driver without a hook ran %q", shell.commands)
		}
	}
}

// U11: the callers that read the page source get the fallback's hierarchy
// when UiAutomator2 gives up on mSealed.
func TestPageSourceCallersUseTheFallback(t *testing.T) {
	newDriver := func(t *testing.T) *Driver {
		shell := &dumpShell{dumps: []string{uiDumpOKOutput}, catOut: fixture(t, "galaxyS23-settings-uidump.xml")}
		client := &MockUIA2Client{sourceErr: sealedErr()}
		d := New(client, &core.PlatformInfo{Platform: "android", ScreenWidth: 1080, ScreenHeight: 2340}, shell)
		d.SetSessionRecovery(func() error { return nil })
		return d
	}
	t.Run("Hierarchy", func(t *testing.T) {
		data, err := newDriver(t).Hierarchy()
		if err != nil || !strings.Contains(string(data), `text="Connections"`) {
			t.Errorf("Hierarchy = %.100s, %v", data, err)
		}
	})
	t.Run("findElementByPageSourceOnce", func(t *testing.T) {
		_, info, err := newDriver(t).findElementByPageSourceOnce(flow.Selector{Text: "Connections"})
		if err != nil || info == nil || info.Text != "Connections" {
			t.Errorf("lookup = %+v, %v", info, err)
		}
	})
	t.Run("findElementByPageSourceOnceInternal", func(t *testing.T) {
		info, err := newDriver(t).findElementByPageSourceOnceInternal(flow.Selector{Text: "Sounds and vibration"})
		if err != nil || info == nil {
			t.Errorf("lookup = %+v, %v", info, err)
		}
	})
	t.Run("countVisibleMatches", func(t *testing.T) {
		n, err := newDriver(t).countVisibleMatches(flow.Selector{Text: "Galaxy AI"})
		if err != nil || n != 1 {
			t.Errorf("count = %d, %v", n, err)
		}
	})
	t.Run("assertVisible", func(t *testing.T) {
		d := newDriver(t)
		d.findTimeout = 300
		res := d.Execute(&flow.AssertVisibleStep{Selector: flow.Selector{Text: "Notifications"}})
		if !res.Success {
			t.Errorf("assertVisible: %+v", res)
		}
	})
	t.Run("findScrollableElement", func(t *testing.T) {
		info, _ := newDriver(t).findScrollableElement(300)
		if info == nil {
			t.Error("no scrollable element found in the fallback's hierarchy")
		}
	})
}

// A screen that stays sealed: after one give-up, polls inside
// sealedDumpWindow read with the dump without waiting out the server's
// retries, and the server is stopped for a refused dump once per
// sealedForceStopInterval. A refused dump inside the window whose stop is
// throttled asks the restarted server's /source again, and runs no recovery
// hook. Past the window the server is asked first.
func TestPageSourceRemembersARecentGiveUp(t *testing.T) {
	read := logToTemp(t)
	prevWindow, prevInterval := sealedDumpWindow, sealedForceStopInterval
	t.Cleanup(func() { sealedDumpWindow, sealedForceStopInterval = prevWindow, prevInterval })
	sealedDumpWindow, sealedForceStopInterval = time.Hour, time.Hour

	sources := 0
	answer := ""
	client := &MockUIA2Client{sourceFunc: func() (string, error) {
		sources++
		if answer != "" {
			return answer, nil
		}
		return "", sealedErr()
	}}
	shell := &dumpShell{dumps: []string{uiDumpRefusedOutput, uiDumpOKOutput, uiDumpRefusedOutput}, catOut: fixture(t, "galaxyS23-settings-uidump.xml")}
	d := New(client, &core.PlatformInfo{Platform: "android"}, shell)
	hooks := 0
	d.SetSessionRecovery(func() error { hooks++; return nil })
	count := func(prefix string) int {
		n := 0
		for _, c := range shell.commands {
			if strings.HasPrefix(c, prefix) {
				n++
			}
		}
		return n
	}

	// The give-up: refused, stopped once, dumped, recovered.
	if _, err := d.pageSource(); err != nil {
		t.Fatalf("first pageSource: %v", err)
	}
	if sources != 1 || count("am force-stop io.appium.uiautomator2.server.test") != 1 || hooks != 1 {
		t.Fatalf("first read: %d source reads, %d hook calls, commands %q", sources, hooks, shell.commands)
	}
	// Right after the stop, within the window: the dump is refused by the
	// restarted server, which is not stopped again, and its /source is asked;
	// it is still sealed, so the error is the new give-up and the refusal.
	_, err := d.pageSource()
	if err == nil || !strings.Contains(err.Error(), "mSealed") || !strings.Contains(err.Error(), "refused") {
		t.Errorf("second pageSource = %v, want the sealed error and the refusal", err)
	}
	if sources != 2 || count("am force-stop io.appium.uiautomator2.server.test") != 1 || hooks != 1 {
		t.Errorf("second read: %d source reads, %d hook calls, commands %q", sources, hooks, shell.commands)
	}
	if !strings.Contains(read(), "read the hierarchy with uiautomator dump without retrying") ||
		!strings.Contains(read(), "not stopping it again within 1h0m0s") ||
		!strings.Contains(read(), "asking UiAutomator2 again") {
		t.Errorf("log:\n%s", read())
	}
	// Once the server's /source answers, the refused dump's read is its
	// answer, and the window ends.
	answer = "<hierarchy/>"
	if got, err := d.pageSource(); err != nil || got != answer {
		t.Errorf("third pageSource = %q, %v; want the server's source", got, err)
	}
	if sources != 3 || hooks != 1 {
		t.Errorf("third read: %d source reads, %d hook calls", sources, hooks)
	}
	if got, err := d.pageSource(); err != nil || got != answer || sources != 4 || count("uiautomator dump") != 4 {
		t.Errorf("after the window ended: %q, %v, %d source reads, commands %q", got, err, sources, shell.commands)
	}

	// Past the window the server is asked first.
	answer = ""
	_, _ = d.pageSource()
	sealedDumpWindow = 0
	before := sources
	_, _ = d.pageSource()
	if sources != before+1 {
		t.Errorf("past the window: %d source reads, want %d", sources, before+1)
	}
}
