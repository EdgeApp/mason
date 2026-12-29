package cmds

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"text/tabwriter"
	"time"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/holder"
	"github.com/devicelab-dev/maestro-runner/pkg/httporigin"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/forward"
)

// Each subcommand's usage, once.
const (
	forwardAddUsage    = "mason forward add --device <id@node> --lease <lease id> --local 127.0.0.1:<port> [--owner-pid <pid>] [--label <text>] [--json]"
	forwardToUsage     = "mason forward add --device <id@node> --lease <lease id> --to-device <target> [--local 127.0.0.1:<port>] [--owner-pid <pid>] [--label <text>] [--json]"
	forwardListUsage   = "mason forward ls [--lease <lease id>] [--json]"
	forwardRemoveUsage = "mason forward rm <forward id> [--json]"
	forwardStatusUsage = "mason forward status [--json]"
	forwardBrokerUsage = "mason forward broker [--idle <duration>]"
)

const forwardUsage = forwardAddUsage + "\n   " + forwardToUsage + "\n   " + forwardListUsage + "\n   " + forwardRemoveUsage + "\n   " + forwardStatusUsage + "\n   " + forwardBrokerUsage + `
   (each with --target <name>, or --url <origin> with --key-file)`

// callTimeout bounds a call to the broker: an add waits for the node to
// create the forward and to see its stream.
const callTimeout = 2 * time.Minute

// forwardSpawn starts the broker; tests replace it.
var forwardSpawn = func(p forward.Paths, args, environ []string) forward.Spawner {
	exe, err := os.Executable()
	if err != nil {
		return func(*os.File) error { return err }
	}
	return forward.SpawnCommand(p, exe, append([]string{"forward", "broker"}, args...), environ)
}

func forwardCommand(version string) *cli.Command {
	return command("forward", "Forward TCP ports between a leased device and this machine", forwardUsage+`

A lease taken with mason lease --forward can carry up to 6 forwards: the
device's node listens on deviceHost:devicePort, and every connection the
device makes there reaches --local on this machine. With --to-device the
forward runs the other way: this machine's broker listens on --local
(default 127.0.0.1:0, a port the system picks), and every connection made
there reaches the target on the device: tcp:<port>, localabstract:<name>
(Android) or devtools (a browser; the key needs testDevices.shell).
add hands the forward to this machine's broker, one per user, master, API
key and holder session, which keeps a single WebSocket to the master for
all of them; add starts it when none runs. The broker deletes a forward whose owner (--owner-pid, default the
process that ran the command) has exited, drops one whose lease ended,
reconnects when the WebSocket drops, and exits once it has held no forward
for --idle (default 60s). Under npx, in a pipeline and in $(...) the process
that ran the command ends with it: pass --owner-pid $$ there. Its socket, lock and log are in ~/.mason/forward/.
ls lists the broker's forwards (one lease's with --lease), rm deletes one,
and status reports the broker, or {"running":false} when none runs.
Over HTTPS only (--target, else MASON_TARGET, else the builds default).`, func(c *cli.Context, argv []string) error {
		environ, _ := c.App.Metadata[envKey].([]string)
		return forwardRun(envOf(c, version), environ, argv)
	})
}

func forwardUsageError() error { return usagef("usage: %s", forwardUsage) }

// forwardTarget is where the forward commands run: the master's origin,
// pin and key, and the broker's files for them.
type forwardTarget struct {
	ep     client.Endpoint
	origin string
	paths  forward.Paths
	// holder is the holder session the command runs under, "" for none.
	holder string
	// args are the remote options as given, for the broker add starts,
	// which runs in a directory of its own: --key-file is absolute.
	args []string
}

func resolveForward(env Env, a *args) (*forwardTarget, error) {
	ep, err := resolve(env, a)
	if err != nil {
		return nil, err
	}
	if !ep.HTTPS() {
		return nil, usagef("mason forward needs an HTTPS target: forwards run through the master. Use --target, or sign in with mason login.")
	}
	if ep.Key == "" {
		return nil, client.ErrNoKey
	}
	origin, err := httporigin.Of(ep.URL)
	if err != nil {
		return nil, err
	}
	id, err := currentHolder(origin, ep.Key)
	if err != nil {
		return nil, err
	}
	t := &forwardTarget{ep: ep, origin: origin, holder: id, paths: forward.PathsFor(env.Home, origin, ep.Key, ep.Pin, id)}
	for _, name := range []string{"--url", "--key-file", "--pin", "--target"} {
		v, _ := a.single(name)
		if v == "" {
			continue
		}
		if name == "--key-file" {
			if v, err = filepath.Abs(v); err != nil {
				return nil, err
			}
		}
		t.args = append(t.args, name, v)
	}
	return t, nil
}

