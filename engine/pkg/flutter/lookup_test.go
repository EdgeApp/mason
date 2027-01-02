package flutter

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

const betaTree = `SemanticsNode#0
 Rect.fromLTRB(0.0, 0.0, 400.0, 800.0)
 scaled by 1.0x
 ├─SemanticsNode#1
   Rect.fromLTRB(100.0, 200.0, 300.0, 250.0)
   label: "Beta"
`

// fakePhone is a phone whose log read takes until release is called, and whose
// forward leads to a VM service.
type fakePhone struct {
	mu       sync.Mutex
	reads    int
	running  int // log reads in progress
	most     int // the most at a time
	forwards int // forwards that exist
	log      string
	slow     time.Duration // how long a log read takes after release
	gate     chan struct{} // the log read ends when it is closed
	refuse   error         // the forward's error
	dead     bool          // the forward leads nowhere
	service  http.Handler
	server   *http.Server
}

func newFakePhone() *fakePhone {
	return &fakePhone{
		log:     "I flutter : The Dart VM service is listening on http://127.0.0.1:54321/tok=/",
		gate:    make(chan struct{}),
		service: &mockVMServiceHandler{isolateID: "isolates/1", semanticsData: betaTree},
	}
}

func (p *fakePhone) release() { close(p.gate) }

func (p *fakePhone) ShellContext(ctx context.Context, _ string) (string, error) {
	p.mu.Lock()
	p.reads++
	p.running++
	p.most = max(p.most, p.running)
	gate := p.gate
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		p.running--
		p.mu.Unlock()
	}()
	select {
	case <-gate:
		time.Sleep(p.slow)
		p.mu.Lock()
		defer p.mu.Unlock()
		return p.log, nil
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

func (p *fakePhone) OpenPortForward(_ context.Context, path string, _ int) (func() error, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.refuse != nil {
		return nil, p.refuse
	}
	if p.dead {
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			return nil, err
		}
	} else {
		l, err := net.Listen("unix", path)
		if err != nil {
			return nil, err
		}
		p.server = &http.Server{Handler: p.service}
		go func(s *http.Server) { _ = s.Serve(l) }(p.server)
	}
	p.forwards++
	return func() error {
		p.mu.Lock()
		defer p.mu.Unlock()
		p.forwards--
		if p.server != nil {
			_ = p.server.Close()
			p.server = nil
		}
		_ = os.Remove(path)
		return nil
	}, nil
}

func (p *fakePhone) count() (reads, running, forwards int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.reads, p.running, p.forwards
}

// fakeInner finds the texts in sees within milliseconds, as a driver that asks
// the phone: a step that takes no time is over before its look-up begins.
func fakeInner(sees ...string) *mockDriver {
	return &mockDriver{executeFunc: func(step flow.Step) *core.CommandResult {
		if sel := extractSelector(step); sel != nil {
			for _, s := range sees {
				if sel.Text == s {
					time.Sleep(5 * time.Millisecond)
					return core.SuccessResult("found", nil)
				}
			}
			time.Sleep(20 * time.Millisecond)
			return core.ErrorResult(errors.New("element not found"), "")
		}
		return core.SuccessResult("done", nil)
	}}
}

func phoneDriver(t *testing.T, p *fakePhone, sees ...string) *FlutterDriver {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "fl") // a Unix socket's path is short
	if err != nil {
		t.Fatal(err)
	}
	d := Wrap(fakeInner(sees...), nil, p, "com.example", filepath.Join(dir, "s.sock")).(*FlutterDriver)
	t.Cleanup(func() {
		d.Close()
		_ = os.RemoveAll(dir)
	})
	return d
}

func see(text string) *flow.AssertVisibleStep {
	step := &flow.AssertVisibleStep{Selector: flow.Selector{Text: text}}
	step.StepType = flow.StepAssertVisible
	return step
}

func launch() *flow.LaunchAppStep {
	step := &flow.LaunchAppStep{AppID: "com.example"}
	step.StepType = flow.StepLaunchApp
	return step
}

// eventually fails the test when ok does not hold within 5 s.
func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("not within 5 s: %s", what)
		}
	}
}

// packageGoroutines counts the goroutines that run this package's look-up,
// search or reader.
func packageGoroutines() int {
	buf := make([]byte, 1<<20)
	n := 0
	for _, g := range strings.Split(string(buf[:runtime.Stack(buf, true)]), "\n\n") {
		for _, f := range []string{"(*FlutterDriver).startLookup.func", "(*FlutterDriver).flutterPollLoop(", "(*VMServiceClient).readLoop("} {
			if strings.Contains(g, f) {
				n++
				break
			}
		}
	}
	return n
}

