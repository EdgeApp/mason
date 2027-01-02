package mason

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/urfave/cli/v2"

	engine "github.com/devicelab-dev/maestro-runner/pkg/cli"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
	"github.com/devicelab-dev/maestro-runner/pkg/version"
)

// cleanEnv keeps the caller's shell out of a case: a fresh home and none
// of the variables mason or maestro-d read.
func cleanEnv(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	for _, k := range []string{"MASON_DAEMON_HOME", "MASON_DAEMON", "MASON_DEVICE", "MASON_CLI_BIN", "MASOND_BIN",
		"MAESTRO_D", "MAESTRO_DEVICE", "MAESTRO_D_HOME", "MAESTRO_D_BIN", "MAESTRO_D_HUB"} {
		t.Setenv(k, "")
		os.Unsetenv(k)
	}
	return home
}

// find walks a command path from the app's top level.
func find(t *testing.T, app *cli.App, path ...string) *cli.Command {
	t.Helper()
	cmds := app.Commands
	var c *cli.Command
	for _, name := range path {
		c = nil
		for _, cand := range cmds {
			if slices.Contains(cand.Names(), name) {
				c = cand
			}
		}
		if c == nil {
			t.Fatalf("no command %v", path)
		}
		cmds = c.Subcommands
	}
	return c
}

// call is one recorded command action.
type call struct {
	command string
	device  string
	args    []string
	config  string
	compact bool
}

// recordingApp is mason's app with the named commands' actions replaced
// by a recorder.
func recordingApp(t *testing.T, calls *[]call, paths ...[]string) func() (*cli.App, []cli.Flag) {
	return func() (*cli.App, []cli.Flag) {
		app, flags := newApp()
		for _, p := range paths {
			c := find(t, app, p...)
			name := strings.Join(p, " ")
			c.Action = func(c *cli.Context) error {
				rec := call{command: name, device: c.String("device"), args: c.Args().Slice()}
				if slices.Contains(c.FlagNames(), "config") {
					rec.config = c.String("config")
				}
				if slices.Contains(c.FlagNames(), "compact") {
					rec.compact = c.Bool("compact")
				}
				*calls = append(*calls, rec)
				return nil
			}
		}
		return app, flags
	}
}

func captureStdout(t *testing.T, fn func()) string {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stdout
	os.Stdout = w
	done := make(chan string)
	go func() {
		b, _ := io.ReadAll(r)
		done <- string(b)
	}()
	fn()
	os.Stdout = old
	w.Close()
	return <-done
}

func TestTree(t *testing.T) {
	cleanEnv(t)
	app, _ := newApp()
	var visible, hidden []string
	for _, c := range app.Commands {
		if c.Hidden {
			hidden = append(hidden, c.Name)
		} else {
			visible = append(visible, c.Name)
		}
	}
	want := []string{"test", "devices", "device", "lease", "reserve", "claim", "renew", "release", "stream", "screenshot",
		"install", "pack", "doctor", "lint", "login", "logout", "targets", "api", "runs", "builds", "keys", "projects", "cloud", "pools", "nodes", "conditioners", "people", "groups", "settings", "releases", "apple", "cluster", "recover", "host", "backup", "storage", "machine", "ssh", "scp", "ssh-config", "machine-agent", "address", "snapshot", "forward", "session", "daemon", "version"}
	if !slices.Equal(visible, want) {
		t.Errorf("commands = %v, want %v", visible, want)
	}
	if !slices.Equal(hidden, []string{"lease-file-update"}) {
		t.Errorf("hidden = %v", hidden)
	}
	if app.Command("hub") != nil || app.Command("maestro-d") != nil || app.Command("tapOn") != nil {
		t.Error("mason answers to hub, maestro-d or a flat one-shot")
	}
	var daemonSubs []string
	for _, c := range find(t, app, "daemon").Subcommands {
		daemonSubs = append(daemonSubs, c.Name)
	}
	if !slices.Equal(daemonSubs, []string{"serve", "start", "stop", "status", "ps", "attach", "detach", "gc"}) {
		t.Errorf("daemon = %v", daemonSubs)
	}
	for _, p := range [][]string{{"devices", "create"}, {"devices", "catalog"}, {"devices", "delete"}, {"devices", "start"},
		{"devices", "stop"}, {"devices", "prepare"}, {"devices", "restart"}, {"devices", "list"}, {"device", "tapOn"}, {"device", "launchApp"}, {"device", "hierarchy"},
		{"device", "commands"}, {"device", "run"}, {"device", "get"}, {"device", "set"}, {"device", "eval"},
		{"device", "installApp"}, {"device", "uninstall"}, {"device", "shell"}} {
		find(t, app, p...)
	}
	if app.Name != "mason" || app.Version != devVersion || !strings.Contains(app.Description, "mason device <id> tapOn Login") {
		t.Errorf("app %q %q:\n%s", app.Name, app.Version, app.Description)
	}
	// The root takes only the global flags; test's own follow `test`.
	for _, f := range app.Flags {
		if f.Names()[0] == "config" || f.Names()[0] == "output" {
			t.Errorf("root flag %v", f.Names())
		}
	}
	if !slices.ContainsFunc(app.Flags, func(f cli.Flag) bool { return f.Names()[0] == "device" }) {
		t.Error("no global --device")
	}
}

