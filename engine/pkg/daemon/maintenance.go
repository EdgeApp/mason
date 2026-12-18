package daemon

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// WDAStatuser is a driver that answers WebDriverAgent's GET /status: the
// iOS driver of a physical iPhone.
type WDAStatuser interface {
	WDAStatus() (map[string]any, error)
}

// WDAWaker is a driver that wakes a locked passcode-less iPhone to its home
// screen (the WDA driver's WakeScreen: an XCTest launch of Settings, then
// home), which WebDriverAgent's own /wda/unlock does not. A wake whose ctx
// has ended touches the screen no more.
type WDAWaker interface {
	WakeScreen(ctx context.Context) error
}

// WakeError is MaintenanceStatus's error when its attach and /status
// worked but its wake did not (a passcode, or the session's bound ran out
// first): the status it read comes with it.
type WakeError struct{ Err error }

func (e *WakeError) Error() string { return "the screen was not woken: " + e.Err.Error() }

func (e *WakeError) Unwrap() error { return e.Err }

// SessionStartWakeSkipper is a driver whose session start wakes a locked
// screen (the WDA driver's EnsureSession) and can be told not to: a
// maintenance session wakes the phone itself (WDAWaker) once its attach is
// up, so the phone is woken once and the attach it logs is the bare
// attach.
type SessionStartWakeSkipper interface {
	SkipSessionStartWake()
}

// errNoWDA is the maintenance session's answer for a driver that is not
// WebDriverAgent's.
var errNoWDA = errors.New("the device's driver is not WebDriverAgent")

// MaintenanceStatus runs a maintenance session on iPhone id: the attach a
// lease's iOS session uses (installing the node's WebDriverAgent when it
// is absent, launching it and waiting for it to answer), owned by the
// daemon rather than a lease, whose session start does not wake the phone
// (SessionStartWakeSkipper). attached, when given, runs once that attach
// is up. It then wakes the phone (WDAWaker), so every preparation, address
// read and hub wake leaves a passcode-less iPhone on its home screen. Once
// ctx has ended (the caller's bound: the hub has let the phone go) it
// wakes nothing, so a session that outlives its bound never touches a
// screen the next holder may be using. It returns WebDriverAgent's GET
// /status answer and ends the session, so the next attach starts afresh. A
// wake that failed, or was left out for ctx, comes back as a *WakeError
// beside that answer. An attach error, or a /status that fails, is
// returned as it is, with no answer: the caller treats either as a
// WebDriverAgent that does not work. The log line it ends with gives the
// attach's and the wake's milliseconds.
func (s *Server) MaintenanceStatus(ctx context.Context, id string, attached func()) (map[string]any, error) {
	// The session's own window: no lease names it, and closing its
	// attachment by it never touches another session on the device.
	window := make(chan struct{})
	defer close(window)
	dir := filepath.Join(s.cfg.RunDir(), "prepare", unsafePath.ReplaceAllString(id, "_"))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	cfg := &AttachConfig{Platform: "ios", Artifacts: "never", OutputDir: dir, Maintenance: true}
	start := time.Now()
	a, _, e := s.ensureAttached(WithLeaseWindow(ctx, window), id, cfg)
	if e != nil {
		return nil, e
	}
	attach := time.Since(start)
	defer func() {
		if a := s.takeAttachedIf(a); a != nil {
			s.closeAttachment(a)
		}
	}()
	if attached != nil {
		attached()
	}
	st, ok := a.session.Driver().(WDAStatuser)
	if !ok {
		return nil, errNoWDA
	}
	var wake time.Duration
	var wakeErr error
	woke := "no wake (the driver cannot wake the screen)"
	if w, ok := a.session.Driver().(WDAWaker); ok {
		ws := time.Now()
		if wakeErr = ctx.Err(); wakeErr == nil {
			wakeErr = w.WakeScreen(ctx)
		}
		wake = time.Since(ws)
		woke = "screen woken"
		if wakeErr != nil {
			woke = "screen not woken: " + wakeErr.Error()
		}
	}
	logger.Info("maintenance session %s: attached in %dms, %s in %dms (attach plus wake %dms)",
		id, attach.Milliseconds(), woke, wake.Milliseconds(), (attach + wake).Milliseconds())
	status, err := st.WDAStatus()
	if err != nil {
		return nil, err
	}
	if wakeErr != nil {
		return status, &WakeError{Err: wakeErr}
	}
	return status, nil
}
