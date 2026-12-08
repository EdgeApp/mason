package cli

import (
	"context"
	"errors"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture/quicktime"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/computer"
	"github.com/devicelab-dev/maestro-runner/pkg/rfb/rfbtest"
)

// fakePerm is the helper and the clock behind a hostCapture under test.
type fakePerm struct {
	mu       sync.Mutex
	clock    time.Time
	answer   quicktime.PermissionState // what the next check answers
	checkErr error
	block    chan struct{} // when set, checks wait for it to close
	checks   atomic.Int32
	requests atomic.Int32
	accepts  atomic.Int32
	reqDone  chan reqAnswer // each request waits for its answer here
	accept   func() error
	screen   string
}

type reqAnswer struct {
	state quicktime.PermissionState
	err   error
}

func newFakePerm() *fakePerm {
	return &fakePerm{clock: time.Unix(1_800_000_000, 0), answer: quicktime.PermissionAuthorized,
		reqDone: make(chan reqAnswer, 4), screen: computerCredentialsMissing, accept: func() error { return nil }}
}

func (f *fakePerm) now() time.Time { f.mu.Lock(); defer f.mu.Unlock(); return f.clock }
func (f *fakePerm) advance(d time.Duration) {
	f.mu.Lock()
	f.clock = f.clock.Add(d)
	f.mu.Unlock()
}

func (f *fakePerm) set(answer quicktime.PermissionState, err error) {
	f.mu.Lock()
	f.answer, f.checkErr = answer, err
	f.mu.Unlock()
}

func (f *fakePerm) host() *hostCapture {
	return &hostCapture{
		supported: true,
		check: func(ctx context.Context) (quicktime.PermissionState, error) {
			f.checks.Add(1)
			f.mu.Lock()
			block := f.block
			f.mu.Unlock()
			if block != nil {
				select {
				case <-block:
				case <-ctx.Done():
					return "", ctx.Err()
				}
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			return f.answer, f.checkErr
		},
		request: func(ctx context.Context, onWaiting func()) (quicktime.PermissionState, error) {
			f.requests.Add(1)
			select {
			case a := <-f.reqDone:
				return a.state, a.err
			case <-ctx.Done():
				return "", ctx.Err()
			}
		},
		accept: func(context.Context) error {
			f.accepts.Add(1)
			f.mu.Lock()
			a := f.accept
			f.mu.Unlock()
			return a()
		},
		screen: func() string { f.mu.Lock(); defer f.mu.Unlock(); return f.screen },
		now:    f.now,
		state:  daemon.CaptureUnknown,
	}
}

// settle waits until no check runs.
func settle(t *testing.T, h *hostCapture) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		h.mu.Lock()
		busy := h.checking != nil
		h.mu.Unlock()
		if !busy {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("a check never ended")
		}
		time.Sleep(time.Millisecond)
	}
}

// eventually polls cond for up to 5 s.
func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("never: %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

func stateOf(h *hostCapture) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.state
}

// U17: a new hostCapture is unknown and launches nothing until Status;
// Status answers the cache at once and starts one check, not one per
// call, and the next read sees its answer.
func TestHostCapture_StatusCachesAndChecksOnce(t *testing.T) {
	f := newFakePerm()
	f.block = make(chan struct{})
	h := f.host()
	if f.checks.Load() != 0 || stateOf(h) != daemon.CaptureUnknown {
		t.Fatal("a new hostCapture checked on its own")
	}
	for i := 0; i < 3; i++ {
		if p := h.Status(context.Background()); p.State != daemon.CaptureUnknown || p.App != quicktime.PromptName ||
			p.ScreenSharing != computerCredentialsMissing {
			t.Fatalf("read %d: %+v", i, p)
		}
	}
	eventually(t, "one check", func() bool { return f.checks.Load() == 1 })
	close(f.block)
	settle(t, h)
	if p := h.Status(context.Background()); p.State != daemon.CaptureAuthorized || !p.CheckedAt.Equal(f.now()) {
		t.Fatalf("%+v", p)
	}
	if f.checks.Load() != 1 {
		t.Fatalf("checks %d", f.checks.Load())
	}
}

