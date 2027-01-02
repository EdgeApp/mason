package cli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/config"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/version"
)

// masonPath maps a maestro-d command path to mason's tree, first match wins.
func masonPath(path string) string {
	first, rest, _ := strings.Cut(path, " ")
	_, oneShot := daemon.CommandSpecs[first]
	switch {
	case oneShot || slices.Contains([]string{"run", "get", "set", "eval", "commands", "hierarchy", "uninstall", "installApp", "shell"}, first):
		return "device <id> " + path
	case first == "device" && slices.Contains([]string{"catalog", "create", "delete", "start", "stop", "prepare", "restart"}, rest):
		return "devices " + rest
	case slices.Contains([]string{"start", "serve", "stop", "status", "ps", "attach", "detach", "gc"}, first):
		return "daemon " + path
	}
	return path
}

var masonBrand = Brand{
	Name:        "mason",
	HomeEnv:     "MASON_DAEMON_HOME",
	DefaultHome: filepath.Join(".mason", "daemon"),
	SocketTmp:   "mason",
	NameEnv:     "MASON_DAEMON",
	DeviceEnv:   "MASON_DEVICE",
	BinEnv:      "MASON_CLI_BIN",
	ServeArgs:   []string{"daemon", "serve"},
	Version:     "mason 2.0.0-test (engine 4.0.0, maestro-runner 1.1.26)",
	Description: "Mason's client.\n\n  mason device <id> tapOn Login\n  mason device <id> commands\n  mason device <id> tapOn --help   # a one-shot's help shows the device <id> form",
	Path:        masonPath,
}

// brandEnv clears the variables both brands read, so the caller's shell
// cannot leak into a case.
func brandEnv(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	for _, k := range []string{"MAESTRO_D", "MAESTRO_DEVICE", "MAESTRO_D_HOME", "MAESTRO_D_BIN",
		"MASON_DAEMON", "MASON_DEVICE", "MASON_DAEMON_HOME", "MASON_CLI_BIN", "MASON_BIN", "MAESTRO_RUNNER_HOME"} {
		t.Setenv(k, "")
		os.Unsetenv(k)
	}
	t.Cleanup(func() { NewApp(MaestroD) })
	return home
}

// captureOutput runs fn with os.Stdout and os.Stderr redirected.
func captureOutput(t *testing.T, fn func()) (stdout, stderr string) {
	t.Helper()
	outR, outW, _ := os.Pipe()
	errR, errW, _ := os.Pipe()
	oldOut, oldErr := os.Stdout, os.Stderr
	os.Stdout, os.Stderr = outW, errW
	done := make(chan [2]string)
	go func() {
		o, _ := io.ReadAll(outR)
		e, _ := io.ReadAll(errR)
		done <- [2]string{string(o), string(e)}
	}()
	func() {
		defer func() { os.Stdout, os.Stderr = oldOut, oldErr }()
		fn()
	}()
	outW.Close()
	errW.Close()
	r := <-done
	return r[0], r[1]
}

// appHelp renders `<app> args… --help` to a string.
func appHelp(t *testing.T, b Brand, args ...string) string {
	t.Helper()
	app := NewApp(b)
	var buf bytes.Buffer
	app.Writer = &buf
	if err := app.Run(append(append([]string{b.Name}, args...), "--help")); err != nil {
		t.Fatalf("%s %v --help: %v", b.Name, args, err)
	}
	return buf.String()
}

// firstDiff names the first line where got and want differ.
func firstDiff(got, want string) string {
	g, w := strings.Split(got, "\n"), strings.Split(want, "\n")
	for i := range max(len(g), len(w)) {
		var gl, wl string
		if i < len(g) {
			gl = g[i]
		}
		if i < len(w) {
			wl = w[i]
		}
		if gl != wl {
			return fmt.Sprintf("line %d: got %q, want %q", i+1, gl, wl)
		}
	}
	return "no difference"
}

