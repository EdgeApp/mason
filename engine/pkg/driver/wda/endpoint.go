package wda

// endpoint.go decides how the host reaches WebDriverAgent on a physical
// device. The usbmuxd port forward is the usual path, but a device can be
// cabled and paired without usbmuxd listing it: an iPad on a USB-C network
// link is reachable only through CoreDevice. So when usbmuxd does not know
// the device, the runner falls back to a go-ios tunnel, then to the
// CoreDevice tunnel address devicectl reports, then to the address WDA
// printed when it started, and logs the path it used.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"
	"github.com/danielpaulus/go-ios/ios/forward"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// The paths the runner can reach WDA by, in the order it tries them.
const (
	reachUSBMux      = "usbmuxd port forward"
	reachGoIOSTunnel = "go-ios tunnel"
	reachCoreDevice  = "CoreDevice tunnel address"
	reachReported    = "address WDA reported"
)

// probeTimeout bounds one /status request against a candidate address.
const probeTimeout = 3 * time.Second

// wdaEndpoint is where the WDA client sends its requests, the path that
// address came from, and what to close when the runner stops.
type wdaEndpoint struct {
	baseURL string
	path    string
	closer  io.Closer
}

// goIOSTunnel is the go-ios agent's description of a device tunnel
// (GET /tunnel/<udid> on the agent's HTTP API).
type goIOSTunnel struct {
	RsdPort          int    `json:"rsdPort"`
	Address          string `json:"address"`
	Udid             string `json:"udid"`
	UserspaceTUN     bool   `json:"userspaceTun"`
	UserspaceTUNPort int    `json:"userspaceTunPort"`
}

// reachDeps holds the device-facing operations reachWDA chooses between,
// so the decision can be tested without a device.
type reachDeps struct {
	// usbmuxForward forwards localhost:port to the device's port through
	// usbmuxd. It fails when usbmuxd does not list the device.
	usbmuxForward func(udid string, port uint16) (io.Closer, error)
	// agentTunnel asks a running go-ios agent for the device's tunnel.
	agentTunnel func(udid string) (goIOSTunnel, error)
	// tunnelForward forwards 127.0.0.1:port to the device's port through
	// a go-ios tunnel.
	tunnelForward func(t goIOSTunnel, port uint16) (io.Closer, error)
	// devicectlInfo reads the device's details from devicectl, its
	// CoreDevice tunnel address among them.
	devicectlInfo func(udid string) (DevicectlDevice, error)
	// probe checks WDA answers at baseURL.
	probe func(baseURL string) error
}

// defaultReachDeps returns the real operations.
func defaultReachDeps() reachDeps {
	return reachDeps{
		usbmuxForward: usbmuxForward,
		agentTunnel:   agentTunnel,
		tunnelForward: tunnelForward,
		devicectlInfo: DevicectlDeviceInfo,
		probe:         func(baseURL string) error { return probeWDA(context.Background(), baseURL, false, "") },
	}
}

// reachWDA picks how to reach WDA listening on port on the device udid.
// reportedURL is the address WDA printed at startup ("" when none).
func reachWDA(udid string, port uint16, reportedURL string, d reachDeps) (wdaEndpoint, error) {
	var tried []string
	fail := func(path string, err error) {
		logger.Info("WDA on %s: %s failed: %v", udid, path, err)
		tried = append(tried, fmt.Sprintf("%s: %v", path, err))
	}
	chosen := func(ep wdaEndpoint) (wdaEndpoint, error) {
		logger.Info("WDA on %s reached over %s at %s", udid, ep.path, ep.baseURL)
		fmt.Printf("  WebDriverAgent reached over %s (%s)\n", ep.path, ep.baseURL)
		return ep, nil
	}

	closer, err := d.usbmuxForward(udid, port)
	if err == nil {
		return chosen(wdaEndpoint{fmt.Sprintf("http://localhost:%d", port), reachUSBMux, closer})
	}
	fail(reachUSBMux, err)

	if t, err := d.agentTunnel(udid); err != nil {
		fail(reachGoIOSTunnel, err)
	} else if closer, err := d.tunnelForward(t, port); err != nil {
		fail(reachGoIOSTunnel, err)
	} else {
		local := fmt.Sprintf("http://127.0.0.1:%d", port)
		if err := d.probe(local); err != nil {
			_ = closer.Close()
			fail(reachGoIOSTunnel, err)
		} else {
			return chosen(wdaEndpoint{local, reachGoIOSTunnel, closer})
		}
	}

	if ip, err := tunnelIP(d.devicectlInfo(udid)); err != nil {
		fail(reachCoreDevice, err)
	} else {
		u := "http://" + net.JoinHostPort(ip, strconv.Itoa(int(port)))
		if err := d.probe(u); err != nil {
			fail(reachCoreDevice, err)
		} else {
			return chosen(wdaEndpoint{u, reachCoreDevice, nil})
		}
	}

	if reportedURL == "" {
		fail(reachReported, errors.New("WDA printed no address"))
	} else {
		u := strings.TrimRight(reportedURL, "/")
		if err := d.probe(u); err != nil {
			fail(reachReported, err)
		} else {
			return chosen(wdaEndpoint{u, reachReported, nil})
		}
	}

	return wdaEndpoint{}, fmt.Errorf("device %s not reachable: %s", udid, strings.Join(tried, "; "))
}

