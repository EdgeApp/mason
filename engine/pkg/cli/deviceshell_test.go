package cli

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

func TestDaemonDeviceShell(t *testing.T) {
	prev := androidShell
	t.Cleanup(func() { androidShell = prev })
	var got []string
	androidShell = func(ctx context.Context, serial, command string) (string, error) {
		got = append(got, serial+" "+command)
		if serial == "FAKESERIAL02" {
			return "", errors.New("adb: device offline")
		}
		return "versionName=1.0", nil
	}
	ctx := context.Background()
	if out, err := daemonDeviceShell(ctx, "FAKESERIAL01", "android", "dumpsys package 'com.example.app'"); err != nil || out != "versionName=1.0" {
		t.Fatalf("android: %q %v", out, err)
	}
	if _, err := daemonDeviceShell(ctx, "FAKESERIAL02", "android", "x"); err == nil || err.Error() != "adb: device offline" {
		t.Fatalf("adb error: %v", err)
	}
	for _, platform := range []string{"ios", "web", "macos", "mock", ""} {
		_, err := daemonDeviceShell(ctx, "00000000-FAKE-UDID", platform, "x")
		var de *daemon.Error
		if !errors.As(err, &de) || de.Code != daemon.CodeUnsupported {
			t.Fatalf("%q: %v", platform, err)
		}
	}
	if len(got) != 2 || got[0] != "FAKESERIAL01 dumpsys package 'com.example.app'" {
		t.Fatalf("adb calls: %v", got)
	}
	// The wiring hands the daemon this hook.
	if daemonDeps().DeviceShell == nil {
		t.Fatal("daemonDeps has no DeviceShell")
	}
}

func TestShellArgs(t *testing.T) {
	for _, tc := range []struct {
		in    []string
		query string
		args  map[string]string
	}{
		{[]string{"packageInfo", "com.android.chrome"}, "packageInfo", map[string]string{"package": "com.android.chrome"}},
		{[]string{"packageInfo"}, "packageInfo", nil},
		{[]string{"rm", "-rf"}, "rm", nil},
	} {
		query, args, err := shellArgs(tc.in)
		if err != nil || query != tc.query || len(args) != len(tc.args) || args["package"] != tc.args["package"] {
			t.Errorf("%v: %q %v %v", tc.in, query, args, err)
		}
	}
	// A query of two arguments cannot take one ARG.
	prev := core.ShellAllowlist
	t.Cleanup(func() { core.ShellAllowlist = prev })
	core.ShellAllowlist = append(append([]core.ShellQuery{}, prev...), core.ShellQuery{Name: "pair",
		Args: map[string]*regexp.Regexp{"a": regexp.MustCompile(`^a$`), "b": regexp.MustCompile(`^b$`)}})
	if _, _, err := shellArgs([]string{"pair", "a"}); err == nil || err.Error() != "shell pair takes 2 arguments, not one ARG (USAGE)" {
		t.Fatalf("pair: %v", err)
	}
}

// Under mason the device is the positional <id>: the usage names no --device.
func TestShellUsage(t *testing.T) {
	t.Cleanup(func() { daemon.SetBrand(daemon.DefaultBrand) })
	daemon.SetBrand(daemon.DefaultBrand)
	if got, want := shellUsage(), "usage: maestro-d shell QUERY [ARG] --device ID (queries: "+core.ShellQueryNames()+")"; got != want {
		t.Errorf("maestro-d: %q, want %q", got, want)
	}
	daemon.SetBrand(daemon.Brand{Name: "mason", Path: func(p string) string { return "device <id> " + p }})
	if got, want := shellUsage(), "usage: mason device <id> shell QUERY [ARG] (queries: "+core.ShellQueryNames()+")"; got != want {
		t.Errorf("mason: %q, want %q", got, want)
	}
}

// The help's example passes the device once: as mason's positional <id>,
// and as maestro-d's --device.
func TestShellHelpExample(t *testing.T) {
	brandEnv(t)
	if d := command(t, NewApp(masonBrand).Commands, "shell").Description; !strings.Contains(d, "  mason device <id> shell packageInfo com.android.chrome\n") || strings.Contains(d, "--device emulator") {
		t.Errorf("mason shell help: %q", d)
	}
	if d := command(t, NewApp(MaestroD).Commands, "shell").Description; !strings.Contains(d, "  maestro-d shell packageInfo com.android.chrome --device emulator-5554\n") {
		t.Errorf("maestro-d shell help: %q", d)
	}
}
