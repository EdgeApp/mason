package forward

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/testhome"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/forward/wire"
	"github.com/devicelab-dev/maestro-runner/pkg/fsage"
	"github.com/devicelab-dev/maestro-runner/pkg/holder"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/forward/forwardtest"
	"golang.org/x/sys/unix"
)

// brokerChild makes this test binary a broker (U11 starts it as a
// separate process, as `mason forward add` starts `mason forward broker`).
const brokerChild = "FORWARD_TEST_BROKER_URL"

func TestMain(m *testing.M) {
	if url := os.Getenv(brokerChild); url != "" {
		os.Exit(runChild(url))
	}
	testhome.Main(m)
}

func runChild(url string) int {
	r, err := NewHTTPRemote(url, "", forwardtest.Key, "test", "")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	idle, _ := time.ParseDuration(os.Getenv("FORWARD_TEST_IDLE"))
	b := NewBroker(Options{Paths: PathsFor(os.Getenv("FORWARD_TEST_HOME"), url, forwardtest.Key, "", ""), Remote: r, Master: url,
		Idle: idle, Lock: InheritedLock(os.Getenv)})
	if err := b.Run(context.Background()); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 3
	}
	return 0
}

// shortHome is a home whose socket path fits a sockaddr_un.
func shortHome(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "fwd")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func newNode(t *testing.T) *forwardtest.Node {
	t.Helper()
	n := forwardtest.New()
	t.Cleanup(n.Close)
	return n
}

func remoteOf(t *testing.T, n *forwardtest.Node) *HTTPRemote {
	t.Helper()
	r, err := NewHTTPRemote(n.URL, "", forwardtest.Key, "test", "")
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// running is a broker run in this process.
type running struct {
	b    *Broker
	p    Paths
	done chan error
	stop context.CancelFunc
	log  *syncBuf
}

type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuf) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// codeOf is err's daemon code, or "".
func codeOf(err error) daemon.Code {
	var de *daemon.Error
	if errors.As(err, &de) {
		return de.Code
	}
	return ""
}

func startBroker(t *testing.T, n *forwardtest.Node, mutate func(*Options)) *running {
	t.Helper()
	log := &syncBuf{}
	o := Options{Paths: PathsFor(shortHome(t), n.URL, forwardtest.Key, "", ""), Remote: remoteOf(t, n), Master: n.URL,
		Idle: time.Minute, OwnerEvery: 50 * time.Millisecond, BackoffMin: 20 * time.Millisecond, BackoffMax: 100 * time.Millisecond,
		AttachWait: 3 * time.Second, Log: log}
	if mutate != nil {
		mutate(&o)
	}
	ctx, cancel := context.WithCancel(context.Background())
	r := &running{b: NewBroker(o), p: o.Paths, done: make(chan error, 1), stop: cancel, log: log}
	go func() { r.done <- r.b.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		select {
		case <-r.done:
		case <-time.After(5 * time.Second):
			t.Error("the broker did not stop")
		}
	})
	waitFor(t, "the broker's socket", func() bool { return ping(o.Paths) })
	return r
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func call(t *testing.T, p Paths, req Request) *Response {
	t.Helper()
	res, err := Call(p, req, 30*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

// add adds a forward to an echo server and returns it.
func add(t *testing.T, p Paths, n *forwardtest.Node, device, lease, label string, owner int) *Info {
	t.Helper()
	addr, stop, err := forwardtest.Echo(label + ":")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(stop)
	res := call(t, p, Request{Op: OpAdd, Device: device, Lease: lease, Local: addr, Label: label, OwnerPid: owner})
	if err := res.Err(); err != nil {
		t.Fatalf("add %s: %v", label, err)
	}
	return res.Forward
}

// U11: callers that run at once start exactly one broker, a separate
// process, and each gets its forward; the socket and lock are in
// ~/.mason/forward at 0600 in a 0700 directory; a second broker exits
// because the lock is held.
func TestEnsure_ConcurrentCallersStartOneBroker(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "emulator-5554@node-a")
	home := shortHome(t)
	p := PathsFor(home, n.URL, forwardtest.Key, "", "")
	var spawns atomic.Int32
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	env := append(os.Environ(), brokerChild+"="+n.URL, "FORWARD_TEST_HOME="+home, "FORWARD_TEST_IDLE=300ms")
	inner := SpawnCommand(p, exe, []string{"-test.run=^$"}, env)
	spawn := func(lock *os.File) error {
		spawns.Add(1)
		return inner(lock)
	}
	var wg sync.WaitGroup
	pids := make([]int, 5)
	fids := make([]string, 5)
	errs := make([]error, 5)
	for i := range 5 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if errs[i] = Ensure(p, spawn, StartWait); errs[i] != nil {
				return
			}
			addr, stop, err := forwardtest.Echo("")
			if err != nil {
				errs[i] = err
				return
			}
			defer stop()
			res, err := Call(p, Request{Op: OpAdd, Device: "emulator-5554@node-a", Lease: "L1", Local: addr, Label: "c" + strconv.Itoa(i), OwnerPid: os.Getpid()}, 30*time.Second)
			if err == nil {
				err = res.Err()
			}
			if errs[i] = err; err != nil {
				return
			}
			fids[i] = res.Forward.Forward
			st, err := Call(p, Request{Op: OpStatus}, 5*time.Second)
			if err != nil {
				errs[i] = err
				return
			}
			pids[i] = st.Status.Pid
		}()
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("caller %d: %v", i, err)
		}
	}
	if spawns.Load() != 1 {
		t.Fatalf("%d brokers were started", spawns.Load())
	}
	seen := map[string]bool{}
	for i := range 5 {
		if pids[i] != pids[0] || pids[i] == os.Getpid() || pids[i] == 0 {
			t.Fatalf("broker pids %v", pids)
		}
		if seen[fids[i]] || !n.Has(fids[i]) {
			t.Fatalf("forwards %v", fids)
		}
		seen[fids[i]] = true
	}
	if n.Sessions() != 1 {
		t.Errorf("%d sessions to the master", n.Sessions())
	}
	for path, want := range map[string]os.FileMode{p.Dir: 0o700, p.Sock: 0o600, p.Lock: 0o600} {
		st, err := os.Stat(path)
		if err != nil || st.Mode().Perm() != want {
			t.Errorf("%s: %v %v, want %v", path, st.Mode().Perm(), err, want)
		}
	}
	if !strings.HasPrefix(p.Sock, home+"/.mason/forward/") {
		t.Errorf("socket %s", p.Sock)
	}
	// A second broker exits: the first holds the lock.
	second := NewBroker(Options{Paths: p, Remote: remoteOf(t, n)})
	if err := second.Run(context.Background()); !errors.Is(err, ErrLocked) {
		t.Fatalf("a second broker: %v", err)
	}
	// Its owner gone (all forwards removed here), the child exits.
	for _, fid := range fids {
		if err := call(t, p, Request{Op: OpRemove, Forward: fid}).Err(); err != nil {
			t.Fatal(err)
		}
	}
	waitFor(t, "the child broker to exit", func() bool { return !ping(p) })
	waitFor(t, "its lock to be free", func() bool {
		f, err := fsage.TryLockFile(p.Lock)
		if err != nil {
			return false
		}
		fsage.UnlockFile(f)
		return true
	})
	if _, err := os.Stat(p.Sock); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the socket outlived the broker: %v", err)
	}
	log, _ := os.ReadFile(p.Log)
	if !strings.Contains(string(log), "started for") || !strings.Contains(string(log), "exiting") {
		t.Errorf("log %q", log)
	}
}