// serverURLRe matches the address WDA prints once its HTTP server listens.
var serverURLRe = regexp.MustCompile(`ServerURLHere->(\S+?)<-ServerURLHere`)

// reportedServerURL returns the last address WDA printed in log, or "".
// The runner log keeps every startup attempt, so the last one is current.
func reportedServerURL(log string) string {
	m := serverURLRe.FindAllStringSubmatch(log, -1)
	if len(m) == 0 {
		return ""
	}
	return m[len(m)-1][1]
}

// probeWDA asks WDA's GET baseURL/status once, under ctx and probeTimeout.
// It is nil when the answer is HTTP 200 and, with ready, its value.ready is
// true or absent (a body that is not JSON counts) and, with a startID, its
// value.build.upgradedAt is startID or absent; an answer naming another
// start is a *staleWDAError. reachWDA's candidates need only the 200;
// waitWDAReady checks readiness and the start.
func probeWDA(ctx context.Context, baseURL string, ready bool, startID string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/status", nil)
	if err != nil {
		return err
	}
	c := http.Client{Timeout: probeTimeout}
	resp, err := c.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET /status: HTTP %d", resp.StatusCode)
	}
	if !ready && startID == "" {
		return nil
	}
	body, _ := io.ReadAll(resp.Body)
	var status struct {
		Value struct {
			Ready *bool `json:"ready"`
			Build struct {
				UpgradedAt string `json:"upgradedAt"`
			} `json:"build"`
		} `json:"value"`
	}
	if json.Unmarshal(body, &status) != nil {
		return nil
	}
	if ready && status.Value.Ready != nil && !*status.Value.Ready {
		return errors.New("GET /status: ready is false")
	}
	if got := status.Value.Build.UpgradedAt; startID != "" && got != "" && got != startID {
		return &staleWDAError{got: got}
	}
	return nil
}

// staleWDAError is a GET /status answered by a WDA another start launched.
type staleWDAError struct{ got string }

func (e *staleWDAError) Error() string {
	return fmt.Sprintf("GET /status: answered by an earlier WDA (upgradedAt %s)", e.got)
}

// usbmuxForward forwards the WDA port through usbmuxd.
func usbmuxForward(udid string, port uint16) (io.Closer, error) {
	entry, err := goios.GetDevice(udid)
	if err != nil {
		return nil, fmt.Errorf("usbmuxd does not list the device: %w", err)
	}
	listener, err := forward.Forward(entry, port, port)
	if err != nil {
		return nil, fmt.Errorf("port forward %d->%d failed: %w", port, port, err)
	}
	// Give the forward a moment to establish
	time.Sleep(500 * time.Millisecond)
	return listener, nil
}