// currentHolder is the holder session this process runs under at a master
// with a key.
var currentHolder = holder.For

// brokerEnviron is environ for the broker, which runs in a directory of its
// own: the paths a relative HOME and MASON_CONFIG mean here. The broker has
// no agent among its ancestors to find a session by, so MASON_HOLDER names
// holderID's.
func brokerEnviron(environ []string, holderID string) ([]string, error) {
	out := slices.DeleteFunc(slices.Clone(environ), func(kv string) bool { return strings.HasPrefix(kv, holder.Env+"=") })
	if holderID != "" {
		out = append(out, holder.Env+"="+holderID)
	}
	for i, kv := range out {
		k, v, _ := strings.Cut(kv, "=")
		if (k != "HOME" && k != "MASON_CONFIG") || v == "" {
			continue
		}
		abs, err := filepath.Abs(v)
		if err != nil {
			return nil, err
		}
		out[i] = k + "=" + abs
	}
	return out, nil
}

func forwardRun(env Env, environ, argv []string) error {
	if len(argv) == 0 {
		return forwardUsageError()
	}
	action, rest := argv[0], argv[1:]
	switch action {
	case "add":
		return forwardAdd(env, environ, rest)
	case "ls", "list":
		return forwardList(env, rest)
	case "rm", "remove":
		return forwardRemove(env, rest)
	case "status":
		return forwardStatus(env, rest)
	case "broker":
		return forwardBroker(env, rest)
	}
	return forwardUsageError()
}

// brokerError is a broker's refusal as mason exits on it: the node's
// sentence and code, the engine's exit code.
func brokerError(err error) error {
	var de *daemon.Error
	if errors.As(err, &de) {
		return cli.Exit(fmt.Sprintf("Error: %s (%s)", de.Message, de.Code), de.ExitCode())
	}
	return err
}

// checkLocal refuses a --local that is not a loopback address and port.
func checkLocal(local string) error {
	host, port, err := net.SplitHostPort(local)
	if err != nil {
		return usagef("--local %q: give 127.0.0.1:<port>", local)
	}
	if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
		return usagef("--local %q: the port is not 1-65535", local)
	}
	if ip := net.ParseIP(host); host != "localhost" && (ip == nil || !ip.IsLoopback()) {
		return usagef("--local %q: forwards reach only this machine's loopback (127.0.0.1:<port>)", local)
	}
	return nil
}

// launcherEnv is what the npm package's launcher (bin/run.js) sets for the
// binary it runs: <its pid>:<its parent's>.
const launcherEnv = "MASON_LAUNCHER"

// defaultOwner is the process that ran this command: its parent, or the
// parent's when that is the npm package's launcher, which ends with it.
func defaultOwner(env Env) int {
	parent := os.Getppid()
	launcher, caller, _ := strings.Cut(env.Getenv(launcherEnv), ":")
	if pid, err := strconv.Atoi(caller); err == nil && pid > 0 && launcher == strconv.Itoa(parent) {
		return pid
	}
	return parent
}