// U11: a stale socket file, left by a broker that died, is replaced.
func TestBroker_ReplacesAStaleSocket(t *testing.T) {
	n := newNode(t)
	p := PathsFor(shortHome(t), n.URL, forwardtest.Key, "", "")
	if err := p.ensureDir(); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", p.Sock)
	if err != nil {
		t.Fatal(err)
	}
	ln.(*net.UnixListener).SetUnlinkOnClose(false)
	_ = ln.Close()
	if _, err := os.Stat(p.Sock); err != nil {
		t.Fatal("no stale socket to test with")
	}
	if ping(p) {
		t.Fatal("the stale socket answers")
	}
	var spawned atomic.Int32
	spawn := func(lock *os.File) error {
		spawned.Add(1)
		fd, err := syscall.Dup(int(lock.Fd()))
		if err != nil {
			return err
		}
		b := NewBroker(Options{Paths: p, Remote: remoteOf(t, n), Lock: os.NewFile(uintptr(fd), "lock"), Idle: 200 * time.Millisecond, Log: io.Discard})
		go func() { _ = b.Run(context.Background()) }()
		return nil
	}
	if err := Ensure(p, spawn, StartWait); err != nil {
		t.Fatal(err)
	}
	if spawned.Load() != 1 || !ping(p) {
		t.Fatal("no broker on the replaced socket")
	}
	// A running broker is not started twice.
	if err := Ensure(p, spawn, StartWait); err != nil || spawned.Load() != 1 {
		t.Fatalf("ensure again: %v, %d spawns", err, spawned.Load())
	}
	waitFor(t, "the idle broker to exit", func() bool { return !ping(p) })
}

// Ensure's failures: a spawn that fails, and a broker that never answers.
func TestEnsure_Failures(t *testing.T) {
	n := newNode(t)
	p := PathsFor(shortHome(t), n.URL, forwardtest.Key, "", "")
	if err := Ensure(p, func(*os.File) error { return errors.New("no exec") }, time.Second); err == nil || !strings.Contains(err.Error(), "no exec") {
		t.Fatalf("spawn failure: %v", err)
	}
	if err := Ensure(p, func(*os.File) error { return nil }, 100*time.Millisecond); err == nil || !strings.Contains(err.Error(), "did not answer") {
		t.Fatalf("silent broker: %v", err)
	}
	// Another holds the lock and never answers.
	f, err := fsage.TryLockFile(p.Lock)
	if err != nil {
		t.Fatal(err)
	}
	defer fsage.UnlockFile(f)
	if err := Ensure(p, func(*os.File) error { t.Error("spawned under a held lock"); return nil }, 100*time.Millisecond); err == nil || !strings.Contains(err.Error(), "did not answer") {
		t.Fatalf("held lock: %v", err)
	}
	if _, err := Call(p, Request{Op: OpStatus}, time.Second); !errors.Is(err, ErrNotRunning) {
		t.Fatalf("call with no broker: %v", err)
	}
	// An inherited lock someone else holds is refused.
	g, _ := os.OpenFile(p.Lock, os.O_RDWR, 0)
	if err := NewBroker(Options{Paths: p, Remote: remoteOf(t, n), Lock: g}).Run(context.Background()); !errors.Is(err, ErrLocked) {
		t.Fatalf("inherited lock: %v", err)
	}
	if InheritedLock(func(string) string { return "" }) != nil {
		t.Error("a lock without the variable")
	}
}

// Connections the device makes reach the local port; ls, rm and status.
func TestBroker_CarriesAndLists(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	n.Lease("L2", "sim-2@node-a")
	r := startBroker(t, n, nil)
	metro := add(t, r.p, n, "sim-1@node-a", "L1", "metro", os.Getpid())
	logs := add(t, r.p, n, "sim-1@node-a", "L1", "logs", os.Getpid())
	other := add(t, r.p, n, "sim-2@node-a", "L2", "web", 0)
	if !metro.Attached || metro.DevicePort == 0 || metro.Label != "metro" || !metro.OwnerAlive {
		t.Fatalf("metro %+v", metro)
	}
	for fid, want := range map[string]string{metro.Forward: "metro:hello", logs.Forward: "logs:hello", other.Forward: "web:hello"} {
		if got, err := n.Connect(fid, "hello"); got != want {
			t.Errorf("%s: %q %v", fid, got, err)
		}
	}
	all := call(t, r.p, Request{Op: OpList}).Forwards
	one := call(t, r.p, Request{Op: OpList, Lease: "L2"}).Forwards
	if len(all) != 3 || all[0].Label != "metro" || len(one) != 1 || one[0].Forward != other.Forward || !one[0].OwnerAlive {
		t.Fatalf("ls %+v / %+v", all, one)
	}
	st := call(t, r.p, Request{Op: OpStatus}).Status
	if !st.Running || st.Forwards != 3 || st.Connection != "connected" || st.Pid != os.Getpid() || st.Master != n.URL {
		t.Fatalf("status %+v", st)
	}
	if res := call(t, r.p, Request{Op: OpRemove, Forward: logs.Forward}); res.Err() != nil || n.Has(logs.Forward) {
		t.Fatalf("rm: %v", res.Err())
	}
	if res := call(t, r.p, Request{Op: OpRemove, Forward: "nope"}); codeOf(res.Err()) != daemon.CodeDeviceNotFound {
		t.Fatalf("rm unknown: %v", res.Err())
	}
	// A local port nobody listens on: the device's connection closes.
	dead := call(t, r.p, Request{Op: OpAdd, Device: "sim-2@node-a", Lease: "L2", Local: "127.0.0.1:1"})
	if dead.Err() != nil {
		t.Fatal(dead.Err())
	}
	if got, _ := n.Connect(dead.Forward.Forward, "x"); got != "" {
		t.Fatalf("dead local %q", got)
	}
	// The node's refusals pass through: the seventh forward of a lease.
	for i := 0; i < 3; i++ {
		add(t, r.p, n, "sim-2@node-a", "L2", "extra"+strconv.Itoa(i), 0)
	}
	add(t, r.p, n, "sim-2@node-a", "L2", "sixth", 0)
	seventh := call(t, r.p, Request{Op: OpAdd, Device: "sim-2@node-a", Lease: "L2", Local: "127.0.0.1:9"})
	if err := seventh.Err(); codeOf(err) != daemon.CodeForwardLimit || !strings.Contains(err.Error(), "sim-2@node-a already has 6 forwards on this lease") {
		t.Fatalf("seventh: %v", err)
	}
	for _, bad := range []Request{{Op: OpAdd}, {Op: "nope"}} {
		if res := call(t, r.p, bad); codeOf(res.Err()) != daemon.CodeUsage {
			t.Errorf("%+v: %v", bad, res.Err())
		}
	}
	// A line that is not JSON.
	c, err := net.Dial("unix", r.p.Sock)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = c.Write([]byte("nope\n"))
	line, _ := io.ReadAll(c)
	_ = c.Close()
	if !strings.Contains(string(line), `"USAGE"`) {
		t.Fatalf("not JSON: %s", line)
	}
	if (&Response{}).Err() == nil {
		t.Error("a failure without an error")
	}
}

// U12: a forward whose owner died is deleted on the node and dropped.
func TestBroker_OwnerDeath(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, nil)
	owner := exec.Command("sleep", "30")
	if err := owner.Start(); err != nil {
		t.Fatal(err)
	}
	f := add(t, r.p, n, "sim-1@node-a", "L1", "metro", owner.Process.Pid)
	kept := add(t, r.p, n, "sim-1@node-a", "L1", "kept", os.Getpid())
	time.Sleep(150 * time.Millisecond)
	if !n.Has(f.Forward) {
		t.Fatal("dropped while its owner lives")
	}
	_ = owner.Process.Kill()
	_ = owner.Wait()
	waitFor(t, "the dead owner's forward to go", func() bool { return !n.Has(f.Forward) && len(call(t, r.p, Request{Op: OpList}).Forwards) == 1 })
	if !n.Has(kept.Forward) || !strings.Contains(r.log.String(), fmt.Sprintf("its owner %d exited", owner.Process.Pid)) {
		t.Fatalf("log %s", r.log.String())
	}
}

