package cli

// capturepermission.go: the host's iPhone screen-capture permission behind
// daemon.Deps.CapturePermission and PrimeCapture. One hostCapture per
// engine process caches macOS's answer on the capture helper's Camera
// permission. Nothing checks on its own: only a GET (which a node makes
// while it lists a physical iPhone) and a capture refused for the
// permission touch it, so a Mac with no iPhone never builds or launches the
// helper for it.

import (
	"context"
	"runtime"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture/quicktime"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/computer"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/rfb"
)

// Timings of hostCapture, variables so the tests can shorten them.
var (
	// captureCacheTTL is how long an answer other than authorized is
	// served before the next read checks again (so a grant in System
	// Settings shows within about a minute). Status never checks an
	// authorized answer again (staleLocked).
	captureCacheTTL = 60 * time.Second
	// captureRetryAfter is how long after a failed check the next read may
	// start another: the helper's relaunch window. Each further failed
	// check in a row doubles the rest, up to captureRetryMax, so a host
	// whose helper cannot be built or never connects does not rebuild or
	// relaunch it every few seconds while a node lists its iPhone; an
	// answer resets it.
	captureRetryAfter = 10 * time.Second
	captureRetryMax   = 5 * time.Minute
	// captureFirstCheck bounds a check until one has answered: the first
	// can build the helper. captureCheck bounds the later ones.
	captureFirstCheck = 5 * time.Minute
	captureCheck      = 30 * time.Second
	// captureRequestBound is how long a request waits for the user.
	captureRequestBound = 10 * time.Minute
	// captureAcceptBound bounds a Screen Sharing accept (login, then up to
	// 30 s looking for the prompt); captureAcceptConfirm is how long the
	// helper then has to report authorized.
	captureAcceptBound   = 2 * time.Minute
	captureAcceptConfirm = 15 * time.Second
)

const (
	acceptByVNC    = "vnc"
	acceptAccepted = "accepted"
	acceptFailed   = "failed"
)

// hostCapture caches the capture permission and asks for it.
type hostCapture struct {
	supported bool
	check     func(ctx context.Context) (quicktime.PermissionState, error)
	request   func(ctx context.Context, onWaiting func()) (quicktime.PermissionState, error)
	accept    func(ctx context.Context) error // accepts the prompt over Screen Sharing
	screen    func() string                   // the computer device's listing state
	now       func() time.Time

	mu         sync.Mutex
	state      string
	checkedAt  time.Time // when macOS last answered
	promptedAt *time.Time
	acc        *daemon.CaptureAccept
	answered   bool            // some check or request has answered
	checking   chan struct{}   // closed when the running check ends; nil when none runs
	failedAt   time.Time       // when the latest failed check ended
	failures   int             // failed checks in a row since the last answer
	checkErr   string          // the latest failed check's error, until an answer
	req        *captureRequest // the request in flight
	last       *captureRequest // the latest request, whose accept is shown
}

// captureRequest is one RequestPermission in flight.
type captureRequest struct {
	done      chan struct{} // closed when it ended
	answer    string        // its answer, set before done closes ("" without one)
	accepting bool          // a Screen Sharing accept was started for its prompt
	acceptEnd bool          // that accept has ended
}

var (
	hostCaptureOnce    sync.Once
	hostCaptureDefault *hostCapture
	// captureGOOS is a seam for the tests.
	captureGOOS = runtime.GOOS
)

// defaultHostCapture is the process's hostCapture; a capture refused for
// the Camera permission marks it denied at once.
func defaultHostCapture() *hostCapture {
	hostCaptureOnce.Do(func() {
		hostCaptureDefault = &hostCapture{
			supported: captureGOOS == "darwin",
			check:     quicktime.CheckPermission,
			request:   quicktime.RequestPermission,
			accept:    acceptCameraPromptOverVNC,
			screen:    screenSharingState,
			now:       time.Now,
			state:     daemon.CaptureUnknown,
		}
		quicktime.OnPermissionDenied(hostCaptureDefault.NotePermissionDenied)
	})
	return hostCaptureDefault
}

// screenSharingState is the computer device's listing state ("" off
// macOS).
func screenSharingState() string {
	if e, ok := computerEntry(); ok {
		return e.State
	}
	return ""
}