// U17: an answer other than authorized is refreshed only past 60 s, and
// the refresh sees a grant in System Settings.
func TestHostCapture_CacheRefresh(t *testing.T) {
	f := newFakePerm()
	f.set(quicktime.PermissionDenied, nil)
	h := f.host()
	h.Status(context.Background())
	settle(t, h)
	f.set(quicktime.PermissionAuthorized, nil)
	f.advance(59 * time.Second)
	h.Status(context.Background())
	settle(t, h)
	if f.checks.Load() != 1 || stateOf(h) != daemon.CaptureDenied {
		t.Fatalf("refreshed inside 60 s: checks %d", f.checks.Load())
	}
	f.advance(time.Second)
	h.Status(context.Background())
	settle(t, h)
	if f.checks.Load() != 2 || stateOf(h) != daemon.CaptureAuthorized {
		t.Fatalf("checks %d, state %s", f.checks.Load(), stateOf(h))
	}
}

// Once authorized, a node's reads every 5 s launch no helper, so no check's
// launch lands in a capture's relaunch window: a capture started just after
// any read is launched more than 10 s after the last check's launch and is
// not made to wait out a connect timeout. A capture refused for the
// permission still shows the revocation at once, and the denied answer is
// refreshed again.
func TestHostCapture_AuthorizedLaunchesNoCheckBeforeACapture(t *testing.T) {
	f := newFakePerm()
	h := f.host()
	var lastCheck time.Time
	check := h.check
	h.check = func(ctx context.Context) (quicktime.PermissionState, error) {
		lastCheck = f.now()
		return check(ctx)
	}
	h.Status(context.Background())
	settle(t, h)
	if stateOf(h) != daemon.CaptureAuthorized || f.checks.Load() != 1 {
		t.Fatalf("state %s, checks %d", stateOf(h), f.checks.Load())
	}
	for elapsed := time.Duration(0); elapsed < 2*time.Hour; elapsed += 5 * time.Second {
		f.advance(5 * time.Second)
		h.Status(context.Background())
		settle(t, h)
		if f.checks.Load() != 1 {
			t.Fatalf("a read %s after the answer launched a check", elapsed+5*time.Second)
		}
		if since := f.now().Sub(lastCheck); elapsed > 10*time.Second && since < 10*time.Second {
			t.Fatalf("a capture now would launch %s after a check's launch", since)
		}
	}
	h.NotePermissionDenied()
	if p := h.Status(context.Background()); p.State != daemon.CaptureDenied {
		t.Fatalf("%+v", p)
	}
	f.advance(captureCacheTTL)
	h.Status(context.Background())
	settle(t, h)
	if f.checks.Load() != 2 || stateOf(h) != daemon.CaptureAuthorized {
		t.Fatalf("denied was not refreshed: checks %d, state %s", f.checks.Load(), stateOf(h))
	}
}

// U17: a check that fails keeps the last decided state and CheckedAt,
// never not-determined; the next Status 5 s after it starts no check, one
// 10 s after starts one; a Prime whose fresh check also fails requests
// nothing.
func TestHostCapture_FailedCheckKeepsState(t *testing.T) {
	f := newFakePerm()
	h := f.host()
	// From a fresh host: unknown stays unknown.
	f.set("", quicktime.ErrNoAnswer)
	h.Status(context.Background())
	settle(t, h)
	p := h.Status(context.Background())
	if p.State != daemon.CaptureUnknown || !p.CheckedAt.IsZero() || !strings.Contains(p.CheckError, quicktime.ErrNoAnswer.Error()) {
		t.Fatalf("%+v", p)
	}
	if f.checks.Load() != 1 {
		t.Fatalf("a read at once after a failed check started another: %d", f.checks.Load())
	}
	// From denied (an authorized answer is never checked again from
	// Status).
	f.set(quicktime.PermissionDenied, nil)
	f.advance(10 * time.Second)
	h.Status(context.Background())
	settle(t, h)
	if p := h.Status(context.Background()); p.CheckError != "" {
		t.Fatalf("an answer kept the failed check's error: %+v", p)
	}
	checked := f.now()
	f.set("", quicktime.ErrNoAnswer)
	f.advance(60 * time.Second)
	h.Status(context.Background())
	settle(t, h)
	if p := h.Status(context.Background()); p.State != daemon.CaptureDenied || !p.CheckedAt.Equal(checked) {
		t.Fatalf("%+v", p)
	}
	n := f.checks.Load()
	f.advance(5 * time.Second)
	h.Status(context.Background())
	settle(t, h)
	if f.checks.Load() != n {
		t.Fatal("a Status 5 s after a failed check started one")
	}
	f.advance(5 * time.Second)
	h.Status(context.Background())
	settle(t, h)
	if f.checks.Load() != n+1 {
		t.Fatal("a Status 10 s after a failed check started none")
	}
	if p := h.Prime(context.Background()); p.State != daemon.CaptureDenied || f.requests.Load() != 0 {
		t.Fatalf("a Prime whose check failed: %+v, requests %d", p, f.requests.Load())
	}
}

