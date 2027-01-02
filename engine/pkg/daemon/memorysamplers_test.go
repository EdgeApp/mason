package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/procmem"
)

var memoryTargets = map[string]any{"targets": []any{map[string]any{"appId": "com.example"}}}

// memoryCommand runs a command that must work and decodes its data.
func memoryCommand(t *testing.T, env *testEnv, name string, value, data any) {
	t.Helper()
	res, err := env.c.Command(context.Background(), "mock-1", name, value, true)
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	raw, _ := json.Marshal(res.Data)
	if data != nil {
		if err := json.Unmarshal(raw, data); err != nil {
			t.Fatal(err)
		}
	}
}

func holds(s *Server) int {
	s.idle.mu.Lock()
	defer s.idle.mu.Unlock()
	return s.idle.holds
}

// The sampler goes on through a detach and an attach, holds the daemon's
// idle exit while it runs, and ends with the device's stop.
func TestMemorySampler_SurvivesAReattach(t *testing.T) {
	env := newTestEnv(t, 0)
	env.attach("mock-1")
	memoryCommand(t, env, "startMemorySampler", memoryTargets, nil)
	if n := holds(env.s); n != 1 {
		t.Errorf("%d idle holds", n)
	}
	before := env.s.memorySlots["mock-1"].Sampler()
	if err := env.c.Detach(context.Background(), "mock-1"); err != nil {
		t.Fatal(err)
	}
	if env.s.getAttached("mock-1") != nil || !before.Summary().Running {
		t.Fatal("the detach ended the sampler")
	}
	env.attach("mock-1")
	var page procmem.SamplePage
	waitFor(t, func() bool {
		memoryCommand(t, env, "getMemorySamples", nil, &page)
		return len(page.Samples) >= 2
	})
	if !page.Running || env.s.memorySlots["mock-1"].Sampler() != before {
		t.Errorf("another sampler: %+v", page)
	}
	env.s.DetachForStop("mock-1")
	if before.Summary().Running || len(env.s.memorySlots) != 0 || holds(env.s) != 0 {
		t.Errorf("after the device's stop: running %v, %d holds", before.Summary().Running, holds(env.s))
	}
	env.attach("mock-1")
	memoryCommand(t, env, "startMemorySampler", memoryTargets, nil)
	last := env.s.memorySlots["mock-1"].Sampler()
	env.s.endMemorySamplers()
	if last.Summary().Running || len(env.s.memorySlots) != 0 {
		t.Error("the daemon's stop left a sampler")
	}
}

// A device stop that is refused leaves the sampler and its readings; one
// that stops the device ends it.
func TestMemorySampler_RefusedDeviceStop(t *testing.T) {
	env := newTestEnv(t, 0)
	env.attach("mock-1")
	memoryCommand(t, env, "startMemorySampler", memoryTargets, nil)
	sampler := env.s.memorySlots["mock-1"].Sampler()
	if err := env.c.StopDevice(context.Background(), "mock-1", false); err == nil {
		t.Fatal("the stop of a device that this daemon did not start was not refused")
	}
	env.attach("mock-1")
	memoryCommand(t, env, "getMemorySamples", nil, nil)
	if slot := env.s.memorySlots["mock-1"]; slot == nil || slot.Sampler() != sampler || !sampler.Summary().Running {
		t.Error("the refused stop ended the sampler")
	}
	if err := env.c.StopDevice(context.Background(), "mock-1", true); err != nil {
		t.Fatal(err)
	}
	if sampler.Summary().Running || len(env.s.memorySlots) != 0 {
		t.Error("the sampler outlived its device")
	}
}

