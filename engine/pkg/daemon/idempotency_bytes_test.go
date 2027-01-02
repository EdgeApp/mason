package daemon

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// S11: the outcome cache's bound on bytes.
func TestIdempotencyCacheBytes(t *testing.T) {
	c := newIdemCache()
	now := time.Unix(1000, 0)
	c.now = func() time.Time { now = now.Add(time.Millisecond); return now }
	add := func(device, id string, size int, rerun bool) *idemEntry {
		t.Helper()
		e, run := c.begin(device, id)
		if !run {
			t.Fatalf("%s %s did not run", device, id)
		}
		e.rerun = rerun
		c.finish(e, 200, http.Header{"X": {"y"}}, make([]byte, size))
		return e
	}
	running, _ := c.begin("a", "running")
	small := add("a", "small", 100, false)
	first := add("a", "typed", 1<<20-1, false)
	add("a", "read", 1<<20-1, true)
	for i := range 250 {
		for _, d := range []string{"a", "b"} {
			add(d, fmt.Sprint(i), 1<<20-1, false)
		}
		if c.bytes > idemMaxBytes {
			t.Fatalf("%d bytes held", c.bytes)
		}
	}
	replay := func(e *idemEntry) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		e.replay(w)
		return w
	}
	if again, run := c.begin("a", "typed"); run || again != first {
		t.Error("a request whose answer went may run again")
	}
	if w := replay(first); !strings.Contains(w.Body.String(), "INTERRUPTED") || w.Header().Get(HeaderReplayed) != "true" {
		t.Errorf("its retry: %d %s", w.Code, w.Body)
	}
	if w := replay(small); w.Code != 200 || w.Body.Len() != 100 || w.Header().Get("X") != "y" {
		t.Errorf("the small answer went before the large ones: %d, %d bytes", w.Code, w.Body.Len())
	}
	if again, run := c.begin("a", "running"); run || again != running {
		t.Error("a running request was dropped")
	}
	if _, run := c.begin("a", "read"); !run {
		t.Error("a read whose answer went does not read again")
	}
	// With nothing large left the oldest small ones go.
	c = newIdemCache()
	for i := range 5 {
		for j := range 256 {
			add(fmt.Sprint("d", i), fmt.Sprint(j), idemLargeBody, false)
		}
	}
	if c.bytes > idemMaxBytes || c.bytes < idemMaxBytes-2*idemLargeBody {
		t.Errorf("small answers hold %d bytes", c.bytes)
	}

	// The timer's sweep drops what expired on every device.
	c = newIdemCache()
	at := time.Unix(1000, 0)
	c.now = func() time.Time { return at }
	add("quiet", "x", 1000, false)
	at = at.Add(idemTTL / 2)
	add("other", "y", 1000, false)
	at = at.Add(idemTTL/2 + time.Second)
	c.sweeper.Stop()
	c.sweep()
	if c.devices["quiet"] != nil || c.devices["other"] == nil || c.bytes != 1000 || c.sweeper == nil {
		t.Errorf("after a sweep: %d devices, %d bytes", len(c.devices), c.bytes)
	}
	at = at.Add(idemTTL)
	c.sweeper.Stop()
	c.sweep()
	if len(c.devices) != 0 || c.bytes != 0 || c.sweeper != nil {
		t.Errorf("after the last: %d devices, %d bytes", len(c.devices), c.bytes)
	}
}

// A retry that waits for the running attempt gets its answer, however large;
// one that comes later is told the answer was not kept.
func TestIdempotencyWaitingRetryGetsALargeAnswer(t *testing.T) {
	s := &Server{idem: newIdemCache(), idemGrace: idemGrace}
	started, release := make(chan struct{}), make(chan struct{})
	h := s.Idempotent(func(w http.ResponseWriter, _ *http.Request) {
		close(started)
		<-release
		w.Header().Set("X", "y")
		_, _ = w.Write(make([]byte, idemMaxBytes+1))
	})
	call := func() *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/v1/devices/a/steps", nil)
		r.SetPathValue("id", "a")
		r.Header.Set(HeaderRequestID, "big")
		w := httptest.NewRecorder()
		h(w, r)
		return w
	}
	first, retry := make(chan struct{}), make(chan *httptest.ResponseRecorder, 1)
	go func() { call(); close(first) }()
	<-started
	go func() { retry <- call() }()
	waiting := func() int {
		s.idem.mu.Lock()
		defer s.idem.mu.Unlock()
		return s.idem.devices["a"].entries["big"].waiting
	}
	for deadline := time.Now().Add(10 * time.Second); waiting() != 1; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the retry did not join")
		}
	}
	close(release)
	if w := <-retry; w.Code != http.StatusOK || w.Body.Len() != idemMaxBytes+1 || w.Header().Get("X") != "y" {
		t.Errorf("the waiting retry: %d, %d bytes", w.Code, w.Body.Len())
	}
	<-first
	if w := call(); !strings.Contains(w.Body.String(), "INTERRUPTED") {
		t.Errorf("a later retry: %d, %d bytes", w.Code, w.Body.Len())
	}
	e := s.idem.devices["a"].entries["big"]
	if s.idem.bytes != 0 || e.body != nil || e.waiting != 0 {
		t.Errorf("still held: %d bytes counted, %d in the entry, %d waiting", s.idem.bytes, len(e.body), e.waiting)
	}
	s.idem.removeLocked(s.idem.devices["a"], "big")
	if s.idem.bytes != 0 {
		t.Errorf("%d bytes counted after it was forgotten", s.idem.bytes)
	}
}

// A wait for a held request only reads, so a retry whose answer went reads
// again. A release does not: its retry never releases twice.
func TestIdempotencyOfTheHoldSteps(t *testing.T) {
	for step, want := range map[string]int{"waitForHeldRequest": 2, "releaseNetwork": 1, "holdNetwork": 1} {
		s := &Server{idem: newIdemCache(), idemGrace: idemGrace}
		runs := 0
		h := s.Idempotent(func(w http.ResponseWriter, _ *http.Request) {
			runs++
			_, _ = w.Write(make([]byte, idemMaxBytes+1))
		})
		for range 2 {
			r := httptest.NewRequest(http.MethodPost, "/v1/devices/a/commands/"+step, nil)
			r.SetPathValue("id", "a")
			r.Header.Set(HeaderRequestID, "x")
			h(httptest.NewRecorder(), r)
		}
		if runs != want {
			t.Errorf("%s ran %d times, want %d", step, runs, want)
		}
	}
}