func golden(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// helpStrings lists every help string of a command tree and its flags.
func helpStrings(cmds []*cli.Command, flags []cli.Flag) map[string]string {
	out := map[string]string{}
	for i, f := range flags {
		if u, ok := f.(interface{ GetUsage() string }); ok {
			out[fmt.Sprintf("root flag %d --%s", i, f.Names()[0])] = u.GetUsage()
		}
	}
	var walk func(prefix string, cmds []*cli.Command)
	walk = func(prefix string, cmds []*cli.Command) {
		for _, c := range cmds {
			p := strings.TrimSpace(prefix + " " + c.Name)
			out[p+" Usage"] = c.Usage
			out[p+" UsageText"] = c.UsageText
			out[p+" ArgsUsage"] = c.ArgsUsage
			out[p+" Description"] = c.Description
			for _, f := range c.Flags {
				if u, ok := f.(interface{ GetUsage() string }); ok {
					out[p+" --"+f.Names()[0]] = u.GetUsage()
				}
			}
			walk(p, c.Subcommands)
		}
	}
	walk("", cmds)
	return out
}

func command(t *testing.T, cmds []*cli.Command, path ...string) *cli.Command {
	t.Helper()
	for _, name := range path {
		var found *cli.Command
		for _, c := range cmds {
			if c.HasName(name) {
				found = c
			}
		}
		if found == nil {
			t.Fatalf("no command %v", path)
		}
		cmds = found.Subcommands
		if name == path[len(path)-1] {
			return found
		}
	}
	return nil
}

func flagEnv(t *testing.T, flags []cli.Flag, name string) []string {
	t.Helper()
	for _, f := range flags {
		if slices.Contains(f.Names(), name) {
			if e, ok := f.(interface{ GetEnvVars() []string }); ok {
				return e.GetEnvVars()
			}
		}
	}
	t.Fatalf("no flag %s", name)
	return nil
}

func TestNewAppMaestroDIsTodaysApp(t *testing.T) {
	home := brandEnv(t)
	if got, want := appHelp(t, MaestroD), golden(t, "maestro-d-help.golden"); got != want {
		t.Errorf("maestro-d --help differs from the base golden: %s", firstDiff(got, want))
	}
	if got, want := appHelp(t, MaestroD, "test"), golden(t, "maestro-d-test-help.golden"); got != want {
		t.Errorf("maestro-d test --help differs from the base golden: %s", firstDiff(got, want))
	}
	app := NewApp(MaestroD)
	if app.Name != "maestro-d" || app.Version != version.Version {
		t.Errorf("app %s %s", app.Name, app.Version)
	}
	// The package's own commands, not copies.
	if command(t, app.Commands, "test") != testCommand || command(t, app.Commands, "start") != daemonStartCommand {
		t.Error("NewApp(MaestroD) does not use the package's commands")
	}
	out, _ := captureOutput(t, func() { _ = app.Run([]string{"maestro-d", "--version"}) })
	if first, _, _ := strings.Cut(out, "\n"); first != "maestro-d "+version.Version+" (maestro-runner 1.1.26)" {
		t.Errorf("--version: %q", out)
	}
	if !strings.Contains(out, "  Commit:  "+version.Commit+"\n") || !strings.Contains(out, "  OS/Arch: ") {
		t.Errorf("--version: %q", out)
	}
	if got := daemon.Home(); got != filepath.Join(home, ".maestro-d") {
		t.Errorf("Home() = %q", got)
	}
	t.Setenv("MAESTRO_D_HOME", "/md")
	if got := daemon.Home(); got != "/md" {
		t.Errorf("Home() with MAESTRO_D_HOME = %q", got)
	}
	if got := daemon.Name(); got != "maestro-d" {
		t.Errorf("Name() = %q", got)
	}
	for _, name := range []string{"MAESTRO_D", "MAESTRO_DEVICE", "MAESTRO_D_HOME", "MAESTRO_D_BIN", "MAESTRO_D_HUB"} {
		if got := daemon.Env(name); got != name {
			t.Errorf("Env(%s) = %s under maestro-d", name, got)
		}
	}
	if got := daemon.Cmd("tapOn"); got != "maestro-d tapOn" {
		t.Errorf("Cmd(tapOn) = %q", got)
	}
}

func TestNewAppMasonHelpText(t *testing.T) {
	brandEnv(t)
	app := NewApp(masonBrand)
	if app.Name != "mason" || app.Description != masonBrand.Description {
		t.Errorf("app %s: %q", app.Name, app.Description)
	}
	maestroD := regexp.MustCompile(`maestro-d`)
	url := regexp.MustCompile(`https?://\S*`)
	for where, s := range helpStrings(app.Commands, app.Flags) {
		rest := url.ReplaceAllString(strings.ReplaceAll(s, "maestro-d-hub", ""), "")
		if maestroD.MatchString(rest) {
			t.Errorf("%s names maestro-d: %q", where, s)
		}
		if strings.Contains(s, "~/.maestro-d") {
			t.Errorf("%s names ~/.maestro-d: %q", where, s)
		}
		if strings.Contains(s, "maestro-runner") {
			t.Errorf("%s names maestro-runner: %q", where, s)
		}
		for _, env := range []string{`MAESTRO_D_HOME\b`, `MAESTRO_D_BIN\b`, `MAESTRO_DEVICE\b`, `MAESTRO_D\b`} {
			if regexp.MustCompile(`\b` + env).MatchString(s) {
				t.Errorf("%s names %s: %q", where, env, s)
			}
		}
	}
	if d := command(t, app.Commands, "gc").Description; !strings.Contains(d, "MASON_DAEMON_HOME (default ~/.mason/daemon)") {
		t.Errorf("gc: %q", d)
	}
	if d := command(t, app.Commands, "attach").Description; !strings.Contains(d, "~/.mason/daemon/run/<name>/reports") {
		t.Errorf("attach output-dir: %q", d)
	}
	if d := command(t, app.Commands, "tapOn").Description; !strings.Contains(d, "mason device <id> tapOn VALUE") {
		t.Errorf("tapOn: %q", d)
	}
	if u := command(t, app.Commands, "device", "catalog").Usage; !strings.Contains(u, "that devices create can use") {
		t.Errorf("devices catalog: %q", u)
	}
	if d := command(t, app.Commands, "device", "delete").Description; !strings.Contains(d, "devices create made") {
		t.Errorf("devices delete: %q", d)
	}
	if u := command(t, app.Commands, "serve").Usage; !strings.Contains(u, "what `daemon start` spawns") {
		t.Errorf("daemon serve: %q", u)
	}
	if d := command(t, app.Commands, "start").Description; !strings.Contains(d, "mason daemon start --http") {
		t.Errorf("daemon start: %q", d)
	}
	if d := command(t, app.Commands, "device", "create").Description; !strings.Contains(d, "mason devices create --platform ios") {
		t.Errorf("devices create: %q", d)
	}
	if u := command(t, app.Commands, "hub").Usage; u != "Run maestro-d-hub" {
		t.Errorf("hub: %q", u)
	}
	if u := command(t, app.Commands, "test").UsageText; u != testCommand.UsageText {
		t.Errorf("test UsageText: %q", u)
	}
	out, _ := captureOutput(t, func() { _ = app.Run([]string{"mason", "--version"}) })
	if first, _, _ := strings.Cut(out, "\n"); first != masonBrand.Version {
		t.Errorf("--version: %q", out)
	}
	if help := appHelp(t, masonBrand, "test"); !strings.Contains(help, "mason test - Run Maestro flows") || strings.Contains(help, "maestro-d") {
		t.Errorf("mason test --help:\n%s", help)
	}
}

func TestRewriteRules(t *testing.T) {
	brandEnv(t)
	NewApp(masonBrand)
	rw := activeRewrite.Load()
	for in, want := range map[string]string{
		"maestro-d tapOn Login":                                          "mason device <id> tapOn Login",
		"maestro-d device catalog --platform ios":                        "mason devices catalog --platform ios",
		"maestro-d start --http 127.0.0.1:7433":                          "mason daemon start --http 127.0.0.1:7433",
		"maestro-d shell packageInfo com.android.chrome --device e1":     "mason device <id> shell packageInfo com.android.chrome",
		"maestro-d uninstall io.appium.settings --device e1 --json":      "mason device <id> uninstall io.appium.settings --json",
		"maestro-d attach --device e1 --app-file app.apk":                "mason daemon attach --device e1 --app-file app.apk",
		"maestro-d install app.apk --device e1":                          "mason install app.apk --device e1",
		"`maestro-d test`":                                               "`mason test`",
		"maestro-d,":                                                     "mason,",
		"maestro-d's tree":                                               "mason's tree",
		"what maestro-d no longer needs":                                 "what mason no longer needs",
		"run maestro-d-hub start":                                        "run maestro-d-hub start",
		"MAESTRO_D_HUB and MAESTRO_D_CAPTURE_SIGN_IDENTITY":              "MAESTRO_D_HUB and MAESTRO_D_CAPTURE_SIGN_IDENTITY",
		"$MAESTRO_DEVICE, MAESTRO_D, MAESTRO_D_BIN":                      "$MASON_DEVICE, MASON_DAEMON, MASON_CLI_BIN",
		"see https://example.com/maestro-d or maestro-d":                 "see https://example.com/maestro-d or mason",
		"https://x/maestro-d tapOn":                                      "https://x/maestro-d tapOn",
		"what `start` spawns; `serve` too":                               "what `daemon start` spawns; `daemon serve` too",
		"that device create can use":                                     "that devices create can use",
		"maestro-d is":                                                   "mason is",
		"maestro-runner test flow.yaml":                                  "mason test flow.yaml",
		"'maestro-runner test' would":                                    "'mason test' would",
		"maestro-runner --driver appium --caps caps.json test flow.yaml": "mason --driver appium --caps caps.json test flow.yaml",
		`maestro-runner --driver appium --appium-url "https://hub.example/wd/hub" --caps c.json test f.yaml`: `mason --driver appium --appium-url "https://hub.example/wd/hub" --caps c.json test f.yaml`,
		"maestro-runner -p android devices":                  "mason -p android devices",
		"maestro-runner devices --all":                       "mason devices --all",
		"maestro-runner --team-id A3RCAA2YAX doctor":         "mason --team-id A3RCAA2YAX doctor",
		"maestro-runner --device emulator-5554 screenshot":   "mason --device emulator-5554 screenshot",
		"maestro-runner hierarchy --compact":                 "mason device <id> hierarchy --compact",
		"maestro-runner hierarchy --device emulator-5554":    "mason device emulator-5554 hierarchy",
		"maestro-runner --device e1 hierarchy --compact":     "mason device e1 hierarchy --compact",
		"maestro-runner tapOn Login --device e1":             "mason device e1 tapOn Login",
		"maestro-runner start --http 127.0.0.1:7433":         "mason daemon start --http 127.0.0.1:7433",
		"maestro-runner -p ios start-device --os-version 17": "mason -p ios start-device --os-version 17",
		"everything maestro-runner could run":                "everything mason could run",
		"by maestro-runner after tests":                      "by mason after tests",
	} {
		if got := rw.text(in); got != want {
			t.Errorf("text(%q) = %q, want %q", in, got, want)
		}
	}
	if got := oneShotFlagUsage(oneShotFlags); !strings.Contains(got, "$MASON_DEVICE") || strings.Contains(got, "~/.maestro-d") {
		t.Errorf("one-shot flag usage: %s", got)
	}
}

// The upstream hints a run prints name the brand's command lines, and
// maestro-d's keep today's text.
func TestRunTimeRunnerHints(t *testing.T) {
	brandEnv(t)
	for _, c := range []struct {
		brand                   Brand
		want, wantAndroid, gone string
	}{
		{masonBrand, "mason devices --all", "`mason devices`", "maestro-runner"},
		{MaestroD, "maestro-runner devices --all", "`maestro-runner devices`", "mason"},
	} {
		NewApp(c.brand)
		for _, msg := range []string{noDevicesHint(""), noAndroidDevicesMessage(0, 0), noAndroidDevicesMessage(2, 0)} {
			if strings.Contains(msg, c.gone) {
				t.Errorf("%s: %q", c.brand.Name, msg)
			}
		}
		if runtime.GOOS == "darwin" && !strings.Contains(noDevicesHint("ios"), c.want) {
			t.Errorf("%s: %q", c.brand.Name, noDevicesHint("ios"))
		}
		if got := noAndroidDevicesMessage(0, 0); !strings.Contains(got, c.wantAndroid) {
			t.Errorf("%s: %q", c.brand.Name, got)
		}
	}
}

func TestNewAppMasonDaemonSettings(t *testing.T) {
	home := brandEnv(t)
	NewApp(masonBrand)
	if got := daemon.Home(); got != filepath.Join(home, ".mason", "daemon") {
		t.Errorf("Home() = %q", got)
	}
	t.Setenv("MAESTRO_D_HOME", "/md")
	if got := daemon.Home(); got != filepath.Join(home, ".mason", "daemon") {
		t.Errorf("Home() reads MAESTRO_D_HOME: %q", got)
	}
	t.Setenv("MASON_DAEMON_HOME", "/mh")
	if got := daemon.Home(); got != "/mh" {
		t.Errorf("Home() with MASON_DAEMON_HOME = %q", got)
	}
	os.Unsetenv("MASON_DAEMON_HOME")
	t.Setenv("HOME", "")
	os.Unsetenv("HOME")
	if got := daemon.Home(); got != filepath.Join(os.TempDir(), "mason") {
		t.Errorf("Home() without a home directory = %q", got)
	}
	long := "/" + strings.Repeat("x", 100)
	t.Setenv("MASON_DAEMON_HOME", long)
	if got, want := daemon.SocketPath("ci"), filepath.Join(os.TempDir(), "mason-ci.sock"); got != want {
		t.Errorf("socket fallback = %q, want %q", got, want)
	}
	for name, want := range map[string]string{"MAESTRO_D": "MASON_DAEMON", "MAESTRO_DEVICE": "MASON_DEVICE",
		"MAESTRO_D_HOME": "MASON_DAEMON_HOME", "MAESTRO_D_BIN": "MASON_CLI_BIN", "MAESTRO_D_HUB": "MAESTRO_D_HUB"} {
		if got := daemon.Env(name); got != want {
			t.Errorf("Env(%s) = %s, want %s", name, got, want)
		}
	}
	for path, want := range map[string]string{"tapOn": "mason device <id> tapOn", "get": "mason device <id> get",
		"device create": "mason devices create", "start": "mason daemon start", "lease": "mason lease"} {
		if got := daemon.Cmd(path); got != want {
			t.Errorf("Cmd(%s) = %q, want %q", path, got, want)
		}
	}
	if daemon.Name() != "mason" {
		t.Errorf("Name() = %q", daemon.Name())
	}
}

func TestNewAppSetsTheEngineCache(t *testing.T) {
	home := brandEnv(t)
	t.Cleanup(func() { config.ResetHome() })
	release := t.TempDir()
	if err := os.Chmod(release, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(release, 0o755) })
	t.Setenv("MAESTRO_RUNNER_HOME", release)
	config.ResetHome()

	NewApp(masonBrand)
	if got := config.GetCacheDir(); got != filepath.Join(home, ".mason", "daemon", "cache") {
		t.Errorf("cache = %q", got)
	}
	if got := config.GetDriversDir("ios"); got != filepath.Join(release, "drivers", "ios") {
		t.Errorf("drivers = %q", got)
	}
	t.Setenv("MASON_DAEMON_HOME", "/d")
	NewApp(masonBrand)
	if got := config.GetCacheDir(); got != filepath.Join("/d", "cache") {
		t.Errorf("cache with MASON_DAEMON_HOME = %q", got)
	}
	NewApp(MaestroD)
	if got := config.GetCacheDir(); got != filepath.Join(release, "cache") {
		t.Errorf("maestro-d cache = %q", got)
	}
}