// agentTunnel asks the go-ios agent (`ios tunnel start`) for udid's tunnel.
func agentTunnel(udid string) (goIOSTunnel, error) {
	c := http.Client{Timeout: 2 * time.Second}
	resp, err := c.Get(fmt.Sprintf("http://127.0.0.1:%d/tunnel/%s", goios.HttpApiPort(), udid))
	if err != nil {
		return goIOSTunnel{}, fmt.Errorf("no go-ios agent: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return goIOSTunnel{}, fmt.Errorf("go-ios agent has no tunnel for the device (HTTP %d)", resp.StatusCode)
	}
	var t goIOSTunnel
	if err := json.NewDecoder(resp.Body).Decode(&t); err != nil {
		return goIOSTunnel{}, fmt.Errorf("go-ios agent reply: %w", err)
	}
	if t.Address == "" {
		return goIOSTunnel{}, errors.New("go-ios agent has no tunnel for the device")
	}
	return t, nil
}

// tunnelForward forwards 127.0.0.1:port to port on the device through t.
func tunnelForward(t goIOSTunnel, port uint16) (io.Closer, error) {
	entry := goios.DeviceEntry{UserspaceTUN: t.UserspaceTUN, UserspaceTUNPort: t.UserspaceTUNPort}
	return forwardTCP(port, func() (net.Conn, error) {
		return goios.ConnectTUNDevice(t.Address, int(port), entry)
	})
}

// forwardTCP listens on 127.0.0.1:port and pipes each connection to one
// opened by dial. Closing the returned listener stops new connections.
func forwardTCP(port uint16, dial func() (net.Conn, error)) (io.Closer, error) {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return nil, fmt.Errorf("listen on %d: %w", port, err)
	}
	go func() {
		for {
			local, err := ln.Accept()
			if err != nil {
				return
			}
			go pipeTo(local, dial)
		}
	}()
	return ln, nil
}

// pipeTo copies between local and a connection from dial until either
// side closes.
func pipeTo(local net.Conn, dial func() (net.Conn, error)) {
	defer func() { _ = local.Close() }()
	remote, err := dial()
	if err != nil {
		logger.Warn("WDA tunnel forward: %v", err)
		return
	}
	defer func() { _ = remote.Close() }()
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(remote, local)
		closeWrite(remote)
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(local, remote)
		closeWrite(local)
	}()
	wg.Wait()
}

// closeWrite half-closes c when it supports it, so the peer sees EOF.
func closeWrite(c net.Conn) {
	if cw, ok := c.(interface{ CloseWrite() error }); ok {
		_ = cw.CloseWrite()
	}
}

// DevicectlDevice is what `devicectl device info details` says about a
// physical device that the runner and setup need.
type DevicectlDevice struct {
	Name      string
	Model     string // the product type, e.g. "iPad14,3"
	OSVersion string
	// TunnelIP is the CoreDevice tunnel address, "" unless the tunnel is
	// connected.
	TunnelIP string
}

// devicectlInfoTimeout bounds one `devicectl device info details` call.
// devicectl hangs on a locked device or one still pairing, and attach would
// freeze with it.
var devicectlInfoTimeout = 10 * time.Second

// DevicectlDeviceInfo reads udid's details from devicectl. It works for
// devices usbmuxd does not list.
func DevicectlDeviceInfo(udid string) (DevicectlDevice, error) {
	return devicectlDeviceInfo(context.Background(), udid)
}

// devicectlDeviceInfo is DevicectlDeviceInfo under ctx, whose end ends the
// devicectl process.
func devicectlDeviceInfo(ctx context.Context, udid string) (DevicectlDevice, error) {
	data, err := core.RunDevicectlJSON(ctx, devicectlInfoTimeout, "device", "info", "details", "--device", udid)
	if err != nil {
		return DevicectlDevice{}, err
	}
	return parseDevicectlDetails(data)
}

// parseDevicectlDetails reads devicectl's --json-output for one device.
func parseDevicectlDetails(data []byte) (DevicectlDevice, error) {
	var doc struct {
		Result devicectlRecord `json:"result"`
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		return DevicectlDevice{}, fmt.Errorf("devicectl output: %w", err)
	}
	r := doc.Result
	dev := DevicectlDevice{
		Name:      r.DeviceProperties.Name,
		Model:     r.HardwareProperties.ProductType,
		OSVersion: r.DeviceProperties.OSVersionNumber,
	}
	if r.ConnectionProperties.TunnelState == "connected" {
		dev.TunnelIP = r.ConnectionProperties.TunnelIPAddress
	}
	return dev, nil
}

// DevicectlLookup is one devicectl reading of a device: what it said, or
// why it could not say.
type DevicectlLookup struct {
	Device DevicectlDevice
	Err    error
}

// tunnelIP returns the CoreDevice tunnel address from a devicectl reading.
func tunnelIP(dev DevicectlDevice, err error) (string, error) {
	if err != nil {
		return "", err
	}
	if dev.TunnelIP == "" {
		return "", errors.New("devicectl reports no connected tunnel")
	}
	return dev.TunnelIP, nil
}