// Failed checks in a row space out: a node's reads every 5 s start the
// next check 10 s after the first failure, then 20, 40, 80, 160 s, then
// every 5 min; an answer resets the rest to 10 s.
func TestHostCapture_FailedChecksBackOff(t *testing.T) {
	f := newFakePerm()
	h := f.host()
	f.set("", errors.New("swiftc failed"))
	// read polls Status every 5 s until a check starts and returns the
	// seconds that took.
	read := func() int {
		t.Helper()
		n := f.checks.Load()
		for waited := 0; waited <= 600; waited += 5 {
			h.Status(context.Background())
			settle(t, h)
			if f.checks.Load() > n {
				return waited
			}
			f.advance(5 * time.Second)
		}
		t.Fatal("no check within 10 min")
		return 0
	}
	if w := read(); w != 0 {
		t.Fatalf("the first check waited %d s", w)
	}
	var got []int
	for i := 0; i < 7; i++ {
		got = append(got, read())
	}
	if want := []int{10, 20, 40, 80, 160, 300, 300}; !slices.Equal(got, want) {
		t.Fatalf("seconds between failed checks %v, want %v", got, want)
	}
	if p := h.Status(context.Background()); !strings.Contains(p.CheckError, "swiftc failed") {
		t.Fatalf("the failure is not shown while resting: %+v", p)
	}
	// An answer resets it: the next failure rests 10 s again.
	f.set(quicktime.PermissionDenied, nil)
	read()
	if stateOf(h) != daemon.CaptureDenied {
		t.Fatal("no answer")
	}
	f.set("", errors.New("swiftc failed"))
	f.advance(captureCacheTTL)
	if w := read(); w != 0 {
		t.Fatalf("a stale answer waited %d s for its check", w)
	}
	if w := read(); w != 10 {
		t.Fatalf("after an answer the first failure rested %d s, want 10", w)
	}
}

// U17: a Prime from unknown on a fresh host runs one check and, on
// not-determined, one request, answering waiting; a second Prime while it
// is in flight starts none; the answer sticks.
func TestHostCapture_PrimeFromUnknown(t *testing.T) {
	for _, final := range []quicktime.PermissionState{quicktime.PermissionAuthorized, quicktime.PermissionDenied, quicktime.PermissionRestricted} {
		f := newFakePerm()
		f.set(quicktime.PermissionNotDetermined, nil)
		h := f.host()
		p := h.Prime(context.Background())
		if p.State != daemon.CaptureWaiting || p.PromptedAt == nil || f.checks.Load() != 1 {
			t.Fatalf("%+v, checks %d", p, f.checks.Load())
		}
		eventually(t, "one request", func() bool { return f.requests.Load() == 1 })
		if p := h.Prime(context.Background()); p.State != daemon.CaptureWaiting {
			t.Fatalf("%+v", p)
		}
		if p := h.Status(context.Background()); p.State != daemon.CaptureWaiting || f.checks.Load() != 1 {
			t.Fatalf("Status while waiting: %+v, checks %d", p, f.checks.Load())
		}
		f.reqDone <- reqAnswer{state: final}
		eventually(t, "the answer", func() bool { return stateOf(h) == string(final) })
		if f.requests.Load() != 1 || f.accepts.Load() != 0 {
			t.Fatalf("requests %d, accepts %d", f.requests.Load(), f.accepts.Load())
		}
		// It sticks: a Prime checks afresh and requests nothing.
		f.set(final, nil)
		if p := h.Prime(context.Background()); p.State != string(final) || f.requests.Load() != 1 {
			t.Fatalf("%+v", p)
		}
	}
}