func TestNewAppMasonFlagEnv(t *testing.T) {
	brandEnv(t)
	NewApp(masonBrand)
	parse := func(args []string, flags []dflag) *daemonOpts {
		t.Helper()
		o, _, err := parseDaemonArgs(args, flags, nil)
		if err != nil {
			t.Fatal(err)
		}
		return o
	}
	t.Setenv("MAESTRO_D", "md")
	t.Setenv("MAESTRO_DEVICE", "X")
	if o := parse(nil, startFlags); o.Name != "default" || o.Device != "" {
		t.Errorf("maestro-d's variables under mason: name %q device %q", o.Name, o.Device)
	}
	tapOn := daemon.CommandSpecs["tapOn"]
	keys := map[string]string{}
	for _, f := range tapOn.Fields {
		keys[f.Key] = f.Type
	}
	if o, _, err := parseDaemonArgs([]string{"X"}, oneShotFlags, keys); err != nil || o.Device != "" || o.Name != "default" {
		t.Errorf("tapOn X under MAESTRO_DEVICE: %+v %v", o, err)
	}
	t.Setenv("MASON_DAEMON", "m")
	t.Setenv("MASON_DEVICE", "Y")
	if o := parse(nil, startFlags); o.Name != "m" || o.Device != "Y" {
		t.Errorf("mason's variables: name %q device %q", o.Name, o.Device)
	}
	// finish(): the device comes from the environment after the table.
	os.Unsetenv("MASON_DEVICE")
	if o := parse(nil, common.FlagSet(daemonSelectFlags)); o.Device != "" {
		t.Errorf("finish read %q", o.Device)
	}
	t.Setenv("MASON_DEVICE", "Y")
	if o := parse(nil, common.FlagSet(daemonSelectFlags)); o.Device != "Y" || o.Name != "m" {
		t.Errorf("finish: name %q device %q", o.Name, o.Device)
	}
	if o, _, err := parseDaemonArgs([]string{"X"}, oneShotFlags, keys); err != nil || o.Device != "Y" || o.Name != "m" {
		t.Errorf("tapOn X under MASON_DEVICE: %+v %v", o, err)
	}

	// The root GlobalFlags device flag, parsed by urfave.
	app := NewApp(masonBrand)
	if got := flagEnv(t, app.Flags, "device"); !slices.Equal(got, []string{"MASON_DEVICE"}) {
		t.Errorf("root --device env %v", got)
	}
	var device string
	app.Action = func(c *cli.Context) error { device = c.String("device"); return nil }
	if err := app.Run([]string{"mason"}); err != nil || device != "Y" {
		t.Errorf("root --device = %q (%v)", device, err)
	}

	// maestro-d's flags are its own again.
	md := NewApp(MaestroD)
	if got := flagEnv(t, md.Flags, "device"); !slices.Equal(got, []string{"MAESTRO_DEVICE"}) {
		t.Errorf("maestro-d root --device env %v", got)
	}
	if !slices.Equal(daemonSelectFlags[0].Env, []string{"MAESTRO_D"}) || !slices.Equal(deviceFlag.Env, []string{"MAESTRO_DEVICE"}) {
		t.Errorf("package flag tables changed: %v %v", daemonSelectFlags[0].Env, deviceFlag.Env)
	}
	if o := parse(nil, startFlags); o.Name != "md" || o.Device != "X" {
		t.Errorf("maestro-d: name %q device %q", o.Name, o.Device)
	}
	// Running maestro-d's app applies the environment to the package's
	// own flag, as a maestro-d process does once; put it back after.
	for _, f := range GlobalFlags {
		if sf, ok := f.(*cli.StringFlag); ok && sf.Name == "device" {
			saved := *sf
			t.Cleanup(func() { *sf = saved })
		}
	}
	md.Action = func(c *cli.Context) error { device = c.String("device"); return nil }
	if err := md.Run([]string{"maestro-d"}); err != nil || device != "X" {
		t.Errorf("maestro-d root --device = %q (%v)", device, err)
	}
}