// PortDialer opens raw connections to one TCP port of a physical device,
// over the paths and in the order reachWDA uses: usbmux, the go-ios
// tunnel, the CoreDevice tunnel address. The first connection finds the
// path, by connecting over each in order, and the dialer keeps it: later
// ones ask neither the go-ios agent nor devicectl, only usbmuxd for its id of
// the device. A connection that fails on the kept path, or gets no answer there
// within pathTryTimeout, forgets it and looks for one once more. A go-ios userspace tunnel is not kept: it takes a
// connection whether or not it still reaches the device, so its failure would
// never show, and each connection tries usbmux first.
type PortDialer struct {
	udid string
	port uint16
	deps dialDeps

	mu      sync.Mutex
	path    *devicePath
	running *pathSearch
}

// NewPortDialer is a dialer for port on the device udid. It connects to
// nothing yet.
func NewPortDialer(udid string, port uint16) *PortDialer {
	return &PortDialer{udid: udid, port: port, deps: defaultDialDeps()}
}

// USBMuxConn is a PortDialer's connection through usbmuxd, which closes the
// whole of it, with what the device has yet to answer, once its client ends
// the sending side. The tunnels' connections carry such an end to the device.
type USBMuxConn struct{ net.Conn }

// ErrPortRefused is a connection the device itself refused: the path to it
// works, and nothing listens on the port.
var ErrPortRefused = errors.New("connection refused by the device")

// pathSearchTimeout bounds one search for a path.
var pathSearchTimeout = 10 * time.Second

// pathTryTimeout bounds each path of a search but the last, and a try on the
// kept path, so that one that hangs (usbmuxd lists a phone it cannot connect
// to) leaves the next its time. usbmuxd and a go-ios tunnel answer well within it; the last path,
// which runs devicectl, has the rest.
var pathTryTimeout = 3 * time.Second

// dialDeps are the device-facing operations a PortDialer chooses between.
// Each connect answers ErrPortRefused when the device refused the port, as
// far as its path can tell.
type dialDeps struct {
	// usbmuxDevice is usbmuxd's id of the device; it fails when usbmuxd
	// does not list it.
	usbmuxDevice  func(udid string) (int, error)
	usbmuxConnect func(ctx context.Context, device int, port uint16) (net.Conn, error)
	agentTunnel   func(udid string) (goIOSTunnel, error)
	tunnelConnect func(ctx context.Context, t goIOSTunnel, port uint16) (net.Conn, error)
	devicectlInfo func(ctx context.Context, udid string) (DevicectlDevice, error)
	addrConnect   func(ctx context.Context, addr string, port uint16) (net.Conn, error)
}

func defaultDialDeps() dialDeps {
	return dialDeps{
		usbmuxDevice: func(udid string) (int, error) {
			entry, err := goios.GetDevice(udid)
			return entry.DeviceID, err
		},
		usbmuxConnect: usbmuxConnect,
		agentTunnel:   agentTunnel,
		tunnelConnect: tunnelConnect,
		devicectlInfo: devicectlDeviceInfo,
		addrConnect:   addrConnect,
	}
}

// devicePath is a way to the device's port that was found to work. once is
// set for one that serves only the connections whose search found it.
type devicePath struct {
	name string
	dial func(ctx context.Context) (net.Conn, error)
	once bool
}

// pathSearch is one search for a path, shared by every connection that
// waits for it. waiting is under PortDialer.mu, as is conn, the connection
// that found the path, until a waiter takes it. The rest is set before
// done is closed.
type pathSearch struct {
	done    chan struct{}
	cancel  context.CancelFunc
	waiting int
	path    *devicePath
	conn    net.Conn
	err     error
}

// Dial opens a connection to the device's port, a USBMuxConn when it goes
// through usbmuxd. ctx ends the wait and the connecting, not the connection.
func (d *PortDialer) Dial(ctx context.Context) (net.Conn, error) {
	d.mu.Lock()
	kept := d.path
	d.mu.Unlock()
	if kept != nil {
		tctx, cancel := context.WithTimeout(ctx, pathTryTimeout)
		c, err := d.dialKept(tctx, kept)
		cancel()
		if err == nil || errors.Is(err, ErrPortRefused) || ctx.Err() != nil {
			return c, err
		}
		logger.Info("port %d of %s: %s failed: %v; looking for a path again", d.port, d.udid, kept.name, err)
	}
	path, c, err := d.search(ctx)
	if c != nil || err != nil {
		return c, err
	}
	return d.dialKept(ctx, path)
}

