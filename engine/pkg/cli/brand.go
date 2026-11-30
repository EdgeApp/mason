package cli

import (
	"fmt"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/config"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/version"
)

// Brand is the binary the client app is built for: its name in help and
// hints, the daemon's home and variables, and its own command tree.
type Brand struct {
	Name        string   // "mason" or "maestro-d": app name, help text, version line
	HomeEnv     string   // env naming the daemon home ("MASON_DAEMON_HOME")
	DefaultHome string   // relative to the user's home (".mason/daemon")
	SocketTmp   string   // fallback socket prefix in $TMPDIR ("mason")
	NameEnv     string   // daemon-name env ("MASON_DAEMON")
	DeviceEnv   string   // device env ("MASON_DEVICE")
	BinEnv      string   // binary-for-spawn env ("MASON_CLI_BIN")
	ServeArgs   []string // how the binary serves a daemon (["daemon", "serve"])
	Version     string   // the line `--version` prints first ("": "<Name> <version> (maestro-runner <upstream>)")
	Description string   // the root app's Description ("" keeps maestro-d's, rewritten)
	// Path spells a maestro-d command path as this binary does (nil: unchanged).
	Path func(path string) string
	// Commands replaces the engine's top-level tree with the binary's own (nil: kept).
	Commands func(base []*cli.Command) []*cli.Command
}

// MaestroD is maestro-d's brand: today's names, help and environment.
var MaestroD = Brand{
	Name:        "maestro-d",
	HomeEnv:     daemon.EnvHome,
	DefaultHome: ".maestro-d",
	SocketTmp:   "maestro-d",
	NameEnv:     daemon.EnvName,
	DeviceEnv:   daemon.EnvDevice,
	BinEnv:      daemon.EnvBin,
	ServeArgs:   []string{"serve"},
}

func (b Brand) isMaestroD() bool { return b.Name == MaestroD.Name }

func (b Brand) daemonBrand() daemon.Brand {
	return daemon.Brand{Name: b.Name, Path: b.Path, HomeEnv: b.HomeEnv, DefaultHome: b.DefaultHome, SocketTmp: b.SocketTmp,
		NameEnv: b.NameEnv, DeviceEnv: b.DeviceEnv, BinEnv: b.BinEnv, ServeArgs: b.ServeArgs}
}

// versionLine is the first line `--version` prints.
func (b Brand) versionLine() string {
	if b.Version != "" {
		return b.Version
	}
	return fmt.Sprintf("%s %s (maestro-runner %s)", b.Name, version.Version, version.UpstreamVersion)
}

const maestroDDescription = `MaestroD is maestro-runner plus a persistent daemon: every YAML
command is also a CLI command, a REST route and a JavaScript method.

  maestro-d launchApp co.example.app --device FAKEPIXEL0002
  maestro-d tapOn Login
  maestro-d assertVisible "Welcome" --timeout 5000
  maestro-d commands            # list every one-shot command
  maestro-d tapOn --help        # fields of one command

Everything below is unchanged from maestro-runner.

Examples:
  # Run with default UIAutomator2 driver
  maestro-runner test flow.yaml
  maestro-runner test flows/ -e USER=test

  # Run with Appium driver
  maestro-runner --driver appium test flow.yaml
  maestro-runner --driver appium --caps caps.json test flow.yaml

  # Run on cloud providers
  maestro-runner --driver appium --appium-url "https://your-cloud-hub/wd/hub" --caps caps.json test flow.yaml

  # Run in parallel on multiple devices
  maestro-runner --platform android test --parallel 2 flows/`

// versionLineKey holds the brand's version line in the app's Metadata.
const versionLineKey = "versionLine"

// printVersion is urfave's VersionPrinter for every app NewApp builds: it
// reads the line from the app it prints for, so two apps in one process
// each print their own.
func printVersion(c *cli.Context) {
	line, _ := c.App.Metadata[versionLineKey].(string)
	fmt.Printf("%s\n", line)
	fmt.Printf("  Commit:  %s\n", version.Commit)
	fmt.Printf("  Built:   %s\n", version.BuildDate)
	fmt.Printf("  Go:      %s\n", runtime.Version())
	fmt.Printf("  OS/Arch: %s/%s\n", runtime.GOOS, runtime.GOARCH)
}

// activeRewrite rewrites help text built at run time (a one-shot's
// --help) for the brand NewApp last set; nil under maestro-d.
var activeRewrite atomic.Pointer[rewriter]

// rewriteHelp applies the active brand's help rewrite to s.
func rewriteHelp(s string) string {
	if rw := activeRewrite.Load(); rw != nil {
		return rw.text(s)
	}
	return s
}

// oneShotFlagUsage is the common flag table a one-shot's --help prints.
func oneShotFlagUsage() string { return rewriteHelp(common.FlagUsage(oneShotFlags)) }

