package daemon

import (
	"context"
	"errors"
	"os"
	"path/filepath"
)

// WDAStatuser is a driver that answers WebDriverAgent's GET /status: the
// iOS driver of a physical iPhone.
type WDAStatuser interface {
	WDAStatus() (map[string]any, error)
}

// errNoWDA is the maintenance session's answer for a driver that is not
// WebDriverAgent's.
var errNoWDA = errors.New("the device's driver is not WebDriverAgent")

// MaintenanceStatus runs a maintenance session on iPhone id: the attach a
// lease's iOS session uses (installing the node's WebDriverAgent when it
// is absent, launching it and waiting for it to answer), owned by the
// daemon rather than a lease. attached, when given, runs once that attach
// is up. It returns WebDriverAgent's GET /status answer and ends the
// session, so the next attach starts afresh. An attach error, or a
// /status that fails, is returned as it is: the caller treats either as a
// WebDriverAgent that does not work.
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
	a, _, e := s.ensureAttached(WithLeaseWindow(ctx, window), id, cfg)
	if e != nil {
		return nil, e
	}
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
	return st.WDAStatus()
}