// dialKept connects over path, and forgets it when that failed for another
// reason than the device's refusal or the caller's leaving.
func (d *PortDialer) dialKept(ctx context.Context, path *devicePath) (net.Conn, error) {
	c, err := path.dial(ctx)
	if err == nil || errors.Is(err, ErrPortRefused) || errors.Is(ctx.Err(), context.Canceled) {
		return c, err
	}
	d.mu.Lock()
	if d.path == path {
		d.path = nil
	}
	d.mu.Unlock()
	return nil, err
}

// search returns the kept path when there is one by now, else waits for a
// search, one at a time, and shares its result: the path, with the
// connection that found it for the first to ask, or the failure. A search
// that nobody waits for any more ends.
func (d *PortDialer) search(ctx context.Context) (*devicePath, net.Conn, error) {
	d.mu.Lock()
	for {
		if d.path != nil {
			defer d.mu.Unlock()
			return d.path, nil, nil
		}
		if d.running == nil || d.running.waiting > 0 {
			break
		}
		// One everybody left is ending: the next starts after it.
		ending := d.running
		d.mu.Unlock()
		select {
		case <-ending.done:
		case <-ctx.Done():
			return nil, nil, ctx.Err()
		}
		d.mu.Lock()
	}
	run := d.running
	if run == nil {
		sctx, cancel := context.WithTimeout(context.Background(), pathSearchTimeout)
		run = &pathSearch{done: make(chan struct{}), cancel: cancel}
		d.running = run
		go d.runSearch(sctx, run)
	}
	run.waiting++
	d.mu.Unlock()
	var err error
	select {
	case <-run.done:
	case <-ctx.Done():
		err = ctx.Err()
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	run.waiting--
	if err != nil {
		if run.waiting == 0 {
			run.cancel()
			if run.conn != nil {
				_ = run.conn.Close()
				run.conn = nil
			}
		}
		return nil, nil, err
	}
	c := run.conn
	run.conn = nil
	return run.path, c, run.err
}

// runSearch finds a path for run and keeps it, a path on which the device
// refused the port included, unless it is for this run's connections only.
func (d *PortDialer) runSearch(ctx context.Context, run *pathSearch) {
	defer run.cancel()
	path, c, err := d.findPath(ctx)
	d.mu.Lock()
	defer d.mu.Unlock()
	d.running = nil
	if path != nil {
		if !path.once {
			d.path = path
		}
		logger.Info("port %d of %s: reached over %s", d.port, d.udid, path.name)
	}
	if c != nil && run.waiting == 0 {
		_ = c.Close()
		c = nil
	}
	run.path, run.conn, run.err = path, c, err
	close(run.done)
}

// findPath connects over each path in order. It returns the first that
// connected, with its connection, or on which the device refused the port,
// with ErrPortRefused. One that hangs is given up after pathTryTimeout.
func (d *PortDialer) findPath(ctx context.Context) (*devicePath, net.Conn, error) {
	type connect = func(context.Context) (net.Conn, error)
	unproven := false // the go-ios tunnel is a userspace one
	paths := []struct {
		name string
		find func(context.Context) (connect, error)
	}{
		{reachUSBMux, func(ctx context.Context) (connect, error) {
			// Looked up for each connection: usbmuxd gives its ids out anew
			// when it restarts, so an old one may be another phone's.
			return func(ctx context.Context) (net.Conn, error) {
				id, err := within(ctx, func() (int, error) { return d.deps.usbmuxDevice(d.udid) })
				if err != nil {
					return nil, err
				}
				c, err := d.deps.usbmuxConnect(ctx, id, d.port)
				if err != nil {
					return nil, err
				}
				return USBMuxConn{c}, nil
			}, nil
		}},
		{reachGoIOSTunnel, func(ctx context.Context) (connect, error) {
			t, err := within(ctx, func() (goIOSTunnel, error) { return d.deps.agentTunnel(d.udid) })
			unproven = t.UserspaceTUN
			return func(ctx context.Context) (net.Conn, error) { return d.deps.tunnelConnect(ctx, t, d.port) }, err
		}},
		{reachCoreDevice, func(ctx context.Context) (connect, error) {
			ip, err := tunnelIP(d.deps.devicectlInfo(ctx, d.udid))
			return func(ctx context.Context) (net.Conn, error) { return d.deps.addrConnect(ctx, ip, d.port) }, err
		}},
	}
	// try finds a path and connects over it, within limit.
	try := func(find func(context.Context) (connect, error), limit time.Duration) (connect, net.Conn, error) {
		ctx, cancel := context.WithTimeout(ctx, limit)
		defer cancel()
		dial, err := find(ctx)
		if err != nil {
			return nil, nil, err
		}
		c, err := dial(ctx)
		return dial, c, err
	}
	var tried []string
	for i, p := range paths {
		if ctx.Err() != nil {
			tried = append(tried, ctx.Err().Error())
			break
		}
		limit := pathTryTimeout
		if i == len(paths)-1 {
			limit = pathSearchTimeout // all that is left
		}
		dial, c, err := try(p.find, limit)
		if err == nil {
			return &devicePath{p.name, dial, unproven && p.name == reachGoIOSTunnel}, c, nil
		}
		if errors.Is(err, ErrPortRefused) {
			return &devicePath{p.name, dial, false}, nil, err
		}
		tried = append(tried, fmt.Sprintf("%s: %v", p.name, err))
	}
	return nil, nil, fmt.Errorf("device %s not reachable: %s", d.udid, strings.Join(tried, "; "))
}

// within is f's answer, or ctx's error once it ends first: f, which takes
// no context, is then left to finish on its own.
func within[T any](ctx context.Context, f func() (T, error)) (T, error) {
	type answer struct {
		v   T
		err error
	}
	ch := make(chan answer, 1)
	go func() {
		v, err := f()
		ch <- answer{v, err}
	}()
	select {
	case a := <-ch:
		return a.v, a.err
	case <-ctx.Done():
		var none T
		return none, ctx.Err()
	}
}

// usbmuxRefused is how go-ios words usbmuxd's result 3, connection refused
// by the device.
const usbmuxRefused = "error code:3"

// usbmuxConnect opens one raw connection to port on usbmuxd's device id.
func usbmuxConnect(ctx context.Context, id int, port uint16) (net.Conn, error) {
	mux, err := goios.NewUsbMuxConnectionSimple()
	if err != nil {
		return nil, fmt.Errorf("usbmuxd: %w", err)
	}
	dev := mux.ReleaseDeviceConnection()
	c := dev.Conn()
	stop := context.AfterFunc(ctx, func() { _ = c.SetDeadline(time.Unix(1, 0)) })
	err = goios.NewUsbMuxConnection(dev).Connect(id, port)
	if !stop() {
		err = ctx.Err()
	}
	switch {
	case err == nil:
		return c, nil
	case strings.HasSuffix(err.Error(), usbmuxRefused):
		err = fmt.Errorf("usbmuxd: port %d: %w", port, ErrPortRefused)
	}
	_ = c.Close()
	return nil, err
}

// tunnelConnect opens one connection to port through go-ios tunnel t. A
// userspace tunnel is entered at the agent's own loopback port, whose
// refusal is the agent's, not the device's.
func tunnelConnect(ctx context.Context, t goIOSTunnel, port uint16) (net.Conn, error) {
	if !t.UserspaceTUN {
		return addrConnect(ctx, t.Address, port)
	}
	entry := goios.DeviceEntry{UserspaceTUN: true, UserspaceTUNPort: t.UserspaceTUNPort}
	c, err := goios.ConnectTUNDevice(t.Address, int(port), entry)
	if err != nil {
		if c != nil {
			_ = c.Close()
		}
		return nil, err
	}
	return c, nil
}

// addrConnect opens one connection to port at the device's address ip.
func addrConnect(ctx context.Context, ip string, port uint16) (net.Conn, error) {
	var nd net.Dialer
	c, err := nd.DialContext(ctx, "tcp", net.JoinHostPort(ip, strconv.Itoa(int(port))))
	if errors.Is(err, syscall.ECONNREFUSED) {
		return nil, fmt.Errorf("port %d: %w", port, ErrPortRefused)
	}
	if err != nil {
		return nil, err
	}
	return c, nil
}