// U12: when the WebSocket drops the broker reconnects with backoff, 1 s
// doubling to 30 s, and reopens each forward's stream.
func TestBroker_ReconnectsWithBackoff(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	var mu sync.Mutex
	var waits []time.Duration
	r := startBroker(t, n, func(o *Options) {
		o.BackoffMin, o.BackoffMax = 0, 0 // the defaults: 1 s to 30 s
		o.Sleep = func(ctx context.Context, d time.Duration) error {
			mu.Lock()
			waits = append(waits, d)
			mu.Unlock()
			return ctx.Err()
		}
	})
	f := add(t, r.p, n, "sim-1@node-a", "L1", "metro", 0)
	n.RefuseSessions(6)
	n.DropSessions()
	waitFor(t, "the forward to reattach", func() bool { return n.Attached(f.Forward) })
	if got, err := n.Connect(f.Forward, "again"); got != "metro:again" {
		t.Fatalf("after the reconnect: %q %v", got, err)
	}
	mu.Lock()
	got := fmt.Sprint(waits)
	mu.Unlock()
	if want := fmt.Sprint([]time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second, 16 * time.Second, 30 * time.Second, 30 * time.Second}); got != want {
		t.Fatalf("waits %s, want %s", got, want)
	}
	if n.Sessions() != 2 {
		t.Errorf("%d sessions", n.Sessions())
	}
	if st := call(t, r.p, Request{Op: OpStatus}).Status; st.Connection != "connected" || st.LastError != "" {
		t.Errorf("status %+v", st)
	}
}

// countingRemote counts the listings asked of the node, by lease, and
// fails the next failNext of them as an unreachable node does.
type countingRemote struct {
	Remote
	mu       sync.Mutex
	lists    map[string]int
	failNext int
}

func (c *countingRemote) List(ctx context.Context, device, lease string) ([]daemon.Forward, error) {
	c.mu.Lock()
	c.lists[lease]++
	fail := c.failNext > 0
	if fail {
		c.failNext--
	}
	c.mu.Unlock()
	if fail {
		return nil, daemon.Errorf(daemon.CodeDaemonUnavailable, "the node is away")
	}
	return c.Remote.List(ctx, device, lease)
}

// A reconnect lists each lease's forwards once, however many the lease
// holds; when that listing fails, the lease's is retried, once a round for
// all of its forwards, and so it is when their streams close with the
// session still up.
func TestBroker_ReconnectListsOncePerLease(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	n.Lease("L2", "sim-2@node-a")
	c := &countingRemote{lists: map[string]int{}}
	var waits atomic.Int32
	r := startBroker(t, n, func(o *Options) {
		c.Remote, o.Remote = o.Remote, c
		o.Sleep = func(ctx context.Context, d time.Duration) error {
			waits.Add(1)
			return sleepCtx(ctx, 300*time.Millisecond)
		}
	})
	var fs []string
	for i := range forwardtest.Limit {
		fs = append(fs, add(t, r.p, n, "sim-1@node-a", "L1", fmt.Sprintf("one-%d", i), 0).Forward)
	}
	fs = append(fs, add(t, r.p, n, "sim-2@node-a", "L2", "two", 0).Forward)
	reconnect := func(failNext int) {
		t.Helper()
		c.mu.Lock()
		c.lists, c.failNext = map[string]int{}, failNext
		c.mu.Unlock()
		before := n.Sessions()
		n.DropSessions()
		waitFor(t, "every forward to reattach on a new session", func() bool {
			if n.Sessions() == before {
				return false
			}
			for _, f := range fs {
				if !n.Attached(f) {
					return false
				}
			}
			return true
		})
	}
	reconnect(0)
	c.mu.Lock()
	got := fmt.Sprint(c.lists)
	c.mu.Unlock()
	if got != "map[L1:1 L2:1]" {
		t.Fatalf("listings on a reconnect: %s, want one per lease", got)
	}
	reconnect(2)
	if !strings.Contains(r.log.String(), "the node is away (DAEMON_UNAVAILABLE); retrying") {
		t.Fatalf("no retry logged:\n%s", r.log.String())
	}
	c.mu.Lock()
	total := c.lists["L1"] + c.lists["L2"]
	c.lists = map[string]int{}
	c.mu.Unlock()
	if total != 4 {
		t.Fatalf("%d listings where both leases' first one failed, want 4", total)
	}
	waits.Store(0)
	for _, f := range fs {
		n.CloseStream(f)
	}
	waitFor(t, "every forward to reattach on the session", func() bool {
		for _, f := range fs {
			if !n.Attached(f) {
				return false
			}
		}
		return true
	})
	c.mu.Lock()
	defer c.mu.Unlock()
	if got := fmt.Sprint(c.lists); got != "map[L1:1 L2:1]" || waits.Load() != 2 {
		t.Fatalf("listings after every stream closed: %s, %d waits; want one of each per lease", got, waits.Load())
	}
}

// U12: a forward the node no longer knows after a restart, or answers
// DEVICE_NOT_FOUND for, or whose lease ended, is dropped; one whose
// stream closed while the node still holds it is reopened.
func TestBroker_DropsWhatTheNodeLost(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	n.Lease("L2", "sim-2@node-a")
	n.Lease("L3", "sim-3@node-a")
	r := startBroker(t, n, nil)
	a := add(t, r.p, n, "sim-1@node-a", "L1", "a", 0)
	b := add(t, r.p, n, "sim-2@node-a", "L2", "b", 0)
	c := add(t, r.p, n, "sim-3@node-a", "L3", "c", 0)
	listed := func() map[string]bool {
		out := map[string]bool{}
		for _, f := range call(t, r.p, Request{Op: OpList}).Forwards {
			out[f.Forward] = true
		}
		return out
	}
	// The broker logs a drop just after its listing loses the forward.
	logged := func(want string) {
		t.Helper()
		waitFor(t, "the log to say "+want, func() bool { return strings.Contains(r.log.String(), want) })
	}
	// Its stream closed, the node still holds it: reopened.
	n.CloseStream(a.Forward)
	waitFor(t, "a's stream to reopen", func() bool { return n.Attached(a.Forward) })
	// The node stops listing b's device: DEVICE_NOT_FOUND, dropped.
	n.Vanish("sim-2@node-a")
	waitFor(t, "b to be dropped", func() bool { return !listed()[b.Forward] })
	logged("DEVICE_NOT_FOUND")
	// c's lease ends: the ended frame drops it.
	n.EndLease("L3")
	waitFor(t, "c to be dropped", func() bool { return !listed()[c.Forward] })
	logged("ended: lease-ended")
	// The node restarts: it forgets a, the session drops; on reconnect a is
	// gone from its listing and dropped.
	n.Restart()
	waitFor(t, "a to be dropped", func() bool { return len(listed()) == 0 })
	// The node counts a session after its upgrade is answered, so the drop
	// can come first.
	waitFor(t, "the second session", func() bool { return n.Sessions() >= 2 })
}

// U12: the broker exits once it has held no forward for the idle time,
// whose default is 60 s; while it holds one it stays.
func TestBroker_IdleExit(t *testing.T) {
	if NewBroker(Options{}).o.Idle != 60*time.Second || DefaultIdle != time.Minute {
		t.Fatal("the idle default is not 60 s")
	}
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	const idle = 400 * time.Millisecond
	r := startBroker(t, n, func(o *Options) { o.Idle = idle })
	add(t, r.p, n, "sim-1@node-a", "L1", "metro", 0)
	time.Sleep(2 * idle)
	if !ping(r.p) {
		t.Fatal("exited while it held a forward")
	}
	n.EndLease("L1")
	waitFor(t, "the forward to drop", func() bool { return len(call(t, r.p, Request{Op: OpList}).Forwards) == 0 })
	ended := time.Now()
	select {
	case err := <-r.done:
		if err != nil {
			t.Fatal(err)
		}
		r.done <- nil
	case <-time.After(5 * time.Second):
		t.Fatal("the broker did not exit")
	}
	if waited := time.Since(ended); waited < idle-50*time.Millisecond {
		t.Fatalf("exited %s after its last forward", waited)
	}
	if _, err := os.Stat(r.p.Sock); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the socket is left")
	}
	if f, err := fsage.TryLockFile(r.p.Lock); err != nil {
		t.Fatalf("the lock is held: %v", err)
	} else {
		fsage.UnlockFile(f)
	}
}

