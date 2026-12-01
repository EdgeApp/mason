package mason

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"syscall"

	"github.com/urfave/cli/v2"

	engine "github.com/devicelab-dev/maestro-runner/pkg/cli"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/cmds"
)

// buildFlags are mason test's own flags: the build to test, and its
// project. Where it comes from is --target, the testing commands' flag:
// the node the flows run on, which serves the build too (default
// MASON_TARGET, then the builds default, with the flows run here).
var buildFlags = []cli.Flag{
	&cli.StringFlag{
		Name:  "build",
		Usage: "Download the build of this run (its id), or of this branch's newest succeeded run, and install it before the flows, as --app-file does",
	},
	&cli.StringFlag{
		Name:  "project",
		Usage: "The project (its slug) whose run --build takes for a branch: needed when several projects have succeeded runs on it",
	},
	// Hidden: --data is how the other remote commands reach a local node,
	// and builds are not served there, so it is refused with that reason.
	&cli.StringFlag{Name: "data", Hidden: true},
}

// withBuild gives the engine's test command --build: before the flows run,
// the build is downloaded into a temporary directory and handed to the
// engine as the global --app-file, which its own driver installs; the
// directory is removed when test returns, and on a signal: SIGINT and
// SIGTERM, which the engine's handler ends the process on once the flows
// run, and SIGHUP (a closed terminal). No daemon is involved.
func withBuild(test *cli.Command) {
	test.Flags = append(slices.Clone(test.Flags), buildFlags...)
	var dir string
	stop := func() {}
	test.Before = func(c *cli.Context) error {
		ref := c.String("build")
		if c.String("data") != "" {
			if ref != "" {
				return cmds.HTTPSOnly("mason test --build")
			}
			return usagef("mason test takes no --data: it runs the flows on this computer's devices")
		}
		if ref == "" {
			// --target alone runs the flows on the target's node.
			if c.String("project") != "" {
				return usagef("--project names the project whose build --build takes: give --build <run id|branch> too")
			}
			return nil
		}
		// As the flows refuse them, but before the download sends the key
		// to a builds target the user did not name.
		if c.String("target") == "" {
			switch {
			case c.String("key-file") != "":
				return usagef("--key-file needs --target")
			case c.String("pin") != "":
				return usagef("--pin needs --target")
			}
		}
		root := c.Lineage()[1]
		// A set but empty MAESTRO_APP_FILE names no app: urfave counts it set.
		if root.String("app-file") != "" {
			return usagef("--build and --app-file (or MAESTRO_APP_FILE) both name the app to install: give one")
		}
		var err error
		if dir, err = os.MkdirTemp("", "mason-build-"); err != nil {
			return err
		}
		unwatch := removeOnSignal(dir)
		// The engine's handler exits without waiting for removeOnSignal's.
		withdraw := onSignalExit(func() { _ = os.RemoveAll(dir) })
		stop = func() { withdraw(); unwatch() }
		target := c.String("target")
		// The download takes the flows' --key-file and --pin too.
		where := client.Options{Target: target, KeyFile: c.String("key-file"), Pin: c.String("pin")}
		file, err := cmds.FetchBuild(c, masonVersion(), ref, c.String("project"), where, root.String("platform"), dir)
		var status *client.StatusError
		if target != "" && errors.As(err, &status) && status.Status == http.StatusNotFound && status.Message == "Not found" {
			// A worker serves no runs or builds: every path but its own is 404.
			return fmt.Errorf("target %q serves no builds (HTTP 404): builds come from a master or host target", target)
		}
		if err != nil {
			return err
		}
		return root.Set("app-file", file)
	}
	test.After = func(*cli.Context) error {
		stop()
		if dir != "" {
			return os.RemoveAll(dir)
		}
		return nil
	}
}

// onSignalExit is engine.OnSignalExit; tests swap it.
var onSignalExit = engine.OnSignalExit

// removeOnSignal removes dir when an interrupt, a termination or a hangup
// comes first, then lets the signal take its course (the engine's own
// handler, once the flows run, or the default, which ends the process).
// The returned func stops watching.
func removeOnSignal(dir string) func() {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	done := make(chan struct{})
	go func() {
		select {
		case sig := <-ch:
			os.RemoveAll(dir)
			signal.Stop(ch)
			if p, err := os.FindProcess(os.Getpid()); err == nil {
				_ = p.Signal(sig)
			}
		case <-done:
		}
	}()
	return func() {
		signal.Stop(ch)
		close(done)
	}
}