// TestDaemonEnvReadsGoThroughEnv checks the source: every read of the four
// daemon variables in pkg/cli and pkg/daemon is mapped through daemon.Env.
func TestDaemonEnvReadsGoThroughEnv(t *testing.T) {
	bad := regexp.MustCompile(`os\.(Getenv|LookupEnv)\(\s*((daemon\.)?Env(Name|Home|Device|Bin)|"MAESTRO_D"|"MAESTRO_D_HOME"|"MAESTRO_DEVICE"|"MAESTRO_D_BIN")\s*\)`)
	for _, root := range []string{".", filepath.Join("..", "daemon")} {
		err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return err
			}
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			for _, m := range bad.FindAllString(string(data), -1) {
				t.Errorf("%s: %s is not mapped through daemon.Env", path, m)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}

// fakeBin writes a binary that records its argv in rec and exits.
func fakeBin(t *testing.T, rec string) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "fake")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\necho \"$@\" > "+rec+"\nexit 3\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin
}

func spawnArgs(t *testing.T, rec string) string {
	t.Helper()
	_, err := daemon.Spawn(context.Background(), "n1", daemon.SpawnOptions{StartTimeout: 5 * time.Second})
	if err == nil {
		t.Fatal("the fake daemon started")
	}
	data, rerr := os.ReadFile(rec)
	if rerr != nil {
		t.Fatalf("spawn ran nothing: %v (%v)", rerr, err)
	}
	return strings.TrimSpace(string(data))
}

