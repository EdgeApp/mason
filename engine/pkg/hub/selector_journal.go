package hub

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// SelectorJournal is the entry hub's part of the durable lease state.
type SelectorJournal interface {
	SelectorOutcome(requestID string) (*daemon.AcquisitionReplay, *daemon.SelectorAttempt, error)
	StoreSelectorAttempt(daemon.SelectorAttempt) error
	FinishSelectorAttempt(requestID string, replay *daemon.AcquisitionReplay) error
}

// callState is where a keyed acquisition shared by its callers stands.
type callState uint8

const (
	// callRunning: the acquisition runs and at least one caller waits for
	// it. Only a running call can be joined.
	callRunning callState = iota
	// callAbandoned: every caller left, so its context is cancelled; it is
	// unwinding and no longer joinable.
	callAbandoned
	// callDone: the acquisition returned and its result is final.
	callDone
)

// callRole is what join makes of a caller.
type callRole uint8

const (
	// roleRun: the caller runs the acquisition.
	roleRun callRole = iota
	// roleWait: the caller waits for a running call's result.
	roleWait
	// roleRetry: the caller arrived while an abandoned call unwinds; it
	// waits for that call to be done, then joins again.
	roleRetry
)

// sharedCall is one keyed acquisition and the callers waiting for it.
type sharedCall struct {
	id    string
	state callState
	// waiters counts the callers whose connections are open; the runner
	// counts as one.
	waiters int
	done    chan struct{} // closed by finish
	result  *recorder
	cancel  context.CancelFunc
}

// selectorCalls single-flights keyed acquisitions by request id. Its three
// transitions, join, leave and finish, run under mu, and nothing else
// touches a call's state.
type selectorCalls struct {
	mu        sync.Mutex
	running   map[string]*sharedCall // joinable: state running, waiters > 0
	unwinding map[string]*sharedCall // abandoned, until the runner returns
}

// join adds a caller for id. With no call for id it makes a running call
// with one waiter (role run), calling start to build the call's context and
// keeping the cancel it returns. A running call gains a waiter (role wait).
// An abandoned call is returned unchanged (role retry). start is called
// only for role run, so a waiter or a retry builds no context.
func (s *selectorCalls) join(id string, start func() context.CancelFunc) (*sharedCall, callRole) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if call := s.running[id]; call != nil {
		call.waiters++
		return call, roleWait
	}
	if call := s.unwinding[id]; call != nil {
		return call, roleRetry
	}
	if s.running == nil {
		s.running = make(map[string]*sharedCall)
	}
	call := &sharedCall{id: id, state: callRunning, waiters: 1, done: make(chan struct{}), result: newRecorder(), cancel: start()}
	s.running[id] = call
	return call, roleRun
}

// leave drops a caller whose connection closed. When the last one leaves, a
// running call is abandoned: it stops being joinable and its context is
// cancelled, once. Leaving a call that is no longer running changes nothing.
func (s *selectorCalls) leave(call *sharedCall) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if call.state != callRunning {
		return
	}
	call.waiters--
	if call.waiters > 0 {
		return
	}
	call.state = callAbandoned
	if s.running[call.id] == call {
		delete(s.running, call.id)
	}
	if s.unwinding == nil {
		s.unwinding = make(map[string]*sharedCall)
	}
	s.unwinding[call.id] = call
	call.cancel()
}

// finish marks the call done, removes it from whichever map holds it, and
// releases its waiters. A second finish changes nothing.
func (s *selectorCalls) finish(call *sharedCall) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if call.state == callDone {
		return
	}
	call.state = callDone
	if s.running[call.id] == call {
		delete(s.running, call.id)
	}
	if s.unwinding[call.id] == call {
		delete(s.unwinding, call.id)
	}
	close(call.done)
}

// sharedContext is the context a keyed acquisition runs on: detached from
// the caller's connection, so a caller that drops while a retry waits does
// not abort the owner's decision, and bounded by the caller's deadline.
func sharedContext(parent context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(context.WithoutCancel(parent))
	if deadline, ok := parent.Deadline(); ok {
		var cancelDeadline context.CancelFunc
		ctx, cancelDeadline = context.WithDeadline(ctx, deadline)
		cancelCtx := cancel
		cancel = func() { cancelDeadline(); cancelCtx() }
	}
	return ctx, cancel
}