// slowCreate is a remote that takes a while to create a forward.
type slowCreate struct {
	Remote
	takes time.Duration
}

func (s slowCreate) Create(ctx context.Context, device, lease string, req daemon.ForwardRequest) (daemon.Forward, error) {
	time.Sleep(s.takes)
	return s.Remote.Create(ctx, device, lease, req)
}

// An add under way keeps the broker from its idle exit.
func TestBroker_AddPastTheIdleTime(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	const idle = 300 * time.Millisecond
	r := startBroker(t, n, func(o *Options) { o.Idle, o.Remote = idle, slowCreate{o.Remote, 2 * idle} })
	add(t, r.p, n, "sim-1@node-a", "L1", "metro", 0)
}

// An add whose stream never attaches fails, and its forward is deleted.
func TestBroker_AttachFailures(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, func(o *Options) { o.AttachWait = 300 * time.Millisecond })
	// The broker answers before its session is up: one still being accepted
	// would be neither refused nor dropped.
	waitFor(t, "the session", func() bool { return n.Sessions() == 1 })
	n.RefuseSessions(1 << 20)
	n.DropSessions()
	waitFor(t, "the session to drop", func() bool {
		return call(t, r.p, Request{Op: OpStatus}).Status.Connection != "connected"
	})
	res := call(t, r.p, Request{Op: OpAdd, Device: "sim-1@node-a", Lease: "L1", Local: "127.0.0.1:9"})
	if err := res.Err(); codeOf(err) != daemon.CodeDaemonUnavailable || !strings.Contains(err.Error(), "forward session is down") {
		t.Fatalf("add with no session: %v", err)
	}
	if n.Count() != 0 || len(n.Deleted) != 1 {
		t.Fatalf("the forward was not deleted: %d %v", n.Count(), n.Deleted)
	}
	if st := call(t, r.p, Request{Op: OpStatus}).Status; !strings.Contains(st.LastError, "503") {
		t.Errorf("status %+v", st)
	}
	// The node refuses the lease.
	res = call(t, r.p, Request{Op: OpAdd, Device: "sim-1@node-a", Lease: "nope", Local: "127.0.0.1:9"})
	if codeOf(res.Err()) != daemon.CodeLeaseExpired {
		t.Fatalf("unknown lease: %v", res.Err())
	}
}

// heldDial is a remote whose session's dial fails, once release is closed.
type heldDial struct {
	Remote
	release chan struct{}
}

func (h *heldDial) Session(context.Context) (net.Conn, error) {
	<-h.release
	return nil, errors.New("the proxy allows no upgrades")
}

// An add names why the session is down, also when its dial fails only while
// the add waits for it.
func TestBroker_SessionDownNamesTheCause(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	h := &heldDial{release: make(chan struct{})}
	r := startBroker(t, n, func(o *Options) {
		o.AttachWait = 500 * time.Millisecond
		h.Remote, o.Remote = o.Remote, h
	})
	time.AfterFunc(250*time.Millisecond, func() { close(h.release) })
	err := call(t, r.p, Request{Op: OpAdd, Device: "sim-1@node-a", Lease: "L1", Local: "127.0.0.1:9"}).Err()
	if codeOf(err) != daemon.CodeDaemonUnavailable || !strings.Contains(err.Error(), "forward session is down: the proxy allows no upgrades") {
		t.Fatalf("add: %v", err)
	}
}

// slowDial is a remote whose session takes a while to come up.
type slowDial struct {
	Remote
	wait time.Duration
}

func (s slowDial) Session(ctx context.Context) (net.Conn, error) {
	time.Sleep(s.wait)
	return s.Remote.Session(ctx)
}

// An add that comes while the session is still being dialed, as each first
// one does, is made as soon as it is up.
func TestBroker_AddWhileDialing(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, func(o *Options) { o.Remote = slowDial{o.Remote, 500 * time.Millisecond} })
	if c := call(t, r.p, Request{Op: OpStatus}).Status.Connection; c != "connecting" {
		t.Fatalf("the session was %s before the add", c)
	}
	start := time.Now()
	add(t, r.p, n, "sim-1@node-a", "L1", "metro", 0)
	if took := time.Since(start); took > r.b.o.AttachWait-time.Second {
		t.Fatalf("the add took %v", took)
	}
}

// deafMaster is a remote whose session's far end reads nothing.
type deafMaster struct{ Remote }

func (deafMaster) Session(context.Context) (net.Conn, error) {
	c, _ := net.Pipe()
	return c, nil
}

// An add over a session that has stalled fails after its own wait, not
// after the session's.
func TestBroker_AddOnAStalledSession(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, func(o *Options) {
		o.AttachWait = 300 * time.Millisecond
		o.Remote = deafMaster{o.Remote}
	})
	res, err := Call(r.p, Request{Op: OpAdd, Device: "sim-1@node-a", Lease: "L1", Local: "127.0.0.1:9"}, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if err := res.Err(); codeOf(err) != daemon.CodeDaemonUnavailable || !strings.Contains(err.Error(), "stream within 300ms") || n.Count() != 0 {
		t.Fatalf("add: %v, %d forwards", err, n.Count())
	}
}

// A corrected pin reaches a broker of its own at once: the one that holds
// the wrong pin does not answer for it.
func TestAdd_CorrectedPin(t *testing.T) {
	n := forwardtest.NewTLS()
	n.Config.ErrorLog = log.New(io.Discard, "", 0)
	t.Cleanup(n.Close)
	n.Lease("L1", "sim-1@node-a")
	home, spawns := shortHome(t), 0
	try := func(pin string) error {
		p := PathsFor(home, n.URL, forwardtest.Key, pin, "")
		remote, err := NewHTTPRemote(n.URL, pin, forwardtest.Key, "test", "")
		if err != nil {
			t.Fatal(err)
		}
		res, err := Add(p, spawnHere(t, &spawns, Options{Paths: p, Remote: remote, Log: io.Discard}),
			Request{Device: "sim-1@node-a", Lease: "L1", Local: "127.0.0.1:9"}, 10*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		return res.Err()
	}
	if err := try(client.PinOf([]byte("another key"))); err == nil || !strings.Contains(err.Error(), "does not match the pin") {
		t.Fatalf("the wrong pin: %v", err)
	}
	if err := try(client.PinOf(n.Certificate().RawSubjectPublicKeyInfo)); err != nil || spawns != 2 {
		t.Fatalf("the right pin after it: %v, %d brokers", err, spawns)
	}
}

// A forward added by a bare device id is kept under the whole id its node
// answered with: a mesh that has just started does not know a bare id's
// node, and its answer would pass for the node's own.
func TestBroker_KeepsTheQualifiedDevice(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, nil)
	f := add(t, r.p, n, "sim-1", "L1", "metro", 0)
	if f.Device != "sim-1@node-a" {
		t.Fatalf("kept as %q", f.Device)
	}
	if got, err := n.Connect(f.Forward, "hi"); got != "metro:hi" {
		t.Fatalf("carried %q %v", got, err)
	}
}