// NewApp builds the client app for brand b without running it. It sets the
// process's daemon brand and engine cache directory. For maestro-d the app
// is today's, built from the package's commands and flags; for any other
// brand it is built from copies of them, with the help text and flag
// variables rewritten for b, so the package's own vars never change.
func NewApp(b Brand) *cli.App {
	daemon.SetBrand(b.daemonBrand())
	cli.VersionPrinter = printVersion

	commands := append([]*cli.Command{
		testCommand,
		wdaCommand,
		hierarchyCommand,
		lintCommand,
		devicesCommand,
		doctorCommand,
		screenshotCommand,
	}, daemonCommands()...) // maestro-d
	flags := append(slices.Clone(GlobalFlags), testCommand.Flags...)
	description := maestroDDescription

	if b.isMaestroD() {
		activeRewrite.Store(nil)
		config.SetCacheDir("")
		// urfave writes the app's name into each command's HelpName when
		// the app runs, and prefixes it again on the next run; a fresh
		// process has none, and neither does each app NewApp builds.
		clearHelpNames(commands)
	} else {
		// The engine's caches are the user's: a release directory is
		// read-only, and a new version is a new directory.
		config.SetCacheDir(filepath.Join(daemon.Home(), "cache"))
		rw := newRewriter(b, commands)
		activeRewrite.Store(rw)
		commands = rw.commands(commands)
		flags = rw.flags(flags)
		description = b.Description
		if description == "" {
			description = rw.text(maestroDDescription)
		}
		if b.Commands != nil {
			commands = b.Commands(commands)
		}
	}

	return &cli.App{
		Name:        b.Name,
		Usage:       "Maestro test runner for mobile and web apps, plus a daemon for one-shot commands",
		Version:     version.Version,
		ArgsUsage:   "<flow-file-or-folder>...",
		Description: description,
		Flags:       flags,
		Action:      testCommand.Action,
		Commands:    commands,
		Metadata:    map[string]any{versionLineKey: b.versionLine()},
	}
}

// clearHelpNames empties HelpName through a command tree. No command
// names its own: urfave derives it from the app and the parents.
func clearHelpNames(cmds []*cli.Command) {
	for _, c := range cmds {
		c.HelpName = ""
		clearHelpNames(c.Subcommands)
	}
}

// rewriter turns maestro-d's help text into a brand's.
type rewriter struct {
	brand Brand
	// paths maps each top-level maestro-d command name (and alias) to its
	// subcommand names, for the longest command path after "maestro-d".
	paths map[string]map[string]bool
	repl  []struct {
		re   *regexp.Regexp
		with string
	}
}

var (
	urlRe        = regexp.MustCompile(`(^|\s)(https?://\S*)`)
	maestroDPath = regexp.MustCompile(`maestro-d ([A-Za-z][A-Za-z0-9_-]*)( [A-Za-z][A-Za-z0-9_-]*)?`)
	deviceVerbRe = regexp.MustCompile(`\bdevice (catalog|create|delete|start|stop)\b`)
	daemonWordRe = regexp.MustCompile("`(start|serve|stop|status|ps|attach|detach|gc)`")
	bareNameRe   = regexp.MustCompile(`maestro-d([^-A-Za-z]|$)`)
	// runnerLine is an upstream `maestro-runner [global flags] <path>`
	// example: the flags (each with its value, if any), up to two command
	// words, and a --device after them.
	runnerLine  = regexp.MustCompile(`maestro-runner((?: -{1,2}[A-Za-z][A-Za-z0-9-]*(?:=\S+| (?:"[^"]*"|[^\s"'` + "`" + `-]\S*))?)*) ([A-Za-z][A-Za-z0-9_-]*)( [A-Za-z][A-Za-z0-9_-]*)?( --device \S+)?`)
	runnerDevRe = regexp.MustCompile(`^ --device (\S+)$`)
	runnerFlag  = regexp.MustCompile(`^(.*?) --device (\S+)(.*)$`)
	runnerBare  = regexp.MustCompile(`maestro-runner([^-A-Za-z]|$)`)
)

func newRewriter(b Brand, base []*cli.Command) *rewriter {
	rw := &rewriter{brand: b, paths: map[string]map[string]bool{}}
	for _, c := range base {
		subs := map[string]bool{}
		for _, s := range c.Subcommands {
			for _, n := range s.Names() {
				subs[n] = true
			}
		}
		for _, n := range c.Names() {
			rw.paths[n] = subs
		}
	}
	env := func(from, to string) {
		rw.repl = append(rw.repl, struct {
			re   *regexp.Regexp
			with string
		}{regexp.MustCompile(`\b` + from + `\b`), to})
	}
	env(daemon.EnvHome, b.HomeEnv)
	env(daemon.EnvBin, b.BinEnv)
	env(daemon.EnvDevice, b.DeviceEnv)
	env(daemon.EnvName, b.NameEnv)
	return rw
}