// keyedAcquisition single-flights a request id across connections: a retry
// arriving over another connection joins the same decision, including the
// first caller's choice of peer. Disk writes never hold the calls' lock.
//
// The acquisition is cancelled only when every caller has gone. A retry that
// arrives after that waits for the abandoned call to unwind, then starts
// fresh through the journal, which replays a grant the abandoned call made.
func (rt *router) keyedAcquisition(w http.ResponseWriter, r *http.Request, body []byte) {
	id := r.Header.Get(daemon.HeaderRequestID)
	calls := &rt.m.selectorCalls
	for {
		var ctx context.Context
		call, role := calls.join(id, func() context.CancelFunc {
			var cancel context.CancelFunc
			ctx, cancel = sharedContext(r.Context())
			return cancel
		})
		switch role {
		case roleWait:
			select {
			case <-call.done:
				if call.result.status == http.StatusOK {
					w.Header().Set(daemon.HeaderReplayed, "true")
				}
				call.result.copyTo(w)
			case <-r.Context().Done():
				calls.leave(call)
			}
			return
		case roleRetry:
			// The retry holds no waiter count: if its own client goes
			// first, there is nothing to leave.
			select {
			case <-call.done:
				continue
			case <-r.Context().Done():
				return
			}
		}
		rt.runKeyed(w, r, ctx, call, body)
		return
	}
}

// runKeyed runs call, joined as its runner, on ctx: the call's own context.
// The caller's connection, r's context, counts as one of its waiters.
func (rt *router) runKeyed(w http.ResponseWriter, r *http.Request, ctx context.Context, call *sharedCall, body []byte) {
	calls := &rt.m.selectorCalls
	stopWatch := context.AfterFunc(r.Context(), func() { calls.leave(call) })
	defer func() {
		stopWatch()
		calls.finish(call)
		call.cancel()
	}()
	r = r.WithContext(ctx)
	rec := call.result
	replay, pending, err := rt.m.cfg.SelectorJournal.SelectorOutcome(call.id)
	switch {
	case err != nil:
		journalFailure(rec, err)
	case replay != nil:
		rt.writeAcquisitionReplay(rec, replay)
	default:
		if pending != nil {
			resumed, finished := rt.dispatchSelector(r, *pending, false)
			if finished {
				resumed.copyTo(rec)
				break
			}
			// A definitive refusal lets the original selector try another hub.
			// A redelivery may supply a different body for the same request ID.
			if len(pending.OriginalBody) > 0 {
				body = pending.OriginalBody
			}
			if pending.Path != "" {
				r = r.Clone(r.Context())
				r.URL.Path = pending.Path
				r.URL.RawPath = ""
			}
		}
		rt.routeAcquisition(rec, r, "", body, true)
	}
	if rec.status == 0 {
		writeError(rec, 0, daemon.Errorf(daemon.CodePeerUnavailable, "acquisition interrupted"))
	}

	rec.copyTo(w)
}

func (rt *router) writeAcquisitionReplay(w http.ResponseWriter, replay *daemon.AcquisitionReplay) {
	w.Header().Set(daemon.HeaderReplayed, "true")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(replay.Status)
	_, _ = w.Write(qualifyJSON(replay.Response, rt.m.cfg.Name, false))
}

func journalFailure(rec http.ResponseWriter, err error) {
	var de *daemon.Error
	if !errors.As(err, &de) {
		de = daemon.WrapErr(daemon.CodeInternal, err)
	}
	writeError(rec, 0, de)
}

// attemptOutcome is what an owner's answer to a selector attempt means for
// the attempt.
type attemptOutcome uint8

const (
	// attemptGranted: a 200 naming a lease and its device. Finished, with
	// its replay stored.
	attemptGranted attemptOutcome = iota
	// attemptNotGranted: the owner cannot have granted it: a fresh attempt
	// with no link (never sent), or an explicit DAEMON_UNAVAILABLE (a
	// stopping hub refuses every request before its handlers run).
	// Finished with no replay; the selector moves on.
	attemptNotGranted
	// attemptRefused: any other decodable error below 500 that is not
	// PEER_UNAVAILABLE. Finished with no replay; a selector pass goes on.
	attemptRefused
	// attemptUnknown: no decodable answer, a 5xx or PEER_UNAVAILABLE. The
	// attempt stays pending for the next retry.
	attemptUnknown
	// attemptOwnerUnlinked: a resumed attempt whose owner has no link.
	// The attempt stays pending.
	attemptOwnerUnlinked
)

