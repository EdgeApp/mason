package cli

// device restart: one POST, then the engine's word of how far the phone is.

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/phonerestart"
)

var (
	// restartPollEvery is how often a restart is asked after.
	restartPollEvery = 2 * time.Second
	// restartWaitMax bounds the wait: the engine ends every restart sooner.
	restartWaitMax = 13 * time.Minute
	// restartSilenceMax is how long the engine may be out of reach meanwhile.
	restartSilenceMax = time.Minute
)

var deviceRestartFlags = common.FlagSet(daemonSelectFlags, daemonSpawnFlags[:1], targetFlags, []dflag{
	common.BoolFlag("allow-passcode", "Restart a phone that has, or may have, a passcode: somebody must then enter it on the phone", nil,
		func(o *daemonOpts, v bool) { o.manage.allowPasscode = v }),
	common.BoolFlag("no-wait", "Return once the restart has begun", nil, func(o *daemonOpts, v bool) { o.NoWait = v }),
	common.StringFlag("lease", "The lease you hold the phone by (default: the one on file)", nil, func(o *daemonOpts, v string) { o.lease.id = v }),
	holderFlag,
})

var deviceRestartCommand = &cli.Command{
	Name:      "restart",
	Usage:     "Restart a phone on a Mason node and wait until it is ready again",
	ArgsUsage: "<device-id>",
	Description: common.FlagHelp(`Restarts a physical iPhone, iPad or Android phone that you lease, or, with
testDevices.manage, one that nobody has. The lease stays and its session is
closed: the next command attaches again. Each step is printed as it is seen.
It exits 0 once the phone is ready again, and 1 when it is not, saying why.
Ending the command does not end the restart.

  maestro-d device restart <id>
  maestro-d device restart <id> --allow-passcode`, deviceRestartFlags),
	SkipFlagParsing: true,
	Action: withArgs(deviceRestartFlags, func(ctx context.Context, o *daemonOpts, args []string) error {
		if len(args) != 1 {
			return daemon.Errorf(daemon.CodeUsage, "usage: %s <device-id> [--allow-passcode] [--no-wait] [--lease ID]", daemon.Cmd("device restart"))
		}
		c, err := connectDaemon(ctx, o, false)
		if err != nil {
			return err
		}
		if lease := restartLease(c, o, args[0]); lease != "" {
			c.SetLease(args[0], lease)
		}
		return restartDevice(ctx, c, o, args[0])
	}),
}

// restartLease is the lease that the caller names, or holds device id by: id
// with or without its hub. It asks nobody.
func restartLease(c *daemon.Client, o *daemonOpts, id string) string {
	if o.lease.id != "" {
		return o.lease.id
	}
	recs := o.usable(leasesFor(leaseKey(c, o)))
	rec := currentLease(recs, id, time.Now())
	if rec == nil && !strings.Contains(id, "@") {
		devices := map[string]bool{}
		for _, r := range recs {
			if local, _, _ := strings.Cut(r.Device, "@"); local == id {
				devices[r.Device] = true
			}
		}
		for device := range devices {
			if len(devices) == 1 {
				rec = currentLease(recs, device, time.Now())
			}
		}
	}
	if rec == nil {
		return ""
	}
	return rec.ID
}

// restartDevice restarts device id and, unless o.NoWait, follows it to its end.
func restartDevice(ctx context.Context, c *daemon.Client, o *daemonOpts, id string) error {
	started, err := c.RestartDevice(ctx, id, daemon.RestartRequest{AllowPasscode: o.manage.allowPasscode})
	if err != nil {
		return err
	}
	say := func(format string, args ...any) {
		if !o.JSON {
			fmt.Printf(format+"\n", args...)
		}
	}
	say("Restarting %s", id)
	if o.NoWait {
		if o.JSON {
			started.Envelope = daemon.Envelope{OK: true}
			common.PrintJSONStdout(started)
		}
		return nil
	}
	r, err := followRestart(ctx, c, id, func(step string) { say("%s", restartStep(step)) })
	if err != nil {
		return err
	}
	failed := restartFailure(id, r)
	if o.JSON {
		out := daemon.RestartResult{Envelope: daemon.Envelope{OK: failed == nil}, Restart: *r}
		if failed != nil {
			out.ExitCode, out.Error = failed.ExitCode(), &failed.ErrorBody
		}
		common.PrintJSONStdout(out)
	}
	if failed != nil {
		return failed
	}
	if r.Reason != "" { // an iPhone on a node with no Apple team
		say("%s is back; %s", id, r.Reason)
		return nil
	}
	say("%s is ready again", id)
	return nil
}

// followRestart asks after the restart of device id until it ends, telling saw
// each step once.
func followRestart(ctx context.Context, c *daemon.Client, id string, saw func(step string)) (*daemon.RestartProgress, error) {
	began := time.Now()
	reached := began
	told := 0
	for {
		if err := phonerestart.Sleep(ctx, restartPollEvery); err != nil {
			return nil, daemon.Errorf(daemon.CodeInterrupted, "stopped waiting; the restart of %s goes on", id)
		}
		r, err := c.DeviceRestart(ctx, id)
		now := time.Now()
		switch {
		case err == nil:
			reached = now
			for ; told < len(r.Seen); told++ {
				saw(r.Seen[told])
			}
			if !r.Running {
				return r, nil
			}
		case ctx.Err() != nil:
			return nil, daemon.Errorf(daemon.CodeInterrupted, "stopped waiting; the restart of %s goes on", id)
		case !unreached(err) || now.Sub(reached) >= restartSilenceMax:
			return nil, err
		}
		if now.Sub(began) >= restartWaitMax {
			return nil, daemon.Errorf(daemon.CodeCommandFailed, "the restart of %s has not ended within %v", id, restartWaitMax)
		}
	}
}

// unreached reports whether err says that the engine could not be asked.
func unreached(err error) bool {
	de := daemon.WrapErr(daemon.CodeInternal, err)
	return de.Code == daemon.CodeDaemonUnavailable || de.Code == daemon.CodePeerUnavailable
}

// restartStep says what a restart's step means.
func restartStep(step string) string {
	switch step {
	case phonerestart.SeenSent:
		return "sent: it took the restart command"
	case phonerestart.SeenLeft:
		return "left: it is restarting"
	case phonerestart.SeenReturned:
		return "returned: it is back"
	case daemon.SeenPrepared:
		return "prepared"
	}
	return step
}

// restartFailure is why device id is not ready after restart r, and what a
// person must do; nil when it is.
func restartFailure(id string, r *daemon.RestartProgress) *daemon.Error {
	if r.Outcome == daemon.RestartOK {
		return nil
	}
	how := "failed"
	if r.Outcome == daemon.RestartUnsure {
		how = "ended unsure"
	}
	e := daemon.Errorf(daemon.CodeCommandFailed, "the restart of %s %s: %s", id, how, r.Reason)
	if r.NeedsHand != nil {
		e.Message += "; " + r.NeedsHand.Message
		e = e.WithDetails("needsHand", r.NeedsHand.Reason)
	}
	return e
}
