package hub

// interleave_test.go: the keyed selector's single-flight (selectorCalls)
// and its attempt outcomes (classifyAttempt, dispatchSelector), replayed as
// fixed event sequences. Every wait is on a channel or a condition under
// the findings' watchdog (review_findings_test.go); nothing sleeps.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// callsFixture drives one selectorCalls by name: each joiner has its own
// counting start and cancel, and remembers the call and role join gave it.
type callsFixture struct {
	s       selectorCalls
	calls   map[string]*sharedCall
	roles   map[string]callRole
	starts  map[string]int
	cancels map[string]int
}

func (f *callsFixture) apply(t *testing.T, step string) {
	t.Helper()
	op, who, _ := strings.Cut(step, " ")
	switch op {
	case "join":
		call, role := f.s.join("id", func() context.CancelFunc {
			f.starts[who]++
			return func() { f.cancels[who]++ }
		})
		f.calls[who], f.roles[who] = call, role
	case "leave":
		f.s.leave(f.calls[who])
	case "finish":
		f.s.finish(f.calls[who])
	default:
		t.Fatalf("unknown step %q", step)
	}
}

func TestInterleaveSharedCall(t *testing.T) {
	rows := []struct {
		name  string
		steps []string
		roles map[string]callRole
		// state, waiters and cancels are per name: the call that name
		// joined, and the cancel func it passed.
		state   map[string]callState
		waiters map[string]int
		cancels map[string]int
		// running and unwinding name the joiner whose call each map holds
		// for the id, "" for none.
		running, unwinding string
		same               [][2]string
	}{
		{name: "run, finish", steps: []string{"join a", "finish a"},
			roles: map[string]callRole{"a": roleRun}, state: map[string]callState{"a": callDone}},
		{name: "run, join, finish: the joiner shares the result", steps: []string{"join a", "join b", "finish a"},
			roles: map[string]callRole{"a": roleRun, "b": roleWait}, state: map[string]callState{"b": callDone},
			waiters: map[string]int{"a": 2}, same: [][2]string{{"a", "b"}}},
		{name: "run, join, leave joiner, finish: never cancelled", steps: []string{"join a", "join b", "leave b", "finish a"},
			roles: map[string]callRole{"a": roleRun, "b": roleWait}, state: map[string]callState{"a": callDone},
			waiters: map[string]int{"a": 1}},
		{name: "run, join, leave runner: still running", steps: []string{"join a", "join b", "leave a"},
			roles: map[string]callRole{"a": roleRun, "b": roleWait}, state: map[string]callState{"a": callRunning},
			waiters: map[string]int{"a": 1}, running: "a"},
		{name: "run, leave runner: abandoned, cancelled once", steps: []string{"join a", "leave a"},
			roles: map[string]callRole{"a": roleRun}, state: map[string]callState{"a": callAbandoned},
			cancels: map[string]int{"a": 1}, unwinding: "a"},
		{name: "abandoned, join: retry, the call unchanged", steps: []string{"join a", "leave a", "join b"},
			roles: map[string]callRole{"a": roleRun, "b": roleRetry}, state: map[string]callState{"a": callAbandoned},
			waiters: map[string]int{"a": 0}, cancels: map[string]int{"a": 1}, unwinding: "a", same: [][2]string{{"a", "b"}}},
		{name: "abandoned, join, finish, join: a new run", steps: []string{"join a", "leave a", "join b", "finish a", "join c"},
			roles: map[string]callRole{"a": roleRun, "b": roleRetry, "c": roleRun},
			state: map[string]callState{"a": callDone, "c": callRunning}, waiters: map[string]int{"c": 1},
			cancels: map[string]int{"a": 1}, running: "c"},
		{name: "run, leave, leave: no double cancel or negative count", steps: []string{"join a", "leave a", "leave a"},
			roles: map[string]callRole{"a": roleRun}, state: map[string]callState{"a": callAbandoned},
			waiters: map[string]int{"a": 0}, cancels: map[string]int{"a": 1}, unwinding: "a"},
		{name: "stale finish after a newer run: the newer call stays", steps: []string{"join a", "finish a", "join b", "finish a"},
			roles: map[string]callRole{"a": roleRun, "b": roleRun}, state: map[string]callState{"a": callDone, "b": callRunning},
			running: "b"},
		{name: "stale leave after done changes nothing", steps: []string{"join a", "finish a", "leave a"},
			roles: map[string]callRole{"a": roleRun}, state: map[string]callState{"a": callDone}, waiters: map[string]int{"a": 1}},
	}
	for _, row := range rows {
		t.Run(row.name, func(t *testing.T) {
			f := &callsFixture{calls: map[string]*sharedCall{}, roles: map[string]callRole{}, starts: map[string]int{}, cancels: map[string]int{}}
			for _, step := range row.steps {
				f.apply(t, step)
			}
			for who, role := range row.roles {
				if f.roles[who] != role {
					t.Errorf("%s joined as %d, want %d", who, f.roles[who], role)
				}
				// Only a runner builds the call's context.
				want := 0
				if role == roleRun {
					want = 1
				}
				if f.starts[who] != want {
					t.Errorf("%s (role %d) built %d contexts, want %d", who, role, f.starts[who], want)
				}
			}
			for who, state := range row.state {
				if f.calls[who].state != state {
					t.Errorf("%s's call is %d, want %d", who, f.calls[who].state, state)
				}
				select {
				case <-f.calls[who].done:
					if state != callDone {
						t.Errorf("%s's call released its waiters while %d", who, state)
					}
				default:
					if state == callDone {
						t.Errorf("%s's call is done but its waiters still wait", who)
					}
				}
			}
			for who, n := range row.waiters {
				if f.calls[who].waiters != n {
					t.Errorf("%s's call has %d waiters, want %d", who, f.calls[who].waiters, n)
				}
			}
			for who := range f.calls {
				if f.cancels[who] != row.cancels[who] {
					t.Errorf("%s's cancel ran %d times, want %d", who, f.cancels[who], row.cancels[who])
				}
			}
			for _, m := range []struct {
				name string
				got  map[string]*sharedCall
				want string
			}{{"running", f.s.running, row.running}, {"unwinding", f.s.unwinding, row.unwinding}} {
				switch call := m.got["id"]; {
				case m.want == "" && call != nil:
					t.Errorf("%s holds a call (%d)", m.name, call.state)
				case m.want != "" && call != f.calls[m.want]:
					t.Errorf("%s holds %p, want %s's call", m.name, call, m.want)
				}
			}
			for _, pair := range row.same {
				if f.calls[pair[0]] != f.calls[pair[1]] {
					t.Errorf("%s and %s have different calls", pair[0], pair[1])
				}
			}
		})
	}

	t.Run("router", testInterleaveSharedCallHTTP)
	t.Run("cloud: a retry after the only caller left launches once more", testInterleaveSharedCallCloud)
}

