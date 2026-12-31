package forward

import (
	"context"
	"errors"
	"fmt"
	"net"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/holder"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

// Remote is what the broker asks of the master: the lease's forward
// routes on the device's node, and the WebSocket that carries every
// forward's stream. Its errors are *daemon.Error when the master or node
// answered with one.
type Remote interface {
	Create(ctx context.Context, device, lease string, req daemon.ForwardRequest) (daemon.Forward, error)
	List(ctx context.Context, device, lease string) ([]daemon.Forward, error)
	Delete(ctx context.Context, device, lease, fid string) error
	Session(ctx context.Context) (net.Conn, error)
}

// SessionPath is the master's forward session upgrade.
const SessionPath = client.TestDevicesPrefix + "/forwards/session"

// requestTimeout bounds one forward route request, and one dial of the
// session with its handshake.
const requestTimeout = 30 * time.Second

// HTTPRemote reaches a master over HTTPS (or HTTP), trusted by pin, with
// an API key, as the CLI does.
type HTTPRemote struct {
	origin  string
	pin     string
	key     string
	version string
	devices *daemon.Client
}

// NewHTTPRemote is the remote of the master at origin, its lease routes
// under holderID's holder session ("" for none). Session is under the
// process's own (client.DialWebSocket), which a broker starts with.
func NewHTTPRemote(origin, pin, key, version, holderID string) (*HTTPRemote, error) {
	headers := map[string]string{client.VersionHeader: version}
	if holderID != "" {
		headers[holder.Header] = holderID
	}
	c, err := daemon.NewHTTPClientWith(origin, daemon.HTTPOptions{Token: key, Pin: pin, Prefix: client.TestDevicesPrefix,
		Headers: headers, Wrap: client.NameVersions(origin, version)})
	if err != nil {
		return nil, err
	}
	return &HTTPRemote{origin: origin, pin: pin, key: key, version: version, devices: c}, nil
}

// answered is err, or, when the request's time ran out, that the master
// did not answer: the client calls every ended context an interrupt.
func answered(ctx context.Context, err error) error {
	if err != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return daemon.Errorf(daemon.CodeDaemonUnavailable, "the master did not answer in time")
	}
	return err
}

// Create opens the forward req asks for on device under lease.
func (r *HTTPRemote) Create(ctx context.Context, device, lease string, req daemon.ForwardRequest) (daemon.Forward, error) {
	f, err := r.devices.CreateForward(ctx, device, lease, req)
	if err != nil {
		return daemon.Forward{}, answered(ctx, err)
	}
	return *f, nil
}

// List is lease's forwards on device.
func (r *HTTPRemote) List(ctx context.Context, device, lease string) ([]daemon.Forward, error) {
	fs, err := r.devices.Forwards(ctx, device, lease)
	return fs, answered(ctx, err)
}

// Delete closes forward fid.
func (r *HTTPRemote) Delete(ctx context.Context, device, lease, fid string) error {
	return answered(ctx, r.devices.DeleteForward(ctx, device, lease, fid))
}

// Session opens the master's forward session WebSocket.
func (r *HTTPRemote) Session(ctx context.Context) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	c, err := client.DialWebSocket(ctx, r.origin, r.pin, r.key, r.version, SessionPath)
	if err != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return nil, fmt.Errorf("%s did not answer the session within %s", r.origin, requestTimeout)
	}
	return c, err
}

// gone reports an answer that says the forward no longer exists on its
// node: the node does not know it or its device (DEVICE_NOT_FOUND, after a
// node restart), or its lease is over. A mesh that does not know the node
// says nothing of the forward.
func gone(err error) bool {
	var de *daemon.Error
	if !errors.As(err, &de) {
		return false
	}
	switch de.Code {
	case daemon.CodeDeviceNotFound:
		return !daemon.HubUnknown(de)
	case daemon.CodeLeaseExpired, daemon.CodeLeaseRequired:
		return true
	}
	return false
}