// helpText gathers every help string of a command tree.
func helpText(cmds []*cli.Command, flags []cli.Flag) []string {
	var out []string
	for _, f := range flags {
		if d, ok := f.(cli.DocGenerationFlag); ok {
			out = append(out, d.GetUsage(), strings.Join(d.GetEnvVars(), " "))
		}
	}
	for _, c := range cmds {
		out = append(out, c.Usage, c.UsageText, c.ArgsUsage, c.Description)
		out = append(out, helpText(c.Subcommands, c.Flags)...)
	}
	return out
}

func TestHelpNamesOnlyMason(t *testing.T) {
	cleanEnv(t)
	app, _ := newApp()
	url := regexp.MustCompile(`https?://\S*`)
	bad := regexp.MustCompile(`maestro-d(?:[^-]|$)|~/\.maestro-d|\bMAESTRO_D_HOME\b|\bMAESTRO_D_BIN\b|\bMAESTRO_DEVICE\b|\bMAESTRO_D\b`)
	for _, s := range append(helpText(app.Commands, app.Flags), app.Usage, app.Description) {
		s = url.ReplaceAllString(s, "")
		s = strings.ReplaceAll(s, "maestro-d-hub", "")
		if m := bad.FindString(s); m != "" {
			t.Errorf("help names %q:\n%s", m, s)
		}
	}
}

func TestPath(t *testing.T) {
	for in, want := range map[string]string{
		"tapOn":          "device <id> tapOn",
		"launchApp":      "device <id> launchApp",
		"get":            "device <id> get",
		"hierarchy":      "device <id> hierarchy",
		"device create":  "devices create",
		"device catalog": "devices catalog",
		"device list":    "devices list",
		"device stop":    "devices stop", // devicefarm's --orphans hint
		"device prepare": "devices prepare",
		"device restart": "devices restart",
		"start":          "daemon start",
		"gc":             "daemon gc",
		"lease":          "lease",
		"test":           "test",
		"device":         "device",
	} {
		if got := path(in); got != want {
			t.Errorf("path(%q) = %q, want %q", in, got, want)
		}
	}
	cleanEnv(t)
	newApp()
	if got := daemon.Cmd("tapOn"); got != "mason device <id> tapOn" {
		t.Errorf("Cmd(tapOn) = %q", got)
	}
}