// httpStep is one event of a router row. op is one of: call (start who),
// drop (cancel who's connection), owner (receive the owner's n-th request),
// release (let the owner's n-th request return: granted, or unanswered if
// its context ended), waiters (until the running call has n), waiting (until
// who waits on another call), unwinding (the id's call is abandoned and
// unwinding), live (owner n's context is live with who's deadline),
// cancelled (until owner n's context ends), answer (who's answer is code,
// replayed or not).
type httpStep struct {
	op       string
	who      string
	n        int
	code     int
	replayed bool
}

type httpCaller struct {
	ctx      *doneWatch
	drop     context.CancelFunc
	deadline time.Time
	rec      *httptest.ResponseRecorder
	done     chan struct{}
}

func testInterleaveSharedCallHTTP(t *testing.T) {
	rows := []struct {
		name                   string
		steps                  []httpStep
		stores, replays, calls int
	}{
		{name: "the first caller drops while a joiner waits", steps: []httpStep{
			{op: "call", who: "a"}, {op: "owner", n: 1}, {op: "call", who: "b"}, {op: "waiters", n: 2},
			{op: "drop", who: "a"}, {op: "waiters", n: 1}, {op: "live", n: 1, who: "a"},
			{op: "release", n: 1}, {op: "answer", who: "b", code: 200, replayed: true},
		}, stores: 1, replays: 1, calls: 1},
		{name: "both callers drop", steps: []httpStep{
			{op: "call", who: "a"}, {op: "owner", n: 1}, {op: "call", who: "b"}, {op: "waiters", n: 2},
			{op: "drop", who: "a"}, {op: "drop", who: "b"}, {op: "cancelled", n: 1}, {op: "unwinding"},
			{op: "waiters", n: -1}, {op: "release", n: 1},
		}, stores: 1, replays: 0, calls: 1},
		{name: "both drop, then a retry before the owner returns", steps: []httpStep{
			{op: "call", who: "a"}, {op: "owner", n: 1}, {op: "call", who: "b"}, {op: "waiters", n: 2},
			{op: "drop", who: "a"}, {op: "drop", who: "b"}, {op: "cancelled", n: 1},
			{op: "call", who: "r"}, {op: "waiting", who: "r"}, {op: "unwinding"}, {op: "waiters", n: -1},
			{op: "release", n: 1}, {op: "owner", n: 2}, {op: "live", n: 2, who: "r"}, {op: "release", n: 2},
			{op: "answer", who: "r", code: 200, replayed: false},
		}, stores: 1, replays: 1, calls: 2},
	}
	for _, row := range rows {
		t.Run(row.name, func(t *testing.T) {
			journal := &countedJournal{}
			owners := make(chan context.Context, 4)
			releases := make([]chan struct{}, 4)
			for i := range releases {
				releases[i] = make(chan struct{})
			}
			release := func(n int) {
				select {
				case <-releases[n]:
				default:
					close(releases[n])
				}
			}
			var mu sync.Mutex
			var calls int
			mesh := New(Config{Name: "alpha", SelectorJournal: journal})
			h := mesh.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				calls++
				n := calls
				mu.Unlock()
				owners <- r.Context()
				<-releases[n]
				if r.Context().Err() != nil {
					return // the caller is gone: the owner's answer is lost
				}
				mockSelectorGrant(w)
			}), false)
			callers := map[string]*httpCaller{}
			var ownerCtxs []context.Context
			defer func() {
				for n := range releases {
					release(n)
				}
				for who, c := range callers {
					c.drop()
					awaitReceive(t, who+"'s return", c.done)
				}
			}()
			for i, s := range row.steps {
				what := fmt.Sprintf("step %d %+v", i, s)
				switch s.op {
				case "call":
					deadline := time.Now().Add(time.Duration(len(callers)+1) * time.Minute)
					ctx, drop := context.WithDeadline(context.Background(), deadline)
					c := &httpCaller{ctx: newDoneWatch(ctx), drop: drop, deadline: deadline, rec: httptest.NewRecorder(), done: make(chan struct{})}
					callers[s.who] = c
					go func() {
						defer close(c.done)
						h.ServeHTTP(c.rec, selectorRequest().WithContext(c.ctx))
					}()
				case "drop":
					callers[s.who].drop()
				case "owner":
					ownerCtxs = append(ownerCtxs, awaitReceive(t, what, owners))
					if len(ownerCtxs) != s.n {
						t.Fatalf("%s: owner request %d", what, len(ownerCtxs))
					}
				case "release":
					release(s.n)
				case "waiters":
					awaitCondition(t, what, func() bool { return selectorWaiters(mesh, "selector-01") == s.n })
				case "waiting":
					awaitReceive(t, what, callers[s.who].ctx.asked)
				case "unwinding":
					mesh.selectorCalls.mu.Lock()
					call := mesh.selectorCalls.unwinding["selector-01"]
					mesh.selectorCalls.mu.Unlock()
					if call == nil || call.state != callAbandoned {
						t.Fatalf("%s: no abandoned call unwinding", what)
					}
				case "live":
					ctx := ownerCtxs[s.n-1]
					if d, ok := ctx.Deadline(); ctx.Err() != nil || !ok || !d.Equal(callers[s.who].deadline) {
						t.Fatalf("%s: owner context err %v deadline %v %v", what, ctx.Err(), d, ok)
					}
				case "cancelled":
					awaitReceive(t, what, ownerCtxs[s.n-1].Done())
				case "answer":
					c := callers[s.who]
					awaitReceive(t, what, c.done)
					if c.rec.Code != s.code || (c.rec.Header().Get(daemon.HeaderReplayed) == "true") != s.replayed || !strings.Contains(c.rec.Body.String(), "one@alpha") {
						t.Fatalf("%s: %d replayed %q %s", what, c.rec.Code, c.rec.Header().Get(daemon.HeaderReplayed), c.rec.Body.String())
					}
				default:
					t.Fatalf("unknown step %+v", s)
				}
			}
			for who, c := range callers {
				awaitReceive(t, who+"'s return", c.done)
			}
			mu.Lock()
			defer mu.Unlock()
			if calls != row.calls || int(journal.stores.Load()) != row.stores || int(journal.replays.Load()) != row.replays {
				t.Fatalf("owner requests %d, attempts stored %d, grants recorded %d", calls, journal.stores.Load(), journal.replays.Load())
			}
		})
	}
}

