// maestro-d: the look-up for the VM service, which outlives the step that
// started it.

package flutter

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// lookupLimit ends a look-up that got stuck, as on an adb that does not
// answer. A variable for the tests.
var lookupLimit = 30 * time.Second

// errNoVMService is a look-up that read the log and found no Flutter app.
var errNoVMService = errors.New("no Flutter VM service found")

// vmLookup is one attempt to find the app's VM service and connect to it. It
// reads the device's log, which takes seconds on a phone with a large one, so
// it has a life of its own: the step that started it returns when its element
// is found, and a later step takes the result over.
type vmLookup struct {
	cancel context.CancelFunc
	done   chan struct{} // closed when the look-up has ended

	// Set before done is closed.
	client *VMServiceClient
	err    error
	cutOff bool // cancelled before it had an answer
}

// startLookup starts a look-up. The caller has made sure that none is in
// progress: a device has one driver, and the driver one look-up.
func (d *FlutterDriver) startLookup() *vmLookup {
	ctx, cancel := context.WithTimeout(context.Background(), lookupLimit)
	l := &vmLookup{cancel: cancel, done: make(chan struct{})}
	go func() {
		defer close(l.done)
		defer cancel()
		l.client, l.err = d.openVMService(ctx)
		l.cutOff = l.err != nil && errors.Is(ctx.Err(), context.Canceled)
	}()
	return l
}

// connect waits until the driver has a VM service client, joining the look-up
// in progress or starting one. It stops waiting when ctx ends; the look-up
// goes on.
func (d *FlutterDriver) connect(ctx context.Context) error {
	if d.client != nil {
		return nil
	}
	if d.lookup == nil {
		d.lookup = d.startLookup()
	}
	select {
	case <-d.lookup.done:
		return d.takeLookup()
	case <-ctx.Done():
		return ctx.Err()
	}
}

// takeLookup takes over the ended look-up: its client, or that there is none.
func (d *FlutterDriver) takeLookup() error {
	l := d.lookup
	d.lookup = nil
	d.client = l.client
	// Also after a failure, so that not every step reads the log again.
	d.attempted = !l.cutOff
	if l.err != nil {
		logger.Debug("Flutter: VM service look-up: %v", l.err)
	}
	return l.err
}

// takeFinishedLookup takes the look-up over if it has ended, without waiting.
func (d *FlutterDriver) takeFinishedLookup() {
	if d.lookup == nil {
		return
	}
	select {
	case <-d.lookup.done:
		_ = d.takeLookup()
	default:
	}
}

// endConnection cancels the look-up in progress and waits for it, and closes
// the connection with its port forward, so that nothing of either is left.
// It reports whether there was a connection, or a look-up without an answer.
func (d *FlutterDriver) endConnection() bool {
	unanswered := false
	if d.lookup != nil {
		d.lookup.cancel()
		<-d.lookup.done
		unanswered = d.lookup.cutOff
		_ = d.takeLookup()
	}
	connected := d.client != nil
	d.closeClient()
	return connected || unanswered
}

// closeClient closes the client and removes its port forward.
func (d *FlutterDriver) closeClient() {
	if d.client == nil {
		return
	}
	if err := d.client.Close(); err != nil {
		logger.Debug("Flutter: close the VM service connection: %v", err)
	}
	d.client = nil
}

// openVMService finds the VM service in the device's log and connects to it.
func (d *FlutterDriver) openVMService(ctx context.Context) (*VMServiceClient, error) {
	if d.isIOS {
		return d.openVMServiceIOS(ctx)
	}
	return d.openVMServiceAndroid(ctx)
}

// openVMServiceAndroid connects via a Unix socket that adb forwards. A forward
// that does not lead to a connection is removed again.
func (d *FlutterDriver) openVMServiceAndroid(ctx context.Context) (*VMServiceClient, error) {
	if d.dev == nil {
		return nil, fmt.Errorf("no device executor")
	}
	port, token, err := DiscoverVMService(ctx, d.dev)
	if err != nil {
		return nil, fmt.Errorf("discovery failed: %w", err)
	}
	if token == "" {
		return nil, errNoVMService
	}
	// A Unix socket: no port collision across devices.
	remove, err := d.dev.OpenPortForward(ctx, d.socketPath, port)
	if err != nil {
		return nil, fmt.Errorf("socket forward port %d: %w", port, err)
	}
	client, err := ConnectUnix(ctx, d.socketPath, token)
	if err != nil {
		return nil, errors.Join(fmt.Errorf("connect failed: %w", err), remove())
	}
	client.removeForward = remove
	logger.Info("Flutter VM service connected (Android)")
	return client, nil
}

// openVMServiceIOS connects via direct TCP: a simulator's localhost is the Mac's.
func (d *FlutterDriver) openVMServiceIOS(ctx context.Context) (*VMServiceClient, error) {
	wsURL, err := DiscoverVMServiceIOS(ctx, d.udid)
	if err != nil {
		return nil, fmt.Errorf("iOS discovery failed: %w", err)
	}
	if wsURL == "" {
		return nil, errNoVMService
	}
	client, err := Connect(ctx, wsURL)
	if err != nil {
		return nil, fmt.Errorf("connect failed: %w", err)
	}
	logger.Info("Flutter VM service connected (iOS)")
	return client, nil
}