// acceptCameraPrompt is a seam for the tests.
var acceptCameraPrompt = computer.AcceptCameraPrompt

// acceptCameraPromptOverVNC accepts the helper's Camera prompt over this
// Mac's Screen Sharing, with computer.json's account.
func acceptCameraPromptOverVNC(ctx context.Context) error {
	cc, err := loadComputerConfig()
	if err != nil {
		return err
	}
	h := computerHost()
	return acceptCameraPrompt(ctx, computer.Config{
		Addr:       computerAddr,
		Login:      rfb.Login{Method: rfb.MethodAccount, User: cc.MacOSUser, Password: cc.MacOSPassword},
		FullName:   computerFullName(cc.MacOSUser),
		DeviceName: h.Name,
		OSVersion:  h.OSVersion,
		Recognizer: computerRecognizer,
	}, quicktime.PromptName)
}

// Status answers the cached permission at once. When the cache is empty,
// or holds an answer other than authorized older than captureCacheTTL, and
// nothing runs, it starts one check in the background, which a later read
// sees. It never checks an authorized answer again, so a node's reads
// launch no helper on a Mac that captures (staleLocked).
func (h *hostCapture) Status(ctx context.Context) daemon.CapturePermission {
	if !h.supported {
		return daemon.CapturePermission{State: daemon.CaptureUnsupported, App: quicktime.PromptName}
	}
	screen := h.screen()
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.checking == nil && h.req == nil {
		now := h.now()
		resting := !h.failedAt.IsZero() && now.Sub(h.failedAt) < h.restLocked()
		if h.staleLocked(now) && !resting {
			h.startCheckLocked()
		}
	}
	return h.viewLocked(screen)
}

// staleLocked: Status checks again. Never for an authorized answer: every
// helper launch shares the capture's last-launch record, so a check's
// launch just before a capture's would make that capture wait out
// connectTimeout and relaunch when launchd does not start it. A capture
// refused for the permission marks it denied at once instead, and a Prime
// checks afresh.
func (h *hostCapture) staleLocked(now time.Time) bool {
	if h.checkedAt.IsZero() {
		return true
	}
	return h.state != daemon.CaptureAuthorized && now.Sub(h.checkedAt) >= captureCacheTTL
}

// Prime asks for the permission when macOS has not decided. Unless the
// cached state is not-determined, it first checks afresh (joining a running
// check), so a stale answer never stops it and a failed check never starts
// a request. With not-determined and no request in flight it starts one,
// which raises the prompt, and answers waiting. With Screen Sharing ready
// it also accepts the prompt: the one it raises, or one in flight that has
// had no accept attempt yet.
func (h *hostCapture) Prime(ctx context.Context) daemon.CapturePermission {
	if !h.supported {
		return daemon.CapturePermission{State: daemon.CaptureUnsupported, App: quicktime.PromptName}
	}
	screen := h.screen()
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.req == nil && h.state != daemon.CaptureNotDetermined {
		done := h.startCheckLocked()
		h.mu.Unlock()
		select {
		case <-done:
		case <-ctx.Done():
		}
		h.mu.Lock()
	}
	switch {
	case h.req != nil:
		if !h.req.accepting && screen == computerReady {
			h.startAcceptLocked(h.req)
		}
	case h.state == daemon.CaptureNotDetermined:
		r := h.startRequestLocked()
		if screen == computerReady {
			h.startAcceptLocked(r)
		}
	}
	return h.viewLocked(screen)
}

// NotePermissionDenied records a capture's camera-permission refusal: the
// permission was turned off.
func (h *hostCapture) NotePermissionDenied() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.req == nil {
		h.recordLocked(string(quicktime.PermissionDenied))
	}
}

func (h *hostCapture) recordLocked(state string) {
	h.state, h.checkedAt, h.answered, h.failedAt, h.checkErr, h.failures = state, h.now(), true, time.Time{}, "", 0
}

// restLocked is how long after the latest failed check Status starts no
// other: captureRetryAfter after the first in a row, doubling with each
// further one, up to captureRetryMax.
func (h *hostCapture) restLocked() time.Duration {
	rest := captureRetryAfter
	for i := 1; i < h.failures && rest < captureRetryMax; i++ {
		rest *= 2
	}
	return min(rest, captureRetryMax)
}