// heldWriter holds the caller's answer until release closes: the runner
// that writes it has not finished its call yet.
type heldWriter struct {
	header  http.Header
	entered chan struct{}
	release chan struct{}
	status  int
}

func (w *heldWriter) Header() http.Header { return w.header }
func (w *heldWriter) WriteHeader(status int) {
	if w.status == 0 {
		w.status = status
		close(w.entered)
		<-w.release
	}
}
func (w *heldWriter) Write(p []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	return len(p), nil
}

// A keyed cloud lease is not journaled: a launch whose only caller left is
// abandoned (the owner's request is cancelled), and a retry that arrives
// while it unwinds waits for it, then sends exactly one new launch.
func testInterleaveSharedCallCloud(t *testing.T) {
	setupHome(t)
	a := startHub(t, "hub-a", testDevices("a"), func(c *Config, _ *daemon.Config) { c.SelectorJournal = &testSelectorJournal{} })
	b := startHub(t, "hub-b", testDevices("b"), withPeers(a.addr), withCloud(2))
	waitLinked(t, a, "hub-b")
	waitLinked(t, b, "hub-a")
	launches := make(chan context.Context, 1)
	var mu sync.Mutex
	held := 0
	b.setHook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/leases" {
			return false
		}
		mu.Lock()
		held++
		first := held == 1
		mu.Unlock()
		if !first {
			return false
		}
		launches <- r.Context()
		<-r.Context().Done()
		writeError(w, 0, daemon.Errorf(daemon.CodeInternal, "launch abandoned"))
		return true
	})
	request := func(ctx context.Context) *http.Request {
		r := httptest.NewRequest(http.MethodPost, "/v1/leases", strings.NewReader(`{"select":{"location":"cloud","platform":"android"}}`)).WithContext(ctx)
		r.Header.Set("Authorization", "Bearer "+testToken)
		r.Header.Set(daemon.HeaderRequestID, "cloud-retry")
		return r
	}
	rt := a.mesh.tcpRouter.Load()

	firstCtx, dropFirst := context.WithCancel(context.Background())
	defer dropFirst()
	first := &heldWriter{header: http.Header{}, entered: make(chan struct{}), release: make(chan struct{})}
	firstDone := make(chan struct{})
	go func() {
		defer close(firstDone)
		rt.ServeHTTP(first, request(firstCtx))
	}()
	launch := awaitReceive(t, "the first launch at hub-b", launches)
	dropFirst()
	awaitReceive(t, "hub-b's launch request to be cancelled", launch.Done())
	awaitReceive(t, "the abandoned runner's answer", first.entered)
	a.mesh.selectorCalls.mu.Lock()
	call := a.mesh.selectorCalls.unwinding["cloud-retry"]
	a.mesh.selectorCalls.mu.Unlock()
	if call == nil || call.state != callAbandoned {
		t.Fatal("the launch is not unwinding")
	}

	retryCtx := newDoneWatch(context.Background())
	retried := httptest.NewRecorder()
	retryDone := make(chan struct{})
	go func() {
		defer close(retryDone)
		rt.ServeHTTP(retried, request(retryCtx))
	}()
	awaitReceive(t, "the retry to wait", retryCtx.asked)
	if n := b.count("POST /v1/leases"); n != 1 {
		t.Fatalf("launches while the retry waits: %d", n)
	}
	close(first.release)
	awaitReceive(t, "the abandoned runner's return", firstDone)
	awaitReceive(t, "the retry's answer", retryDone)
	var res daemon.LeaseResult
	if err := json.Unmarshal(retried.Body.Bytes(), &res); err != nil || res.Error == nil ||
		res.Error.Code != daemon.CodeInternal || !strings.Contains(res.Error.Message, "cloud devices are not configured") {
		t.Fatalf("retry answer: %d %s", retried.Code, retried.Body.String())
	}
	if n := b.count("POST /v1/leases"); n != 2 {
		t.Fatalf("launches: %d, want the abandoned one and one new", n)
	}
}