func TestSpawnArgsFollowTheBrand(t *testing.T) {
	home := brandEnv(t)
	t.Setenv("MAESTRO_D_HOME", filepath.Join(home, "md"))
	rec := filepath.Join(home, "argv")
	t.Setenv("MAESTRO_D_BIN", fakeBin(t, rec))
	NewApp(MaestroD)
	if got := spawnArgs(t, rec); got != "serve --daemon n1" {
		t.Errorf("maestro-d spawn: %q", got)
	}

	other := filepath.Join(home, "argv-mason")
	t.Setenv("MASON_DAEMON_HOME", filepath.Join(home, "mh"))
	t.Setenv("MASON_CLI_BIN", fakeBin(t, other))
	t.Setenv("MASON_BIN", t.TempDir())
	NewApp(masonBrand)
	if got := spawnArgs(t, other); got != "daemon serve --daemon n1" {
		t.Errorf("mason spawn: %q", got)
	}
	if bin, _ := daemon.Binary(); bin != os.Getenv("MASON_CLI_BIN") {
		t.Errorf("Binary() = %q", bin)
	}
	os.Unsetenv("MASON_CLI_BIN")
	self, _ := os.Executable()
	if bin, _ := daemon.Binary(); bin != self {
		t.Errorf("Binary() without MASON_CLI_BIN = %q, want self", bin)
	}
}