// nothingLeft fails the test unless the look-up, the connection, the forward
// and its socket's file are gone by now.
func nothingLeft(t *testing.T, d *FlutterDriver, p *fakePhone) {
	t.Helper()
	if _, running, forwards := p.count(); running != 0 || forwards != 0 {
		t.Errorf("left: %d log reads, %d forwards", running, forwards)
	}
	if _, err := os.Lstat(d.socketPath); !os.IsNotExist(err) {
		t.Errorf("the socket's file is left: %v", err)
	}
	// One that has said it is done may still be returning.
	eventually(t, "no goroutine left", func() bool { return packageGoroutines() == 0 })
}

// A step whose element the driver finds does not wait for the log read, and
// the steps after it start no second one. Its late answer serves a later step.
func TestLookup_StepEndsWithItsElement(t *testing.T) {
	p := newFakePhone()
	d := phoneDriver(t, p, "Native")
	d.SetFindTimeout(5000)
	// The first step may be over before the look-up has begun.
	eventually(t, "a log read in progress", func() bool {
		start := time.Now()
		if r := d.Execute(see("Native")); !r.Success {
			t.Fatalf("not found: %v", r.Error)
		}
		if took := time.Since(start); took > time.Second {
			t.Fatalf("the step took %v with its element found at once", took)
		}
		_, running, _ := p.count()
		return running == 1
	})
	eventually(t, "the look-up's goroutine alone", func() bool { return packageGoroutines() == 1 })
	for range 5 {
		d.Execute(see("Native"))
	}
	p.release()
	if r := d.Execute(see("Beta")); !r.Success {
		t.Fatalf("only Flutter finds it: %v", r.Error)
	}
	d.Execute(see("Native"))
	if reads, _, _ := p.count(); reads != 1 || p.most != 1 {
		t.Errorf("%d log reads, %d at a time, want one", reads, p.most)
	}
	d.Close()
	nothingLeft(t, d, p)
}

// A step that does not find its element waits for the look-up, also past its
// own time.
func TestLookup_MissingElementWaits(t *testing.T) {
	p := newFakePhone()
	d := phoneDriver(t, p)
	d.SetFindTimeout(100)
	time.AfterFunc(400*time.Millisecond, p.release)
	if r := d.Execute(see("Beta")); !r.Success {
		t.Fatalf("the look-up's answer was not used: %v", r.Error)
	}
}

// An app that announces its VM service while the first step searches is found.
func TestLookup_LateApp(t *testing.T) {
	p := newFakePhone()
	announced := p.log
	p.log = ""
	p.release()
	d := phoneDriver(t, p)
	d.SetFindTimeout(5000)
	time.AfterFunc(400*time.Millisecond, func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		p.log = announced
	})
	if r := d.Execute(see("Beta")); !r.Success {
		t.Fatalf("not found: %v", r.Error)
	}
}

// Without a Flutter app the log is read once, also after an app start.
func TestLookup_NoFlutterApp(t *testing.T) {
	p := newFakePhone()
	p.log = ""
	p.release()
	d := phoneDriver(t, p, "Native")
	eventually(t, "the look-up's end", func() bool {
		d.Execute(see("Native"))
		return d.attempted
	})
	reads, _, _ := p.count()
	d.Execute(see("Native"))
	d.Execute(launch())
	d.Execute(see("Native"))
	if again, _, _ := p.count(); again != reads {
		t.Errorf("the log was read %d more times", again-reads)
	}
	nothingLeft(t, d, p)
}

// Steps of an app without Flutter that follow each other faster than the log is
// read share one read, or the two that the first step began.
func TestLookup_NoFlutterAppQuickSteps(t *testing.T) {
	p := newFakePhone()
	p.log = ""
	p.slow = 100 * time.Millisecond
	p.release()
	d := phoneDriver(t, p, "Native")
	inner := d.inner.(*mockDriver)
	execute := inner.executeFunc
	inner.executeFunc = func(step flow.Step) *core.CommandResult {
		time.Sleep(30 * time.Millisecond)
		return execute(step)
	}
	for range 40 {
		if r := d.Execute(see("Native")); !r.Success {
			t.Fatal(r.Error)
		}
	}
	if reads, _, _ := p.count(); reads > 2 || p.most != 1 || !d.attempted {
		t.Errorf("%d log reads, %d at a time", reads, p.most)
	}
}