func forwardAdd(env Env, environ, argv []string) error {
	a, err := parseArgs(argv, valued("--device", "--lease", "--local", "--to-device", "--owner-pid", "--label"), []string{"--json"})
	if err != nil {
		return err
	}
	if len(a.positional) > 0 {
		return usagef("usage: %s", forwardAddUsage)
	}
	v, err := a.singles("--device", "--lease", "--local", "--owner-pid", "--label", "--to-device")
	if err != nil {
		return err
	}
	device, lease, local, ownerText, label, target := v[0], v[1], v[2], v[3], v[4], v[5]
	if toDevice := len(a.values["--to-device"]) > 0; toDevice {
		if device == "" || lease == "" {
			return usagef("mason forward add --to-device needs --device and --lease")
		}
		if e := forward.CheckToDevice(target, local); e != nil {
			return usagef("%s", e.Message)
		}
	} else {
		if device == "" || lease == "" || local == "" {
			return usagef("mason forward add needs --device, --lease and --local")
		}
		if err := checkLocal(local); err != nil {
			return err
		}
	}
	owner := defaultOwner(env)
	if ownerText != "" {
		if owner, err = strconv.Atoi(ownerText); err != nil || owner <= 0 {
			return usagef("--owner-pid %q is not a process id", ownerText)
		}
	}
	t, err := resolveForward(env, a)
	if err != nil {
		return err
	}
	if environ, err = brokerEnviron(environ, t.holder); err != nil {
		return err
	}
	res, err := forward.Add(t.paths, forwardSpawn(t.paths, t.args, environ),
		forward.Request{Device: device, Lease: lease, Local: local, OwnerPid: owner, Label: label, Target: target}, callTimeout)
	if err != nil {
		return brokerError(err)
	}
	if err := res.Err(); err != nil {
		return brokerError(err)
	}
	f := res.Forward
	if target != "" {
		if a.flags["--json"] {
			return printJSONLine(env.Stdout, struct {
				Forward      string `json:"forward"`
				Direction    string `json:"direction"`
				Target       string `json:"target"`
				LocalAddress string `json:"localAddress"`
				Label        string `json:"label"`
			}{f.Forward, f.Direction, f.Target, f.Local, f.Label})
		}
		_, err = fmt.Fprintf(env.Stdout, "Forward %s: %s reaches %s on %s%s\n", f.Forward, f.Local, f.Target, f.Device, labelSuffix(f.Label))
		return err
	}
	if a.flags["--json"] {
		return printJSONLine(env.Stdout, struct {
			Forward    string `json:"forward"`
			DeviceHost string `json:"deviceHost"`
			DevicePort int    `json:"devicePort"`
			Label      string `json:"label"`
		}{f.Forward, f.DeviceHost, f.DevicePort, f.Label})
	}
	_, err = fmt.Fprintf(env.Stdout, "Forward %s: %s:%d on %s reaches %s%s\n", f.Forward, f.DeviceHost, f.DevicePort, f.Device, f.Local, labelSuffix(f.Label))
	return err
}

func labelSuffix(label string) string {
	if label == "" {
		return ""
	}
	return " (" + label + ")"
}

func printJSONLine(w io.Writer, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(w, string(data))
	return err
}

// brokerCall runs one call on a running broker; running is false when
// none answers, or the one that does is exiting.
func brokerCall(t *forwardTarget, req forward.Request) (res *forward.Response, running bool, err error) {
	res, err = forward.Call(t.paths, req, callTimeout)
	if errors.Is(err, forward.ErrNotRunning) || err == nil && res.Exiting {
		return nil, false, nil
	}
	if err != nil {
		return nil, true, err
	}
	return res, true, brokerError(res.Err())
}