// A getMemorySamples sent again under the same request id, as a client whose
// connection broke does, gets the kept answer, and reads again once that was
// dropped for room: a command that acts would fail then.
func TestGetMemorySamples_SentAgainReadsAgain(t *testing.T) {
	env := newTestEnv(t, 0)
	env.attach("mock-1")
	handler := env.s.Handler()
	send := func(command, body string) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(http.MethodPost, "/v1/devices/mock-1/commands/"+command, strings.NewReader(body))
		r.Header.Set(HeaderRequestID, "same-id-"+command)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", command, w.Code, w.Body)
		}
		return w
	}
	const start = `{"targets":[{"appId":"com.example"}]}`
	send("startMemorySampler", start)
	first := send("getMemorySamples", "{}")
	if w := send("getMemorySamples", "{}"); w.Header().Get(HeaderReplayed) != "true" || w.Body.String() != first.Body.String() {
		t.Errorf("the kept answer was not sent again: %s", w.Body)
	}
	for i := range idemMaxBytes/idemLargeBody + 1 { // younger answers, until every older one is gone
		e, _ := env.s.idem.begin(fmt.Sprint("other-", i%8), fmt.Sprint(i))
		env.s.idem.finish(e, http.StatusOK, nil, make([]byte, idemLargeBody))
	}
	w := send("getMemorySamples", "{}")
	if w.Header().Get(HeaderReplayed) != "" || !strings.Contains(w.Body.String(), `"running": true`) {
		t.Errorf("it did not read again: %s", w.Body)
	}
}

// Under a lease the sampler ends with it, attached or not, and another
// lease never sees it.
func TestMemorySampler_EndsWithItsLease(t *testing.T) {
	env := newTestEnv(t, 0)
	open := func() (procmem.Source, error) { return leasedSource{}, nil }
	targets := []procmem.LabeledTarget{{Target: procmem.Target{AppID: "a"}, Label: "a"}}
	first, second := make(chan struct{}), make(chan struct{})
	a := memoryView{env.s, "mock-1", first, ""}
	if a.Sampler() != nil {
		t.Error("a sampler before the first")
	}
	one, err := a.Start(open, targets, time.Hour)
	if err != nil || a.Sampler() != one {
		t.Fatal(err)
	}
	b := memoryView{env.s, "mock-1", second, ""}
	if b.Sampler() != nil {
		t.Error("another lease sees the sampler")
	}
	// The next lease starts before the first one's end was noticed.
	two, err := b.Start(open, targets, time.Hour)
	if err != nil || one.Summary().Running || a.Sampler() != nil {
		t.Fatalf("%v, running %v", err, one.Summary().Running)
	}
	close(first)
	time.Sleep(20 * time.Millisecond)
	if !two.Summary().Running || b.Sampler() != two {
		t.Error("the first lease's end reached the second's sampler")
	}
	close(second)
	waitFor(t, func() bool { return b.Sampler() == nil && !two.Summary().Running })
	waitFor(t, func() bool { return holds(env.s) == 0 })
}

// The daemon's stop closes the devices' sources side by side.
func TestMemorySampler_StopEndsAllAtOnce(t *testing.T) {
	env := newTestEnv(t, 0)
	const devices = 4
	closing, all := make(chan struct{}, devices), make(chan struct{})
	targets := []procmem.LabeledTarget{{Target: procmem.Target{AppID: "a"}, Label: "a"}}
	for i := range devices {
		open := func() (procmem.Source, error) { return meetingSource{closing: closing, all: all}, nil }
		if _, err := (memoryView{env.s, fmt.Sprint("mock-", i), nil, ""}).Start(open, targets, time.Hour); err != nil {
			t.Fatal(err)
		}
	}
	ended := make(chan struct{})
	go func() {
		defer close(ended)
		env.s.endMemorySamplers()
	}()
	deadline := time.Now().Add(10 * time.Second)
	for len(closing) < devices && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if n := len(closing); n != devices {
		t.Errorf("%d of %d sources closing at once", n, devices)
	}
	close(all)
	<-ended
	if len(env.s.memorySlots) != 0 || holds(env.s) != 0 {
		t.Errorf("%d samplers left, %d holds", len(env.s.memorySlots), holds(env.s))
	}
}