// startCheckLocked starts one check, or answers the running one's done.
// A check that fails keeps the last decided state and CheckedAt, and its
// error is shown (CapturePermission.Error) until an answer. A check that
// ends while a request is in flight records only a decided answer, as
// NotePermissionDenied does, so a not-determined never replaces waiting.
func (h *hostCapture) startCheckLocked() chan struct{} {
	if h.checking != nil {
		return h.checking
	}
	done := make(chan struct{})
	h.checking = done
	bound := captureCheck
	if !h.answered {
		bound = captureFirstCheck
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), bound)
		st, err := h.check(ctx)
		cancel()
		h.mu.Lock()
		defer h.mu.Unlock()
		if err != nil {
			h.failedAt, h.checkErr = h.now(), err.Error()
			h.failures++
			logger.Warn("capture permission: check: %v (next in %s at the earliest)", err, h.restLocked())
		} else if h.req != nil && st == quicktime.PermissionNotDetermined {
			// A request is in flight, its prompt on screen: only a
			// decided answer may replace its waiting.
			logger.Info("capture permission: %s (a request is in flight)", st)
		} else {
			h.recordLocked(string(st))
			logger.Info("capture permission: %s", st)
		}
		h.checking = nil
		close(done)
	}()
	return done
}

// startRequestLocked starts a request and sets waiting. Its answer is
// recorded; without one the state goes back to not-determined, so the next
// Prime asks again.
func (h *hostCapture) startRequestLocked() *captureRequest {
	r := &captureRequest{done: make(chan struct{})}
	h.req, h.last, h.state, h.acc = r, r, daemon.CaptureWaiting, nil
	t := h.now()
	h.promptedAt = &t
	logger.Info("capture permission: asking macOS for Camera access for %s", quicktime.PromptName)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), captureRequestBound)
		st, err := h.request(ctx, nil)
		cancel()
		h.mu.Lock()
		defer h.mu.Unlock()
		if err != nil {
			h.state = daemon.CaptureNotDetermined
			logger.Warn("capture permission: request: %v", err)
		} else {
			r.answer = string(st)
			h.recordLocked(r.answer)
			logger.Info("capture permission: %s", st)
		}
		h.req = nil
		close(r.done)
	}()
	return r
}

// startAcceptLocked accepts r's prompt over Screen Sharing. The helper's
// answer, not the click, decides the result: accepted only when it then
// reports authorized.
func (h *hostCapture) startAcceptLocked(r *captureRequest) {
	r.accepting = true
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), captureAcceptBound)
		err := h.accept(ctx)
		cancel()
		if err == nil {
			t := time.NewTimer(captureAcceptConfirm)
			select {
			case <-r.done:
			case <-t.C:
			}
			t.Stop()
		}
		h.mu.Lock()
		defer h.mu.Unlock()
		r.acceptEnd = true
		a := &daemon.CaptureAccept{By: acceptByVNC, Result: acceptFailed, At: h.now()}
		switch {
		case err != nil:
			a.Error = err.Error()
		case r.answer == string(quicktime.PermissionAuthorized):
			a.Result = acceptAccepted
		case r.answer == "":
			a.Error = "macOS did not report Camera access within " + captureAcceptConfirm.String() + " of the click on Allow"
		default:
			a.Error = "macOS answered " + r.answer + " after the click on Allow"
		}
		logger.Info("capture permission: Screen Sharing accept: %s %s", a.Result, a.Error)
		if h.last == r {
			h.acc = a
		}
	}()
}

func (h *hostCapture) viewLocked(screen string) daemon.CapturePermission {
	p := daemon.CapturePermission{State: h.state, CheckedAt: h.checkedAt, ScreenSharing: screen, App: quicktime.PromptName, CheckError: h.checkErr}
	if h.promptedAt != nil {
		t := *h.promptedAt
		p.PromptedAt = &t
	}
	if h.acc != nil {
		a := *h.acc
		p.Accept = &a
	}
	p.Accepting = h.req != nil && h.req.accepting && !h.req.acceptEnd
	return p
}