// recordingJournal records the attempt writes dispatchSelector makes.
type recordingJournal struct {
	mu    sync.Mutex
	calls []string
}

func (j *recordingJournal) SelectorOutcome(string) (*daemon.AcquisitionReplay, *daemon.SelectorAttempt, error) {
	return nil, nil, nil
}
func (j *recordingJournal) StoreSelectorAttempt(a daemon.SelectorAttempt) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.calls = append(j.calls, "store "+a.AttemptID)
	return nil
}
func (j *recordingJournal) FinishSelectorAttempt(id string, r *daemon.AcquisitionReplay) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if r != nil {
		j.calls = append(j.calls, "finish "+r.LeaseID+" "+r.Device)
	} else {
		j.calls = append(j.calls, "finish none")
	}
	return nil
}

func errorBody(code daemon.Code, msg string) []byte {
	return mustJSON(daemon.FailureEnvelope(daemon.Errorf(code, "%s", msg)))
}

func TestInterleaveSelectorDispatch(t *testing.T) {
	grant := mustJSON(daemon.LeaseResult{Envelope: daemon.Envelope{OK: true}, Lease: daemon.Lease{ID: "one", Device: "mock-1"}})
	noID := mustJSON(daemon.LeaseResult{Envelope: daemon.Envelope{OK: true}, Lease: daemon.Lease{Device: "mock-1"}})
	noDevice := mustJSON(daemon.LeaseResult{Envelope: daemon.Envelope{OK: true}, Lease: daemon.Lease{ID: "one"}})
	stopping := errorBody(daemon.CodeDaemonUnavailable, "daemon is shutting down")
	peerDown := errorBody(daemon.CodePeerUnavailable, "hub x: link down")
	inUse := errorBody(daemon.CodeDeviceInUse, "in use")
	notFound := errorBody(daemon.CodeDeviceNotFound, "no such device")
	internal := errorBody(daemon.CodeInternal, "boom")
	noRoute := errorBody(daemon.CodeUsage, daemon.NoRouteMessage(http.MethodPost, "/v1/reservations"))
	t.Run("classifyAttempt", func(t *testing.T) {
		for _, row := range []struct {
			name          string
			fresh, linked bool
			status        int
			body          []byte
			want          attemptOutcome
		}{
			{"200 with lease id and device", true, true, 200, grant, attemptGranted},
			{"200 without a lease id", true, true, 200, noID, attemptUnknown},
			{"200 without a device", true, true, 200, noDevice, attemptUnknown},
			{"DAEMON_UNAVAILABLE", true, true, 503, stopping, attemptNotGranted},
			{"PEER_UNAVAILABLE", true, true, 503, peerDown, attemptUnknown},
			{"4xx refusal", true, true, 409, inUse, attemptRefused},
			{"resumed 4xx refusal", false, true, 404, notFound, attemptRefused},
			{"5xx", true, true, 500, internal, attemptUnknown},
			{"undecodable body", true, true, 200, []byte("{"), attemptUnknown},
			{"no answer", true, true, 0, nil, attemptUnknown},
			{"fresh with no link", true, false, 0, nil, attemptNotGranted},
			{"resumed with no link", false, false, 0, nil, attemptOwnerUnlinked},
		} {
			got, lease := classifyAttempt(row.fresh, row.linked, row.status, row.body)
			if got != row.want {
				t.Errorf("%s: %d, want %d", row.name, got, row.want)
			}
			// Only a grant names its lease, and the replay is built from it.
			var wantID, wantDevice string
			if got == attemptGranted {
				wantID, wantDevice = "one", "mock-1"
			}
			if lease.ID != wantID || lease.Device != wantDevice {
				t.Errorf("%s: lease %q on %q, want %q on %q", row.name, lease.ID, lease.Device, wantID, wantDevice)
			}
		}
	})

	answers := []struct {
		name   string
		owner  string // "alpha" is served here; "absent" has no link
		fresh  bool
		path   string
		status int
		body   []byte
		// outcome decides what every pass does with the answer.
		outcome attemptOutcome
		// code is the answer's error code ("" for the grant).
		code daemon.Code
	}{
		{"granted", "alpha", true, "/v1/leases", 200, grant, attemptGranted, ""},
		{"stopping owner", "alpha", true, "/v1/leases", 503, stopping, attemptNotGranted, daemon.CodeDaemonUnavailable},
		{"never sent", "absent", true, "/v1/leases", 0, nil, attemptNotGranted, daemon.CodeDeviceNotFound},
		{"refused", "alpha", true, "/v1/leases", 409, inUse, attemptRefused, daemon.CodeDeviceInUse},
		{"reservations unsupported", "alpha", true, "/v1/reservations", 400, noRoute, attemptRefused, daemon.CodeUsage},
		{"unknown", "alpha", true, "/v1/leases", 500, internal, attemptUnknown, daemon.CodePeerUnavailable},
		{"resumed unknown", "alpha", false, "/v1/leases", 200, []byte("{"), attemptUnknown, daemon.CodePeerUnavailable},
		{"resumed with no link", "absent", false, "/v1/leases", 0, nil, attemptOwnerUnlinked, daemon.CodePeerUnavailable},
	}
	for _, ans := range answers {
		for _, pass := range []string{"ready", "boot", "device"} {
			t.Run(ans.name+" on the "+pass+" pass", func(t *testing.T) {
				j := &recordingJournal{}
				m := New(Config{Name: "alpha", SelectorJournal: j})
				var owned int
				rt := &router{m: m, local: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					owned++
					if r.Header.Get(daemon.HeaderRequestID) != "rid/"+pass || r.URL.Path != ans.path {
						t.Errorf("owner got %s %s", r.URL.Path, r.Header.Get(daemon.HeaderRequestID))
					}
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(ans.status)
					_, _ = w.Write(ans.body)
				}), localSeen: map[string]time.Time{}}
				attempt := daemon.SelectorAttempt{RequestID: "rid", Owner: ans.owner, Pass: pass, AttemptID: "rid/" + pass,
					Path: ans.path, ForwardedBody: json.RawMessage(`{"select":{"platform":"mock"}}`)}
				rec, finished := rt.dispatchSelector(selectorRequest(), attempt, ans.fresh)

				var want []string
				if ans.fresh {
					want = append(want, "store rid/"+pass)
				}
				wantFinished := true
				switch ans.outcome {
				case attemptGranted:
					want = append(want, "finish one@alpha mock-1@alpha") // serveLocal qualifies the answer
				case attemptNotGranted, attemptRefused:
					want = append(want, "finish none")
					wantFinished = pass == "device"
				}
				if !slices.Equal(j.calls, want) {
					t.Errorf("journal %q, want %q", j.calls, want)
				}
				if finished != wantFinished {
					t.Errorf("finished %v, want %v (the selector moves on when false)", finished, wantFinished)
				}
				if (owned == 1) != (ans.owner == "alpha") {
					t.Errorf("owner asked %d times", owned)
				}
				if got := envelopeCode(rec.buf.Bytes()); got != ans.code {
					t.Errorf("answer code %q, want %q: %s", got, ans.code, rec.buf.Bytes())
				}
				rewritten := strings.Contains(rec.buf.String(), "reservations-unsupported")
				if rewritten != (ans.name == "reservations unsupported" && pass == "device") {
					t.Errorf("RESERVATIONS_UNSUPPORTED rewrite %v: %s", rewritten, rec.buf.Bytes())
				}
				if ans.outcome == attemptOwnerUnlinked && !strings.Contains(rec.buf.String(), "its lease outcome is pending") {
					t.Errorf("unlinked answer: %s", rec.buf.Bytes())
				}
				if ans.outcome == attemptUnknown && !strings.Contains(rec.buf.String(), "lease outcome at hub alpha is unknown") {
					t.Errorf("unknown answer: %s", rec.buf.Bytes())
				}
			})
		}
	}
}