// meetingSource says that it is closing, and closes once all is closed.
type meetingSource struct {
	leasedSource
	closing chan<- struct{}
	all     <-chan struct{}
}

func (m meetingSource) Close() error {
	m.closing <- struct{}{}
	<-m.all
	return nil
}

type leasedSource struct{}

func (leasedSource) Measure() string { return procmem.MeasurePSS }
func (leasedSource) Close() error    { return nil }
func (leasedSource) Read(context.Context, []procmem.Target) (procmem.Reading, error) {
	return procmem.Reading{At: time.Now(), Usages: []procmem.Usage{{}}}, nil
}

// A daemon that stops waits for a sampler whose lease's end is closing it.
func TestMemorySampler_StopWaitsForALeasesEnd(t *testing.T) {
	env := newTestEnv(t, 0)
	closing, all, lease := make(chan struct{}, 1), make(chan struct{}), make(chan struct{})
	targets := []procmem.LabeledTarget{{Target: procmem.Target{AppID: "a"}, Label: "a"}}
	open := func() (procmem.Source, error) { return meetingSource{closing: closing, all: all}, nil }
	if _, err := (memoryView{env.s, "mock-1", lease, ""}).Start(open, targets, time.Hour); err != nil {
		t.Fatal(err)
	}
	close(lease)
	<-closing
	ended := make(chan struct{})
	go func() {
		defer close(ended)
		env.s.endMemorySamplers()
	}()
	select {
	case <-ended:
		t.Error("the stop did not wait")
	case <-time.After(50 * time.Millisecond):
	}
	close(all)
	<-ended
	if len(env.s.memoryClosing) != 0 || holds(env.s) != 0 {
		t.Errorf("%d closing, %d holds", len(env.s.memoryClosing), holds(env.s))
	}
}

// Another AVD on the same serial neither sees nor keeps the last one's
// sampler; the same AVD does, and so does one whose name is not known.
func TestMemorySampler_AnotherEmulatorOnTheSerial(t *testing.T) {
	env := newTestEnv(t, 0)
	open := func() (procmem.Source, error) { return leasedSource{}, nil }
	targets := []procmem.LabeledTarget{{Target: procmem.Target{AppID: "a"}, Label: "a"}}
	view := func(avd string) memoryView { return memoryView{env.s, "emulator-5554", nil, avd} }
	one, err := view("avd:One").Start(open, targets, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	for _, same := range []string{"avd:One", ""} {
		view(same).endOthers()
		if view(same).Sampler() != one || !one.Summary().Running {
			t.Errorf("%q lost its sampler", same)
		}
	}
	two := view("avd:Two")
	if two.Sampler() != nil {
		t.Error("another emulator sees the sampler")
	}
	two.endOthers()
	if one.Summary().Running || len(env.s.memorySlots) != 0 || holds(env.s) != 0 {
		t.Errorf("it was left running, %d holds", holds(env.s))
	}
}

// A sampler that a session starts while its device is being deleted ends too.
func TestMemorySampler_StartedDuringTheDelete(t *testing.T) {
	env := newTestEnv(t, 0)
	env.attach("mock-1")
	a := env.s.getAttached("mock-1")
	cleanup := a.cleanup
	a.cleanup = func() { // runs as the driver closes
		open := func() (procmem.Source, error) { return leasedSource{}, nil }
		targets := []procmem.LabeledTarget{{Target: procmem.Target{AppID: "a"}, Label: "a"}}
		if _, err := (memoryView{env.s, "mock-1", a.lease, ""}).Start(open, targets, time.Hour); err != nil {
			t.Error(err)
		}
		cleanup()
	}
	env.s.DetachForStop("mock-1")
	if len(env.s.memorySlots) != 0 || holds(env.s) != 0 {
		t.Errorf("%d samplers left, %d holds", len(env.s.memorySlots), holds(env.s))
	}
}