// text rewrites one help string. A whitespace-delimited token that starts
// with http:// or https:// is kept as it is.
func (rw *rewriter) text(s string) string {
	var out strings.Builder
	last := 0
	for _, m := range urlRe.FindAllStringSubmatchIndex(s, -1) {
		out.WriteString(rw.prose(s[last:m[4]]))
		out.WriteString(s[m[4]:m[5]])
		last = m[5]
	}
	out.WriteString(rw.prose(s[last:]))
	return out.String()
}

// prose applies the rules in order: the home, the four variables, command
// lines, command paths named without the binary, then the bare name.
func (rw *rewriter) prose(s string) string {
	b := rw.brand
	s = strings.ReplaceAll(s, "~/.maestro-d", "~/"+b.DefaultHome)
	for _, r := range rw.repl {
		if r.with != "" {
			s = r.re.ReplaceAllLiteralString(s, r.with)
		}
	}
	s = maestroDPath.ReplaceAllStringFunc(s, func(m string) string {
		sub := maestroDPath.FindStringSubmatch(m)
		word, next := sub[1], strings.TrimPrefix(sub[2], " ")
		subs, ok := rw.paths[word]
		if !ok {
			return m
		}
		if next != "" && subs[next] {
			return daemon.Cmd(word + " " + next)
		}
		return daemon.Cmd(word) + sub[2]
	})
	s = runnerLine.ReplaceAllStringFunc(s, rw.runnerLine)
	s = runnerBare.ReplaceAllString(s, b.Name+"$1")
	s = deviceVerbRe.ReplaceAllString(s, "devices $1")
	s = daemonWordRe.ReplaceAllString(s, "`daemon $1`")
	return bareNameRe.ReplaceAllString(s, b.Name+"$1")
}

// runnerLine rewrites one upstream maestro-runner command line as the
// brand spells it: `maestro-runner hierarchy --compact` → `mason device
// <id> hierarchy --compact`, and a --device given for a command that takes
// its device as <id> becomes the id. A line whose command the brand does
// not have keeps its words; the bare-name rule renames the binary.
func (rw *rewriter) runnerLine(m string) string {
	sub := runnerLine.FindStringSubmatch(m)
	flags, word, next, device := sub[1], sub[2], strings.TrimPrefix(sub[3], " "), sub[4]
	subs, ok := rw.paths[word]
	if !ok {
		return m
	}
	path, rest := word, sub[3]
	if next != "" && subs[next] {
		path, rest = word+" "+next, ""
	}
	cmd := strings.TrimPrefix(daemon.Cmd(path), daemon.Name()+" ")
	if strings.Contains(cmd, "<id>") {
		id := ""
		if d := runnerDevRe.FindStringSubmatch(device); d != nil {
			id, device = d[1], ""
		} else if f := runnerFlag.FindStringSubmatch(flags); f != nil {
			flags, id = f[1]+f[3], f[2]
		}
		if id != "" {
			cmd = strings.Replace(cmd, "<id>", id, 1)
		}
	}
	return rw.brand.Name + flags + " " + cmd + rest + device
}

// commands copies a command tree, recursively, with its help text and flags
// rewritten.
func (rw *rewriter) commands(cmds []*cli.Command) []*cli.Command {
	out := make([]*cli.Command, 0, len(cmds))
	for _, c := range cmds {
		cp := *c
		// urfave derives HelpName from the app's name when it runs; a
		// command it already ran carries maestro-d's.
		cp.HelpName = ""
		cp.Usage = rw.text(c.Usage)
		cp.UsageText = rw.text(c.UsageText)
		cp.ArgsUsage = rw.text(c.ArgsUsage)
		cp.Description = rw.text(c.Description)
		cp.Flags = rw.flags(c.Flags)
		cp.Subcommands = rw.commands(c.Subcommands)
		out = append(out, &cp)
	}
	return out
}

// flags copies urfave flags with their Usage rewritten and their EnvVars
// mapped through daemon.Env. urfave's own help and version flags are kept:
// it adds them by identity.
func (rw *rewriter) flags(flags []cli.Flag) []cli.Flag {
	out := make([]cli.Flag, 0, len(flags))
	for _, f := range flags {
		v := reflect.ValueOf(f)
		if f == cli.HelpFlag || f == cli.VersionFlag || v.Kind() != reflect.Pointer || v.Elem().Kind() != reflect.Struct {
			out = append(out, f)
			continue
		}
		cp := reflect.New(v.Elem().Type())
		cp.Elem().Set(v.Elem())
		if u := cp.Elem().FieldByName("Usage"); u.Kind() == reflect.String {
			u.SetString(rw.text(u.String()))
		}
		if e := cp.Elem().FieldByName("EnvVars"); e.Kind() == reflect.Slice && e.Type().Elem().Kind() == reflect.String && e.Len() > 0 {
			names := make([]string, e.Len())
			for i := range names {
				names[i] = daemon.Env(e.Index(i).String())
			}
			e.Set(reflect.ValueOf(names))
		}
		out = append(out, cp.Interface().(cli.Flag))
	}
	return out
}
