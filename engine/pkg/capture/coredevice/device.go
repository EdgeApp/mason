package coredevice

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
)

// waitTimeout bounds Wait: finding the tunnel, the handshake and the
// support request.
var waitTimeout = 10 * time.Second

// MatchCoreDevice is a ready Device's StartResult.Match.
const MatchCoreDevice = "coredevice"

// Device is one device's capture through its display stream: an
// OnDemand capture.Session whose source starts the media stream with the
// first subscriber.
type Device struct {
	udid    string
	session *capture.Session
	dial    func(ctx context.Context) (*link, error)

	mu     sync.Mutex
	held   *link // Wait's connection, for the first run
	closed bool
}

// Open returns udid's display-stream capture. Nothing touches the device
// until Wait.
func Open(udid string) *Device {
	return open(udid, func(ctx context.Context) (*link, error) { return dialDevice(ctx, tunnelDialer, udid) })
}

func open(udid string, dial func(ctx context.Context) (*link, error)) *Device {
	d := &Device{udid: udid, dial: dial}
	d.session = capture.NewSession(&source{udid: udid, dial: dial, take: d.take})
	return d
}

// Session is the device's capture session.
func (d *Device) Session() *capture.Session { return d.session }

// Wait checks the route: the tunnel, the device's service directory and
// its display service, which must offer the primary display's mirrored
// stream. It does not start the media stream. A ready result has Found
// false, since nothing re-enumerates, and Match MatchCoreDevice.
func (d *Device) Wait(ctx context.Context) capture.StartResult {
	ctx, cancel := context.WithTimeout(ctx, waitTimeout)
	defer cancel()
	type res struct {
		l   *link
		err error
	}
	ch := make(chan res, 1)
	go func() {
		l, err := d.dial(ctx)
		if err == nil {
			var info supportInfo
			if info, err = l.ctl.supportInfo(); err == nil && !info.Mirrored() {
				err = fmt.Errorf("the device does not offer the primary display's stream (%s)", info.Description)
			}
			if err != nil {
				l.Close()
				l = nil
			}
		}
		ch <- res{l, err}
	}()
	var r res
	select {
	case r = <-ch:
	case <-ctx.Done():
		go func() {
			if late := <-ch; late.l != nil {
				late.l.Close()
			}
		}()
		r.err = fmt.Errorf("no answer from the device's display service within %v", waitTimeout)
	}
	if r.err != nil {
		return capture.StartResult{At: time.Now(), Err: &capture.Unavailable{Reason: capture.ReasonNoCaptureDevice, Message: "CoreDevice: " + r.err.Error()}}
	}
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		r.l.Close()
		return capture.StartResult{At: time.Now(), Err: &capture.Unavailable{Reason: capture.ReasonNoCaptureDevice, Message: "CoreDevice: closed"}}
	}
	d.held.Close()
	d.held = r.l
	d.mu.Unlock()
	return capture.StartResult{At: time.Now(), Match: MatchCoreDevice}
}

// take hands Wait's connection to the first run.
func (d *Device) take() *link {
	d.mu.Lock()
	defer d.mu.Unlock()
	l := d.held
	d.held = nil
	return l
}

// Close ends the session and its connection. It is safe to call more than
// once, before or after a run.
func (d *Device) Close() {
	d.mu.Lock()
	d.closed = true
	l := d.held
	d.held = nil
	d.mu.Unlock()
	l.Close()
	d.session.Close()
}

// dialLink connects to the display service and wraps it as a link.
func dialLink(ctx context.Context, d dialer, find endpointFinder, udid string) (*link, error) {
	svc, err := dialService(ctx, d, find, udid)
	if err != nil {
		return nil, err
	}
	turn := &orientation{open: func() (xpcCaller, func(), error) {
		c, err := svc.open(context.Background(), deviceInfoService)
		if err != nil {
			return nil, nil, err
		}
		return c, func() { _ = c.Close() }, nil
	}}
	return &link{
		ctl:    &controller{c: svc.ctrl, udid: udid},
		turn:   turn,
		Local:  svc.Local,
		Remote: svc.Remote,
		close:  func() { turn.close(); svc.Close() },
	}, nil
}

// tunnelDialer is every Device's dialer, so they share what they know of
// each device's service directory.
var tunnelDialer dialer = &net.Dialer{}

// bringUpTunnel asks CoreDevice for the device's details, which brings its
// tunnel up when nothing else holds it. Tests replace it.
var bringUpTunnel = func(ctx context.Context, udid string) error {
	out, err := exec.CommandContext(ctx, "xcrun", "devicectl", "device", "info", "details", "--device", udid, "-q").CombinedOutput()
	if err != nil {
		return fmt.Errorf("devicectl: %v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// listEndpoints lists the tunnels' service-directory candidates. Tests
// replace it.
var listEndpoints endpointFinder = remotedEndpoints

// dialDevice connects to udid's display service. When remoted holds no
// tunnel to udid, it asks devicectl to bring one up and tries once more.
func dialDevice(ctx context.Context, d dialer, udid string) (*link, error) {
	l, err := dialLink(ctx, d, listEndpoints, udid)
	if err == nil || !errors.Is(err, errNoTunnel) {
		return l, err
	}
	if uerr := bringUpTunnel(ctx, udid); uerr != nil {
		return nil, fmt.Errorf("%w (%v)", err, uerr)
	}
	return dialLink(ctx, d, listEndpoints, udid)
}