// A forward whose stream the node refuses fails its add after the wait,
// with the node's reason, and is deleted.
func TestBroker_StreamRefused(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-b")
	n.RefuseStreams(&wire.Refusal{Code: string(daemon.CodePeerUnavailable), Message: "node-b cannot be dialed (--advertise)"})
	c := &countingRemote{lists: map[string]int{}}
	r := startBroker(t, n, func(o *Options) {
		o.AttachWait = 300 * time.Millisecond
		c.Remote, o.Remote = o.Remote, c
	})
	req := Request{Op: OpAdd, Device: "sim-1@node-b", Lease: "L1", Local: "127.0.0.1:9"}
	err := call(t, r.p, req).Err()
	if codeOf(err) != daemon.CodePeerUnavailable || !strings.Contains(err.Error(), "stream within 300ms: node-b cannot be dialed (--advertise)") {
		t.Fatalf("a refused stream: %v", err)
	}
	if n.Count() != 0 || len(n.Deleted) != 1 {
		t.Fatalf("the forward was not deleted: %d %v", n.Count(), n.Deleted)
	}
	// Taken again, it attaches on a retry within the wait.
	time.AfterFunc(100*time.Millisecond, func() { n.RefuseStreams(nil) })
	if err := call(t, r.p, req).Err(); err != nil {
		t.Fatalf("a stream taken on a retry: %v", err)
	}
	// Listings that fail are the reason when there is no other.
	c.mu.Lock()
	c.failNext = 1 << 20
	c.mu.Unlock()
	if err := call(t, r.p, req).Err(); codeOf(err) != daemon.CodeDaemonUnavailable || !strings.Contains(err.Error(), "within 300ms: the node is away") {
		t.Fatalf("failing listings: %v", err)
	}
}

// A node that stalled, or a half-dead connection, holds up nobody: with
// one forward's stream never closed by its far end, its removal and every
// other call answer at once.
func TestBroker_StalledStreamHoldsNobody(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, nil)
	n.MuteStreams()
	a := add(t, r.p, n, "sim-1@node-a", "L1", "a", 0)
	b := add(t, r.p, n, "sim-1@node-a", "L1", "b", 0)
	// Two at once: a lock held through the first's close would hold the
	// second's removal, and the status.
	start := time.Now()
	var wg sync.WaitGroup
	for _, req := range []Request{{Op: OpRemove, Forward: a.Forward}, {Op: OpRemove, Forward: b.Forward}, {Op: OpStatus}, {Op: OpList}} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if res, err := Call(r.p, req, 3*time.Second); err != nil || res.Err() != nil {
				t.Errorf("%s: %v %+v", req.Op, err, res)
			}
		}()
	}
	wg.Wait()
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("the calls took %v", took)
	}
	if n.Count() != 0 {
		t.Fatalf("%d forwards left on the node", n.Count())
	}
}

// A forward its node did not delete stays, marked, and is asked for again:
// by the next rm, and by the broker itself, until it is gone.
func TestBroker_DeleteIsRetried(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, func(o *Options) { o.OwnerEvery = time.Hour })
	f := add(t, r.p, n, "sim-1@node-a", "L1", "metro", 0)
	n.FailDeletes(1)
	if err := call(t, r.p, Request{Op: OpRemove, Forward: f.Forward}).Err(); codeOf(err) != daemon.CodeDaemonUnavailable {
		t.Fatalf("rm: %v", err)
	}
	if ls := call(t, r.p, Request{Op: OpList}).Forwards; len(ls) != 1 || !ls[0].Removing || ls[0].Attached {
		t.Fatalf("after a failed deletion: %+v", ls)
	}
	res := call(t, r.p, Request{Op: OpRemove, Forward: f.Forward})
	if res.Err() != nil || res.Forward.Removing || n.Has(f.Forward) || len(call(t, r.p, Request{Op: OpList}).Forwards) != 0 {
		t.Fatalf("rm again: %+v, on the node %v", res, n.Has(f.Forward))
	}
	// A dead owner's: the owner loop's next rounds.
	f = add(t, r.p, n, "sim-1@node-a", "L1", "metro", 1<<30)
	n.FailDeletes(2)
	for i := range 3 {
		if !n.Has(f.Forward) {
			t.Fatalf("deleted after %d failures of 2", i)
		}
		r.b.checkOwners()
	}
	if n.Has(f.Forward) {
		t.Fatal("the dead owner's forward stayed on its node")
	}
	// One no node ever deletes is given up in the end.
	r.b.o.RemoveFor = time.Nanosecond
	add(t, r.p, n, "sim-1@node-a", "L1", "metro", 1<<30)
	n.FailDeletes(1 << 20)
	r.b.checkOwners()
	if len(call(t, r.p, Request{Op: OpList}).Forwards) != 0 {
		t.Fatal("the broker kept a forward for good")
	}
}

// Removing a forward its node no longer has succeeds, by rm and for a dead
// owner: its lease ended, or the node restarted, before the broker's next
// listing.
func TestBroker_RemoveWhatTheNodeLost(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	// No listing drops them first.
	r := startBroker(t, n, func(o *Options) { o.OwnerEvery, o.BackoffMin, o.BackoffMax = time.Hour, time.Hour, time.Hour })
	f := add(t, r.p, n, "sim-1@node-a", "L1", "metro", 0)
	add(t, r.p, n, "sim-1@node-a", "L1", "dead owner's", 1<<30)
	n.Vanish("sim-1@node-a")
	left := func() int { return len(call(t, r.p, Request{Op: OpList}).Forwards) }
	if left() != 2 {
		t.Fatal("the broker dropped them by itself")
	}
	if err := call(t, r.p, Request{Op: OpRemove, Forward: f.Forward}).Err(); err != nil || left() != 1 {
		t.Fatalf("rm: %v, %d left", err, left())
	}
	r.b.checkOwners()
	if left() != 0 {
		t.Fatal("the dead owner's forward stayed")
	}
}

// A forward that is to go gets no stream when the session comes back: what
// its caller removed never reaches the local port again.
func TestBroker_RemovingStaysWithoutAStream(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, func(o *Options) { o.OwnerEvery = time.Hour })
	f := add(t, r.p, n, "sim-1@node-a", "L1", "metro", 0)
	kept := add(t, r.p, n, "sim-1@node-a", "L1", "kept", 0)
	n.FailDeletes(1 << 20)
	if err := call(t, r.p, Request{Op: OpRemove, Forward: f.Forward}).Err(); err == nil {
		t.Fatal("the deletion did not fail")
	}
	before := n.StreamsOf(f.Forward)
	n.DropSessions()
	waitFor(t, "the other forward to reattach", func() bool { return n.Attached(kept.Forward) })
	// The removed one's stream would open in the same round.
	time.Sleep(100 * time.Millisecond)
	if got := n.StreamsOf(f.Forward); got != before || n.Attached(f.Forward) {
		t.Fatalf("%d streams opened for a removed forward after the reconnect", got-before)
	}
	for _, i := range call(t, r.p, Request{Op: OpList}).Forwards {
		if want := i.Forward == f.Forward; i.Removing != want || i.Attached == want {
			t.Errorf("after the reconnect: %+v", i)
		}
	}
	n.FailDeletes(0)
	r.b.checkOwners()
	if n.Has(f.Forward) || !n.Has(kept.Forward) {
		t.Fatal("the removed forward stayed on its node, or the other went")
	}
}

// A broker stopped by a signal deletes the forwards it holds, and one whose
// creation is under way.
func TestBroker_StopDeletesItsForwards(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, nil)
	add(t, r.p, n, "sim-1@node-a", "L1", "a", 0)
	add(t, r.p, n, "sim-1@node-a", "L1", "b", 0)
	release := n.HoldCreates()
	answered := make(chan error, 1)
	go func() {
		res, err := Call(r.p, Request{Op: OpAdd, Device: "sim-1@node-a", Lease: "L1", Local: "127.0.0.1:9"}, 10*time.Second)
		if err == nil {
			err = res.Err()
		}
		answered <- err
	}()
	waitFor(t, "the third creation", func() bool { return n.Count() == 3 })
	r.stop()
	time.Sleep(100 * time.Millisecond)
	release()
	if err := <-answered; codeOf(err) != daemon.CodeInterrupted {
		t.Errorf("the add under way: %v", err)
	}
	select {
	case err := <-r.done:
		r.done <- err
	case <-time.After(5 * time.Second):
		t.Fatal("the broker did not stop")
	}
	if n.Count() != 0 {
		t.Fatalf("%d forwards left on the node", n.Count())
	}
}

