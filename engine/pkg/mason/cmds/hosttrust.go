package cmds

import (
	"fmt"
	"os"

	"github.com/urfave/cli/v2"
)

const hostTrustUsage = `mason host trust-root --file <pem> [--data <dir>]`

// hostCommand is `host trust-root`: every other host command line is
// masond's (mason.Main matches host by its first two words).
func hostCommand(version string) *cli.Command {
	return command("host", "Add a test Profile Service root to a host (host trust-root)", hostTrustUsage+`

trust-root makes the host also trust the Profile Service root in the PEM
file, for end-to-end tests: the host takes it only when it runs with
--test-endpoints. It runs on the host, over its control socket. The
host's other commands (host, host import) are masond's.`, func(c *cli.Context, argv []string) error {
		return hostTrustRoot(envOf(c, version), argv)
	})
}

func hostTrustRoot(env Env, argv []string) error {
	if len(argv) == 0 || argv[0] != "trust-root" {
		return usagef("usage: %s (see `mason host trust-root --help`)", hostTrustUsage)
	}
	a, err := parseArgs(argv[1:], valued("--file"), nil)
	if err != nil {
		return err
	}
	file, err := a.single("--file")
	if err != nil {
		return err
	}
	if _, ok := a.values["--file"]; !ok || len(a.positional) != 0 {
		return usagef("usage: %s", hostTrustUsage)
	}
	ctl, err := controlOn(env, a, "mason host trust-root", "host")
	if err != nil {
		return err
	}
	pem, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	if err := ctl.Request("devices.trustRoot", map[string]string{"pem": string(pem)}, nil); err != nil {
		return err
	}
	_, err = fmt.Fprintln(env.Stdout, "The host now also trusts that Profile Service root")
	return err
}