// U17: Prime requests only from not-determined; a request that ends
// without an answer goes back to not-determined, so the next Prime asks
// again.
func TestHostCapture_RequestWithoutAnswer(t *testing.T) {
	f := newFakePerm()
	f.set(quicktime.PermissionNotDetermined, nil)
	h := f.host()
	h.Status(context.Background())
	settle(t, h)
	h.Prime(context.Background())
	if f.checks.Load() != 1 {
		t.Fatalf("a cached not-determined was checked again: %d", f.checks.Load())
	}
	f.reqDone <- reqAnswer{err: quicktime.ErrNoAnswer}
	eventually(t, "back to not-determined", func() bool { return stateOf(h) == daemon.CaptureNotDetermined })
	if p := h.Prime(context.Background()); p.State != daemon.CaptureWaiting {
		t.Fatalf("%+v", p)
	}
	eventually(t, "a second request", func() bool { return f.requests.Load() == 2 })
	f.reqDone <- reqAnswer{state: quicktime.PermissionAuthorized}
	eventually(t, "authorized", func() bool { return stateOf(h) == daemon.CaptureAuthorized })
}

// U17: a Prime while the cache says authorized but a fresh check answers
// not-determined (a reset inside the 60 s cache) starts one request.
func TestHostCapture_PrimeAfterReset(t *testing.T) {
	f := newFakePerm()
	h := f.host()
	h.Status(context.Background())
	settle(t, h)
	f.set(quicktime.PermissionNotDetermined, nil)
	f.advance(5 * time.Second)
	if p := h.Prime(context.Background()); p.State != daemon.CaptureWaiting || f.checks.Load() != 2 {
		t.Fatalf("%+v, checks %d", p, f.checks.Load())
	}
	eventually(t, "one request", func() bool { return f.requests.Load() == 1 })
	f.reqDone <- reqAnswer{state: quicktime.PermissionAuthorized}
	eventually(t, "authorized", func() bool { return stateOf(h) == daemon.CaptureAuthorized })
}

// U17: a Prime while a check from Status runs joins it and starts no
// second check.
func TestHostCapture_PrimeJoinsCheck(t *testing.T) {
	f := newFakePerm()
	f.set(quicktime.PermissionNotDetermined, nil)
	f.block = make(chan struct{})
	h := f.host()
	h.Status(context.Background())
	eventually(t, "a check", func() bool { return f.checks.Load() == 1 })
	got := make(chan daemon.CapturePermission)
	go func() { got <- h.Prime(context.Background()) }()
	time.Sleep(20 * time.Millisecond)
	close(f.block)
	if p := <-got; p.State != daemon.CaptureWaiting || f.checks.Load() != 1 {
		t.Fatalf("%+v, checks %d", p, f.checks.Load())
	}
	f.reqDone <- reqAnswer{state: quicktime.PermissionAuthorized}
	eventually(t, "authorized", func() bool { return stateOf(h) == daemon.CaptureAuthorized })
	// A Prime whose caller gives up while it waits on the check answers
	// what it has.
	f.mu.Lock()
	f.block = make(chan struct{})
	f.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if p := h.Prime(ctx); p.State != daemon.CaptureAuthorized {
		t.Fatalf("%+v", p)
	}
	close(f.block)
	settle(t, h)
}

// U17: a check from Status that ends after Prime has started the request
// (Prime runs none from a cached not-determined) does not write its
// not-determined over the request's waiting.
func TestHostCapture_CheckEndsDuringRequest(t *testing.T) {
	f := newFakePerm()
	f.set(quicktime.PermissionNotDetermined, nil)
	h := f.host()
	h.Status(context.Background())
	settle(t, h)
	f.advance(captureCacheTTL)
	f.mu.Lock()
	f.block = make(chan struct{})
	f.mu.Unlock()
	h.Status(context.Background())
	eventually(t, "a second check", func() bool { return f.checks.Load() == 2 })
	if p := h.Prime(context.Background()); p.State != daemon.CaptureWaiting {
		t.Fatalf("%+v", p)
	}
	eventually(t, "one request", func() bool { return f.requests.Load() == 1 })
	close(f.block)
	settle(t, h)
	if p := h.Status(context.Background()); p.State != daemon.CaptureWaiting {
		t.Fatalf("the check overwrote waiting: %+v", p)
	}
	f.reqDone <- reqAnswer{state: quicktime.PermissionAuthorized}
	eventually(t, "authorized", func() bool { return stateOf(h) == daemon.CaptureAuthorized })
}

