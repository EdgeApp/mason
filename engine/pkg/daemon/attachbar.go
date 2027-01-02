package daemon

import "context"

// attachBar keeps a device from being attached: refusal is the answer to an
// attach meanwhile.
type attachBar struct{ refusal func() *Error }

// attachFlight is an attach under way. bar is set once its device is barred:
// the attach is cancelled then, and what it still opens is closed.
type attachFlight struct {
	cancel context.CancelFunc
	bar    *attachBar
}

// BarAttach refuses attaches of device id with refusal until lift is called.
// One under way is cancelled and answered so as well, and a session that it
// opens all the same, now or after lift, is closed and not kept. It waits
// for nothing. A session already open stays, and the hub's own maintenance
// sessions are not barred: one waits for a cancelled attach to end.
func (s *Server) BarAttach(id string, refusal func() *Error) (lift func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	bar := &attachBar{refusal: refusal}
	s.barred[id] = bar
	if f := s.flights[id]; f != nil {
		f.bar = bar
		f.cancel()
	}
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.barred[id] == bar {
			delete(s.barred, id)
		}
	}
}

// barredLocked is the refusal of an attach by cfg of device id while it is
// barred; nil when it is not, and for a caller that opens nothing (no cfg).
// The caller holds s.mu.
func (s *Server) barredLocked(id string, cfg *AttachConfig) *Error {
	if bar := s.barred[id]; bar != nil && cfg != nil && !cfg.Maintenance {
		return bar.refusal()
	}
	return nil
}

// takeOffLocked begins the attach by cfg of device id under ctx: the context
// to attach under, which a bar ends. The caller holds s.mu.
func (s *Server) takeOffLocked(ctx context.Context, id string, cfg *AttachConfig) (context.Context, *attachFlight) {
	if cfg.Maintenance {
		return ctx, &attachFlight{cancel: func() {}}
	}
	ctx, cancel := context.WithCancel(ctx)
	f := &attachFlight{cancel: cancel}
	s.flights[id] = f
	return ctx, f
}

// landLocked ends attach f of device id, and reports whether the device was
// barred during it. The caller holds s.mu, and keeps the session under the
// same hold when it was not.
func (s *Server) landLocked(id string, f *attachFlight) (barred bool) {
	f.cancel()
	if s.flights[id] == f {
		delete(s.flights, id)
	}
	return f.bar != nil
}

// turnBack closes a, which barred attach f of device id opened (nil: it
// failed), before the next attach of the device may begin, and returns f's
// answer.
func (s *Server) turnBack(id string, f *attachFlight, a *attached) *Error {
	if a != nil {
		s.closeAttachment(a)
	}
	s.mu.Lock()
	ch := s.attaching[id]
	delete(s.attaching, id)
	s.mu.Unlock()
	close(ch)
	return f.bar.refusal()
}
