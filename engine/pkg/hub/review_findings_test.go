package hub

// review_findings_test.go: one test per finding of P1's code review in this
// package, each named for its finding. The file uses only identifiers and
// helpers that also exist before the shared-call refactor, so it can run
// against that code to show which findings it fixes.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// findingWatchdog bounds every wait in these tests: it only turns a hang
// into a failure, and nothing is asserted on how long a wait took.
const findingWatchdog = 10 * time.Second

// awaitCondition re-reads cond until it holds, failing after the watchdog.
func awaitCondition(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(findingWatchdog)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		runtime.Gosched()
	}
}

// awaitReceive receives from ch, failing after the watchdog.
func awaitReceive[T any](t *testing.T, what string, ch <-chan T) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(findingWatchdog):
		t.Fatalf("timed out waiting for %s", what)
	}
	var zero T
	return zero
}

// doneWatch is a caller's context that reports the first time anything
// asks for its Done channel: a keyed acquisition does so only once it waits
// for another call, so asked closing means the caller is waiting.
type doneWatch struct {
	context.Context
	once  sync.Once
	asked chan struct{}
}

func newDoneWatch(parent context.Context) *doneWatch {
	return &doneWatch{Context: parent, asked: make(chan struct{})}
}

func (c *doneWatch) Done() <-chan struct{} {
	c.once.Do(func() { close(c.asked) })
	return c.Context.Done()
}

// countedJournal counts the attempts stored and the grants recorded.
type countedJournal struct {
	testSelectorJournal
	stores, replays atomic.Int32
}

func (j *countedJournal) StoreSelectorAttempt(a daemon.SelectorAttempt) error {
	j.stores.Add(1)
	return j.testSelectorJournal.StoreSelectorAttempt(a)
}

func (j *countedJournal) FinishSelectorAttempt(id string, r *daemon.AcquisitionReplay) error {
	if r != nil {
		j.replays.Add(1)
	}
	return j.testSelectorJournal.FinishSelectorAttempt(id, r)
}

// 1.harness-review.1: an attempt the owner cannot have granted, one never
// sent (no link) or one a stopping hub refused with DAEMON_UNAVAILABLE, is
// finished as not granted, and the selector moves on.
func TestReviewFinding1HR1_UnsentOrRefusedAttemptMovesOn(t *testing.T) {
	// A stopping hub refuses a keyed selector's attempt before any handler
	// runs: the attempt is finished as not granted and the search goes on,
	// so a retry with the same request id is not pinned to the stopping hub.
	t.Run("stopping hub", func(t *testing.T) {
		journal := &testSelectorJournal{}
		stopping, entry := twoHubs(t, func(c *Config, _ *daemon.Config) { c.SelectorJournal = journal })
		ctx := context.Background()
		for _, id := range []string{"b1@hub-b", "b2@hub-b"} {
			if _, err := entry.client().AcquireLease(ctx, daemon.LeaseRequest{Device: id}); err != nil {
				t.Fatalf("lease %s: %v", id, err)
			}
		}
		stopping.setHook(func(w http.ResponseWriter, r *http.Request) bool {
			if r.Method == http.MethodPost && r.URL.Path == "/v1/leases" {
				writeError(w, 0, daemon.Errorf(daemon.CodeDaemonUnavailable, "daemon is shutting down"))
				return true
			}
			return false
		})
		body := `{"select":{"platform":"mock"},"ttlSec":60}`
		code, data := entry.do(t, http.MethodPost, "/v1/leases", body, daemon.HeaderRequestID, "keyed-stopping")
		if code == http.StatusOK || codeIn(data) != daemon.CodeDeviceInUse || journal.pending != nil {
			t.Fatalf("selector with a stopping hub: %d %s pending %+v", code, data, journal.pending)
		}
		stopping.setHook(func(http.ResponseWriter, *http.Request) bool { return false })
		code, data = entry.do(t, http.MethodPost, "/v1/leases", body, daemon.HeaderRequestID, "keyed-stopping")
		if code != http.StatusOK || !strings.Contains(string(data), "@hub-a") || journal.replay == nil {
			t.Fatalf("retry after the hub is back: %d %s", code, data)
		}
	})
	// A fresh attempt whose owner has no link was never sent: it is finished
	// as not granted. A selector pass moves on; a pinned device answers the
	// link error.
	for _, pass := range []string{"ready", "device"} {
		t.Run("unsent "+pass, func(t *testing.T) {
			j := &testSelectorJournal{}
			m := New(Config{Name: "alpha", SelectorJournal: j})
			rt := &router{m: m}
			attempt := daemon.SelectorAttempt{RequestID: "selector-01", Owner: "absent", Pass: pass, AttemptID: "selector-01/absent/" + pass,
				Path: "/v1/leases", ForwardedBody: json.RawMessage(`{"select":{"platform":"mock"}}`)}
			rec, finished := rt.dispatchSelector(selectorRequest(), attempt, true)
			if finished != (pass == "device") || j.pending != nil || j.replay != nil || envelopeCode(rec.buf.Bytes()) != daemon.CodeDeviceNotFound {
				t.Fatalf("finished %v pending %+v answer %s", finished, j.pending, rec.buf.Bytes())
			}
		})
	}
}

