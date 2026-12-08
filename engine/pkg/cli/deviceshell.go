package cli

// deviceshell.go: `maestro-d shell QUERY [ARG] --device ID` and the daemon's
// device shell hook (daemon.Deps.DeviceShell) behind
// `POST /v1/devices/{id}/shell`. The query is one of core.ShellAllowlist's
// read-only queries; the command it builds runs in `adb -s <id> shell`.

import (
	"context"
	"fmt"
	"os"
	"sort"
	"strings"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/device"
)

// androidShell runs command in the Android device's shell, killed when ctx
// ends; a variable so tests replace adb.
var androidShell = func(ctx context.Context, serial, command string) (string, error) {
	d, err := device.New(serial)
	if err != nil {
		return "", err
	}
	return d.ShellContext(ctx, command)
}

// daemonDeviceShell is daemon.Deps.DeviceShell. The device need not be
// attached.
func daemonDeviceShell(ctx context.Context, id, platform, command string) (string, error) {
	if platform != "android" {
		return "", daemon.Errorf(daemon.CodeUnsupported, "the device shell runs on android devices, and %s is %s", id, platform)
	}
	return androidShell(ctx, id, command)
}

var shellFlags = common.FlagSet(daemonSelectFlags, daemonSpawnFlags, common.One(deviceFlag), targetFlags)

var shellCommand = &cli.Command{
	Name:      "shell",
	Usage:     "Run a read-only query in a leased device's shell (packageInfo: an Android package's versions and install times)",
	ArgsUsage: "QUERY [ARG]",
	Description: common.FlagHelp("The query is one of an allowlist of named read-only queries, never a command;\n"+
		"ARG fills the query's one argument. It runs only on a hub, under the device's lease.\n\n"+
		"  maestro-d shell packageInfo com.android.chrome --device emulator-5554", shellFlags),
	SkipFlagParsing: true,
	Action: withArgs(shellFlags, func(ctx context.Context, o *daemonOpts, args []string) error {
		if len(args) < 1 || len(args) > 2 {
			return daemon.Errorf(daemon.CodeUsage, "%s", shellUsage())
		}
		query, qargs, err := shellArgs(args)
		if err != nil {
			return err
		}
		client, err := connectDaemon(ctx, o, true)
		if err != nil {
			return err
		}
		id, err := resolveDevice(ctx, client, o)
		if err != nil {
			return err
		}
		if id, _, err = heldLease(ctx, client, o, id); err != nil {
			return err
		}
		res, err := client.Shell(ctx, id, query, qargs)
		if err != nil {
			return err
		}
		if o.JSON {
			common.PrintJSON(os.Stdout, res)
			return nil
		}
		keys := make([]string, 0, len(res.Data))
		for k := range res.Data {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			fmt.Printf("%s: %v\n", k, res.Data[k])
		}
		return nil
	}),
}

// shellUsage is the usage error: under mason the device is the command's
// positional <id>, so only maestro-d names --device.
func shellUsage() string {
	cmd, device := daemon.Cmd("shell"), " --device ID"
	if strings.Contains(cmd, "<id>") {
		device = ""
	}
	return fmt.Sprintf("usage: %s QUERY [ARG]%s (queries: %s)", cmd, device, core.ShellQueryNames())
}

// shellArgs turns `QUERY [ARG]` into the request's query and args: ARG
// fills an allowlisted query's one argument. A query off the allowlist goes
// as it is, for the daemon to refuse.
func shellArgs(args []string) (string, map[string]string, error) {
	query := args[0]
	q, ok := core.LookupShellQuery(query)
	if !ok || len(args) == 1 {
		return query, nil, nil
	}
	names := q.ArgNames()
	if len(names) != 1 {
		return "", nil, daemon.Errorf(daemon.CodeUsage, "shell %s takes %d arguments, not one ARG", query, len(names))
	}
	return query, map[string]string{names[0]: args[1]}, nil
}
