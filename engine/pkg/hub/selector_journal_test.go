package hub

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

type testSelectorJournal struct {
	mu      sync.Mutex
	pending *daemon.SelectorAttempt
	replay  *daemon.AcquisitionReplay
	fail    string
}

func (j *testSelectorJournal) SelectorOutcome(string) (*daemon.AcquisitionReplay, *daemon.SelectorAttempt, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.fail == "lookup" {
		return nil, nil, errors.New("read failed")
	}
	return j.replay, j.pending, nil
}
func (j *testSelectorJournal) StoreSelectorAttempt(a daemon.SelectorAttempt) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.fail == "store" {
		return errors.New("write failed")
	}
	j.pending = &a
	return nil
}
func (j *testSelectorJournal) FinishSelectorAttempt(id string, r *daemon.AcquisitionReplay) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.fail == "finish" {
		return daemon.Errorf(daemon.CodeInternal, "commit failed")
	}
	j.pending = nil
	j.replay = r
	return nil
}
func selectorRequest() *http.Request {
	r := httptest.NewRequest("POST", "/v1/leases", strings.NewReader(`{"select":{"platform":"mock"}}`))
	r.Header.Set(daemon.HeaderRequestID, "selector-01")
	return r
}
func mockSelectorGrant(w http.ResponseWriter) {
	writeJSON(w, 200, daemon.LeaseResult{Envelope: daemon.Envelope{OK: true}, Lease: daemon.Lease{ID: "one", Device: "mock-1", State: "active", TTLSec: 60, ExpiresAt: "2026-11-25T20:01:00Z"}})
}
func TestKeyedSelectorJoinsAndReplays(t *testing.T) {
	journal := &testSelectorJournal{}
	called := make(chan struct{})
	finish := make(chan struct{})
	var calls atomic.Int32
	mesh := New(Config{Name: "alpha", SelectorJournal: journal})
	h := mesh.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			close(called)
		}
		if r.Header.Get(daemon.HeaderRequestID) != "selector-01/alpha/ready" {
			t.Errorf("attempt key: %v", r.Header)
		}
		<-finish
		mockSelectorGrant(w)
	}), false)
	var wg sync.WaitGroup
	const copies = 12
	recs := make([]*httptest.ResponseRecorder, copies)
	for i := range recs {
		recs[i] = httptest.NewRecorder()
		wg.Add(1)
		go func() { defer wg.Done(); h.ServeHTTP(recs[i], selectorRequest()) }()
		if i == 0 {
			<-called
		}
	}
	close(finish)
	wg.Wait()
	if calls.Load() != 1 || journal.pending != nil || journal.replay == nil || journal.replay.Device != "mock-1@alpha" {
		t.Fatalf("calls %d journal %+v", calls.Load(), journal)
	}
	replayed := 0
	for _, rec := range recs {
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), "one@alpha") {
			t.Fatal(rec.Body.String())
		}
		if rec.Header().Get(daemon.HeaderReplayed) == "true" {
			replayed++
		}
	}
	if replayed != copies-1 {
		t.Fatalf("replays %d", replayed)
	}
}
func selectorWaiters(m *Mesh, id string) int {
	m.selectorMu.Lock()
	defer m.selectorMu.Unlock()
	if call := m.selectors[id]; call != nil {
		return call.waiters
	}
	return -1
}

// The first caller's connection closing does not abort the acquisition a
// retry is waiting on; it is cancelled only once every caller has gone.
func TestKeyedSelectorOutlivesTheFirstCaller(t *testing.T) {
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
			ownerCtx := <-called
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
			for selectorWaiters(mesh, "selector-01") != 2 {
				time.Sleep(time.Millisecond)
			}
			dropFirst()
			for selectorWaiters(mesh, "selector-01") != 1 {
				time.Sleep(time.Millisecond)
			}
			if ownerCtx.Err() != nil {
				t.Fatal("the first caller's drop cancelled the acquisition")
			}
			if joinerStays {
				close(finish)
				<-joinerDone
				if joined.Code != 200 || joined.Header().Get(daemon.HeaderReplayed) != "true" || !strings.Contains(joined.Body.String(), "one@alpha") {
					t.Fatal(joined.Code, joined.Body.String())
				}
			} else {
				dropJoiner()
				<-joinerDone
				select {
				case <-ownerCtx.Done():
				case <-time.After(5 * time.Second):
					t.Fatal("the acquisition outlived every caller")
				}
			}
			<-firstDone
			if selectorWaiters(mesh, "selector-01") != -1 {
				t.Fatal("call left registered")
			}
		})
	}
}
func TestKeyedSelectorResumesExactAttempt(t *testing.T) {
	j := &testSelectorJournal{}
	pending := daemon.SelectorAttempt{RequestID: "selector-01", Owner: "alpha", Pass: "boot", AttemptID: "persisted-key", Path: "/v1/leases", ForwardedBody: json.RawMessage(`{"select":{"name":"saved","boot":true}}`), StartedAt: time.Now()}
	j.pending = &pending
	mesh := New(Config{Name: "alpha", SelectorJournal: j})
	var calls int
	h := mesh.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		data, _ := io.ReadAll(r.Body)
		if string(data) != string(pending.ForwardedBody) || r.Header.Get(daemon.HeaderRequestID) != pending.AttemptID || r.URL.Path != pending.Path {
			t.Fatalf("resumed request %s %s, %s", r.URL.Path, data, r.Header.Get(daemon.HeaderRequestID))
		}
		if calls == 1 {
			w.WriteHeader(200)
			io.WriteString(w, "{")
			return
		}
		mockSelectorGrant(w)
	}), false)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, selectorRequest())
	if envelopeCode(rec.Body.Bytes()) != daemon.CodePeerUnavailable || j.pending != &pending || calls != 1 {
		t.Fatal(rec.Body.String(), calls)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, selectorRequest())
	if calls != 2 || rec.Code != 200 || j.replay == nil || j.pending != nil {
		t.Fatal(rec.Body.String(), calls)
	}
	// A fresh mesh can answer an original caller after losing every owner connection.
	fresh := New(Config{Name: "alpha", SelectorJournal: j})
	rec = httptest.NewRecorder()
	fresh.Handler(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Fatal("contacted owner on replay") }), false).ServeHTTP(rec, selectorRequest())
	if rec.Code != 200 || rec.Header().Get(daemon.HeaderReplayed) != "true" {
		t.Fatal(rec.Body.String())
	}
}
func TestKeyedSelectorJournalFailures(t *testing.T) {
	for _, stage := range []string{"lookup", "store", "finish", "refusal"} {
		t.Run(stage, func(t *testing.T) {
			j := &testSelectorJournal{fail: stage}
			mesh := New(Config{Name: "alpha", SelectorJournal: j})
			var calls int
			h := mesh.Handler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				calls++
				if stage == "refusal" {
					writeError(w, 0, daemon.Errorf(daemon.CodeDeviceInUse, "in use"))
					return
				}
				mockSelectorGrant(w)
			}), false)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, selectorRequest())
			want := daemon.CodeInternal
			if stage == "refusal" {
				want = daemon.CodeDeviceInUse
			}
			if envelopeCode(rec.Body.Bytes()) != want {
				t.Fatal(rec.Body.String())
			}
			if (stage == "finish") != (j.pending != nil) || (calls > 0) != (stage == "finish" || stage == "refusal") {
				t.Fatalf("stage %s calls %d pending %+v", stage, calls, j.pending)
			}
		})
	}
}

