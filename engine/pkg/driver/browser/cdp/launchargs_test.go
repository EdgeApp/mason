package cdp

import (
	"slices"
	"strings"
	"testing"

	"github.com/go-rod/rod/lib/launcher"
	"github.com/go-rod/rod/lib/launcher/flags"
)

func TestCheckLaunchArgs(t *testing.T) {
	ok := []string{"--mute-audio", "--window-size=1440,900", "--user-agent=Test Agent/1.0 (a=b)", "--lang=", "--enable-features=A,B", "--disable-features=C", "--js-flags=--expose-gc --x"}
	if err := CheckLaunchArgs(ok); err != nil {
		t.Error(err)
	}
	if err := CheckLaunchArgs(nil); err != nil {
		t.Error(err)
	}
	for _, bad := range []string{"", "-", "--", "--=s3cret", "mute-audio", "-mute-audio=s3cret", "---user-data-dir=s3cret", "---headless", "https://s3cret.example", "--a b=s3cret", "--proxy=s3cret\x00"} {
		err := CheckLaunchArgs([]string{"--mute-audio", bad})
		if err == nil || !strings.Contains(err.Error(), "browser argument 2 is not of the form --name") || strings.Contains(err.Error(), "s3cret") {
			t.Errorf("%q: %v", bad, err)
		}
	}
	for _, name := range []string{"user-data-dir", "User-Data-Dir", "remote-debugging-port", "remote-debugging-pipe", "remote-debugging-address", "headless", "rod-bin", "rod-env", "rod-leakless"} {
		for _, arg := range []string{"--" + name, "--" + name + "=s3cret"} {
			err := CheckLaunchArgs([]string{arg})
			if err == nil || !strings.Contains(err.Error(), "--"+strings.ToLower(name)) || strings.Contains(err.Error(), "s3cret") {
				t.Errorf("%s: %v", arg, err)
			}
		}
	}
	if err := CheckLaunchArgs([]string{"--enable-features"}); err == nil || !strings.Contains(err.Error(), "needs a list") {
		t.Errorf("a feature flag with no list: %v", err)
	}
}

func TestBrowserLauncher_LaunchArgs(t *testing.T) {
	line := func(args ...string) []string {
		l := browserLauncher(Config{Headless: true, UserDataDir: t.TempDir(), LaunchArgs: args}, "/bin/chrome")
		out := l.FormatArgs()
		out = slices.DeleteFunc(out, func(a string) bool { return strings.HasPrefix(a, "--user-data-dir=") })
		slices.Sort(out)
		return out
	}
	base := line()
	got := line("--window-size=1440,900", "--mute-audio", "--password-store=gnome", "--enable-features=Mine,Other", "--disable-features=Theirs")
	for _, want := range []string{"--window-size=1440,900", "--mute-audio", "--password-store=gnome"} {
		if !slices.Contains(got, want) {
			t.Errorf("no %s in %v", want, got)
		}
	}
	if slices.Contains(got, "--password-store=basic") {
		t.Error("the driver's own password-store is still there")
	}
	value := func(args []string, name string) string {
		for _, a := range args {
			if v, ok := strings.CutPrefix(a, "--"+name+"="); ok {
				return v
			}
		}
		return ""
	}
	for name, added := range map[string]string{"enable-features": "Mine,Other", "disable-features": "Theirs"} {
		if own := value(base, name); own == "" || value(got, name) != own+","+added {
			t.Errorf("%s = %q, the driver's own are %q", name, value(got, name), own)
		}
	}
	l := browserLauncher(Config{Headless: true, LaunchArgs: []string{"--mute-audio"}}, "/bin/chrome")
	if v, ok := l.GetFlags(flags.Flag("mute-audio")); !ok || len(v) != 0 {
		t.Errorf("mute-audio = %v, %t", v, ok)
	}
}

// A list flag in capitals is the same flag, and Blink settings are added to
// the ones that give headless Chrome on Linux a mouse.
func TestApplyLaunchArgs_Lists(t *testing.T) {
	l := applyLaunchArgs(launcher.New().Set("blink-settings", finePointerSettings).Set("disable-features", "Own"),
		[]string{"--blink-settings=imagesEnabled=false,minimumFontSize=9", "--Disable-Features=Theirs", "--Mute-Audio"})
	for name, want := range map[string]string{
		"blink-settings":   finePointerSettings + ",imagesEnabled=false,minimumFontSize=9",
		"disable-features": "Own,Theirs",
		"mute-audio":       "",
	} {
		if v, ok := l.GetFlags(flags.Flag(name)); !ok || strings.Join(v, ",") != want {
			t.Errorf("%s = %v, %t, want %s", name, v, ok, want)
		}
	}
	for _, a := range l.FormatArgs() {
		if a != strings.ToLower(a) && (strings.HasPrefix(a, "--Dis") || strings.HasPrefix(a, "--Mute")) {
			t.Errorf("a flag of its own: %s", a)
		}
	}
}

func TestNew_RefusesLaunchArgs(t *testing.T) {
	if _, err := New(Config{Headless: true, WebOnly: true, LaunchArgs: []string{"--mute-audio"}}); err != errWebOnlyLaunchArgs {
		t.Errorf("web only: %v", err)
	}
	if _, err := New(Config{Headless: true, LaunchArgs: []string{"--headless=old"}}); err == nil || !strings.Contains(err.Error(), "--headless") {
		t.Errorf("an owned flag: %v", err)
	}
}

func TestLaunchArgs_ReachTheBrowser(t *testing.T) {
	d, err := New(Config{Headless: true, URL: viewportServer(t) + "/", ViewportW: 390, ViewportH: 844,
		LaunchArgs: []string{"--user-agent=Viewport Test/1.0", "--window-size=1440,900"}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = d.Close() }()
	wantScript(t, d, "navigator.userAgent", "Viewport Test/1.0")
	wantScript(t, d, "outerWidth + ' ' + innerWidth", "1440 390")
}