func forwardList(env Env, argv []string) error {
	a, err := parseArgs(argv, valued("--lease"), []string{"--json"})
	if err != nil {
		return err
	}
	if len(a.positional) > 0 {
		return usagef("usage: %s", forwardListUsage)
	}
	lease, err := a.single("--lease")
	if err != nil {
		return err
	}
	t, err := resolveForward(env, a)
	if err != nil {
		return err
	}
	res, _, err := brokerCall(t, forward.Request{Op: forward.OpList, Lease: lease})
	if err != nil {
		return err
	}
	forwards := []forward.Info{}
	if res != nil && res.Forwards != nil {
		forwards = res.Forwards
	}
	for i := range forwards {
		if forwards[i].Direction == "" { // an older broker's
			forwards[i].Direction = daemon.ForwardToAgent
		}
	}
	if a.flags["--json"] {
		return printJSONLine(env.Stdout, struct {
			Forwards []forward.Info `json:"forwards"`
		}{forwards})
	}
	if len(forwards) == 0 {
		_, err := fmt.Fprintln(env.Stdout, "No forwards.")
		return err
	}
	tw := tabwriter.NewWriter(env.Stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "FORWARD\tLABEL\tDEVICE\tDIRECTION\tADDRESS\tTARGET\tLOCAL\tLEASE\tOWNER")
	for _, f := range forwards {
		owner := strconv.Itoa(f.OwnerPid)
		if !f.OwnerAlive {
			owner += " (gone)"
		}
		if f.Removing {
			owner += " (removing)"
		}
		address := ""
		if f.DeviceHost != "" {
			address = fmt.Sprintf("%s:%d", f.DeviceHost, f.DevicePort)
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", f.Forward, orDash(f.Label), f.Device, f.Direction, orDash(address), orDash(f.Target), f.Local, f.Lease, owner)
	}
	return tw.Flush()
}

func forwardRemove(env Env, argv []string) error {
	a, err := parseArgs(argv, valued(), []string{"--json"})
	if err != nil {
		return err
	}
	if len(a.positional) != 1 {
		return usagef("usage: %s", forwardRemoveUsage)
	}
	fid := a.positional[0]
	t, err := resolveForward(env, a)
	if err != nil {
		return err
	}
	_, running, err := brokerCall(t, forward.Request{Op: forward.OpRemove, Forward: fid})
	if err != nil {
		return err
	}
	if !running {
		return cli.Exit(fmt.Sprintf("Error: no forward broker is running, so there is no forward %s (%s)", fid, daemon.CodeDeviceNotFound),
			daemon.CodeDeviceNotFound.ExitCode())
	}
	if a.flags["--json"] {
		return printJSONLine(env.Stdout, map[string]any{"forward": fid, "removed": true})
	}
	_, err = fmt.Fprintf(env.Stdout, "Removed forward %s.\n", fid)
	return err
}

func forwardStatus(env Env, argv []string) error {
	a, err := parseArgs(argv, valued(), []string{"--json"})
	if err != nil {
		return err
	}
	if len(a.positional) > 0 {
		return usagef("usage: %s", forwardStatusUsage)
	}
	t, err := resolveForward(env, a)
	if err != nil {
		return err
	}
	res, running, err := brokerCall(t, forward.Request{Op: forward.OpStatus})
	if err != nil {
		return err
	}
	st := &forward.Status{Running: false}
	if running && res.Status != nil {
		st = res.Status
	}
	if a.flags["--json"] {
		if !st.Running {
			return printJSONLine(env.Stdout, map[string]bool{"running": false})
		}
		return printJSONLine(env.Stdout, st)
	}
	if !st.Running {
		_, err := fmt.Fprintf(env.Stdout, "No forward broker is running for %s.\n", t.origin)
		return err
	}
	_, err = fmt.Fprintf(env.Stdout, "Forward broker %d for %s: up %s, %d forward(s), %s.\n", st.Pid, st.Master,
		time.Duration(st.UptimeSec)*time.Second, st.Forwards, st.Connection)
	return err
}

// brokerSignals end a broker: it then deletes its forwards on their nodes
// and exits.
var brokerSignals = []os.Signal{syscall.SIGINT, syscall.SIGTERM}

func forwardBroker(env Env, argv []string) error {
	a, err := parseArgs(argv, valued("--idle"), nil)
	if err != nil {
		return err
	}
	if len(a.positional) > 0 {
		return usagef("usage: %s", forwardBrokerUsage)
	}
	idleText, err := a.single("--idle")
	if err != nil {
		return err
	}
	idle := forward.DefaultIdle
	if idleText != "" {
		if idle, err = time.ParseDuration(idleText); err != nil || idle <= 0 {
			return usagef("--idle %q is not a duration (60s, 5m)", idleText)
		}
	}
	t, err := resolveForward(env, a)
	if err != nil {
		return err
	}
	remote, err := forward.NewHTTPRemote(t.origin, t.ep.Pin, t.ep.Key, env.Version, t.holder)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), brokerSignals...)
	defer stop()
	b := forward.NewBroker(forward.Options{Paths: t.paths, Remote: remote, Master: t.origin, Idle: idle,
		Lock: forward.InheritedLock(env.Getenv)})
	if err := b.Run(ctx); err != nil {
		return cli.Exit("Error: "+err.Error(), 1)
	}
	return nil
}