// 2.harness-review.2: the first caller's connection closing does not abort
// the acquisition a retry is waiting on; it is cancelled only once every
// caller has gone. The shared context keeps the first caller's deadline.
func TestReviewFinding2HR2_SharedCallOutlivesTheFirstCaller(t *testing.T) {
	for _, joinerStays := range []bool{true, false} {
		t.Run(map[bool]string{true: "joiner waits", false: "everyone leaves"}[joinerStays], func(t *testing.T) {
			called := make(chan context.Context, 1)
			finish := make(chan struct{})
			mesh := New(Config{Name: "alpha", SelectorJournal: &testSelectorJournal{}})
			h := mesh.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				called <- r.Context()
				select {
				case <-finish:
				case <-r.Context().Done():
					return
				}
				mockSelectorGrant(w)
			}), false)
			firstCtx, dropFirst := context.WithCancel(context.Background())
			deadline := time.Now().Add(time.Minute)
			firstCtx, cancelDeadline := context.WithDeadline(firstCtx, deadline)
			defer cancelDeadline()
			firstDone := make(chan struct{})
			go func() {
				defer close(firstDone)
				h.ServeHTTP(httptest.NewRecorder(), selectorRequest().WithContext(firstCtx))
			}()
			ownerCtx := awaitReceive(t, "the owner's request", called)
			if d, ok := ownerCtx.Deadline(); !ok || !d.Equal(deadline) {
				t.Fatalf("owner deadline %v %v", d, ok)
			}
			joinCtx, dropJoiner := context.WithCancel(context.Background())
			defer dropJoiner()
			joined := httptest.NewRecorder()
			joinerDone := make(chan struct{})
			go func() {
				defer close(joinerDone)
				h.ServeHTTP(joined, selectorRequest().WithContext(joinCtx))
			}()
			awaitCondition(t, "2 waiters", func() bool { return selectorWaiters(mesh, "selector-01") == 2 })
			dropFirst()
			awaitCondition(t, "1 waiter", func() bool { return selectorWaiters(mesh, "selector-01") == 1 })
			if ownerCtx.Err() != nil {
				t.Fatal("the first caller's drop cancelled the acquisition")
			}
			if joinerStays {
				close(finish)
				awaitReceive(t, "the joiner's answer", joinerDone)
				if joined.Code != 200 || joined.Header().Get(daemon.HeaderReplayed) != "true" || !strings.Contains(joined.Body.String(), "one@alpha") {
					t.Fatal(joined.Code, joined.Body.String())
				}
			} else {
				dropJoiner()
				awaitReceive(t, "the joiner's return", joinerDone)
				awaitReceive(t, "the acquisition's cancellation once every caller left", ownerCtx.Done())
			}
			awaitReceive(t, "the first caller's return", firstDone)
			if selectorWaiters(mesh, "selector-01") != -1 {
				t.Fatal("call left registered")
			}
		})
	}
}

