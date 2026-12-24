// Command mason-engine is Mason's engine: `serve`, the device daemon
// masond runs on an admin socket and a front socket, and `version`. It has
// none of maestro-d-hub's commands, no TCP listener and no page.
package main

import (
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/devicelab-dev/maestro-runner/internal/launchjob"
	client "github.com/devicelab-dev/maestro-runner/pkg/cli"
	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/config"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/masonengine"
	"github.com/devicelab-dev/maestro-runner/pkg/version"
	"github.com/urfave/cli/v2"
)

func main() {
	launchjob.Main()
	os.Exit(run(os.Args, os.Getenv, os.UserHomeDir, os.Stderr))
}

// homeBrand gives the engine mason's daemon home (MASON_DAEMON_HOME, else
// ~/.mason/daemon; serve --home sets it), so the engine's run record,
// leases and lock are where mason's daemon and the JavaScript client
// (readHubInfo) look for them, and the engine and the daemon on one
// computer see each other's devices. Every other name stays maestro-d's.
var homeBrand = daemon.Brand{HomeEnv: "MASON_DAEMON_HOME", DefaultHome: filepath.Join(".mason", "daemon"), SocketTmp: "mason"}

func run(args []string, getenv func(string) string, userHome func() (string, error), stderr io.Writer) int {
	daemon.SetBrand(homeBrand)
	// The release directory is read-only to the user and a new version is
	// a new directory, so the engine's caches go in the user's daemon home.
	if dir := cacheDir(getenv, userHome); dir != "" {
		config.SetCacheDir(dir)
	}
	app := &cli.App{Name: "mason-engine", Usage: "Serve this computer's devices to masond", Version: version.Version,
		Commands:       []*cli.Command{masonengine.Command(client.HubDriverDeps, client.DaemonDeps), common.VersionCommand()},
		ExitErrHandler: func(*cli.Context, error) {},
	}
	if err := app.Run(args); err != nil {
		fmt.Fprintln(stderr, err)
		return masonengine.ExitCode(err)
	}
	return 0
}

// cacheDir is <MASON_DAEMON_HOME, else ~/.mason/daemon>/cache, or "" (the
// engine's default) when there is no home directory.
func cacheDir(getenv func(string) string, userHome func() (string, error)) string {
	if home := getenv("MASON_DAEMON_HOME"); home != "" {
		return filepath.Join(home, "cache")
	}
	home, err := userHome()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".mason", "daemon", "cache")
}
