//go:build darwin

package quicktime

import (
	"context"
	"fmt"
	"net"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// permissionConfig is what the permission calls need from the system; the
// tests replace it.
type permissionConfig struct {
	// app returns the helper app, building it on first use: the capture
	// host's ensureHelperApp, so both share one signing identity and so one
	// permission entry.
	app func() (string, error)
	// launch starts the helper app with the socket path and extra
	// arguments (launchHelper).
	launch func(app, socket string, extra ...string) error
	tmpDir func() string
	now    func() time.Time
	sleep  func(time.Duration)
	// connectTimeout is how long a launched helper has to connect.
	connectTimeout time.Duration
}

var permCfg = permissionConfig{
	app:            ensureHelperApp,
	launch:         launchHelper,
	tmpDir:         os.TempDir,
	now:            time.Now,
	sleep:          time.Sleep,
	connectTimeout: 10 * time.Second,
}

var permSeq atomic.Int64

// CheckPermission launches the helper in its permission mode and answers
// macOS's decision on its Camera permission, asking nothing and opening no
// device. Without an answer (the helper did not connect after the relaunch
// retry, closed its connection first, or ctx ended) it answers an error
// wrapping ErrNoAnswer and no state; a helper build that fails is its own
// error.
func CheckPermission(ctx context.Context) (PermissionState, error) {
	return askPermission(ctx, permCfg, "status", nil)
}

// RequestPermission is CheckPermission that also asks: while macOS has not
// decided, the helper sends waiting-permission (onWaiting is called) and
// macOS shows its Camera prompt on the Mac's screen; the answer is the
// user's choice. ctx bounds the wait; when it ends the helper exits and its
// prompt goes.
func RequestPermission(ctx context.Context, onWaiting func()) (PermissionState, error) {
	return askPermission(ctx, permCfg, "request", onWaiting)
}

// permissionSocket is a permission call's socket, in the capture host's
// socket directory so both share its last-launch record. socketPath picks
// that directory with room for the longest permission name, so the two
// never land in different directories.
func permissionSocket(tmp string, uid, pid int, n int64) (dir, path string) {
	dir, host := socketPath(tmp, uid, pid)
	return dir, strings.TrimSuffix(host, ".sock") + fmt.Sprintf("-p%d.sock", n)
}

func askPermission(ctx context.Context, cfg permissionConfig, mode string, onWaiting func()) (PermissionState, error) {
	app, err := cfg.app()
	if err != nil {
		return "", fmt.Errorf("build the capture helper: %w", err)
	}
	dir, path := permissionSocket(cfg.tmpDir(), os.Getuid(), os.Getpid(), permSeq.Add(1))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return "", err
	}
	_ = os.Remove(path)
	ln, err := net.Listen("unix", path)
	if err != nil {
		return "", err
	}
	defer os.Remove(path)
	defer ln.Close()
	if err := os.Chmod(path, 0o600); err != nil {
		return "", err
	}

	connected := make(chan struct{})
	answer := make(chan permissionAnswer, 1)
	conns := &permConns{}
	go acceptPermission(ln, connected, answer, conns, onWaiting)
	defer func() {
		// The helper exits when its connection closes, and its prompt
		// with it; a connection accepted after this is closed at once.
		_ = ln.Close()
		conns.closeAll()
	}()

	launched := make(chan error, 1)
	go func() {
		launched <- launchConnected(ctx.Done(), dir, func() error { return cfg.launch(app, path, "--permission", mode) },
			connected, cfg.connectTimeout, cfg.now, cfg.sleep)
	}()
	select {
	case err := <-launched:
		if err != nil {
			return "", fmt.Errorf("%w: %v", ErrNoAnswer, err)
		}
	case <-ctx.Done():
		return "", fmt.Errorf("%w: %v", ErrNoAnswer, ctx.Err())
	}
	select {
	case a := <-answer:
		return a.state, a.err
	case <-ctx.Done():
		return "", fmt.Errorf("%w: %v", ErrNoAnswer, ctx.Err())
	}
}

type permissionAnswer struct {
	state PermissionState
	err   error
}

// permConns are a permission call's accepted connections, closed together
// when the call returns. One accepted after that is closed at once.
type permConns struct {
	mu     sync.Mutex
	closed bool
	conns  []net.Conn
}

// maxPermConns bounds the connections a permission call keeps.
const maxPermConns = 4

// statePermission is the permission mode's answer, with camera.
const statePermission = "permission"

// add keeps c, or closes it and answers false once the call has returned
// or holds maxPermConns.
func (p *permConns) add(c net.Conn) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || len(p.conns) >= maxPermConns {
		_ = c.Close()
		return false
	}
	p.conns = append(p.conns, c)
	return true
}

func (p *permConns) isClosed() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.closed
}

func (p *permConns) closeAll() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closed = true
	for _, c := range p.conns {
		_ = c.Close()
	}
	p.conns = nil
}

// acceptPermission takes the helper's connection (a hello without a UDID),
// closes connected, then follows its statuses to the permission answer.
func acceptPermission(ln net.Listener, connected chan<- struct{}, answer chan<- permissionAnswer, conns *permConns, onWaiting func()) {
	for {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		if !conns.add(c) {
			if conns.isClosed() {
				return
			}
			continue
		}
		_ = c.SetReadDeadline(time.Now().Add(handshakeWait))
		f, err := readFrame(c)
		_ = c.SetReadDeadline(time.Time{})
		var st status
		if err == nil && f.typ == frameStatus {
			st, err = parseStatus(f.payload)
		}
		if err != nil || st.State != stateHello || st.UDID != "" || st.Protocol != ProtocolVersion {
			_ = c.Close()
			continue
		}
		close(connected)
		answer <- readPermission(c, onWaiting)
		return
	}
}

// readPermission reads statuses until the permission answer.
func readPermission(c net.Conn, onWaiting func()) permissionAnswer {
	for {
		f, err := readFrame(c)
		if err != nil {
			return permissionAnswer{err: fmt.Errorf("%w: the helper closed its connection: %v", ErrNoAnswer, err)}
		}
		if f.typ != frameStatus {
			continue
		}
		st, err := parseStatus(f.payload)
		if err != nil {
			continue
		}
		switch st.State {
		case stateWaitingPermission:
			if onWaiting != nil {
				onWaiting()
			}
		case statePermission:
			switch s := PermissionState(st.Camera); s {
			case PermissionAuthorized, PermissionNotDetermined, PermissionDenied, PermissionRestricted:
				return permissionAnswer{state: s}
			}
			return permissionAnswer{err: fmt.Errorf("%w: unknown answer %q", ErrNoAnswer, st.Camera)}
		}
	}
}

// notePermissionDenied tells OnPermissionDenied's function.
func notePermissionDenied() {
	deniedHook.Lock()
	f := deniedHook.f
	deniedHook.Unlock()
	if f != nil {
		f()
	}
}