func TestRunTimeTextFollowsTheBrand(t *testing.T) {
	brandEnv(t)
	cases := []struct {
		b                    Brand
		help, create, getUse string
	}{
		{masonBrand, "USAGE:\n   mason device <id> tapOn", "usage: mason devices create --platform ios|android --name NAME", "usage: mason device <id> get screenshot|"},
		{MaestroD, "USAGE:\n   maestro-d tapOn", "usage: maestro-d device create --platform ios|android --name NAME", "usage: maestro-d get screenshot|"},
	}
	for _, tc := range cases {
		app := NewApp(tc.b)
		app.ExitErrHandler = func(*cli.Context, error) {} // no os.Exit
		out, _ := captureOutput(t, func() { _ = app.Run([]string{tc.b.Name, "tapOn", "--help"}) })
		if !strings.HasPrefix(out, tc.help) {
			t.Errorf("%s tapOn --help: %q", tc.b.Name, out)
		}
		if tc.b.isMaestroD() && strings.Contains(out, "MASON") {
			t.Errorf("maestro-d tapOn --help names mason: %q", out)
		}
		err := runDeviceCreate(context.Background(), nil, &daemonOpts{}, []string{"stray"}, io.Discard)
		if err == nil || !strings.Contains(err.Error(), tc.create) {
			t.Errorf("%s device create stray: %v", tc.b.Name, err)
		}
		_, stderr := captureOutput(t, func() { err = app.Run([]string{tc.b.Name, "get", "--no-spawn"}) })
		var exit cli.ExitCoder
		if !errors.As(err, &exit) || !strings.Contains(stderr, tc.getUse) {
			t.Errorf("%s get: %v %q", tc.b.Name, err, stderr)
		}
	}
}

func TestNewAppSharesNoState(t *testing.T) {
	brandEnv(t)
	usage, desc := testCommand.Usage, daemonStartCommand.Description
	baseRoot, baseTest := golden(t, "maestro-d-help.golden"), golden(t, "maestro-d-test-help.golden")
	var masonHelp []string
	for _, order := range [][]Brand{{masonBrand, MaestroD}, {MaestroD, masonBrand}} {
		var mason string
		for _, b := range order {
			root, test := appHelp(t, b), appHelp(t, b, "test")
			if b.isMaestroD() {
				if root != baseRoot || test != baseTest {
					t.Errorf("maestro-d help changed after %v: %s; %s", order[0].Name, firstDiff(root, baseRoot), firstDiff(test, baseTest))
				}
			} else {
				mason = root + test
			}
		}
		masonHelp = append(masonHelp, mason)
		if testCommand.Usage != usage || daemonStartCommand.Description != desc {
			t.Error("a package command changed")
		}
	}
	if masonHelp[0] != masonHelp[1] {
		t.Errorf("mason help depends on the order: %s", firstDiff(masonHelp[1], masonHelp[0]))
	}
}