func TestFlagOrder(t *testing.T) {
	cleanEnv(t)
	var calls []call
	mk := recordingApp(t, &calls, []string{"test"}, []string{"screenshot"})
	var stderr bytes.Buffer
	for _, argv := range [][]string{
		{"mason", "test", "flow.yaml", "--device", "X"},
		{"mason", "--device", "X", "test", "flow.yaml"},
		{"mason", "screenshot", "--device", "X", "out.png"},
		{"mason", "test", "--config", "c.yaml", "f.yaml"},
	} {
		if code := run(argv, nil, &stderr, mk); code != 0 {
			t.Fatalf("%v: exit %d %s", argv, code, stderr.String())
		}
	}
	want := []call{
		{command: "test", device: "X", args: []string{"flow.yaml"}},
		{command: "test", device: "X", args: []string{"flow.yaml"}},
		{command: "screenshot", device: "X", args: []string{"out.png"}},
		{command: "test", args: []string{"f.yaml"}, config: "c.yaml"},
	}
	if len(calls) != len(want) {
		t.Fatalf("calls = %+v", calls)
	}
	for i := range want {
		if calls[i].command != want[i].command || calls[i].device != want[i].device || !slices.Equal(calls[i].args, want[i].args) || calls[i].config != want[i].config {
			t.Errorf("call %d = %+v, want %+v", i, calls[i], want[i])
		}
	}
	// maestro-d reorders only a targeted test.
	_, flags := newApp()
	argv := []string{"maestro-d", "test", "flow.yaml", "--device", "X"}
	if got := engine.ReorderArgs(argv, flags, false, "test"); !slices.Equal(got, argv) {
		t.Errorf("maestro-d argv reordered: %v", got)
	}
}

func TestDeviceCommands(t *testing.T) {
	cleanEnv(t)
	var calls []call
	mk := recordingApp(t, &calls, []string{"device", "tapOn"}, []string{"device", "hierarchy"}, []string{"devices", "create"},
		[]string{"daemon", "start"})
	var stderr bytes.Buffer
	for _, argv := range [][]string{
		{"mason", "device", "UDID1", "tapOn", "--text", "General"},
		{"mason", "device", "UDID1", "hierarchy", "--compact"},
		{"mason", "--platform", "ios", "device", "UDID2", "tapOn", "Login"},
		{"mason", "devices", "create", "--platform", "ios", "--name", "n"},
		{"mason", "daemon", "start", "--config", "c.json"},
	} {
		stderr.Reset()
		if code := run(argv, nil, &stderr, mk); code != 0 {
			t.Fatalf("%v: exit %d %s", argv, code, stderr.String())
		}
	}
	want := []call{
		{command: "device tapOn", device: "UDID1", args: []string{"--text", "General"}},
		{command: "device hierarchy", device: "UDID1", compact: true},
		{command: "device tapOn", device: "UDID2", args: []string{"Login"}},
		{command: "devices create", args: []string{"--platform", "ios", "--name", "n"}},
		{command: "daemon start", args: []string{"--config", "c.json"}},
	}
	if len(calls) != len(want) {
		t.Fatalf("calls = %+v", calls)
	}
	for i := range want {
		if calls[i].command != want[i].command || calls[i].device != want[i].device || !slices.Equal(calls[i].args, want[i].args) || calls[i].compact != want[i].compact {
			t.Errorf("call %d = %+v, want %+v", i, calls[i], want[i])
		}
	}
	for argv, msg := range map[string]string{
		"mason device":                  "usage: mason device <id> <command>",
		"mason device UDID1":            "usage: mason device UDID1 <command>",
		"mason device --device X":       "the device id comes first",
		"mason device UDID1 frobnicate": `unknown device command "frobnicate"`,
		"mason keys frob":               "Error: usage: mason keys create",
		"mason --device X":              "no command given",
		"mason daemon frobnicate":       `unknown command "frobnicate" for mason daemon`,
		"mason test --no-such-flag":     "flag provided but not defined",
		"mason --no-such-flag":          "flag provided but not defined",
		"mason api GET":                 "Error: usage: mason api <GET|POST|PUT|DELETE> <path>",
		"mason targets frob":            "Error: usage: mason targets list",
	} {
		stderr.Reset()
		if code := run(strings.Fields(argv), nil, &stderr, newApp); code != 2 || !strings.Contains(stderr.String(), msg) || strings.Count(stderr.String(), "\n") != 1 {
			t.Errorf("%s: exit %d, stderr %q, want %q", argv, code, stderr.String(), msg)
		}
	}
}