func TestPendingSelectorWithUnknownOwnerDoesNotSearchLocally(t *testing.T) {
	pending := &daemon.SelectorAttempt{RequestID: "selector-01", Owner: "absent", AttemptID: "owner-key", ForwardedBody: json.RawMessage(`{"select":{"platform":"mock"}}`)}
	j := &testSelectorJournal{pending: pending}
	m := New(Config{Name: "alpha", SelectorJournal: j})
	h := m.Handler(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Fatal("allocated locally with an unresolved peer grant") }), false)
	rec := httptest.NewRecorder()
	r := selectorRequest()
	r.Body = io.NopCloser(strings.NewReader(`{"device":"mock-1@alpha"}`))
	h.ServeHTTP(rec, r)
	if envelopeCode(rec.Body.Bytes()) != daemon.CodePeerUnavailable || j.pending != pending {
		t.Fatal(rec.Body.String())
	}
}

func TestBarePeerAcquisitionReplaysBeforeLocalDiscovery(t *testing.T) {
	journal := &testSelectorJournal{}
	owner, entry := twoHubs(t, func(c *Config, _ *daemon.Config) { c.SelectorJournal = journal })
	for _, route := range []string{"/v1/leases", "/v1/reservations"} {
		_ = journal.FinishSelectorAttempt("", nil)
		body := `{"device":"a1","ttlSec":60}`
		if route == "/v1/reservations" {
			body = `{"device":"a1","ttlSec":60,"clientTime":"` + time.Now().UTC().Format(time.RFC3339) + `","startAt":"` + time.Now().Add(10*time.Minute).UTC().Format(time.RFC3339) + `"}`
		}
		owner.setHook(func(_ http.ResponseWriter, r *http.Request) bool {
			if r.URL.Path == route && r.Method == http.MethodPost {
				_, a, _ := journal.SelectorOutcome(route)
				if a == nil || a.Owner != owner.name || a.AttemptID != r.Header.Get(daemon.HeaderRequestID) || a.Path != route {
					t.Errorf("owner received request before journaled dispatch: %+v", a)
				}
			}
			return false
		})
		code, data := entry.do(t, http.MethodPost, route, body, daemon.HeaderRequestID, route)
		replay, _, _ := journal.SelectorOutcome(route)
		if code != http.StatusOK || replay == nil || replay.Device != "a1@hub-a" {
			t.Fatalf("first grant: %d %s", code, data)
		}
		fresh := New(Config{Name: entry.name, SelectorJournal: journal})
		req := httptest.NewRequest(http.MethodPost, route, strings.NewReader(body))
		req.Header.Set(daemon.HeaderRequestID, route)
		rec := httptest.NewRecorder()
		fresh.Handler(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			t.Fatal("retried grant reached local discovery")
		}), false).ServeHTTP(rec, req)
		var result daemon.LeaseResult
		if rec.Header().Get(daemon.HeaderReplayed) != "true" || json.Unmarshal(rec.Body.Bytes(), &result) != nil || result.Lease.ID != replay.LeaseID || result.Lease.Device != "a1@hub-a" {
			t.Fatalf("retry: %d %s", rec.Code, rec.Body)
		}
	}
}

// A stopping hub refuses a keyed selector's attempt before any handler runs:
// the attempt is finished as not granted and the search goes on, so a retry
// with the same request id is not pinned to the stopping hub.
func TestKeyedSelectorPassesOverAStoppingHub(t *testing.T) {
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
}

// A fresh attempt whose owner has no link was never sent: it is finished as
// not granted. A selector pass moves on; a pinned device answers the link error.
func TestFreshSelectorAttemptWithoutALinkIsNotGranted(t *testing.T) {
	for _, pass := range []string{"ready", "device"} {
		t.Run(pass, func(t *testing.T) {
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