// classifyAttempt sorts an owner's answer to a selector attempt and, for
// attemptGranted, returns the lease it names (the zero Lease otherwise).
// linked is false when the owner had no link, so nothing was sent; status
// and body are then ignored.
func classifyAttempt(fresh, linked bool, status int, body []byte) (attemptOutcome, daemon.Lease) {
	if !linked {
		if fresh {
			return attemptNotGranted, daemon.Lease{}
		}
		return attemptOwnerUnlinked, daemon.Lease{}
	}
	var response daemon.LeaseResult
	decoded := json.Unmarshal(body, &response) == nil
	switch {
	case status == http.StatusOK && decoded && response.OK && response.Lease.ID != "" && response.Lease.Device != "":
		return attemptGranted, response.Lease
	case decoded && response.Error != nil && response.Error.Code == daemon.CodeDaemonUnavailable:
		return attemptNotGranted, daemon.Lease{}
	case !decoded || response.Error == nil || status >= 500 || response.Error.Code == daemon.CodePeerUnavailable:
		return attemptUnknown, daemon.Lease{}
	}
	return attemptRefused, daemon.Lease{}
}

// Dispatch the stored bytes, even when fresh discovery would choose another
// device. An attempt whose outcome is unknown stays pending for the next
// retry. finished is false only when normal candidate selection may
// continue: after an attempt that was not granted or was refused, on a
// selector's ready and boot passes.
func (rt *router) dispatchSelector(r *http.Request, attempt daemon.SelectorAttempt, fresh bool) (*recorder, bool) {
	journal := rt.m.cfg.SelectorJournal
	failed := func(err error) (*recorder, bool) {
		rec := newRecorder()
		journalFailure(rec, err)
		return rec, true
	}
	if fresh {
		if err := journal.StoreSelectorAttempt(attempt); err != nil {
			return failed(err)
		}
	}
	tr := withBody(r, attempt.ForwardedBody)
	if attempt.Path != "" {
		tr.URL.Path = attempt.Path
		tr.URL.RawPath = ""
	}
	tr.Header.Set(daemon.HeaderRequestID, attempt.AttemptID)
	rec := newRecorder()
	linked := true
	if attempt.Owner == rt.m.cfg.Name {
		rt.serveLocal(rec, tr)
	} else if link, e := rt.m.link(attempt.Owner); e != nil {
		linked = false
		writeError(rec, 0, e)
	} else {
		rt.forwardOn(rec, tr, attempt.Owner, link)
	}
	outcome, lease := classifyAttempt(fresh, linked, rec.status, rec.buf.Bytes())
	switch outcome {
	case attemptGranted:
		replay := &daemon.AcquisitionReplay{RequestID: attempt.RequestID, LeaseID: lease.ID, Device: lease.Device,
			Status: rec.status, CompletedAt: time.Now().UTC(), Response: rec.buf.Bytes()}
		if err := journal.FinishSelectorAttempt(attempt.RequestID, replay); err != nil {
			return failed(err)
		}
		return rec, true
	case attemptNotGranted, attemptRefused:
		if err := journal.FinishSelectorAttempt(attempt.RequestID, nil); err != nil {
			return failed(err)
		}
		if attempt.Pass != "device" {
			return rec, false
		}
		if outcome == attemptRefused && attempt.Path == "/v1/reservations" && noRouteBody(rec.buf.Bytes(), attempt.Path) {
			rec = newRecorder()
			writeError(rec, 0, daemon.ReservationsUnsupported(attempt.Owner))
		}
		return rec, true
	case attemptOwnerUnlinked:
		return failed(daemon.Errorf(daemon.CodePeerUnavailable, "hub %s is unavailable; its lease outcome is pending", attempt.Owner).WithDetails("hub", attempt.Owner))
	default: // attemptUnknown
		return failed(daemon.Errorf(daemon.CodePeerUnavailable, "lease outcome at hub %s is unknown; retry with the same request id", attempt.Owner).WithDetails("hub", attempt.Owner))
	}
}