// U17: with Screen Sharing ready, Prime accepts the prompt it raises; the
// result is accepted only when the helper then answers authorized.
func TestHostCapture_AcceptedOverScreenSharing(t *testing.T) {
	f := newFakePerm()
	f.set(quicktime.PermissionNotDetermined, nil)
	f.screen = computerReady
	h := f.host()
	p := h.Prime(context.Background())
	if p.State != daemon.CaptureWaiting || p.ScreenSharing != computerReady {
		t.Fatalf("%+v", p)
	}
	eventually(t, "an accept", func() bool { return f.accepts.Load() == 1 })
	f.reqDone <- reqAnswer{state: quicktime.PermissionAuthorized}
	eventually(t, "accepted", func() bool {
		p := h.Status(context.Background())
		return p.Accept != nil && p.Accept.Result == acceptAccepted && p.Accept.By == acceptByVNC
	})
	if p := h.Status(context.Background()); p.State != daemon.CaptureAuthorized || p.Accept.Error != "" {
		t.Fatalf("%+v", p)
	}
}

// U17: an accept that fails (no prompt, a login failure) is failed with
// its reason while the request still waits for the user; a click the
// helper does not confirm, or answers denied to, is failed too.
func TestHostCapture_AcceptFailures(t *testing.T) {
	old := captureAcceptConfirm
	captureAcceptConfirm = 50 * time.Millisecond
	defer func() { captureAcceptConfirm = old }()
	t.Run("prompt not found", func(t *testing.T) {
		f := newFakePerm()
		f.set(quicktime.PermissionNotDetermined, nil)
		f.screen = computerReady
		f.accept = func() error { return computer.ErrPromptNotFound }
		h := f.host()
		h.Prime(context.Background())
		eventually(t, "failed", func() bool {
			p := h.Status(context.Background())
			return p.Accept != nil && p.Accept.Result == acceptFailed && strings.Contains(p.Accept.Error, "prompt not found") && !p.Accepting
		})
		if stateOf(h) != daemon.CaptureWaiting {
			t.Fatal("a failed accept ended the request")
		}
		f.reqDone <- reqAnswer{state: quicktime.PermissionAuthorized}
		eventually(t, "authorized", func() bool { return stateOf(h) == daemon.CaptureAuthorized })
	})
	t.Run("unconfirmed click", func(t *testing.T) {
		f := newFakePerm()
		f.set(quicktime.PermissionNotDetermined, nil)
		f.screen = computerReady
		h := f.host()
		h.Prime(context.Background())
		eventually(t, "failed", func() bool {
			p := h.Status(context.Background())
			return p.Accept != nil && p.Accept.Result == acceptFailed && strings.Contains(p.Accept.Error, "did not report")
		})
		f.reqDone <- reqAnswer{err: errors.New("bound")}
		eventually(t, "not-determined", func() bool { return stateOf(h) == daemon.CaptureNotDetermined })
	})
	t.Run("denied after the click", func(t *testing.T) {
		f := newFakePerm()
		f.set(quicktime.PermissionNotDetermined, nil)
		f.screen = computerReady
		h := f.host()
		h.Prime(context.Background())
		eventually(t, "an accept", func() bool { return f.accepts.Load() == 1 })
		f.reqDone <- reqAnswer{state: quicktime.PermissionDenied}
		eventually(t, "failed", func() bool {
			p := h.Status(context.Background())
			return p.Accept != nil && p.Accept.Result == acceptFailed && strings.Contains(p.Accept.Error, "answered denied")
		})
	})
}

