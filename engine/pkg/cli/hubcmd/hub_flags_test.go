package hubcmd

import (
	"context"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// containsRun reports whether want appears in args as consecutive words.
func containsRun(args []string, want ...string) bool {
	for i := 0; i+len(want) <= len(args); i++ {
		if slices.Equal(args[i:i+len(want)], want) {
			return true
		}
	}
	return false
}

// Every hub start switch lands in daemonOpts, and the detached child is
// started with the ones it needs.
func TestHubStartFlags_EveryFlag(t *testing.T) {
	dir := t.TempDir()
	tokenFile := filepath.Join(dir, "hub-token")
	config := filepath.Join(dir, "config.json")
	o := hubFlags(t,
		"--advertise", "hub-a.example.com:7433",
		"--peer", "https://hub-b.example.com:7433", "--peer", "hub-c.example.com",
		"--token-file", tokenFile,
		"--tls-cert", "hub.pem", "--tls-key", "hub-key.pem",
		"--lease-max", "2h", "--lease-max", "phone=30m",
		"--allow-remote-shell",
		"--config", config,
		"--pass-env", "LANG", "--pass-env", "TZ",
		"--start-timeout", "7",
	)
	if o.hub.advertise != "hub-a.example.com:7433" {
		t.Errorf("advertise = %q", o.hub.advertise)
	}
	if !slices.Equal(o.hub.peers, []string{"https://hub-b.example.com:7433", "hub-c.example.com"}) {
		t.Errorf("peers = %q", o.hub.peers)
	}
	if o.hub.tokenFile != tokenFile {
		t.Errorf("token file = %q", o.hub.tokenFile)
	}
	if o.TLSCert != "hub.pem" || o.TLSKey != "hub-key.pem" {
		t.Errorf("TLS = %q %q", o.TLSCert, o.TLSKey)
	}
	if !slices.Contains(o.hub.leaseMax, "2h") || !slices.Contains(o.hub.leaseMax, "phone=30m") {
		t.Errorf("lease max = %q", o.hub.leaseMax)
	}
	if !o.hub.remoteShell {
		t.Error("allow-remote-shell not set")
	}
	if o.DeviceConfig != config {
		t.Errorf("config = %q", o.DeviceConfig)
	}
	if !slices.Equal(o.PassEnv, []string{"LANG", "TZ"}) {
		t.Errorf("pass-env = %q", o.PassEnv)
	}
	if o.StartTimeout != 7 {
		t.Errorf("start timeout = %d", o.StartTimeout)
	}

	args := hubChildArgs(o)
	cert, _ := filepath.Abs("hub.pem")
	key, _ := filepath.Abs("hub-key.pem")
	for _, want := range [][]string{
		{"start", "--foreground"},
		{"--tls-cert", cert, "--tls-key", key},
		{"--advertise", "hub-a.example.com:7433"},
		{"--peer", "https://hub-b.example.com:7433", "--peer", "hub-c.example.com"},
		{"--lease-max", "phone=30m"},
		{"--allow-remote-shell"},
		{"--pass-env", "LANG", "--pass-env", "TZ"},
		{"--config", config},
	} {
		if !containsRun(args, want...) {
			t.Errorf("child args %q lack %q", args, want)
		}
	}
	// The token file is read by this process; the child gets the token
	// through its environment, never a path or a value on its command line.
	if slices.Contains(args, "--token-file") || slices.Contains(args, tokenFile) {
		t.Errorf("child args carry the token file: %q", args)
	}
}

// --web-port, which the removed dashboard took, is still accepted (a
// LaunchAgent installed by an earlier release passes it), acts on nothing,
// is not re-emitted to the detached child and is kept out of the help.
func TestHubStartFlags_WebPortIgnored(t *testing.T) {
	for _, args := range [][]string{
		{"--web-port", "9400", "--name", "lab-a"},
		{"--web-port=0", "--name", "lab-a"},
	} {
		o := hubFlags(t, args...)
		if !o.hub.webPortIgnored {
			t.Errorf("%q: not marked ignored", args)
		}
		if o.hub.name != "lab-a" {
			t.Errorf("%q: name = %q", args, o.hub.name)
		}
		if child := hubChildArgs(o); slices.Contains(child, "--web-port") {
			t.Errorf("%q: child args carry --web-port: %q", args, child)
		}
	}
	t.Setenv(daemon.Env("MAESTRO_D_HUB_WEB_PORT"), "9400")
	if o := hubFlags(t, "--name", "lab-a"); !o.hub.webPortIgnored {
		t.Error("MAESTRO_D_HUB_WEB_PORT: not marked ignored")
	}
	if help := common.FlagHelp("", hubStartFlags); strings.Contains(help, "web-port") {
		t.Errorf("help names --web-port:\n%s", help)
	}
	if !strings.Contains(common.FlagHelp("", hubStartFlags), "--listen") {
		t.Error("help lacks --listen")
	}
}

// hub stop --timeout is the seconds stop waits for the hub to exit.
func TestHubStopFlags_Timeout(t *testing.T) {
	o, _, err := parseDaemonArgs([]string{"--timeout", "9", "--end-leases"}, hubStopFlags, nil)
	if err != nil {
		t.Fatal(err)
	}
	if o.StartTimeout != 9 || !o.endLeases {
		t.Fatalf("stop options: timeout %d, end leases %t", o.StartTimeout, o.endLeases)
	}
}

// A TLS hub is printed with its https address.
func TestPrintHub_TLSScheme(t *testing.T) {
	info := &daemon.Info{Name: DefaultHubDaemon, Hub: "lab-a", PID: 4242, HTTPAddr: "[::]:7433", TLS: true}
	out := captureStdout(t, func() {
		if err := printHub(&daemonOpts{}, info, "running"); err != nil {
			t.Error(err)
		}
	})
	if !strings.Contains(out, `hub "lab-a" running`) || !strings.Contains(out, "https://[::]:7433") {
		t.Fatalf("printed %q", out)
	}
}

// A detached start honours --start-timeout and reports a child that
// cannot be launched.
func TestHubStart_DetachedSpawnFailure(t *testing.T) {
	t.Setenv(daemon.EnvHome, t.TempDir())
	missing := filepath.Join(t.TempDir(), "no-such-hub-binary")
	t.Setenv(daemon.EnvHubBin, missing)
	oldGOOS := serviceGOOS
	serviceGOOS = "linux" // no launchd service owns the hub
	t.Cleanup(func() { serviceGOOS = oldGOOS })
	o := hubFlags(t, "--name", "lab-a", "--token", "t", "--peer-token", "p", "--no-mdns", "--start-timeout", "1")
	err := runHubStart(context.Background(), o, nil)
	if err == nil || !isCode(err, daemon.CodeDaemonUnavailable) || !strings.Contains(err.Error(), missing) {
		t.Fatalf("start with a missing hub binary: %v", err)
	}
}