// A master that is away does not hold a stopped broker up.
func TestBroker_StopIsBounded(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, nil)
	release := n.HoldCreates()
	defer release()
	go func() {
		_, _ = Call(r.p, Request{Op: OpAdd, Device: "sim-1@node-a", Lease: "L1", Local: "127.0.0.1:9"}, 10*time.Second)
	}()
	waitFor(t, "the creation", func() bool { return n.Count() == 1 })
	start := time.Now()
	r.stop()
	select {
	case err := <-r.done:
		r.done <- err
	case <-time.After(10 * time.Second):
		t.Fatal("the broker did not stop")
	}
	if took := time.Since(start); took > StartWait {
		t.Fatalf("stopped after %v, longer than a caller waits to start the next", took)
	}
}

// spawnHere is a Spawner that runs each broker, with o's settings, in this
// process, and counts them.
func spawnHere(t *testing.T, spawns *int, o Options) Spawner {
	return func(lock *os.File) error {
		fd, err := syscall.Dup(int(lock.Fd()))
		if err != nil {
			return err
		}
		*spawns++
		o.Lock = os.NewFile(uintptr(fd), "lock")
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); _ = NewBroker(o).Run(ctx) }()
		t.Cleanup(func() { cancel(); <-done })
		return nil
	}
}

// An add that lands as an idle broker exits reaches the next one.
func TestAdd_AsTheBrokerExits(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, nil)
	// The state between the idle loop's decision and the exit.
	r.b.mu.Lock()
	r.b.exiting = true
	r.b.mu.Unlock()
	req := Request{Op: OpAdd, Device: "sim-1@node-a", Lease: "L1", Local: "127.0.0.1:9"}
	res := call(t, r.p, req)
	if !res.Exiting || codeOf(res.Err()) != daemon.CodeInterrupted || n.Count() != 0 {
		t.Fatalf("an exiting broker's answer: %+v, %d forwards", res, n.Count())
	}
	if _, err := r.b.add(req); !errors.Is(err, errExiting) {
		t.Fatalf("add on an exiting broker: %v", err)
	}
	time.AfterFunc(200*time.Millisecond, r.stop)
	spawns := 0
	spawn := spawnHere(t, &spawns, Options{Paths: r.p, Remote: remoteOf(t, n), Log: io.Discard})
	res, err := Add(r.p, spawn, req, 10*time.Second)
	if err != nil || res.Err() != nil || spawns != 1 || !n.Has(res.Forward.Forward) {
		t.Fatalf("add: %v %+v", err, res)
	}
}

// An add whose broker answered the ping, and was exiting when the add came,
// starts the next broker and is made there.
func TestAdd_BrokerExitsAfterThePing(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	p := PathsFor(shortHome(t), n.URL, forwardtest.Key, "", "")
	if err := p.ensureDir(); err != nil {
		t.Fatal(err)
	}
	lock, err := fsage.TryLockFile(p.Lock)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", p.Sock)
	if err != nil {
		t.Fatal(err)
	}
	var ops []string
	stood := make(chan struct{})
	go func() {
		defer close(stood)
		defer fsage.UnlockFile(lock)
		defer ln.Close()
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			var req Request
			_ = json.NewDecoder(c).Decode(&req)
			ops = append(ops, req.Op)
			res := &Response{OK: true, Status: &Status{Running: true}}
			if req.Op == OpAdd {
				res = exitingResponse()
			}
			_ = json.NewEncoder(c).Encode(res)
			_ = c.Close()
			if req.Op == OpAdd {
				return
			}
		}
	}()
	spawns := 0
	spawn := spawnHere(t, &spawns, Options{Paths: p, Remote: remoteOf(t, n), Log: io.Discard})
	res, err := Add(p, spawn, Request{Device: "sim-1@node-a", Lease: "L1", Local: "127.0.0.1:9"}, 10*time.Second)
	if err != nil || res.Err() != nil || spawns != 1 || !n.Has(res.Forward.Forward) {
		t.Fatalf("add: %v %+v, %d brokers started", err, res, spawns)
	}
	<-stood
	if got := fmt.Sprint(ops); got != "[status add]" {
		t.Fatalf("the exiting broker was asked %s", got)
	}
}

// The idle loop's decision to exit is what refuses the adds after it: none
// is taken between the decision and the exit, and lost with the broker.
func TestBroker_IdleDecisionRefusesAdds(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	b := NewBroker(Options{Remote: remoteOf(t, n), Idle: 20 * time.Millisecond})
	b.ctx, b.requests = t.Context(), t.Context()
	b.idleLoop()
	if _, err := b.add(Request{Device: "sim-1@node-a", Lease: "L1", Local: "127.0.0.1:9"}); !errors.Is(err, errExiting) || n.Count() != 0 {
		t.Fatalf("an add after the decision: %v, %d forwards", err, n.Count())
	}
}

// slowClose is a remote whose session's connection does not close until
// release does, as one to a master that is away.
type slowClose struct {
	Remote
	release chan struct{}
}

func (s *slowClose) Session(ctx context.Context) (net.Conn, error) {
	c, err := s.Remote.Session(ctx)
	if err != nil {
		return nil, err
	}
	return &slowConn{Conn: c, release: s.release}, nil
}

type slowConn struct {
	net.Conn
	release chan struct{}
}

func (c *slowConn) Close() error { <-c.release; return c.Conn.Close() }

// Neither a caller that connected and says nothing, nor a master that does
// not answer the session's close, holds a stopped broker up for longer than
// a caller waits to start the next.
func TestBroker_StopWithSilentPeers(t *testing.T) {
	n := newNode(t)
	s := &slowClose{release: make(chan struct{})}
	t.Cleanup(func() { close(s.release) })
	r := startBroker(t, n, func(o *Options) { s.Remote, o.Remote = o.Remote, s })
	waitFor(t, "the session", func() bool { return call(t, r.p, Request{Op: OpStatus}).Status.Connection == "connected" })
	c, err := net.Dial("unix", r.p.Sock)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	waitFor(t, "the broker to take the caller", func() bool {
		r.b.mu.Lock()
		defer r.b.mu.Unlock()
		return len(r.b.reading) == 1
	})
	start := time.Now()
	r.stop()
	select {
	case err := <-r.done:
		r.done <- err
	case <-time.After(15 * time.Second):
		t.Fatal("the broker did not stop")
	}
	if took := time.Since(start); took > StartWait {
		t.Fatalf("stopped after %v, longer than a caller waits to start the next", took)
	}
}

// One connection's stream that fails before its open line leaves the
// forward's others alone.
func TestBroker_BadStreamAlone(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, nil)
	f := add(t, r.p, n, "sim-1@node-a", "L1", "metro", 0)
	open, err := n.Open(f.Forward)
	if err != nil {
		t.Fatal(err)
	}
	if err := n.BadStream(f.Forward); err != nil {
		t.Fatal(err)
	}
	// A later connection, after the bad one was read.
	if got, err := n.Connect(f.Forward, "next"); got != "metro:next" {
		t.Fatalf("after a bad stream: %q %v", got, err)
	}
	if got, err := forwardtest.Finish(open, "still"); got != "metro:still" {
		t.Fatalf("the connection open beside it: %q %v", got, err)
	}
}