func TestHelpAndVersion(t *testing.T) {
	cleanEnv(t)
	var stderr bytes.Buffer
	for argv, want := range map[string]string{
		"mason --help":                    "mason - Run Maestro flows",
		"mason device --help":             "mason device <id> <command> [flags]",
		"mason device UDID1 --help":       "mason device <id> <command> [flags]",
		"mason daemon":                    "mason daemon - Start, stop",
		"mason device UDID1 tapOn --help": "mason device <id> tapOn",
		"mason version":                   devVersion,
		"mason api --help":                "mason api <GET|POST|PUT|DELETE> <path>",
		"mason login --help":              "mason login <origin> [--name <target>]",
		"mason storage --help":            "mason storage create --region",
	} {
		var code int
		out := captureStdout(t, func() { code = run(strings.Fields(argv), nil, &stderr, newApp) })
		if code != 0 || !strings.Contains(out, want) {
			t.Errorf("%s: exit %d %s\n%s", argv, code, stderr.String(), out)
		}
	}
	old, oldEngine := Version, version.Version
	t.Cleanup(func() { Version, version.Version = old, oldEngine })
	Version, version.Version = "2.0.0", "4.0.0-check"
	out := captureStdout(t, func() { run([]string{"mason", "--version"}, nil, &stderr, newApp) })
	if first, _, _ := strings.Cut(out, "\n"); first != "mason 2.0.0 (engine 4.0.0-check, maestro-runner "+version.UpstreamVersion+")" {
		t.Errorf("--version:\n%s", out)
	}
	if !strings.Contains(out, "Commit:") || !strings.Contains(out, "OS/Arch:") {
		t.Errorf("--version:\n%s", out)
	}
	Version = ""
	if got := VersionLine(); !strings.HasPrefix(got, "mason 0.0.0-dev (engine 4.0.0-check,") {
		t.Errorf("unstamped: %q", got)
	}
}

func TestExitCode(t *testing.T) {
	var stderr bytes.Buffer
	if code := exitCode(nil, &stderr); code != 0 {
		t.Errorf("nil: %d", code)
	}
	if code := exitCode(cli.Exit("", 3), &stderr); code != 3 || stderr.Len() != 0 {
		t.Errorf("silent exit: %d %q", code, stderr.String())
	}
	if code := exitCode(cli.Exit("boom", 4), &stderr); code != 4 || stderr.String() != "boom\n" {
		t.Errorf("exit: %d %q", code, stderr.String())
	}
	stderr.Reset()
	usage := daemon.Errorf(daemon.CodeUsage, "MASON_HOLDER is malformed")
	if code := exitCode(usage, &stderr); code != 2 || stderr.String() != "Error: MASON_HOLDER is malformed\n" {
		t.Errorf("USAGE: %d %q", code, stderr.String())
	}
	stderr.Reset()
	ended := client.AsStatusError(&client.Response{Status: 410, Body: []byte(`{"error":"holder session hs_x has ended","code":"HOLDER_ENDED"}`)})
	if code := exitCode(fmt.Errorf("create: %w", ended), &stderr); code != 5 || stderr.String() != "Error: create: HTTP 410: holder session hs_x has ended (HOLDER_ENDED)\n" {
		t.Errorf("HOLDER_ENDED: %d %q", code, stderr.String())
	}
	stderr.Reset()
	gone := client.AsStatusError(&client.Response{Status: 410, Body: []byte(`{"error":"gone","code":7}`)})
	if code := exitCode(gone, &stderr); code != 1 || stderr.String() != "Error: HTTP 410: gone\n" {
		t.Errorf("another 410: %d %q", code, stderr.String())
	}
	stderr.Reset()
	if code := exitCode(io.EOF, &stderr); code != 1 || stderr.String() != "Error: EOF\n" {
		t.Errorf("error: %d %q", code, stderr.String())
	}
}