// A step that joins the look-up in an app without Flutter searches as long as
// it may, no longer and no shorter.
func TestLookup_JoiningStepKeepsItsTime(t *testing.T) {
	for name, tc := range map[string]struct {
		find, own int
		appears   time.Duration // after the step's start; 0: never
		found     bool
		limit     time.Duration
	}{
		"its own timeout runs once":          {find: 17000, own: 1200, limit: 2 * time.Second},
		"found in the last part of a second": {find: 1500, appears: 1200 * time.Millisecond, found: true, limit: 2 * time.Second},
	} {
		t.Run(name, func(t *testing.T) {
			p := newFakePhone()
			p.log = ""
			d := phoneDriver(t, p)
			d.SetFindTimeout(tc.find)
			inner := &timedInner{find: tc.find}
			d.inner = inner
			if r := d.Execute(see("Native")); !r.Success {
				t.Fatal(r.Error)
			}
			time.AfterFunc(300*time.Millisecond, p.release)

			step := see("Late")
			step.TimeoutMs = tc.own
			start := time.Now()
			if tc.appears > 0 {
				inner.late = start.Add(tc.appears)
			}
			r := d.Execute(step)
			if r.Success != tc.found {
				t.Errorf("found: %v, want %v", r.Success, tc.found)
			}
			if took := time.Since(start); took > tc.limit {
				t.Errorf("the step took %v", took)
			}
			d.Close()
			nothingLeft(t, d, p)
		})
	}
}

// timedInner searches as the drivers do: for the step's own timeout, else for
// the find timeout. It sees Native at once, and Late from late on.
type timedInner struct {
	mockDriver
	find int
	late time.Time
}

func (i *timedInner) SetFindTimeout(ms int) { i.find = ms }

func (i *timedInner) Execute(step flow.Step) *core.CommandResult {
	s := step.(*flow.AssertVisibleStep)
	limit := time.Duration(i.find) * time.Millisecond
	if s.TimeoutMs > 0 {
		limit = time.Duration(s.TimeoutMs) * time.Millisecond
	}
	for end := time.Now().Add(limit); ; time.Sleep(5 * time.Millisecond) {
		now := time.Now()
		if s.Selector.Text == "Native" || s.Selector.Text == "Late" && !i.late.IsZero() && now.After(i.late) {
			time.Sleep(5 * time.Millisecond)
			return core.SuccessResult("found", nil)
		}
		if now.After(end) {
			return core.ErrorResult(errors.New("element not found"), "")
		}
	}
}

// An app start ends the look-up in progress before the app starts, and the
// next step starts another.
func TestLookup_AppStartEndsIt(t *testing.T) {
	p := newFakePhone()
	d := phoneDriver(t, p, "Native")
	eventually(t, "a log read in progress", func() bool {
		d.Execute(see("Native"))
		_, running, _ := p.count()
		return running == 1
	})
	inner := d.inner.(*mockDriver)
	execute := inner.executeFunc
	inner.executeFunc = func(step flow.Step) *core.CommandResult {
		if _, ok := step.(*flow.LaunchAppStep); ok {
			nothingLeft(t, d, p)
		}
		return execute(step)
	}
	d.Execute(launch())
	p.release()
	if r := d.Execute(see("Beta")); !r.Success {
		t.Fatalf("no look-up after the app start: %v", r.Error)
	}
	// With a connection, too.
	d.Execute(launch())
	if r := d.Execute(see("Beta")); !r.Success {
		t.Fatalf("no look-up after the second app start: %v", r.Error)
	}
	if reads, _, _ := p.count(); reads != 3 {
		t.Errorf("%d log reads, want one for each app start and the first", reads)
	}
}

// The session's end waits for the look-up in progress to end.
func TestLookup_CloseEndsIt(t *testing.T) {
	p := newFakePhone()
	d := phoneDriver(t, p, "Native")
	eventually(t, "a log read in progress", func() bool {
		d.Execute(see("Native"))
		_, running, _ := p.count()
		return running == 1
	})
	d.Close()
	nothingLeft(t, d, p)
	d.Close() // a second time is no error
}