// The wait before a stream is reopened grows with failures in a row, not
// with how often the stream has dropped in its life.
func TestBroker_RetryStartsOver(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	var mu sync.Mutex
	var waits []time.Duration
	r := startBroker(t, n, func(o *Options) {
		o.BackoffMin, o.BackoffMax = 10*time.Millisecond, 40*time.Millisecond
		o.Sleep = func(ctx context.Context, d time.Duration) error {
			mu.Lock()
			waits = append(waits, d)
			mu.Unlock()
			return ctx.Err()
		}
	})
	f := add(t, r.p, n, "sim-1@node-a", "L1", "metro", 0)
	for range 4 {
		time.Sleep(80 * time.Millisecond) // it stays up longer than the longest wait
		n.CloseStream(f.Forward)
		waitFor(t, "the stream to reopen", func() bool { return n.Attached(f.Forward) })
	}
	mu.Lock()
	defer mu.Unlock()
	if got := fmt.Sprint(waits); got != "[10ms 10ms 10ms 10ms]" {
		t.Fatalf("waits %s", got)
	}
}

// briefSessions is a remote whose sessions close as soon as they are up,
// as behind a proxy that accepts an upgrade it cannot carry.
type briefSessions struct{ Remote }

func (briefSessions) Session(context.Context) (net.Conn, error) {
	a, b := net.Pipe()
	_ = b.Close()
	return a, nil
}

// The wait before the session is dialed again grows while sessions close as
// soon as they are up, and starts over after one that lasted.
func TestBroker_SessionBackoff(t *testing.T) {
	n := newNode(t)
	var mu sync.Mutex
	var waits []time.Duration
	record := func(o *Options) {
		o.Sleep = func(ctx context.Context, d time.Duration) error {
			mu.Lock()
			waits = append(waits, d)
			mu.Unlock()
			return sleepCtx(ctx, time.Millisecond)
		}
	}
	seen := func(k int) string {
		waitFor(t, "the reconnects", func() bool { mu.Lock(); defer mu.Unlock(); return len(waits) >= k })
		mu.Lock()
		defer mu.Unlock()
		return fmt.Sprint(waits[:k])
	}
	brief := startBroker(t, n, func(o *Options) {
		o.BackoffMin, o.BackoffMax = 0, 0 // the defaults: 1 s to 30 s
		o.Remote = briefSessions{o.Remote}
		record(o)
	})
	if got := seen(7); got != "[1s 2s 4s 8s 16s 30s 30s]" {
		t.Errorf("waits between sessions that close at once: %s", got)
	}
	brief.stop()
	<-brief.done
	brief.done <- nil
	waits = nil
	r := startBroker(t, n, func(o *Options) {
		o.BackoffMin, o.BackoffMax = 10*time.Millisecond, 40*time.Millisecond
		record(o)
	})
	for k := range 3 {
		waitFor(t, "a session", func() bool {
			return call(t, r.p, Request{Op: OpStatus}).Status.Connection == "connected" && n.Sessions() == k+1
		})
		time.Sleep(80 * time.Millisecond) // it lasts longer than the longest wait
		n.DropSessions()
		seen(k + 1)
	}
	if got := seen(3); got != "[10ms 10ms 10ms]" {
		t.Errorf("waits after sessions that lasted: %s", got)
	}
}

// The first open of a stream after a reconnect that fails with the session
// up is tried again.
func TestBroker_OpenStreamIsRetried(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, nil)
	f := add(t, r.p, n, "sim-1@node-a", "L1", "metro", 0)
	b := r.b
	b.mu.Lock()
	e := b.forwards[f.Forward]
	e.link.close()
	e.link = nil
	live := b.sess
	b.mu.Unlock()
	// A session that takes no stream stands in for a write that timed out.
	x, y := net.Pipe()
	dead, err := wire.Client(x)
	if err != nil {
		t.Fatal(err)
	}
	_ = y.Close()
	<-dead.CloseChan()
	waitFor(t, "the node to see it closed", func() bool { return !n.Attached(f.Forward) })
	b.openStream(dead, e)
	if live.IsClosed() {
		t.Fatal("the session dropped")
	}
	waitFor(t, "the forward to reattach", func() bool { return n.Attached(f.Forward) })
	if !strings.Contains(r.log.String(), "opening its stream") {
		t.Fatalf("log %s", r.log.String())
	}
}

// A local port nobody listens on ends the device's connection both ways,
// so a client that only sends learns that its bytes go nowhere.
func TestBroker_DeadLocalPortRefuses(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, nil)
	f := call(t, r.p, Request{Op: OpAdd, Device: "sim-1@node-a", Lease: "L1", Local: "127.0.0.1:1"})
	if f.Err() != nil {
		t.Fatal(f.Err())
	}
	c, err := n.Open(f.Forward.Forward)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	var refused *wire.Refusal
	if _, err := c.Read(make([]byte, 1)); !errors.As(err, &refused) || refused.Code != string(daemon.CodeDaemonUnavailable) {
		t.Fatalf("read %v", err)
	}
}

// The forward routes and the session go through a master known only by its
// pin, as every self-signed master is; a wrong pin gets neither.
func TestBroker_PinnedMaster(t *testing.T) {
	n := forwardtest.NewTLS()
	n.Config.ErrorLog = log.New(io.Discard, "", 0)
	t.Cleanup(n.Close)
	n.Lease("L1", "sim-1@node-a")
	pinned := func(pin string) *HTTPRemote {
		r, err := NewHTTPRemote(n.URL, pin, forwardtest.Key, "test", "")
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	r := startBroker(t, n, func(o *Options) { o.Remote = pinned(client.PinOf(n.Certificate().RawSubjectPublicKeyInfo)) })
	f := add(t, r.p, n, "sim-1@node-a", "L1", "metro", 0)
	if got, err := n.Connect(f.Forward, "hi"); got != "metro:hi" {
		t.Fatalf("carried %q %v", got, err)
	}
	if err := call(t, r.p, Request{Op: OpRemove, Forward: f.Forward}).Err(); err != nil || n.Has(f.Forward) {
		t.Fatalf("rm: %v", err)
	}
	for _, pin := range []string{client.PinOf([]byte("another key")), ""} {
		wrong := pinned(pin)
		_, err := wrong.Create(t.Context(), "sim-1@node-a", "L1", daemon.ForwardRequest{})
		_, lerr := wrong.List(t.Context(), "sim-1@node-a", "L1")
		_, serr := wrong.Session(t.Context())
		if codeOf(err) != daemon.CodeDaemonUnavailable || lerr == nil || serr == nil || n.Count() != 0 {
			t.Errorf("pin %q: create %v, list %v, session %v, %d forwards", pin, err, lerr, serr, n.Count())
		}
	}
}

func TestNextBackoff(t *testing.T) {
	var got []time.Duration
	d := time.Duration(0)
	for range 7 {
		d = nextBackoff(d, time.Second, 30*time.Second)
		got = append(got, d)
	}
	if fmt.Sprint(got) != "[1s 2s 4s 8s 16s 30s 30s]" {
		t.Fatal(got)
	}
}

func TestPathsFor(t *testing.T) {
	p := PathsFor("/h", "https://m:9300", "k", "", "")
	q := PathsFor("/h", "https://m:9300", "other", "", "")
	h := strings.TrimSuffix(filepath.Base(p.Sock), ".sock")
	if p.Sock == q.Sock || len(h) != 12 || p.Sock != "/h/.mason/forward/"+h+".sock" || p.Lock != "/h/.mason/forward/"+h+".lock" || p.Log != "/h/.mason/forward/"+h+".log" {
		t.Fatalf("%+v %+v", p, q)
	}
	if a, b := PathsFor("/h", "https://m:9300", "k", "p1", ""), PathsFor("/h", "https://m:9300", "k", "p2", ""); a == b || a == p {
		t.Fatalf("two pins share a broker: %+v", a)
	}
	if a, b := PathsFor("/h", "https://m:9300", "k", "", "hs_a"), PathsFor("/h", "https://m:9300", "k", "", "hs_b"); a == b || a == p {
		t.Fatalf("two holder sessions share a broker: %+v", a)
	}
	if a, b := PathsFor("/h", "https://m:9300", "k", "p1", "hs_a"), PathsFor("/h", "https://m:9300", "k", "p1", ""); a == b {
		t.Fatalf("a session's broker is its key's: %+v", a)
	}
	if secret := PathsFor("/h", "https://m:9300", "s3cret-key", "", ""); strings.Contains(fmt.Sprint(secret), "s3cret") {
		t.Fatalf("the key is in a path: %+v", secret)
	}
}

// The log rotates at its limit.
func TestRotatingLog(t *testing.T) {
	path := shortHome(t) + "/b.log"
	l, err := openLog(path, 10)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = l.Write([]byte("123456"))
	_, _ = l.Write([]byte("abcdef"))
	_ = l.Close()
	old, _ := os.ReadFile(path + ".1")
	cur, _ := os.ReadFile(path)
	if string(old) != "123456" || string(cur) != "abcdef" {
		t.Fatalf("%q %q", old, cur)
	}
	if _, err := openLog(shortHome(t)+"/no/such/dir/b.log", 10); err == nil {
		t.Fatal("opened a log in a missing directory")
	}
	(*logger)(nil).printf("nothing")
}

// Every lease route is asked under the remote's holder session, and none is
// named without one.
func TestHTTPRemote_Holder(t *testing.T) {
	var got []string
	hs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = append(got, r.Method+" "+strings.Join(r.Header.Values(holder.Header), ","))
		w.WriteHeader(http.StatusConflict)
	}))
	defer hs.Close()
	id := holder.NewID()
	for _, c := range []struct{ holder, want string }{{id, id}, {"", ""}} {
		got = nil
		r, err := NewHTTPRemote(hs.URL, "", "k", "v", c.holder)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = r.Create(t.Context(), "d", "l", daemon.ForwardRequest{})
		_, _ = r.List(t.Context(), "d", "l")
		_ = r.Delete(t.Context(), "d", "l", "f")
		if want := []string{"POST " + c.want, "GET " + c.want, "DELETE " + c.want}; !slices.Equal(got, want) {
			t.Errorf("under %q: %q, want %q", c.holder, got, want)
		}
	}
}