// 4.harness-review.2: once the last caller left, the acquisition is
// abandoned and cancelled. A retry with the same request id that arrives
// while it unwinds does not join it: it waits for it to end, then starts
// fresh through the journal, which resends the attempt still pending.
func TestReviewFinding4HR2_RetryAfterTheLastCallerLeftStartsFresh(t *testing.T) {
	journal := &countedJournal{}
	owner := make(chan context.Context, 1)
	attempts := make(chan string, 4)
	release := make(chan struct{})
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	var calls atomic.Int32
	mesh := New(Config{Name: "alpha", SelectorJournal: journal})
	h := mesh.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts <- r.Header.Get(daemon.HeaderRequestID)
		if calls.Add(1) == 1 {
			// The owner is still deciding when the caller's drop cancels
			// the request, and its answer is lost: the outcome is unknown.
			owner <- r.Context()
			<-release
			return
		}
		// The resent attempt: the owner's outcome cache answers it.
		mockSelectorGrant(w)
	}), false)

	firstCtx, dropFirst := context.WithCancel(context.Background())
	firstDone := make(chan struct{})
	go func() {
		defer close(firstDone)
		h.ServeHTTP(httptest.NewRecorder(), selectorRequest().WithContext(firstCtx))
	}()
	ownerCtx := awaitReceive(t, "the owner's request", owner)
	dropFirst()
	awaitReceive(t, "the acquisition's cancellation once its only caller left", ownerCtx.Done())

	retryCtx := newDoneWatch(context.Background())
	retried := httptest.NewRecorder()
	retryDone := make(chan struct{})
	go func() {
		defer close(retryDone)
		h.ServeHTTP(retried, selectorRequest().WithContext(retryCtx))
	}()
	awaitReceive(t, "the retry to wait", retryCtx.asked)
	close(release)
	awaitReceive(t, "the retry's answer", retryDone)
	awaitReceive(t, "the first caller's return", firstDone)

	if retried.Code != http.StatusOK || !strings.Contains(retried.Body.String(), "one@alpha") {
		t.Fatalf("retry: %d %s", retried.Code, retried.Body.String())
	}
	if n := calls.Load(); n != 2 {
		t.Fatalf("owner requests %d, want the abandoned attempt and its resend", n)
	}
	first, second := <-attempts, <-attempts
	if first != "selector-01/alpha/ready" || second != first {
		t.Fatalf("attempt ids %q then %q", first, second)
	}
	if journal.stores.Load() != 1 || journal.replays.Load() != 1 || journal.pending != nil {
		t.Fatalf("attempts stored %d, grants recorded %d, pending %+v", journal.stores.Load(), journal.replays.Load(), journal.pending)
	}
}

// 1.harness-review.5: the dashboard's poll reuses the mesh fan-out cache,
// so two polls inside half of CacheFor ask each peer for its devices once.
func TestReviewFinding1HR5_PushesShareTheFanOutCache(t *testing.T) {
	a, b := twoHubs(t, func(c *Config, _ *daemon.Config) { c.CacheFor = time.Hour })
	before := a.count("GET /v1/devices")
	for i := 0; i < 2; i++ {
		devs, machines := b.mesh.PollPublicDevices(t.Context())
		found := false
		for _, d := range devs.Devices {
			found = found || d.ID == "a1@hub-a"
		}
		if _, ok := machines["hub-a"]; !found || !ok {
			t.Fatalf("poll %d: %+v %v", i, devs, machines)
		}
	}
	if n := a.count("GET /v1/devices") - before; n != 1 {
		t.Fatalf("two polls made %d peer requests, want 1", n)
	}
}