// A log read that gets stuck ends with the limit, and a step that waits for
// it ends too.
func TestLookup_Limit(t *testing.T) {
	prev := lookupLimit
	lookupLimit = 200 * time.Millisecond
	t.Cleanup(func() { lookupLimit = prev })
	p := newFakePhone()
	d := phoneDriver(t, p)
	d.SetFindTimeout(50)
	start := time.Now()
	if r := d.Execute(see("Beta")); r.Success {
		t.Error("found without a VM service")
	}
	if took := time.Since(start); took > 5*time.Second {
		t.Errorf("the step took %v", took)
	}
	if !d.attempted {
		t.Error("a stuck look-up would be started again by every step")
	}
	nothingLeft(t, d, p)
}

// A look-up that fails after it asked for the forward removes it.
func TestLookup_FailureRemovesForward(t *testing.T) {
	for name, set := range map[string]func(*fakePhone){
		"forward refused": func(p *fakePhone) { p.refuse = fmt.Errorf("refused") },
		"nobody answers":  func(p *fakePhone) { p.dead = true },
	} {
		t.Run(name, func(t *testing.T) {
			p := newFakePhone()
			set(p)
			p.release()
			d := phoneDriver(t, p)
			d.SetFindTimeout(50)
			if r := d.Execute(see("Beta")); r.Success {
				t.Error("found without a connection")
			}
			nothingLeft(t, d, p)
		})
	}
}

// A search that is given up leaves the connection: the next step uses it and
// gets its own answer.
func TestLookup_CancelledRequestKeepsConnection(t *testing.T) {
	gate := make(chan struct{})
	asked := make(chan struct{}, 10)
	p := newFakePhone()
	p.service = &mockVMServiceHandler{isolateID: "isolates/1", semanticsData: betaTree,
		beforeTree: func() { asked <- struct{}{}; <-gate }}
	p.release()
	d := phoneDriver(t, p)
	if err := d.connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	client := d.client
	d.inner = &mockDriver{executeFunc: func(flow.Step) *core.CommandResult {
		<-asked // found while the tree request waits for its answer
		return core.SuccessResult("found", nil)
	}}
	start := time.Now()
	if r := d.Execute(see("Native")); !r.Success {
		t.Fatal(r.Error)
	}
	if took := time.Since(start); took > time.Second {
		t.Errorf("the step waited %v for an answer it does not need", took)
	}
	close(gate)
	d.inner = fakeInner()
	d.SetFindTimeout(5000)
	if r := d.Execute(see("Beta")); !r.Success {
		t.Fatalf("not found: %v", r.Error)
	}
	if reads, _, _ := p.count(); d.client != client || reads != 1 {
		t.Errorf("the connection was not kept (%d log reads)", reads)
	}
}

// slowTrees answers tree requests side by side, each after 50 ms, and counts
// the most that were unanswered at a time.
type slowTrees struct {
	mu         sync.Mutex
	open, most int
	total      int
}

func (h *slowTrees) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer func() { _ = conn.CloseNow() }()
	for {
		_, data, err := conn.Read(r.Context())
		if err != nil {
			return
		}
		var req jsonRPCRequest
		_ = json.Unmarshal(data, &req)
		answer := func(result any) {
			data, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result})
			_ = conn.Write(context.Background(), websocket.MessageText, data)
		}
		switch req.Method {
		case "getVM":
			answer(map[string]any{"isolates": []map[string]any{{"id": "isolates/1"}}})
		case "getIsolate":
			answer(map[string]any{"extensionRPCs": []string{"ext.flutter.debugDumpSemanticsTreeInTraversalOrder"}})
		default:
			h.mu.Lock()
			h.open++
			h.total++
			h.most = max(h.most, h.open)
			h.mu.Unlock()
			time.AfterFunc(50*time.Millisecond, func() {
				h.mu.Lock()
				h.open--
				h.mu.Unlock()
				answer(map[string]any{"data": betaTree})
			})
		}
	}
}

// Steps quicker than the app's answers leave no more than one request with it.
func TestLookup_OneRequestAtATime(t *testing.T) {
	trees := &slowTrees{}
	p := newFakePhone()
	p.service = trees
	p.release()
	d := phoneDriver(t, p, "Native")
	if err := d.connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	inner := d.inner.(*mockDriver)
	execute := inner.executeFunc
	inner.executeFunc = func(step flow.Step) *core.CommandResult {
		time.Sleep(5 * time.Millisecond)
		return execute(step)
	}
	for range 40 {
		d.Execute(see("Native"))
	}
	d.SetFindTimeout(5000)
	if r := d.Execute(see("Beta")); !r.Success {
		t.Fatalf("not found: %v", r.Error)
	}
	trees.mu.Lock()
	defer trees.mu.Unlock()
	if trees.most != 1 || trees.total < 2 {
		t.Errorf("%d requests unanswered at a time, of %d", trees.most, trees.total)
	}
}