// The remote's failures carry the codes every other command gives them.
func TestHTTPRemote_Errors(t *testing.T) {
	status, body := 0, ""
	hs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	defer hs.Close()
	r, err := NewHTTPRemote(hs.URL, "", "k", "v", "")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		status int
		body   string
		want   daemon.Code
	}{
		{502, `{"error":"The device engine did not answer"}`, daemon.CodeDaemonUnavailable},
		{426, `{"error":"This mason is too old"}`, daemon.CodeCommandFailed},
		{401, `{"error":"Unauthorized"}`, daemon.CodeFromHTTPStatus(401)},
		{409, `{"ok":false,"error":{"code":"FORWARD_LIMIT","message":"six"}}`, daemon.CodeForwardLimit},
	} {
		status, body = c.status, c.body
		if _, err := r.Create(t.Context(), "d", "l", daemon.ForwardRequest{}); codeOf(err) != c.want {
			t.Errorf("%d %s: %v, want %s", c.status, c.body, err, c.want)
		}
	}
	if _, err := NewHTTPRemote("ftp://x", "", "k", "v", ""); err == nil {
		t.Error("an ftp origin")
	}
	if _, err := NewHTTPRemote("https://x", "nope", "k", "v", ""); err == nil {
		t.Error("a bad pin")
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Nanosecond)
	defer cancel()
	if _, err := r.List(ctx, "d", "l"); codeOf(err) != daemon.CodeDaemonUnavailable {
		t.Errorf("no answer in time: %v", err)
	}
}

// What says that a forward is gone, and what only sounds like it: a mesh
// that has not been told of the node yet.
func TestGone(t *testing.T) {
	for err, want := range map[error]bool{
		errors.New("x"): false,
		daemon.Errorf(daemon.CodeLeaseRequired, "x"):                           true,
		daemon.Errorf(daemon.CodeLeaseExpired, "x"):                            true,
		daemon.Errorf(daemon.CodeDeviceNotFound, "x"):                          true,
		daemon.Errorf(daemon.CodeDeviceNotFound, "x").WithDetails("hub", "n"):  false,
		daemon.Errorf(daemon.CodePeerUnavailable, "x").WithDetails("hub", "n"): false,
	} {
		if gone(err) != want {
			t.Errorf("%v: gone %v", err, !want)
		}
	}
}

// The broker runs in its own directory, not its first caller's.
func TestSpawnCommand_Directory(t *testing.T) {
	p := PathsFor(shortHome(t), "http://x", "k", "", "")
	if err := p.ensureDir(); err != nil {
		t.Fatal(err)
	}
	lock, err := fsage.TryLockFile(p.Lock)
	if err != nil {
		t.Fatal(err)
	}
	defer fsage.UnlockFile(lock)
	if err := SpawnCommand(p, "/bin/pwd", []string{"-P"}, nil)(lock); err != nil {
		t.Fatal(err)
	}
	want, err := filepath.EvalSymlinks(p.Dir)
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "its output", func() bool { got, _ := os.ReadFile(p.Log); return len(got) > 0 })
	if got, _ := os.ReadFile(p.Log); strings.TrimSpace(string(got)) != want {
		t.Fatalf("the broker ran in %s, want %s", got, want)
	}
}

// The broker runs in a session of its own, so a signal to its starter's
// process group (a Ctrl-C there) does not reach it.
func TestSpawnCommand_Session(t *testing.T) {
	p := PathsFor(shortHome(t), "http://x", "k", "", "")
	if err := p.ensureDir(); err != nil {
		t.Fatal(err)
	}
	lock, err := fsage.TryLockFile(p.Lock)
	if err != nil {
		t.Fatal(err)
	}
	defer fsage.UnlockFile(lock)
	if err := SpawnCommand(p, "/bin/sh", []string{"-c", "echo $$; exec sleep 30"}, []string{"PATH=/usr/bin:/bin"})(lock); err != nil {
		t.Fatal(err)
	}
	var pid int
	waitFor(t, "its pid", func() bool {
		out, _ := os.ReadFile(p.Log)
		if strings.HasSuffix(string(out), "\n") {
			pid, _ = strconv.Atoi(strings.TrimSpace(string(out)))
		}
		return pid > 0
	})
	defer func() { _ = syscall.Kill(pid, syscall.SIGKILL) }()
	if sid, err := unix.Getsid(pid); err != nil || sid != pid {
		t.Fatalf("process %d is in session %d (%v), not its own", pid, sid, err)
	}
}

// Call's failures: a socket that closes without an answer, and one that
// answers with something other than JSON.
func TestCall_BadAnswers(t *testing.T) {
	p := PathsFor(shortHome(t), "http://x", "k", "", "")
	if err := p.ensureDir(); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", p.Sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	answers := []string{"", "nope\n"}
	go func() {
		for _, a := range answers {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_, _ = c.Read(make([]byte, 256))
			_, _ = c.Write([]byte(a))
			_ = c.Close()
		}
	}()
	for _, want := range []string{"no answer", "invalid character"} {
		if _, err := Call(p, Request{Op: OpStatus}, 5*time.Second); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%v, want %q", err, want)
		}
	}
	// A directory that cannot be made.
	bad := Paths{Dir: "/dev/null/forward", Sock: "/dev/null/forward/x.sock"}
	if err := Ensure(bad, func(*os.File) error { return nil }, time.Second); err == nil {
		t.Error("ensured under /dev/null")
	}
	if err := NewBroker(Options{Paths: bad}).Run(context.Background()); err == nil {
		t.Error("ran under /dev/null")
	}
}
