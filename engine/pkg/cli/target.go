package cli

import (
	"errors"
	"fmt"

	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// connectTarget is the client of a remote daemon: the brand's resolved
// --target, else the --target-hub.
func connectTarget(o *daemonOpts) (*daemon.Client, error) {
	if o.Remote != nil {
		c, err := common.ConnectTo(*o.Remote)
		if err != nil {
			return nil, err
		}
		if o.Verbose {
			common.Progress("Targeting %s (%s)", o.Remote.Name, o.Remote.URL)
			daemon.RetryLog = func(format string, args ...any) { common.Progress(format, args...) }
		}
		return c, nil
	}
	return common.ConnectTarget(o.Target, o.CAFile, o.Token, o.Verbose)
}

// targetLabel names the daemon a command talks to, for messages.
func targetLabel(o *daemonOpts) string {
	if o.Remote != nil {
		return fmt.Sprintf("target %q", o.Remote.Name)
	}
	if o.Target != "" {
		if base, _, err := common.ParseTarget(o.Target); err == nil {
			return base
		}
		return o.Target
	}
	return fmt.Sprintf("daemon %q", o.Name)
}

// remote reports a daemon on another machine: a --target-hub, or the
// brand's --target (named during the parse, resolved after it).
func (o *daemonOpts) remote() bool {
	return o.Target != "" || o.remoteName != "" || o.Remote != nil
}

// targetFlag is the flag that made the daemon remote, for messages.
func (o *daemonOpts) targetFlag() string {
	if o.remoteName != "" {
		return "--target"
	}
	return "--target-hub"
}

// leaseHint respells a hub's LEASE_REQUIRED for device, which this client
// holds no lease on, as the command that takes one on the brand's --target.
// The hub's own sentence names maestro-d and no target, and a HEAD's answer
// (the blob check before an upload) has no sentence at all, only the code.
// A refusal naming the device's holder, any other error, and a --target-hub
// pass through unchanged.
func leaseHint(c *daemon.Client, o *daemonOpts, device string, err error) error {
	var de *daemon.Error
	if o.Remote == nil || !errors.As(err, &de) || de.Code != daemon.CodeLeaseRequired || c.LeaseOf(device) != "" {
		return err
	}
	if _, held := de.Details["holder"]; held {
		return err
	}
	if o.Device != "" {
		device = o.Device
	}
	cmd := fmt.Sprintf("%s --device %s --target %s", daemon.Cmd("lease"), device, o.Remote.Name)
	if o.remoteKeyFile != "" {
		cmd += " --key-file " + o.remoteKeyFile
	}
	if o.remotePin != "" {
		cmd += " --pin " + o.remotePin
	}
	return daemon.Errorf(daemon.CodeLeaseRequired, "device %s needs a lease on %s, and %s never takes one on its own: run `%s`",
		device, targetLabel(o), daemon.Name(), cmd).WithDetails("hint", cmd)
}

// leasedElsewhere refuses, under the brand's --target, a device that has a
// live lease this client holds none of, naming the holder. The node would
// refuse each request without that lease, and when the device is attached
// already the first one is a blob check's HEAD, whose answer has no
// sentence. info is the device's record (nil when the node does not list
// it); a --target-hub passes.
func leasedElsewhere(c *daemon.Client, o *daemonOpts, device string, info *daemon.DeviceInfo) error {
	if o.Remote == nil || info == nil || info.Lease == nil || c.LeaseOf(device) != "" {
		return nil
	}
	l := info.Lease
	return daemon.Errorf(daemon.CodeLeaseRequired, "device %s is leased by %s until %s on %s", device, daemon.HolderName(l.Holder), l.ExpiresAt, targetLabel(o)).
		WithDetails("holder", l.Holder, "expiresAt", l.ExpiresAt)
}