// The limit also ends a look-up whose VM service takes the connection and
// answers nothing, and so does the session's end.
func TestLookup_SilentService(t *testing.T) {
	p := newFakePhone()
	p.service = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		for err == nil {
			_, _, err = conn.Read(r.Context())
		}
	})
	p.release()
	d := phoneDriver(t, p)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_ = d.connect(ctx)
	eventually(t, "a forward", func() bool { _, _, forwards := p.count(); return forwards == 1 })
	start := time.Now()
	d.Close()
	if took := time.Since(start); took > 2*time.Second {
		t.Errorf("the session's end took %v", took)
	}
	nothingLeft(t, d, p)
}

// An app that stops answering, as one in a debugger, does not hold a step past
// the requests' limit, and the next step gets a new connection.
func TestLookup_AppStopsAnswering(t *testing.T) {
	prev := requestTimeout
	requestTimeout = 200 * time.Millisecond
	t.Cleanup(func() { requestTimeout = prev })
	hang := make(chan struct{})
	p := newFakePhone()
	p.service = &mockVMServiceHandler{isolateID: "isolates/1", semanticsData: betaTree, beforeTree: func() { <-hang }}
	p.release()
	d := phoneDriver(t, p)
	d.SetFindTimeout(50)
	for range 2 {
		start := time.Now()
		if r := d.Execute(see("Beta")); r.Success {
			t.Error("found without an answer")
		}
		if took := time.Since(start); took > 3*time.Second {
			t.Errorf("the step took %v", took)
		}
	}
	close(hang)
	d.SetFindTimeout(5000)
	if r := d.Execute(see("Beta")); !r.Success {
		t.Errorf("not found once the app answers again: %v", r.Error)
	}
	d.Close()
	nothingLeft(t, d, p)
}

// A connection that broke is looked up again.
func TestLookup_BrokenConnection(t *testing.T) {
	p := newFakePhone()
	p.release()
	d := phoneDriver(t, p)
	d.SetFindTimeout(5000)
	d.Execute(see("Beta"))
	p.mu.Lock()
	_ = p.server.Close()
	p.mu.Unlock()
	d.client.cancel() // the server's end of a hijacked connection stays open
	if r := d.Execute(see("Beta")); !r.Success {
		t.Fatalf("not found after the connection broke: %v", r.Error)
	}
	if reads, _, forwards := p.count(); reads != 2 || forwards != 1 {
		t.Errorf("%d log reads, %d forwards, want 2 and 1", reads, forwards)
	}
}

func TestLookup_NoDevice(t *testing.T) {
	d := Wrap(fakeInner(), nil, nil, "", "").(*FlutterDriver)
	if err := d.connect(context.Background()); err == nil {
		t.Error("expected an error without a device")
	}
}

// A simulator's look-up connects, and one in progress ends with the session.
func TestLookup_IOS(t *testing.T) {
	wsURL, stop := startMockVMService(t, betaTree)
	defer stop()
	port := wsURL[strings.LastIndex(wsURL, ":")+1:]
	fakeXcrun(t, `echo "The Dart VM service is listening on http://127.0.0.1:`+port+`/tok=/"`)
	d := WrapIOS(fakeInner(), nil, "SIM", "").(*FlutterDriver)
	d.SetFindTimeout(5000)
	if r := d.Execute(see("Beta")); !r.Success {
		t.Errorf("not found: %v", r.Error)
	}
	d.Close()

	for script, want := range map[string]string{
		"echo nothing": "no Flutter VM service",
		"exit 1":       "iOS discovery failed",
		`echo "The Dart VM service is listening on http://127.0.0.1:1/tok=/"`: "connect failed",
	} {
		fakeXcrun(t, script)
		if err := d.connect(context.Background()); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: got %v, want %s", script, err, want)
		}
	}

	fakeXcrun(t, "exec sleep 30")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_ = d.connect(ctx)
	start := time.Now()
	d.Close()
	if took := time.Since(start); took > 5*time.Second {
		t.Errorf("the session's end took %v", took)
	}
	// One that has said it is done may still be returning.
	eventually(t, "no goroutine left", func() bool { return packageGoroutines() == 0 })
}