// U17: a Prime while a request is in flight starts no request; it runs
// the accept once when Screen Sharing turned ready after the request
// began, and not again on a third Prime.
func TestHostCapture_AcceptJoinsRequestInFlight(t *testing.T) {
	f := newFakePerm()
	f.set(quicktime.PermissionNotDetermined, nil)
	h := f.host()
	h.Prime(context.Background())
	eventually(t, "one request", func() bool { return f.requests.Load() == 1 })
	h.Prime(context.Background())
	if f.accepts.Load() != 0 {
		t.Fatal("accepted without Screen Sharing")
	}
	f.mu.Lock()
	f.screen = computerReady
	f.mu.Unlock()
	// Screen Sharing turned ready after the request began: until a Prime
	// starts an accept, the status does not say one runs
	// (5.harness-review.1).
	if p := h.Status(context.Background()); p.State != daemon.CaptureWaiting || p.ScreenSharing != computerReady || p.Accepting || f.accepts.Load() != 0 {
		t.Fatalf("%+v, accepts %d", p, f.accepts.Load())
	}
	if p := h.Prime(context.Background()); !p.Accepting {
		t.Fatalf("Prime started an accept but says none runs: %+v", p)
	}
	eventually(t, "one accept", func() bool { return f.accepts.Load() == 1 })
	h.Prime(context.Background())
	time.Sleep(20 * time.Millisecond)
	if f.accepts.Load() != 1 || f.requests.Load() != 1 {
		t.Fatalf("accepts %d, requests %d", f.accepts.Load(), f.requests.Load())
	}
	f.reqDone <- reqAnswer{state: quicktime.PermissionAuthorized}
	eventually(t, "accepted", func() bool {
		p := h.Status(context.Background())
		return p.Accept != nil && p.Accept.Result == acceptAccepted && !p.Accepting
	})
}

// U17: NotePermissionDenied flips to denied at once (not while a request
// is in flight, whose answer decides).
func TestHostCapture_NotePermissionDenied(t *testing.T) {
	f := newFakePerm()
	h := f.host()
	h.Status(context.Background())
	settle(t, h)
	h.NotePermissionDenied()
	if p := h.Status(context.Background()); p.State != daemon.CaptureDenied {
		t.Fatalf("%+v", p)
	}
	f.set(quicktime.PermissionNotDetermined, nil)
	f.advance(time.Minute)
	h.Prime(context.Background())
	h.NotePermissionDenied()
	if stateOf(h) != daemon.CaptureWaiting {
		t.Fatal("a capture's refusal overrode the request in flight")
	}
	f.reqDone <- reqAnswer{state: quicktime.PermissionAuthorized}
	eventually(t, "authorized", func() bool { return stateOf(h) == daemon.CaptureAuthorized })
}

// U17: off macOS both answer unsupported and nothing runs.
func TestHostCapture_Unsupported(t *testing.T) {
	f := newFakePerm()
	h := f.host()
	h.supported = false
	if p := h.Status(context.Background()); p.State != daemon.CaptureUnsupported {
		t.Fatalf("%+v", p)
	}
	if p := h.Prime(context.Background()); p.State != daemon.CaptureUnsupported {
		t.Fatalf("%+v", p)
	}
	if f.checks.Load()+f.requests.Load() != 0 {
		t.Fatal("ran off macOS")
	}
}

// U17: the process's hostCapture is wired into the daemon's Deps, starts
// unknown, takes the Screen Sharing state from computerEntry, and accepts
// with computer.json's account.
func TestHostCapture_Default(t *testing.T) {
	h := defaultHostCapture()
	if h != defaultHostCapture() || h.state == "" {
		t.Fatal("one process-wide hostCapture")
	}
	deps := daemonDeps()
	if deps.CapturePermission == nil || deps.PrimeCapture == nil {
		t.Fatal("not wired")
	}
	_, path := computerEnv(t, rfbtest.Config{},
		`{"vncPassword": "vnc-pw", "macosUser": "tester", "macosPassword": "mac-pw"}`, 0o600)
	if s := screenSharingState(); s != computerReady {
		t.Fatalf("screen %q", s)
	}
	var got computer.Config
	var app string
	old := acceptCameraPrompt
	defer func() { acceptCameraPrompt = old }()
	acceptCameraPrompt = func(_ context.Context, cfg computer.Config, a string) error {
		got, app = cfg, a
		return nil
	}
	if err := acceptCameraPromptOverVNC(context.Background()); err != nil {
		t.Fatal(err)
	}
	if app != quicktime.PromptName || got.Login.User != "tester" || got.Login.Password != "mac-pw" || got.Addr != computerAddr {
		t.Fatalf("%q %+v", app, got.Login.User)
	}
	_ = os.Remove(path)
	if err := acceptCameraPromptOverVNC(context.Background()); err == nil {
		t.Fatal("accepted without credentials")
	}
	computerGOOS = "linux"
	if s := screenSharingState(); s != "" {
		t.Fatalf("screen off macOS %q", s)
	}
}
